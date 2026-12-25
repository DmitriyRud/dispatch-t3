# Architecture

Dispatch for T3 Code (`dispatch-t3`) is a local stdio MCP server (`src/index.ts`) paired with optional Claude Code lifecycle hooks (`hooks/*.mjs`) and a local SQLite journal (`src/store.ts`).

For key design trade-offs, see the Architecture Decision Records in [docs/adr/](adr/README.md). For code-level verification and competency mapping, see [docs/engineering-evidence.md](engineering-evidence.md).

## Component Overview

```mermaid
flowchart TD
    User["User in T3 Code"] --> Agent["Orchestrator Agent (Claude / Codex)"]
    Agent -->|"MCP stdio tools"| MCP["MCP Server (src/index.ts)"]
    Agent -.->|"UserPromptSubmit"| HookPrompt["Prompt Reminder & Coverage Hook (hooks/user-prompt-submit.mjs)"]
    Agent -.->|"PreToolUse: delegate_task"| HookDelegate["Delegate Guard Hook (hooks/pre-delegate-guard.mjs)"]
    Agent -.->|"PreToolUse: Bash / Browser"| HookAction["Action Guard Hook (hooks/pre-tool-action-guard.mjs)"]

    MCP --> Config["Config & Overlay Loader (src/config.ts, src/catalog.ts)"]
    MCP --> Router["Scoring & Routing Engine (src/router.ts, src/card.ts)"]
    MCP --> Approval["Approval & Escalation (src/approval.ts)"]
    MCP --> Learning["Bayesian Learning & Eval (src/learning.ts, src/eval.ts)"]
    MCP --> Forecast["Quota Forecast & Calibration (src/forecast.ts)"]
    MCP --> Usage["Quota Sync (src/usage.ts)"]
    MCP --> Refresh["Catalog & Snapshot Refresh (src/refresh.ts, src/t3snapshot.ts, src/autorefresh.ts)"]
    MCP --> Store["SQLite Journal (src/store.ts)"]

    Config --> YamlFiles["config/router.yaml & config/benchmarks.yaml"]
    Config --> CatalogFile["catalog.json overlay"]
    Refresh --> CatalogFile
    Store --> DB[("dispatch.db (node:sqlite)")]

    HookDelegate -->|"read-only (src/guard.ts)"| DB
    HookAction -->|"read-only (src/action-guard.ts)"| DB
    HookPrompt -->|"append-only hashes"| PromptEvents["prompt-events.jsonl"]

    Usage -.->|"read-only OAuth / loopback hub / caches"| Providers["Provider Usage Endpoints & T3 Snapshots"]
```

## Request Lifecycle (`recommend → approve → delegate → log_outcome`)

```mermaid
sequenceDiagram
    participant User
    participant Agent as Orchestrator Agent
    participant MCP as Dispatch MCP (src/index.ts)
    participant DB as SQLite (dispatch.db)
    participant Guard as PreToolUse Hooks
    participant Child as T3 Code Child Thread

    User->>Agent: New task prompt
    Note over Agent: Optional UserPromptSubmit hook reminds to route
    Agent->>MCP: recommend_executor(task, available, current, thread_state)
    MCP->>MCP: loadConfig + syncPools + computePoolForecasts + routeTask
    MCP->>DB: recordDecision(rec, cfg, now)
    MCP-->>Agent: decision_id, candidates, card_markdown, warnings
    Agent-->>User: Show approval card (card_markdown)

    User->>Agent: Reply "ok", alternative #, or custom model + effort
    Agent->>MCP: approve_executor(decision_id, rank / model_key+effort, allow_actions)
    MCP->>DB: saveApproval + planAttempt (attempt #1)
    MCP-->>Agent: target (providerInstanceId, model, options)

    Agent->>Guard: PreToolUse check on delegate_task(target)
    Guard->>DB: readPendingApprovedAttempts (read-only)
    alt Matches fresh approved attempt
        Guard-->>Agent: Allow (+ [dispatch:delegated] reminder if missing)
        Agent->>Child: delegate_task(target, prompt)
        Note over Child: Side-effect Bash/Browser calls checked by pre-tool-action-guard.mjs
        Child-->>Agent: Task result
        Agent->>MCP: log_outcome(decision_id, outcome, orchestrator_tokens)
        MCP->>DB: finishAttempt + addSpend (BEGIN IMMEDIATE, idempotent)
        MCP-->>Agent: Recorded attempt + updated stats
        Agent-->>User: Report final result
    else Unapproved or mismatched target
        Guard-->>Agent: Deny (enforce mode) or warn (warn mode)
    end
```

## Current Architecture vs. Planned Architecture

- **Current (implemented):** Advisory MCP server (`src/index.ts`) with deterministic scoring (`src/router.ts`), SQLite persistence (`src/store.ts`), automatic quota sync (`src/usage.ts`), catalog overlay and weekly PR updates (`src/catalog.ts`, `src/updatedata.ts`), shadow-mode Bayesian learning and walk-forward evaluation (`src/learning.ts`, `src/eval.ts`), automatic `actual_tokens` capture from T3 Code's local database (`src/t3tokens.ts`), and client-side Claude Code `PreToolUse` / `UserPromptSubmit` guard hooks (`hooks/*.mjs`, Path A).
- **Planned (not yet implemented):** Server-side enforced routing inside T3 Code (Path B in [T3_INTEGRATION_DESIGN.md](T3_INTEGRATION_DESIGN.md): virtual `"Auto"` provider, server-side `delegate_task` interception, native approval card UI).

---

# How selection works

```
task ──► classification (done by the agent: type/size/risk/needs)
              │
              ▼
recommend_executor ──► filters ──► fit from benchmarks ──► minimal effort ──► utility ──► top-3 + card
                         ▲              ▲                        ▲                  ▲
                 quota/rate limit   benchmarks.yaml        effort_curve      cost + quota pressure
                 available/needs    + your statistics
```

A follow-up only clarifies or supplements the currently approved step without adding any action. Starting a process or server, performing a browser or visual check, publishing, pushing, or deploying is a separate step. Route that step before acting unless the current approval explicitly covers it. Apply the same rule to any change outside the approved card, even in the same thread or when you propose the step yourself.

## 1. Filters (hard)
- `enabled: false`, provider listed in `exclude_providers`;
- a required capability (`needs`) is missing;
- the model is not offered in `available` (from `orchestrator_capabilities`);
- the pool is rate-limited or exhausted;
- after the task the pool's remainder would drop below `reserve` — the pool is kept for `risk: high`. Checked as
  `remaining − share − margin < reserve`, where `share` is the part of the window the task will eat at the chosen effort,
  and `margin = (auto | manual) + per_hour × hours since the report`, capped at `max` (`policy.quota_margin`).
  The check is not applied to pools with an unknown remainder;
- `risk: high` and `prior < high_risk_min_prior`.

## 2. Model quality for the task
For every benchmark in `task_benchmarks[task_type]`:
- there is a result → `norm = value / reference` (for Elo: `1 − (reference − value)/400`),
  then shrinkage towards the prior: `q = w·norm + (1−w)·prior`, where `w = source_weight[kind]`;
- no result → `q = prior × imputed_penalty`.

`quality = Σ weight·q / Σ weight`.

## 3. Minimal effort and Bayesian learning
`fit_prior(effort) = quality × effort_curve[effort]`. Each `(fit_prior, threshold)` pair gets a calibrated logistic prior for the probability of success `p₀ = sigmoid(logit(prior_at_threshold) + prior_slope · (fit_prior − threshold))` (by default `0.85` at the threshold boundary, `slope = 8.0`).
The `p_success` estimate is updated with a beta-binomial scheme (`src/learning.ts`):
- for the narrow cell `(instance × model × effort × task type × risk)`, recency-weighted (half-life `decay_half_life_days: 60`) sums `S = Σ w·score` and `F = Σ w·(1−score)` are collected over non-`blocked` outcomes (`success: 1`, `corrected: 0.6`, `escalated: 0.2`, `failure: 0`);
- for `p_success`, the prior `Beta(k·p₀, k·(1−p₀))` is extended with leave-cell-out pooling over the neighbours of the same `(instance × model × task type)` pair with weight `sibling_weight: 0.35` (at most `sibling_max_n: 5`), then the cell's exact observations are added — this gives the posterior mean of `p_success`, its standard deviation and a 95 % credible interval;
- the `fit` adjustment (in `learning.mode: active`) is made **strictly from the exact cell** (no neighbours, so another effort, provider or risk cannot move the cell) and only when `n ≥ min_outcomes_for_learning`: `fit = fit_prior + (p_cell − p₀) · fit_adjustment_scale`. Such a residual shift does not drop `fit` below a high threshold if the model performs at or above expectations.

With `learning.mode: shadow` (the default for new installs) statistics are used only in the shadow calculation, see section 6. The **first** effort (from the bottom up) with `fit ≥ threshold` is taken, where `threshold = thresholds[risk] + size_shift + task_shift`.
Weak models (`prior < weak_prior_below`) are not raised above `weak_max_effort` — the router moves to a stronger model instead.

## 4. Utility among those that clear the threshold
```
utility = wq·headroom − wc·log_cost − wp·pressure − uncertainty_penalty·imputed_share
headroom  = min(1, (fit − threshold) / headroom_scale)
log_cost  = min(1, ln(cost / cheapest) / ln(cost_log_span))
pressure  = min(1, (cost / window_budget_usd) / remaining)
```
The weights `wq, wc, wp` come from the profile (`economy | balanced | quality`). Everything is computed at full precision;
rounding happens only on output (the card, the tool response).

For each candidate the expected cost of the task including escalation is also computed:
`exp_cost = cost + (1 − p_success) × cost(escalation)`, where `p_success` is the Bayesian posterior probability of success (or the calibrated prior `p₀(fit, threshold)` when there is no history), and the escalation is the finalist with the highest `fit`.
With `learning.expected_cost: active`, `exp_cost` replaces `cost` in `log_cost`.
Models with `fallback_only: true` (Claude via Antigravity) take part only if the primary route
of the same family is unavailable (the Claude Pro quota is exhausted, rate limit, provider excluded).
Only one option per family remains in the output.
Before the choice, the remainder of pools with a `usage_source` is re-read if the data is older than `quota_sync.max_age_minutes`: Claude Pro and ChatGPT Plus from the local Claude Code and Codex CLI logins, falling back to the T3 Code snapshot on failure; Antigravity pools from the local Antigravity 2.0 hub (`antigravity_hub`, pool models by `usage_models`), and without it from the T3 Code snapshot; pools of additional accounts from the T3 Code snapshot (`t3_snapshot`, windows chosen by `usage_windows`, see [DATA_SOURCES.md](DATA_SOURCES.md#quota-remainder)). The remainder is computed from the fullest window (5 hours or a week) that has not reset yet. Pools with no data (for example Antigravity while it is off in T3 Code and you have not called `update_quota`) are assumed filled to `unknown_quota_assumption` (0.6).

## 5. If nobody clears the threshold
One strongest option is returned with `below_threshold: true` and a warning — an explicit review is needed.

### Approval card language
`recommend_executor` accepts an optional `language` parameter (`en | ru | auto`), and `config/router.yaml` defines `language` (`en | ru | auto`, default `en`). Resolution (`resolveLanguage` in `src/card.ts`):
- if the call passes `ru` or `en`, that language is used for the card, candidate reasons and localised warnings;
- if the call passes `auto` or omits `language`, the value from `config/router.yaml` is used;
- if `config/router.yaml` is `auto` and no explicit language was passed, it falls back to `en`.

### Verifying `current`
`recommend_executor` takes `current` (instance, model, effort of the calling thread) on the caller's word, and a wrong value once made `approve_executor` return `same_as_current = true` for a thread running another model, so no delegation happened. `current` is therefore checked against the optional `thread_state`, the values the agent read with `t3_thread_read` (`verifyCurrent` in `src/router.ts`). The MCP server cannot call `t3_thread_read` itself: it is a tool of the agent, not of the server, so the agent has to pass its result.
- **verified** (every given field of `current` equals `thread_state`): nothing changes. Only this status lets `same_as_current` be true and lets `log_outcome` record `orchestrator_tokens` against `current`.
- **mismatch** (any compared field differs): the card and the response carry a warning naming the differing fields, every candidate gets `same_as_current = false` (also for a custom choice in `approve_executor`), so Dispatch never answers "work here" on a contradicted `current`. To get `same_as_current = true`, call `recommend_executor` again with the correct `current`.
- **unverified** (no `thread_state`, or it lacks a field of `current`): the card carries the warning "`current` not verified" and every candidate gets `same_as_current = false`, so Dispatch never says "work here" on an unchecked claim. If the chosen target equals the claimed `current`, `approve_executor` returns `same_as_current = false` with the warning "current not verified: confirm the thread before working here". To confirm, read the thread with `t3_thread_read` and call `recommend_executor` again with `thread_state` (the status becomes `verified`), or, if that is impossible, ask the user and call `approve_executor` with `confirm_current = true`: then `same_as_current` is computed from the claimed `current` and the stored approval keeps it. `confirm_current` has no effect on a `mismatch`.
- **Accounting.** `log_outcome` records `orchestrator_tokens` (attempt 0) on the model from `current` only when the status is `verified`; on `unverified` or `mismatch` the tokens are not written and the response warns `orchestrator_tokens ignored: current not verified` (`confirm_current` does not change this: the thread was not checked against real data). The `can_orchestrate` warning of the card marks a provider derived from an unverified `current` ("per unverified `current`") instead of stating it as fact.
The result is stored in the decision (`task.current_check`) and returned as `current_check`. Warning texts live in the card dictionary (`src/card.ts`, `en` and `ru`). Limits: the check is only as good as the data the agent passes (a wrong `thread_state` passes it), and `t3_thread_read` may be unavailable or fail, which gives `unverified`.

## 6. Shadow mode, cleanup and walk-forward eval
`routeTask` (`src/router.ts`) builds the real recommendation using the `learning` settings and, in parallel,
alternative ones: `learning` — with Bayesian statistics applied (if `learning.mode: shadow`),
`expected_cost` — ranked by expected cost (if `learning.expected_cost: shadow`).
They are written to `decisions.shadow` with a `changed` flag (whether the first candidate changed: model or effort)
and do not alter the card.

- **Cleanup of technical `failure`s** (`cleanupTechnicalFailures` in `src/learning.ts`, CLI `npm run cleanup-failures [-- --apply]`): recognises old failures recorded as `failure` before the `blocked` outcome existed (a child agent re-running routing, an unavailable `delegate_task`, quota exhaustion, an external stop, permission/environment restrictions, missing prerequisites) and atomically turns them into `blocked`, keeping the cost. Real model failures stay `failure`. The recognition patterns match notes in both English and Russian.
- **Walk-forward eval and the activation criterion** (`evaluateHistory` / `evaluateReadiness` in `src/eval.ts`, CLI `npm run eval-learning`, also shown in `get_stats.learning_eval`): a strictly causal chronological run over `dispatch.db` (at decision `d` only attempts finished before `d.created_at` are visible). It computes `p_success` calibration (Brier score, log-loss, bias for `legacy_fit`, `calibrated_prior`, `bayesian_cell`, `bayesian_hierarchical`), compares policies with the baseline by agreement with the user's choice, share of harmful shifts and cost ratio. Harm is counted before savings: a shift away from a choice that the user accepted and that succeeded is `harmful` even when the new pick is cheaper, so `cost_saving` covers only the remaining shifts. It checks 7 readiness gates (`learning.activation`) separately for `learning.mode` and `learning.expected_cost`.

## 7. Data freshness
The stale-data warning is built from the date of each score that influenced the candidates
in the card (`evidence.stale`), not from the file-wide `as_of`. A score is stale if it is older than
`data_stale_after_days` or has no date; the warning names the model, benchmark and date.

## 8. Catalog overlay
Objective model data (API prices, effort levels, names) can come not from the YAML but from the catalog
`~/.dispatch-t3/catalog.json` (the path is changed via `DISPATCH_CATALOG`), code in `src/catalog.ts`. The router never rewrites the YAML itself.

- Each field is stored separately with a value, a source and a date: `{"value": 2, "source": "openrouter", "date": "2026-11-19"}`,
  with `expires` added for promotional prices. Fields: `price.input`, `price.output`, `efforts`, `label`.
- An entry's key is a model id (`gpt-6.2-sol`) or `providerInstanceId/model` (`antigravity/claude-sonnet-5-5`) for values
  that depend on the provider. A provider-specific entry beats a general one, field by field.
- Model values in the YAML are "seeds". The catalog replaces them, except in three cases:
  - the field is pinned in the model (`pinned: [price, efforts, label]`) — then the YAML always wins, and the catalog value is visible in `shadowed`;
  - the price differs from the YAML by more than `catalog_sync.max_price_change` (10 %) — it is not applied and is shown in a warning
    (for disabled models, only in `origin`);
  - a temporary price (`expires`) never replaces the YAML price.
  Fields that the YAML lacks are taken from the catalog.
- An expired value (`expires` in the past) is not applied and goes into the warnings.
- Effort levels from the catalog that the router or provider does not know (`effort_values`) are dropped with a note; the config does not break.
- A broken file or entry does not break the router: problem entries are skipped, the rest is applied, and the errors are visible
  in `router_status.catalog.warnings` and in the recommendation's `warnings`.
- `router_status` shows each model's `origin`: for every field either `yaml` (`pinned: true` if pinned),
  `catalog:<source>` (with the date, the replaced seed in `seed`) or `default`. A catalog value that was not applied and the reason are in `shadowed` and `note`.

### Catalog refresh
The `refresh_catalog` tool or `npm run refresh-catalog` (code in `src/refresh.ts`). The YAML is not changed.

- **API prices** (D2): LiteLLM `model_prices_and_context_window.json` and OpenRouter `GET /api/v1/models`, both keyless.
  OpenRouter's `:batch` and `-pro` variants are skipped. Ids are matched by prefix:
  `claude-opus-5-5` ↔ `anthropic/claude-opus-5.5` / `claude-opus-5-5`, `gpt-6.2-sol` ↔ `openai/gpt-6.2-sol` / `gpt-6.2-sol`,
  `gemini-4-argon` ↔ `google/gemini-4-argon` / `gemini/gemini-4-argon`; overridable per model via `source_ids`.
  Priority follows the order of `catalog_sync.price_sources` (LiteLLM first, then OpenRouter by default: LiteLLM repeats vendor price lists,
  OpenRouter sometimes carries a markup, like Gemini 3.8 Flash 0.825 vs 0.75). The second source's value is written to `note`,
  and a discrepancy above `max_price_change` lands in the report's `disagreements`.
- **Promotions**: if a model has `promo: { price, until }` and a source reports that price, the entry is saved with `expires: until`.
  While the promotion runs, the price is not applied and makes no noise; after the end date the entry is expired (a warning),
  and the same price without a promotion is a change above 10 % (also a warning). It never silently becomes permanent.
- **Codex models and effort** (D3): `~/.codex/models_cache.json` (or `$CODEX_HOME`, or `catalog_sync.codex_models_cache`).
  For every instance with `driver_kind: codex`, `<instance>/<slug>` entries are written with effort levels and the cache's `fetched_at` date;
  hidden models (`visibility: hide`) are skipped. The `ultra` level (maximum reasoning with automatic delegation)
  is in `EFFORTS` but above `policy.max_effort: max`, so it is not recommended by default.
- **T3 Code provider snapshots** (D8, the main source of models and effort, code in `src/t3snapshot.ts`):
  `<t3 home>/caches/<instanceId>.json`, where `<t3 home>` is `catalog_sync.t3_home`, `$T3CODE_HOME` or `~/.t3`.
  Drivers without YAML templates are also inspected. The format is internal to T3 Code, so its shape
  is checked (`instanceId`, `driver`, `checkedAt`, `models[]`), and an unintelligible snapshot of one's own instance is a source error.
  - For each model `<instanceId>/<slug>` is written: `label`, `efforts` and the source `t3-snapshot` with the `checkedAt` date.
    The effort option is the provider's `effort_option_id`, otherwise a select option with `effort` / `reasoning` / `thinking` in its id.
    Values are converted to canonical ones through the inverse of `effort_values`. Values from `promptInjectedValues`
    (Claude `ultrathink` is a keyword in the prompt, not an effort level) are explicitly rejected and recorded in `note`.
  - Models with no effort option and slugs like `<base>-low|medium|high|…` (Antigravity `gemini-3.8-flash-high`) are folded
    into `<base>` with effort levels and an `effort_slugs` field (effort → slug). For such a model `target.model` is the level's slug
    and `options` are empty; `resolveInstance` accepts any of these slugs in `available`.
  - The instance itself is also written to the catalog (`instances.<id>`: driver, name, status, continuation group, slug list,
    effort option ids and their values). When the config loads, the provider's `effort_option_id` and `effort_values` are checked
    against it, and discrepancies go to `warnings`.
  - A snapshot with `status: disabled` (or disabled in settings) and a snapshot older than `catalog_sync.t3_snapshot_max_age_days`
    (7 days) are not applied and only go into the report's `warnings`.
  - Codex: the snapshot beats `~/.codex/models_cache.json`; the cache fills in only models absent from the fresh snapshot.
  - Codex names from the snapshot (`GPT-6.2-Sol`) do not reach the card: Codex models have `pinned: [label]` in the YAML.
- **Instances from snapshots** (`catalog_sync.auto_instances`, on by default). An instance that is in the snapshots
  but not in `providers` (a second account `claude-work`) is added as a copy of the YAML provider with the same `driver_kind`
  (`auto_instance: true`, label derived from the instance ID) together with those of that provider's models that are in the snapshot
  (key `<model>@<instance>`). Pool: if the continuation group (`continuation.groupKey`, the account's home directory) matches
  a YAML instance, it is the same pool; otherwise its own pool `<pool>@<instance>` with `usage_source: t3_snapshot` and that instance's `usage_instance`,
  because the local Claude Code / Codex login belongs to the main account. Driver-based matching in `resolveInstance` does not take instances
  that belong to other config providers, so spend is not recorded to the wrong pool.
  `router_status.catalog.instances` shows all instances from snapshots and which provider each corresponds to.
- One source failing does not break the refresh: it appears in `sources`, and that source's old entries stay.

### Session reconciliation and runtime registration

The MCP startup hook and `sessionConfig` in `src/index.ts` run `reconcileLocal` before scheduling background enrichment. A schema-1 catalog without `inventory.version: 1` is initialized on upgrade. This leaves the SQLite journal, quota state and YAML untouched. A SHA-256 fingerprint covers normalized runnable entries, the seed configuration hash, local cache file metadata and T3 settings. Snapshot expiry invalidates the fingerprint even without a file change. A bounded in-process cache reuses parsed snapshots. The daily pass also rechecks local state.

The caller can supply runnable instance/model pairs. Dispatch cannot call another MCP server's capabilities tool. Optional item fields include `driverKind`, `canRunChildTask`, `effortOptionId`, `efforts` and `capabilities`. False eligibility is filtered. Only the current request verifies availability. A previous inventory supplies metadata only. An explicit empty list has no fallback. Before merging offers, reconciliation records ready local instance/model pairs in `inventory.local`. With no list, these pairs are inferred with the snapshot or Codex cache as `evidence.availability_source`. Others remain unverified. Explicit fallback on a non-empty list labels inferred sources on the card.

`applyInstances` reuses a same-driver template or builds a generic provider from observed options. `registerModels` uses per-model descriptors, exact family identity, known positive USD prices and explicit capabilities. Unknown drivers inherit no capability, quota or authentication adapter. Extra accounts use their own snapshot unless a matching continuation-group digest supports sharing. Generic pools use the normal unknown-quota policy. `catalog_sync.auto_instances: false` keeps seed registrations only. Missing targets remain in `router_status.catalog.discovery` with reasons. Complete review fragments are in `catalog.model_changes.drafts`. Baseline and `new_model_days` control notifications only.

### Runtime discovery decisions

Registration is automatic on each config load. The catalog stores per-source observations and decisions under `quotes` and `answers`. After overlay application, `reviewDiscovery` holds new models with conflicting prices out of scoring and leaves other models usable. A large change from one source keeps the previous price pending review. Missing driver, effort or price data can be left to automatic reconciliation or excluded. Public listings alone do not generate questions.

`recommend_executor` includes optional bilingual prompts in the card and structured `discovery_questions`. The agent submits an explicit `answer_discovery({ id, choice })` independently of executor approval. The tool validates the pending question and current file revision under optimistic concurrency control, then writes atomically under the catalog lock. Price question IDs include the model and quoted amounts, excluding retrieval dates. Missing-data decisions use the instance, model and missing field. Discovery never invokes the maintainer-only `--promote-models` path.

### Runtime benchmark overlay

`src/benchdata.ts` shares acquisition and family matching between runtime and maintainers. `src/benchcache.ts` stores versioned source data in `<catalog path>.benchmarks.json`. Initial acquisition covers configured and discovered families. Positive and negative matches survive restarts and model removal. New families consult cached rows first, refetching stale boards once per source batch. Existing matches change on explicit `refresh_catalog` with `benchmarks: true` or via a newer compatible release seed. Runtime scores use the configured normalization and task weights. The status record includes the source, version, scale, reference, retrieval time, matches, retry deadline and review notices. No release script is required at runtime.

Local merges and refresh claims run under short SQLite write locks in `<catalog path>.lock.db`. HTTP runs outside these locks. Atomic JSON renames and a fresh read before merging prices keep concurrent inventory changes. Source errors back off independently, respecting Retry-After. Conditional GETs use ETags when a cached response is reusable. Run `node test/discovery-perf.ts` for isolated local timings, mock request counts and JSON sizes.

### Background refresh (D5)
Code in `src/autorefresh.ts`, settings in the `catalog_refresh` block.

- `recommend_executor` and `router_status` start `refresh_catalog` in the background if the last refresh is older than
  `interval_hours` (24 hours). The tool call does not wait for the network; the result applies from the next call, because
  the config is re-read on every call.
- State lives next to the catalog in `catalog.refresh.json`: start and end of the last run, `ok_at`, status, source
  errors, who started it (`auto` or `manual`). A manual `refresh_catalog` and `npm run refresh-catalog` write it too.
- The `partial` status (some sources failed) counts as a refresh: a permanently absent source (no Codex cache)
  does not trigger needless runs. If no source worked or the run crashed (`error`), the next attempt comes after
  `retry_after_error_hours` (6 hours).
- The start of a run is recorded before network requests, so several MCP processes sharing a state directory do not start
  a refresh simultaneously. An unfinished run is considered dead after 10 minutes. Within one process at most one run goes at a time.
- If no run has updated anything within `stale_after_days` (7 days), a warning with the latest errors appears in `warnings`.
- `router_status.catalog.refresh` shows the state and `next` (`fresh` / `due` / `running` / `backoff` / `disabled` and the next run time).
- With `catalog_refresh.enabled: false`, automatic remote work stops while local discovery continues.

### Weekly data PR (D6)
`npm run update-data` (`src/updatedata.ts`, leaderboard parsers in `src/benchdata.ts`) is the only place where the project changes
`config/*.yaml`, and only as a proposal: a GitHub Action opens a PR and a human merges it. Edits are made by the node positions
from the `yaml` parser (replacing a value or inserting a line), so the diff contains only changed numbers, while comments and alignment
stay. Before writing, the resulting config goes through `validateConfig`; if it fails, the script exits with an error and no PR is opened.
Source details: [DATA_SOURCES.md](DATA_SOURCES.md#automatic-updates-npm-run-update-data-d6).

### New and missing models (D4)
Code in `src/changes.ts`, computed on every config load, the result in `router_status.catalog.model_changes`.

- **Model lists.** `refresh_catalog` stores which models each source lists: T3 Code snapshots (`instances.<id>.models`),
  the Codex cache (`listings["codex-models-cache/<instance>"]`) and OpenRouter (`listings.openrouter`, only `anthropic/claude-*`,
  `openai/gpt-*`, `google/gemini-*`). For each model the date of first appearance (`first_seen`) is written.
- **Baseline.** Models that were in a source when it was first read are marked `baseline`: they are not news,
  otherwise the first refresh would flood you with warnings about old models (10 old Claude and 6 Codex models on this machine).
  They are still visible in `model_changes.new` with drafts, except old OpenRouter models.
- **New models** are those that are in a source but not in the config and do not match `catalog_sync.ignore_models`.
  Those that appeared after the baseline within `catalog_sync.new_model_days` (14 days) land in `warnings` as a single line.
  Each has a `draft` — an entry for `config/router.yaml` with the provider, the provider's most frequent pool, the name and effort levels
  from the snapshot, the price from LiteLLM / OpenRouter (which `refresh_catalog` now also requests for snapshot models absent
  from the config) and `enabled: false`; `prior` and `capabilities` are marked TODO. OpenRouter models that are already in a snapshot
  are not duplicated; their provider is determined by vendor (`anthropic` → `claudeAgent`, `openai` → `codex`, `google` → `antigravity`).
  Public listings alone remain hints. Local discoveries can enter selection through runtime registration.
- **Missing models** are config models absent from the list of the fresh snapshot of their instance or the Codex cache (taking `effort_slugs` into account).
  For enabled ones there is a warning; disabled ones are only listed. Price sources are not used for this:
  a model's absence from LiteLLM does not mean it cannot be run.
- **`available`.** `recommend_executor` warns about models from `orchestrator_capabilities` on config instances
  that neither the config nor the catalog knows. Local discovery retries as metadata changes.

## State
Routing history and quota state are stored in the SQLite database `~/.dispatch-t3/dispatch.db` (built-in `node:sqlite`, WAL mode), code in `src/store.ts`:

- `pools` — pool state (remainder, limit windows, source, reset, rate limit, local spend, last sync error);
- `decisions` — every recommendation: the task classification, candidates with ranks and `target` (at full precision), excluded models, warnings, `benchmarks_as_of`, shadow recommendations (`shadow`), the data version (`data_version`, D7);
- `approvals` — the user's answer to the card: `choice` (`first` / `alternative` / `custom` / `declined`), rank, model, instance, effort, `target`, and `allowed_actions` (schema v5: JSON list of side-effect action classes explicitly approved for this step, empty by default);
- `attempts` — execution attempts: `attempt_id` = `<decision_id>#<number>`, actual instance, model and effort, risk, role, outcome, `api_usd`.
  Snapshots of the pool remainder at planning and at `log_outcome` (`quota_before`, `quota_after`, from the latest `sync_quota` / `update_quota` report, without local spend);
  `quota_delta` is filled only if the quota was re-read between them and the window did not reset. It also includes any other subscription use in that time,
  so it is shown alongside the API equivalent, not instead of it. The orchestrator thread's spend is a row with number 0 and role `orchestrator` (`log_outcome(orchestrator_tokens)`).

**Automatic token capture** (`src/t3tokens.ts`). Agents rarely know a child's usage, so `log_outcome` reads it from T3 Code's local database
(`<t3_home>/userdata/statev2.sqlite`), opened read-only; only ids, timestamps, model selections and token counters are read, never prompts or messages.
The child run is matched by target (instance, model, options) among delegations started within 30 minutes of the attempt's approval. `actual_tokens` is uncached input plus output
over the child thread; the same database gives the parent thread's usage for the orchestrator row (a lower bound, because the running turn has no usage yet).
An explicit `actual_tokens` or `orchestrator_tokens` argument takes precedence. Capture is skipped when the work ran in the current thread or the attempt is already closed, and it never fails
`log_outcome`: the response reports `token_capture` (`captured`, `no_t3_database`, `no_matching_run`, `ambiguous_run`, `usage_unavailable`, `read_error`).

Data version (D7, schema v3): short hashes of `config/router.yaml` and `config/benchmarks.yaml` in parsed form (formatting
and comments do not count), of the catalog (model values, instances, source quotes and discovery answers. Service lists, first-seen dates
and `updated_at` do not count), their combined `id`, plus `benchmarks_as_of` and `catalog_updated_at`. The current version is
`router_status.data_version`. `get_stats` returns `data_versions` (versions in order, number of decisions, which parts changed) and
`recommendation_changes`: adjacent decisions of the same task class (type, size, risk, needs, profile) with a different first candidate
and a cause: `data_changed` (data changed between the decisions, with the list of parts), `same_data` (the data is the same — so
the quota remainder, availability, your own statistics or the router itself had an effect), `unknown` (decisions before schema v3).
Quota state, `available` and outcome statistics are not part of the version: they change constantly and are recorded in the decision itself.

Task cost (`get_stats`) is the sum by `decision_id`: all executor attempts, including escalations, plus the orchestrator.
Grouped by risk × size: number of tasks, accepted results, first-attempt successes, escalations, API equivalent and its share per accepted result, observed quota change by pool.

Lifecycle: `recommend_executor` writes the decision → `approve_executor` writes the approval and plans attempt 1 → `log_outcome` closes the attempt and charges the pool's spend in one transaction (`BEGIN IMMEDIATE`), a repeat returns the saved record → for an escalation `approve_executor` is called again and plans attempt 2, the original approval is unchanged.
Several MCP processes sharing a state directory write to one database safely. On first open the old `state.json` and `log.jsonl` are imported and renamed to `*.migrated`.

## PreToolUse guards
`UserPromptSubmit` only runs when the user sends a message, so an agent could still delegate to the wrong model or start a server / open a browser inside a single response without routing. Two read-only Claude Code `PreToolUse` hooks enforce the approval boundary directly against `dispatch.db` (Node ≥ 22.18):

- **Delegate guard** (`hooks/pre-delegate-guard.mjs`, `src/guard.ts`): intercepts `delegate_task`, checks `target` (`providerInstanceId`, `model`, `options`) against a fresh unfinished approved attempt (30 minutes by default), blocks unapproved delegation and silent escalation, and reminds about `[dispatch:delegated]`. Controlled by `DISPATCH_GUARD_MODE=enforce|warn|off` (default `enforce`).
- **Action guard** (`hooks/pre-tool-action-guard.mjs`, `src/action-guard.ts`): intercepts `Bash` commands and browser tools (`mcp__Claude_Browser__*`, `mcp__claude-in-chrome__*`, `preview_*`, `mcp__t3-code__preview_*`, including deferred `tool_call` invocations) and classifies them into five side-effect action classes: `start_process` (dev/start/serve/preview servers such as `npm run dev`, `npm start`, `node server`, `vite`, `next dev`, `uvicorn`, `docker compose up`, etc.), `browser_check`, `publish`, `push`, and `deploy`. Ordinary commands (tests, builds, inspection, quoted strings) exit immediately without opening SQLite. When a guarded class is detected, the hook checks `approvals.allowed_actions` of the latest fresh unfinished executor attempt in `dispatch.db` (populated via `approve_executor(allow_actions: [...])`, empty by default) and denies the tool call if any required class is missing. Permissions expire automatically when `log_outcome` closes the attempt or when a newer step is approved. Controlled by `DISPATCH_ACTION_GUARD_MODE=enforce|warn|off` (default `enforce`).
