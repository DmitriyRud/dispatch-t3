# Data sources (seed as of 2026-11-19)

Everything below is a starting value. Models, prices, limits and benchmarks change often:
check the official pages before relying on them and update `config/*.yaml`
(the `as_of` field in `benchmarks.yaml` → the router warns if the data is older than `data_stale_after_days`).

## Subscription assumptions

| Provider in T3 Code | Subscription | What is included (as of 2026-11-19) |
|---|---|---|
| Codex | ChatGPT **Plus** | GPT-6.2 Astra, GPT-6.2 Sol (since 2026-11-17), GPT-6 Luna; limit — a 5-hour window + a weekly one |
| Claude Code | Claude **Pro** | Opus 5.5, Sonnet 5.5, Haiku 5.5; Fable 5.2 — only via paid usage credits (disabled) |
| Antigravity | Google AI **Pro** (paid, not a trial) | Gemini 3.8 Flash, Gemini 4 Hydrogen, Gemini 4 Argon (separate weekly quota), Claude Sonnet/Opus 5.5; Gemini 4 Carbon — Ultra only (disabled) |

If you have different plans, change `enabled`, `pool` and `pools.*.window_budget_usd`.

## Quota remainder

| Pool | `usage_source` | Source |
|---|---|---|
| ChatGPT Plus | `[codex, t3_snapshot]` | `~/.codex/auth.json` → `GET https://chatgpt.com/backend-api/wham/usage` (headers `Authorization: Bearer`, `ChatGPT-Account-Id`); fallback — the latest `token_count.rate_limits` event in `~/.codex/sessions/YYYY/MM/DD/*.jsonl` |
| Claude Pro | `[claude_code, t3_snapshot]` | Keychain "Claude Code-credentials" (`claudeAiOauth.accessToken`), otherwise `~/.claude/.credentials.json` → `GET https://api.anthropic.com/api/oauth/usage` (header `anthropic-beta: oauth-2025-04-20`) |
| Google AI Pro, Gemini 4 Argon, Claude & GPT via Antigravity | `[antigravity_hub, t3_snapshot]` | the local Antigravity 2.0 hub (`agy --hub`): `~/.gemini/antigravity/daemon/hub_<port>.json` (`csrfToken`, `httpPort`) → `POST http://127.0.0.1:<httpPort>/exa.language_server_pb.LanguageServerService/GetUserStatus` with the header `X-Codeium-Csrf-Token`; pool models by `usage_models` (labels: `Gemini*` without Argon and Carbon, `Gemini 4 Argon*`, `Claude*` / `GPT*`). Fallback — the snapshot `~/.t3/caches/antigravity.json`, buckets by `usage_windows` |

`antigravity_hub` — per-model quotas from `userStatus.cascadeModelConfigData.clientModelConfigs[].quotaInfo` (`remainingFraction`, `resetTime`). Models in one bucket share the remainder and reset time, so the pool gets one window per (remainder, reset) pair. `quotaInfo: {}` (a model without a quota, Gemini 4 Carbon) is skipped; a `resetTime` without `remainingFraction` means the quota is exhausted (protobuf does not write 0.0 in JSON); a `resetTime` in the past means the window has already reset. It works only while Antigravity 2.0 or `agy` is running: without the hub the source is "unavailable" and the T3 Code snapshot is used. Only labels and quotas are read; the email, name and photo in the response are neither used nor stored. It is needed because T3 Code gets no Antigravity limits with agy 1.5.12 (agy keeps its token in the Keychain, while T3 Code expects a file). Buckets as of 2026-11-19 (Google AI Pro): 5 hours — Gemini 4 Neon, Hydrogen, 3.8 Flash and Orchestrator (Neon); 5 hours — Claude Opus / Sonnet 5.5 and GPT-OSS 120B; a week — Gemini 4 Argon and Orchestrator (Argon).

`t3_snapshot` — the `usageLimits` windows from a T3 Code instance snapshot (`usedPercent`, `resetsAt`, `windowDurationMins`, time — `usageLimits.checkedAt`).
T3 Code polls providers itself (`claudeUsageLimits.ts`, `codexUsageLimits.ts`, `antigravityUsageLimits.ts`), so the data is as fresh
as T3 Code's latest re-read. For Claude and Codex the main source is a direct API request (always "now"),
and the snapshot is the fallback. From the source list the first reading not older than `quota_sync.max_age_minutes` is taken, otherwise the freshest
(for example, a snapshot fresher than the `~/.codex/sessions` logs). Windows limited to particular models (`modelIds`, `providerIds`) are by default
ignored. Antigravity counts Gemini, Argon, Carbon and partner models (Claude, GPT) as separate buckets (window id = bucket id),
so for its pools windows are selected with `usage_windows` patterns, and Claude and GPT via Antigravity are moved to a separate pool `google-ai-pro-partner`.
An instance disabled in T3 Code has the status `unavailable`, with no warning in the recommendation.

The 2026-11-19 discrepancy (Claude's weekly window 97 % by API in the daytime and 3 % in the snapshot in the evening) was explained by the week being reset by a promotion,
not by a source error: in the evening the API and the snapshot matched.

Fields used: for Claude `five_hour` and `seven_day` (`utilization` in %, `resets_at`). Per-model limits (`seven_day_opus` and the like) are ignored, because they do not apply to the whole pool. For Codex — `rate_limit.primary_window` and `secondary_window` (`used_percent`, `limit_window_seconds`, `reset_at` in Unix seconds), and `limit_reached`. Formats were checked against the real endpoints' responses on 2026-11-19. The endpoints are internal and may change.

## Models and parameters

| Model | ID | Effort / thinking | API price, $/1M (in/out) | Source |
|---|---|---|---|---|
| GPT-6.2 Astra | `gpt-6.2-astra` | low…max (`none` is rejected) | 8 / 40 | openai.com/index/introducing-gpt-6-2-astra-sol, developers.openai.com/api/docs/guides/reasoning |
| GPT-6.2 Sol | `gpt-6.2-sol` | low, medium, high, xhigh, max | 2 / 10 | same |
| GPT-6 Luna | `gpt-6-luna` | low…max | 0.10 / 0.50 | learn.chatgpt.com/docs/models; OpenAI API pricing |
| Claude Opus 5.5 | `claude-opus-5-5` | low, medium, high, xhigh, max | 4 / 20 | Anthropic docs (models overview), Claude Code model config |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | low…max | 2 / 10 | same |
| Claude Haiku 5.5 | `claude-haiku-5-5` | low…max | 0.10 / 0.50 (≤100K prompt) | same |
| Gemini 4 Argon | `gemini-4-argon` | low, medium, high | 4 / 20 (2 / 10 until 2026-11-30) | ai.google.dev/gemini-api/docs/latest-model |
| Gemini 4 Hydrogen | `gemini-4-hydrogen` | low…xhigh ("Extra" in the UI) | 1.5 / 7.5 | antigravity.google/docs/models, Gemini API pricing |
| Gemini 3.8 Flash | `gemini-3.8-flash` | low, medium, high | 0.75 / 3.75 (1.5 / 7.5 from 2027) | Gemini API pricing |

API prices are used only as a **proxy for how fast the subscription limit is spent** (`est_api_usd`).

Prices and effort lists in the YAML are starting values. `refresh_catalog` (or `npm run refresh-catalog`) updates them in the catalog overlay
`~/.dispatch-t3/catalog.json` from LiteLLM, OpenRouter, T3 Code provider snapshots (`~/.t3/caches/<instanceId>.json`: models,
names, effort levels of every instance) and `~/.codex/models_cache.json` (a fallback for Codex), with the source and date of each value
(see [ARCHITECTURE.md](ARCHITECTURE.md#8-catalog-overlay)). A price that changed by more than 10 % is not applied on its own;
pinned fields (`pinned`) are not touched by the catalog. Models from these sources that are not in the config, and config models
that disappeared from the lists, are visible in `router_status.catalog.model_changes` with a YAML draft (see [ARCHITECTURE.md](ARCHITECTURE.md#new-and-missing-models-d4)). Argon's promotional price is described in `promo` and does not become permanent.

## Effort option keys in T3 Code

| Provider | `effort_option_id` | Basis |
|---|---|---|
| Codex | `reasoningEffort` | pingdotgg/t3code#32850, #31344 |
| Claude | `effort` | pingdotgg/t3code#32850 |
| Antigravity | `thought_level` (`Extra` = `xhigh`) | T3 Code snapshot `~/.t3/caches/antigravity.json`, agy 1.5.12, checked 2026-11-19 |

Keys and values are checked against T3 Code snapshots on every config load (after `refresh_catalog`): a discrepancy
is shown in `warnings`. Claude `ultrathink` is a keyword in the prompt (`promptInjectedValues`), not an effort level;
the router does not offer it. For Antigravity's Gemini 3.8 Flash, effort is set by the model slug (`gemini-3.8-flash-high`); this is
handled automatically once the Antigravity snapshot appears.

The `options` format in `delegate_task` is an array `[{id, value}]` (as in `modelSelection`). If your
T3 Code version expects an object — `options_format: object`.

## Benchmarks (benchmarks.yaml)

| Benchmark | Type | Reference | Link |
|---|---|---|---|
| SWE-bench Pro | aggregate of vendor reports | 89.9 (Opus 5.5) | llm-stats.com/benchmarks/swe-bench-pro |
| Terminal-Bench 4.1 | independent leaderboard | 65.76 (Opus 5.5, Fable 5.2; the best model in the config) | tbench.ai/leaderboard |
| DeepSWE v1.1 | mostly vendor | 77.9 (Argon) | ai.google.dev (Gemini 4 Argon) |
| Code Arena WebDev | independent (Elo, votes) | 1824 | arena.ai/leaderboard/code/webdev |
| Terminal-Bench-Science 0.1 | vendor | 77.1 (GPT-6.2 Astra) | openai.com (GPT-6.2 announcement) |

### Automatic updates (`npm run update-data`, D6)

A benchmark with a `sync` block in `config/benchmarks.yaml` is updated by the weekly PR:

| Benchmark | `sync` | From | `kind` |
|---|---|---|---|
| SWE-bench Pro | `{ source: llm-stats, page: swe-bench-pro }` | JSON in the llm-stats.com page (`model_id` = family) | `vendor` for self-reported, `independent` for verified |
| Terminal-Bench | `{ source: tbench, board: Terminal-Bench 4.1, reference: configured }` | JSON in the tbench.ai page (the current leaderboard version) | `independent` |
| Code Arena WebDev | `{ source: arena, category: webdev }` | the `lmarena-ai/leaderboard-dataset` dataset through the Hugging Face datasets-server (the arena.ai site is behind Cloudflare), rows with `category: overall` | `independent` |

- For each family from `config/router.yaml` the best result among its effort variants and harnesses is taken; the effort and harness are written to `note`, and the date is the result's date. A leaderboard name is matched to a family by normalised name (`Opus 5.5` from Anthropic → `claude-opus-5-5`).
- `reference` is the leaderboard leader by default, including models that are not in the config (see `sync.reference` below). The `as_of` of the benchmark and the file changes only if something changed.
- tbench.ai shows only the current Terminal-Bench version. When it changes (currently 4.1), the numbers are not updated, and the PR gets a proposal to add a benchmark of the new version with the new leaderboard's values.
- `sync.reference`: `leader` (default) — the reference is the board's first row, `configured` — the best model in the config (for boards led by something that cannot be selected).
- DeepSWE and Terminal-Bench-Science have no sync (the numbers come from vendor announcements).

### Known caveats
- Vendor numbers are systematically higher than independent ones (for example, Sonnet 5.5 on Terminal-Bench 4.0 — 70.6% from the vendor and 61.8% on the official board). Hence `policy.source_weight.vendor = 0.6`.
- For GPT-6.2 Astra/Sol on SWE-bench Pro no numeric values were found at build time (only ranking positions) — the `prior` is used.
- **Terminal-Bench 4.0 → 4.1 (2026-11-19).** tbench.ai shows only the current version, so the benchmark was replaced with `terminal_bench_4_1`
  with the same weights in `task_benchmarks`. All scores come from the official 4.1 board (`independent`, the model's best run, harness and effort in `note`);
  the earlier vendor figure for Argon (57.4) and the derived estimate for Hydrogen (55.1) are no longer needed. New scores exist for Haiku 5.5 (40),
  GPT-6.2 Astra/Sol, GPT-6 Luna (15.2) and Gemini 3.8 Flash (18.2, harness mini-SWE-agent rather than Antigravity CLI — probably understated).
  `reference` is the best model in the config (65.76), not the board leader Copilot Fusion (71.2): that is GitHub's multi-model system, to which
  a task cannot be directed, and a reference based on it would understate the `fit` of all models by ~8 % and raise effort.
- Effort curves (`default_effort_curve`) are an expert estimate, not a measurement. Calibrate through `log_outcome`.

## Runtime discovery and recovery

The optional runnable inventory supplied by the orchestrator takes precedence for the current task. Fresh T3 snapshots supply selection descriptors and explicit capability flags. The Codex cache supplies fallback effort levels and local availability for configured Codex instances without a ready snapshot. Without `available`, local matches are marked `inferred` with source `t3-snapshot` or `codex-models-cache`. An explicit empty list still permits no candidates. A public listing cannot establish that a model can run. Unknown drivers need an observed option ID with supported values or verified effort slugs. Boolean thinking options, prompt keywords and unmapped values cannot supply an effort. Without metadata, the provider remains visible. T3 can close this gap by supplying child eligibility, driver, model options and capability flags for each instance.

For additional families, price acquisition accepts explicit mappings, existing vendor mappings or a unique exact slug match, ignoring case. Ambiguous names stay unpriced. Prices are USD per million tokens. New targets need positive input and output prices. A configured family can supply a seed estimate for the identical model ID. Published prices remain proxies for subscription use. Provisional prior defaults to 0.80 and the existing imputation penalty still applies.

For runtime-only models, Dispatch retains positive input/output pairs per source across unchanged responses and transient failures. When either side differs by more than `catalog_sync.max_price_change`, the card offers both rates and exclusion. Selecting a source applies its entire pair. The agent saves the choice via `answer_discovery` in the runtime catalog under `DISPATCH_STATE_DIR`. Missing metadata offers automatic waiting or exclusion. Neither response fabricates a driver, effort or price.

Background enrichment automatically checks new families once per compatible board, including durable negative matches. The three configured sync adapters above retrieve public datasets and match locally. No model inventory or account data is sent. Arena uses up to three pages. The cache distinguishes no match from acquisition failure. An incompatible title, scale or numeric range produces a review notice. Additional Tbench titles in the same payload are reported for review. Sources without version or methodology metadata cannot reveal silent changes. Maintainers must verify those changes and configure normalization and task weights for new definitions.

Use `router_status.catalog.inventory` for local diagnostics, `catalog.refresh` for price attempts and `catalog.benchmark_sources` for per-family results. By default a failed source retries after six hours or later if rate limited. To force a benchmark refresh use `refresh_catalog` with `{"benchmarks":true}`. Stop the server before moving aside a damaged catalog, benchmark overlay or refresh JSON. Leave the quota and learning database intact. Automatic remote enrichment can be disabled independently through `catalog_refresh.enabled`.

### Reviewed seed promotion (maintainers only)

Start with a disabled draft in `catalog.model_changes.drafts`. Review the public ID, family, capabilities, prices, prior and effort levels. For an existing seed provider and pool, copy only the `models` section into a separate public YAML fragment. Replace instance-specific keys with public keys. The maintainer option `--promote-models public.yaml` on `npm run update-data` validates disabled models and rejects duplicates, missing prices and provider or pool sections. Use `--dry-run` to preview changes. The workflow never imports a runtime catalog. New seed providers and pools require separate manual review.
