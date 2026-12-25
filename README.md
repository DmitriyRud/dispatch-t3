# Dispatch for T3 Code

<img src="docs/assets/logo.svg" alt="Dispatch logo" width="96">

**English | [Русский](README.ru.md)**

A [Methodgrain](https://methodgrain.dev/) project · [Project website](https://methodgrain.dev/projects/dispatch-for-t3-code/)

*Formerly `t3-executor-router`. An unofficial project, not affiliated with the T3 Code team.*

> **Dispatch for T3 Code** (`dispatch-t3`) is an MCP server for [T3 Code](https://github.com/pingdotgg/t3code) that recommends **which provider, model and minimal reasoning effort** should handle a task, based on benchmarks, cost and remaining subscription quota, and asks the user to approve the choice.

At the start of every new task the agent describes it (type, size, risk, needs), calls `recommend_executor` and shows a card. You reply "ok", pick an alternative, or name your own option. Once approved, the task goes out through `delegate_task` with an explicit `providerInstanceId`, `model` and effort.

![Example Dispatch approval card](docs/assets/dispatch-card-devops-en.png)

Example card from a devops task (`risk: high`)

> **Status: 0.4.0, advisor with engineering hardening** (lint, format check, CI, offline benchmark, ADRs). The router only advises. Whether the agent calls the tool depends on its instructions and the model. Enforced routing inside T3 Code is covered in the [ROADMAP](docs/ROADMAP.md).

## What it takes into account

| Factor | Source |
|---|---|
| Model strengths for the task type | `config/benchmarks.yaml` (SWE-bench Pro, Terminal-Bench 4.1, DeepSWE, WebDev Arena, etc.) with per-task-type weights |
| Data reliability | independent leaderboards weigh more than vendor-reported numbers; no data → the model's prior with a penalty |
| Minimal sufficient effort | effort curve: the lowest effort at which the model clears the quality threshold is chosen |
| Task risk and size | thresholds: `low 0.70 / normal 0.80 / high 0.90`, shifted by size and type |
| Cost | API price as a proxy for how fast the subscription is spent |
| Remaining quota | subscription pools: remaining share, a reserve for critical tasks (checked against the remainder *after* the task, with a margin for estimation error), rate limits until reset. Claude Pro and ChatGPT Plus are read automatically from the local Claude Code and Codex CLI logins |
| Your history | `log_outcome` → hierarchical Bayesian update of `p_success` (a beta-binomial model per cell and per `model × task type`) and a residual shift of `fit`. Shadow mode by default (`learning.mode: shadow`); readiness for `active` is checked with `npm run eval-learning` and `get_stats.learning_eval` |

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Models out of the box (as of 2026-12-25)

| T3 provider | Subscription | Models |
|---|---|---|
| Codex | ChatGPT Plus | GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Luna |
| Claude Code | Claude Pro | Claude Opus 5.6, Sonnet 5.6, Haiku 5.5 |
| Antigravity | Google AI Pro (paid) | Gemini 4 Neon, Gemini 4 Hydrogen, Claude Sonnet/Opus 5.5 (a fallback route that spends the Google partner-model quota) |

Disabled but described: GPT-6.1 Sol (replaced by 6.2 Sol), Claude Opus 5.5 and Sonnet 5.5 (replaced by 5.6), Claude Fable 5.2 (credits only on Pro), Gemini 4 Argon and Gemini 3.8 Flash (retired), Gemini Helium, Gemini 4 Carbon (needs Ultra). Sources and caveats: [docs/DATA_SOURCES.md](docs/DATA_SOURCES.md).

## Installation

Requires Node.js **≥ 22.18**: TypeScript runs directly, no build step.

```bash
git clone https://github.com/DmitriyRud/dispatch-t3.git
cd dispatch-t3
npm install
npm run check   # lint + typecheck + config validation + tests
npm run demo    # recommendations for a few typical tasks
```

### Release archives

Each published release on [GitHub Releases](https://github.com/DmitriyRud/dispatch-t3/releases) carries `dispatch-t3-<version>.tar.gz` and `.zip`, a CycloneDX SBOM (`dispatch-t3-<version>.cdx.json`), `release-manifest.json`, `SHA256SUMS` and a build provenance attestation. Download the archive together with `SHA256SUMS` and check it before unpacking:

```bash
sha256sum --check SHA256SUMS --ignore-missing          # macOS: shasum -a 256 --check SHA256SUMS --ignore-missing
gh attestation verify dispatch-t3-<version>.tar.gz -R DmitriyRud/dispatch-t3
```

Archives are unsigned script bundles (no Apple notarization or Authenticode): the checksums and the attestation confirm integrity and origin. Details: [SECURITY.md](SECURITY.md#release-verification--distribution-boundaries).

Distribution channels: npm and Homebrew are deferred and will not be published until the project has a command-line entry point and a public install path. WinGet is not submitted yet. Install from the GitHub release archives or from source.

## Connecting to T3 Code

T3 Code runs agents through their native harnesses, so the MCP server is registered **in every provider** whose threads you will orchestrate from. Replace `/ABSOLUTE/PATH/TO` with the path to the repository everywhere.

**Antigravity inside T3 Code** uses its own profile (`GEMINI_HOME` = `~/.t3/userdata/providers/antigravity/<hash>`), not `~/.gemini`. So MCP servers from `~/.gemini/config/mcp_config.json` are not visible in T3 Code's Antigravity threads: the registration above is only needed for `agy` outside T3 Code. Orchestrating from Antigravity threads is not recommended anyway (see below). For Antigravity limits, the router checks the local `agy --hub` first (`antigravity_hub`) and falls back to the T3 Code snapshot (`t3_snapshot`, supported in T3 Code v0.1.11+; older agy 1.5.12 setups without a token file fall back to `update_quota`, see [Where quota data comes from](#where-quota-data-comes-from)).

**Node in `command`.** T3 Code starts agents with its own environment, and `node` on its `PATH` may be older than 22.18 (for example, nvm defaulting to Node 20): the server then fails to start and the `dispatch` tools simply do not appear. Put an absolute path to Node ≥ 22.18 in `command` (`nvm which 22.18`, or `which node` in the right environment). For Claude Code it is easier to register the server for all projects: `claude mcp add -s user dispatch -- /path/to/node22/bin/node /ABSOLUTE/PATH/TO/dispatch-t3/src/index.ts`.

| Provider | File | Template |
|---|---|---|
| Claude Code | `.mcp.json` in the project root | [templates/claude/.mcp.json](templates/claude/.mcp.json) |
| Codex | `~/.codex/config.toml` or the project's `.codex/config.toml` | [templates/codex/config.toml](templates/codex/config.toml) |
| Antigravity | `agy mcp add dispatch /path/to/node22/bin/node /ABSOLUTE/PATH/TO/dispatch-t3/src/index.ts` (writes `~/.gemini/config/mcp_config.json`, agy 1.5) | [templates/antigravity/mcp_config.json](templates/antigravity/mcp_config.json) |

Then:

1. **Agent instructions.** Paste [templates/AGENTS.md](templates/AGENTS.md) into the project's `AGENTS.md` and/or `CLAUDE.md`. For Claude you can instead copy the [skills/dispatch](skills/dispatch/SKILL.md) skill into `.claude/skills/`.
2. **Optional: Claude Code hooks.** [templates/claude/settings.json](templates/claude/settings.json) → `.claude/settings.json` (or globally in `~/.claude/settings.json`):
   - `UserPromptSubmit` (`hooks/user-prompt-submit.mjs`) reminds the agent about routing and appends an anonymised counter (no prompt text, with hashed session and directory; disable with `DISPATCH_HOOK_LOG=0`) to `prompt-events.jsonl` for the coverage metric in `get_stats`. It skips standalone replies in both English and Russian ("ok"/"ок", "yes"/"да", …).
   - `PreToolUse` (`hooks/pre-delegate-guard.mjs`, matcher `mcp__t3-code__delegate_task`, requires Node ≥ 22.18) enforces that `target` (`providerInstanceId`, `model`, `options`) matches a fresh approved attempt in `dispatch.db`, blocking inconsistent delegation and hidden escalation. Modes via `DISPATCH_GUARD_MODE`: `enforce` (default) | `warn` | `off`. T3 Code runs project and user Claude hooks.
   - `PreToolUse` (`hooks/pre-tool-action-guard.mjs`, matcher `Bash|mcp__Claude_Browser__.*|mcp__claude-in-chrome__.*|preview_.*|mcp__t3-code__preview_.*|mcp__t3-code__tool_call`, requires Node ≥ 22.18) blocks unplanned side-effect actions inside a step (`start_process` server commands such as `npm run dev/start`, `node server`, `vite`, `next dev`, `browser_check` browser/preview tools, `publish`, and `deploy`; `git push` is exempt) unless the latest active approval in `dispatch.db` explicitly allowed them via `approve_executor(allow_actions: [...])` (empty by default). Modes via `DISPATCH_ACTION_GUARD_MODE`: `enforce` (default) | `warn` | `off`.

   Run `node scripts/install-hooks.mjs` to print the Claude hook settings and the Codex and Antigravity MCP snippets with absolute paths. It prefers the nvm installation of Node 22.18.0 and otherwise uses the running Node if it is 22.18 or newer. Add `--write` to merge the hooks into `~/.claude/settings.json`. Copy the printed MCP snippets to the providers you use.

   The prompt reminder lets you start local services or dev servers for manual verification in the current thread without an executor card. To allow a specific server command through the action guard, set `DISPATCH_ACTION_GUARD_ALLOW` in the hook environment, for example `[{"cwd":"/work/app","commands":["npm run dev"]}]`. The command applies in that directory and its subdirectories. The whole command must match after spaces and tabs are collapsed. Other commands follow the usual guard rules.

3. **Model discovery.** Dispatch matches identifiers and effort settings automatically. If a new model lacks data, the card can include an optional question.
4. **Quota.** The router reads the Claude Pro and ChatGPT Plus remainder itself: you only need to be signed in to Claude Code and Codex CLI with the subscription on this machine (see [Where quota data comes from](#where-quota-data-comes-from)). It reads the Antigravity remainder from the local Antigravity 2.0 hub while Antigravity or `agy` is running, and otherwise from the T3 Code snapshot. Otherwise you can report it yourself, e.g. "Google AI Pro 60% left, resets in 2 hours", and the agent will call `update_quota`. Without it the quota counts as unknown, and the card warns about that.

**Orchestrate from a cheap thread.** Keep the thread that classifies the task and delegates on a fast model with low effort (for example Sonnet 5.6 low or GPT-6.2 Sol low). Otherwise the savings go to routing itself. **Do not orchestrate from Antigravity**: in some T3 Code versions `delegate_task` is unavailable in Antigravity threads (t3code#37911).

## MCP tools

| Tool | Purpose |
|---|---|
| `recommend_executor` | Top-3 executors, a ready `target` for `delegate_task`, and `card_markdown` to show. Optional `user_named` (explicit model and effort named by the user) atomically records approval and attempt 1 so `delegate_task` can run without calling `approve_executor`. `current` (the thread's instance, model, effort) is verified against `thread_state`, which the agent reads with `t3_thread_read`: on a mismatch the card warns and `same_as_current` is disabled; without `thread_state` the card warns that `current` is not verified and `same_as_current` is also disabled until the user confirms the thread (`approve_executor` with `confirm_current=true`). Manually passed `orchestrator_tokens` in `log_outcome` are recorded only for a verified `current` |
| `answer_discovery` | Save an explicit answer to a discovery question using `id` and `choice` |
| `approve_executor` | Records the user's answer to the card (an alternative's number, own model + effort, or a refusal), optionally records `allow_actions` (`start_process`, `browser_check`, `publish`, `push`, `deploy`, empty by default) for the action guard, and returns the `target` to launch; calling it again after a failed attempt plans an escalation |
| `log_outcome` | Outcome of an attempt (`success / corrected / escalated / failure / blocked`); updates statistics and local quota spend, records the observed quota change (`blocked` counts toward cost but does not lower the model's quality estimate). When `actual_tokens` or `orchestrator_tokens` are not passed explicitly for a delegated attempt, reads them automatically (read-only, no message text) from the local T3 Code database (`statev2.sqlite`). Repeating the call for the same attempt charges nothing |
| `update_quota` | Pool remainder in % and time until reset (manual; needed when the quota source is unavailable, e.g. Antigravity is not running) |
| `sync_quota` | Re-read Claude Pro and ChatGPT Plus limits from the local logins right now |
| `mark_rate_limited` | Exclude a pool until reset after a rate-limit error |
| `router_status` | Pools, models, data freshness, file paths, catalog overlay and its sources, local discovery inventory and benchmark-source status |
| `refresh_catalog` | Refresh local inventory and public prices without changing YAML. Optional `benchmarks: true` refreshes cached benchmark measurements for all families. The CLI `npm run refresh-catalog` uses the default mode. |
| `get_stats` | Decisions, approvals by kind of choice, attempts, escalations, a coverage estimate from the Claude hook counter (`coverage`), task cost (all attempts and the orchestrator, by risk × size; observed quota change separately), comparison with shadow recommendations, Bayesian `p_success` estimates per model × task type (`bayesian_p_success`), walk-forward eval and the `learning.mode` readiness verdict (`learning_eval`), success statistics, data versions, and recommendation changes with the cause (new data or not). With `decision_id`, the full breakdown of one task |

## Configuration

Everything lives in `config/router.yaml` and `config/benchmarks.yaml`. Changes are picked up without a restart.

- `language`: `en | ru | auto`, the language of the approval card (default `en`). `recommend_executor` also accepts an optional `language` parameter (`en | ru | auto`): an explicit `en` or `ru` overrides the config, while `auto` or an omitted parameter uses `config/router.yaml` (falling back to `en` when the config is `auto`). Agents pass `language` based on the user's latest message (`ru` for Russian, `en` otherwise).
- `profile`: `economy | balanced | quality`. Sets the balance between quality headroom, cost and quota pressure.
- `thresholds`, `size_threshold_shift`, `task_threshold_shift`: how good an executor must be.
- `task_benchmarks`: which benchmarks matter for which task type.
- `pools.*.window_budget_usd`: a rough estimate of how many "API dollars" fit into one subscription window. **Calibrate it over a week**: compare the remainder in `router_status` before and after a few tasks.
- `models.*`: `enabled`, `prior`, `efforts`, `effort_curve`, `price`, `capabilities`.
- `catalog_sync`: local discovery switches (`auto_instances`, `t3_snapshots`, `ignore_models`), `provisional_prior` for uncurated families, source timeouts and staleness limits; `catalog_refresh.enabled` separately controls automatic remote catalog enrichment.
- `policy.quota_margin`: a margin added to the pool reserve for quota-estimate inaccuracy (`auto`, `manual`, `per_hour`, `max`).
- `learning.mode`: `shadow | active` — whether your statistics affect the choice; `learning.expected_cost`: `off | shadow | active` — whether to rank by expected cost including possible escalation; `learning.bayesian` — parameters of the calibrated prior, pooling by `model × task type`, the scale of the residual `fit` shift and the recency half-life (`decay_half_life_days`); `learning.activation` — readiness thresholds for switching `learning.mode` to `active` (checked with `npm run eval-learning`; cleaning up old technical `failure` → `blocked`: `npm run cleanup-failures -- --apply`).
- `quota_forecast`: a forecast of window exhaustion at the current burn rate (`lookback_hours`, `burn_pressure_multiplier`), gradual release of the reserve before the window resets (`reserve_release_hours`) and automatic calibration of `window_budget_usd` from real `quota_delta` values (`auto_budget`, `min_budget_samples`).
- `quota_sync`: automatic quota reading (`enabled`, `max_age_minutes`, `timeout_ms`, `quota_source_divergence_pp` — warns when direct API and T3 Code snapshot readings diverge by more than 10 pp); `pools.*.usage_source`: `claude_code | codex | t3_snapshot | antigravity_hub | none` or a list (the first fresh reading wins); for `t3_snapshot`, `usage_instance` and the `usage_windows` window patterns; for `antigravity_hub`, the `usage_models` model-label patterns (the hub directory can be changed in `quota_sync.antigravity_daemon_dir`).
- `options_format`: `array` (`[{id, value}]`) or `object` (`{id: value}`), depending on what `delegate_task` accepts in your T3 Code version.
- `providers.codex.effort_values`: includes `persistent`. Pick it only for tasks that need a long-lived session, not for ordinary tasks.

Environment variables: `DISPATCH_CONFIG`, `DISPATCH_BENCHMARKS`, `DISPATCH_CATALOG` (the catalog overlay, `catalog.json` in the state directory by default, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#8-catalog-overlay)), `DISPATCH_STATE_DIR` (`~/.dispatch-t3` by default, where the `dispatch.db` database lives; old `state.json` and `log.jsonl` are migrated into it on first run and renamed to `*.migrated`). The old `ROUTER_*` names are still accepted. If `~/.dispatch-t3` does not exist yet but `~/.t3-executor-router` does, the old directory is used, so accumulated data is not lost.

## Where quota data comes from

| Agent | Credentials (read-only) | Quota |
|---|---|---|
| Claude Code | Keychain "Claude Code-credentials" via `/usr/bin/security`, fallback `~/.claude/.credentials.json` (or `$CLAUDE_CONFIG_DIR/.credentials.json`) | `GET https://api.anthropic.com/api/oauth/usage` |
| Codex CLI | `~/.codex/auth.json` (`tokens.access_token`, `tokens.account_id`; `$CODEX_HOME` is honoured) | `GET https://chatgpt.com/backend-api/wham/usage`; if the request fails, the latest data from the `~/.codex/sessions` logs |
| Antigravity 2.0 | `~/.gemini/antigravity/daemon/hub_<port>.json` (the CSRF token of the local `agy --hub`) | `POST http://127.0.0.1:<port>/…/GetUserStatus`: the remainder per model; only while Antigravity or `agy` is running |
| T3 Code | reads nothing except the snapshots `~/.t3/caches/<instanceId>.json` (`$T3CODE_HOME` is honoured) | `usageLimits` windows that T3 Code itself got from the provider: Antigravity, extra accounts, and a fallback for Claude and Codex |

- Values are refreshed before `recommend_executor` and `router_status` if they are older than `quota_sync.max_age_minutes` (5 minutes). After an error a source is not polled again before that time either. `sync_quota` refreshes immediately.
- Subscriptions have two windows: 5 hours and a week. A pool's remainder is computed from the fullest window that has not reset yet. When a window resets, its usage counts as zero. If the limit is exhausted, the pool is excluded until the window resets.
- Tokens are not refreshed or stored, and are sent only to their own provider. Only percentages and reset times reach the state database. If the Claude Code token has expired, open Claude Code: it refreshes the token itself.
- On the first Keychain read, macOS may ask for permission for `security`.
- These are internal endpoints behind `/usage` in Claude Code and `/status` in Codex. They may change without notice. The router then shows a sync error in `warnings` and `router_status`, and you can report the quota manually via `update_quota`. To turn automatic reading off: `quota_sync.enabled: false` or `usage_source: none` on a pool.
- A direct request reads the account signed in to the CLI on this machine. Additional T3 Code accounts get their own pools, read from their snapshots.

## Limitations

- **Benchmarks are only a prior.** Some numbers are vendor-reported, and some models lack the needed benchmarks. Effort curves are an expert estimate. Accuracy comes from `log_outcome`.
- **The agent classifies the task.** Classification mistakes lead to selection mistakes.
- **The quota remainder** is read automatically (see above) and refined between refreshes from local spend. Antigravity comes from the local hub while Antigravity 2.0 or `agy` is running; otherwise from the T3 Code snapshot (with agy 1.5.12 T3 Code gets no limits) or via `update_quota`.
- **Without `delegate_task`** (Orchestrator V2 off, or a thread in Antigravity) you apply the recommendation yourself: switch the thread's model and effort manually.
- Models and plans change fast. Prices, models and effort levels update in the catalog on their own; benchmarks and prices in `config/*.yaml` are proposed weekly as a PR (see "Updating data"). The router warns when any score that influenced the choice is older than `data_stale_after_days`, and names it.

## Automatic discovery

At server initialization and before recommendations, Dispatch synchronously reconciles its local inventory from runnable models passed in `recommend_executor.available`, T3 Code provider snapshots and settings, and the Codex model cache. It records a fingerprint of source-file metadata and runnable models; an unchanged, unexpired inventory skips the local scan. Discovery does not probe models by sending inference requests. A background catalog refresh starts at initialization and is also considered during recommendations; remote prices are normally refreshed daily, with incremental enrichment when new inventory or benchmark work is due. Installation itself does not run the server or discover models.

`recommend_executor.available` is optional. The agent can pass the list from `orchestrator_capabilities` with `driverKind`, `canRunChildTask`, `effortOptionId`, `efforts` and `capabilities`. Entries with `canRunChildTask: false` are ignored. An empty array rules out all models. Without the list, Dispatch infers availability from fresh T3 snapshots and the Codex cache. These candidates have `availability: inferred` and `evidence.availability_source` set to `t3-snapshot` or `codex-models-cache`. Candidates without local evidence remain unverified.

A model enters routing automatically once its driver, effort levels, option or effort-specific slugs and valid public price are known. Additional accounts receive isolated quota pools unless their continuation group matches the main account. No YAML edits are needed. Only maintainers use `--promote-models`.

When public prices for a new model differ beyond `catalog_sync.max_price_change` (10% by default), the card offers a choice of source or exclusion. For missing data you can wait for automatic updates or exclude the model. You can defer the question and choose an executor for the current task. The agent records explicit answers through `answer_discovery`. Pending questions appear in `router_status.catalog.questions` and answers persist in `DISPATCH_STATE_DIR/catalog.json`. Changed conflicting prices prompt a fresh source choice.

- Inspect `router_status.catalog.discovery` for discovered models, source, missing execution or price metadata, and review YAML; `router_status.catalog.model_changes.drafts` lists disabled proposals. `catalog_sync.auto_instances: false` disables automatic registration, `catalog_sync.t3_snapshots: false` disables snapshot and settings discovery, and `catalog_sync.ignore_models` excludes matching model names. `catalog_sync.provisional_prior` (default `0.80`) supplies the prior for a newly discovered family without a curated seed.
- Dispatch looks up each new family once per supported benchmark in the background. It checks cached leaderboard rows first and saves both matches and misses. Failed downloads retry after backoff. Cards show measured and derived scores, priors and evidence sources. The optional `refresh_catalog({ benchmarks: true })` forces a refresh for all families.
- `catalog_refresh.enabled: false` disables automatic remote enrichment while retaining local discovery. Quota synchronization is controlled separately by `quota_sync.enabled`. Offline recommendations use packaged seeds and cached catalog and benchmark data. Inspect `router_status.catalog.refresh` and `router_status.catalog.benchmark_sources` for source errors, retry timing and benchmark version review notices. After correcting a source or version issue, retry with `refresh_catalog` or allow automatic retry after backoff. To recover a damaged catalog or benchmark cache, stop Dispatch, move the affected JSON cache file aside, and restart; keep `dispatch.db`, which stores routing history and quota state.

## Updating data

- **The catalog** (prices, models, effort) refreshes in the background once a day and does not touch the YAML. See `refresh_catalog`.
- **`npm run update-data`** proposes changes to `config/router.yaml` itself (price seeds from LiteLLM / OpenRouter) and `config/benchmarks.yaml` (scores from leaderboards: SWE-bench Pro from llm-stats.com, Terminal-Bench from tbench.ai, Code Arena WebDev from the Arena dataset on Hugging Face), and prints a report: every changed number with its source and `kind`. `--dry-run` prints the report only, `--report file` saves it. Edits are surgical: only changed numbers land in the diff, and comments are preserved.
- **The GitHub Action** `.github/workflows/update-data.yml` runs it on Mondays (and manually) and opens or refreshes a PR from the `data/weekly-update` branch with the report in the description. A human merges the PR. You need to enable Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests" once.
- One source failing does not break the PR: it is listed under "Sources that failed". A leaderboard version change (Terminal-Bench 4.0 → 4.1) is not mixed with old numbers but goes under "Needs a decision" with the new values. An independent score is not replaced by a vendor number, and pinned prices (`pinned`) are only mentioned. `prior`, effort curves and `task_benchmarks` weights stay manual.

## Development

```bash
npm run check          # lint + typecheck + validate + tests
npm run lint
npm run format:check   # Biome formatting (also run in CI)
npm run typecheck
npm test
npm run validate
npm run eval:synthetic     # offline synthetic benchmark of the router
npm run astra-cost-report  # read-only cost report for gpt-6.3-astra
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), the architecture decision records in [docs/adr/README.md](docs/adr/README.md) and [docs/engineering-evidence.md](docs/engineering-evidence.md). License: [MIT](LICENSE).
