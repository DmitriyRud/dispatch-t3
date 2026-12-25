# Changelog

## Unreleased

## 0.4.0 — 2026-12-25

### Added
- `recommend_executor` accepts `user_named` (explicit model and effort) and atomically records the approval and attempt 1, so `delegate_task` passes the `PreToolUse` guard on the first attempt without calling `approve_executor` (unnamed and escalated attempts still require `approve_executor`).
- Antigravity: added `gemini-helium` (`enabled: false`) with efforts `low`/`medium`/`high`/`xhigh`, approximate API price (`$1.5/$7.5` per 1M tokens), and WebDev Arena score.
- Claude Code: added `claude-opus-5-6` and `claude-sonnet-5-6` (`efforts` `low`/`medium`/`high`/`xhigh`/`max`, Anthropic API pricing, placeholder priors matching 5.5 pending shadow-mode verification) with Terminal-Bench 4.1, Terminal-Bench-Science, and WebDev Arena scores.
- Automatic token capture in `log_outcome`: reads child executor `actual_tokens` and parent `orchestrator_tokens` from T3 Code's local database (`statev2.sqlite`, read-only, no message text) when not passed explicitly, and reports `token_capture` status in the response.
- `npm run reset-quota-delta` (`scripts/reset-quota-delta.ts`) to clear `quota_delta` on closed attempts so polluted quota drops do not skew pool budget calibration (dry-run by default, `--apply` to write; excluded from release archives).
- `npm run eval-learning` (`scripts/eval-learning.ts`) now reports an `available_now` slice restricted to currently enabled models and a `by_chosen_model` breakdown of policy shifts and harmful shifts.

### Changed
- Claude Code: disabled `claude-opus-5-5` and `claude-sonnet-5-5` (`enabled: false`, superseded by Opus/Sonnet 5.6 at the same price); Antigravity `ag-claude-*-5-5` fallbacks remain enabled.
- Updated WebDev Arena reference and family scores (2026-12-18) and refreshed Terminal-Bench 4.1 and WebDev Arena scores and references in `config/benchmarks.yaml` (2026-12-25), including independent Claude 5.6 results.
- Updated routing instructions in `hooks/user-prompt-submit.mjs`, `skills/dispatch/SKILL.md`, and `templates/AGENTS.md` for the `user_named` flow.
- Required showing `card_markdown` verbatim in `skills/dispatch/SKILL.md` and `templates/AGENTS.md` (no paraphrasing, shortening, reformatting, or added lines).
- Walk-forward evaluation (`src/eval.ts`, `npm run eval-learning`) now counts harmful shifts before cost savings: moving off a user-accepted choice that succeeded is classified as `harmful` even when the new recommendation is cheaper.
- `scripts/release/plan-release.mjs` suggests at least a minor version when the Unreleased section has `Added` entries, and lists the commits that added them under `added` instead of `other`.
- Release workflow: the new `site-status` job reports the website result in the run summary, including a missing Deploy Hook secret, a failed hook call and an unconfirmed version. Documented that `recover` does not notify the website.

### Fixed
- `release` skill creates annotated tags (lightweight tags were rejected by `release.yml`) and tags the merge commit of the release PR instead of the current `origin/main`.
- `confirm-site` looks for the version only inside the `dispatch-t3` download block and fails when that block is missing.
- Release scripts (`scripts/release/*.mjs`) now compare resolved realpaths via `scripts/release/is-main.mjs`, so invoking them through symlinks runs the CLI entry point instead of exiting early without validation.

## 0.3.0 — 2026-12-14

### Added
- Without `available`, recommendations now identify locally inferred T3 and Codex candidates. Complete discoveries enter routing automatically and new families receive background benchmark lookups with positive and negative caching.
- Optional bilingual discovery questions resolve price conflicts and missing metadata. The new `answer_discovery` tool persists choices in the runtime catalog independently of executor approval.
- Unified local provider and model discovery reconciles runnable models reported by `recommend_executor.available`, T3 Code snapshots and the Codex model cache. It validates execution metadata before routing, records missing metadata and disabled YAML review drafts in `router_status`, and assigns isolated quota pools to additional accounts unless their continuation group matches the main account.
- Family-level benchmark cache with explicit `refresh_catalog({ benchmarks: true })` refresh, per-source retry state and leaderboard version review. Approval cards now distinguish measured and derived scores, imputed prior estimates, availability and price evidence, and provisional priors.
- `recommend_executor.available` accepts runnable-model execution metadata (`driverKind`, `canRunChildTask`, effort option and values, and capabilities); `router_status` exposes discovery inventory and benchmark-source state.
- Added `catalog_sync.provisional_prior` (default `0.80`) for discovered model families without a curated prior, and `--promote-models <public.yaml>` to the maintainer update script for validating disabled public seed proposals.
- `/release` command and `release` skill for cutting stable releases with explicit confirmations (`.claude/commands/release.md`, `.claude/skills/release/SKILL.md`).
- Release planning script (`scripts/release/plan-release.mjs`) with tests.
- Distribution channels status note in the release documentation.

### Changed
- Prerelease tags (`v*-*`) run in dry-run mode and never publish; only stable tags publish.
- Release system documentation updated to match the current workflow.
- Dependencies: `typescript` 5.9 → 7.0.2 and `@types/node` 22 → 26.6.12.

## 0.2.1 — 2026-12-13

### Added
- Release packaging, manifest schema, smoke tests, and release CI workflow (`release:package`, `release:manifest`, `release:smoke`, `release:verify`).

### Changed
- Updated `README.md` and `README.ru.md` with the English DevOps demo card screenshot.

### Fixed
- Windows compatibility across hooks, release packaging, smoke archive extraction (`.tar.gz` and `.zip`), and tests (file URL imports, SQLite handle cleanup, path assertions, LF line endings).

## 0.2.0 — 2026-12-13

### Release 0.2.0 — Engineering Hardening
- Offline synthetic benchmark (`npm run eval:synthetic`) and a state-isolated `npm run demo`.
- Biome linter and formatter (`npm run lint`, `npm run format:check`); `any` replaced with `unknown` plus type guards.
- Hardened CI workflow and `SECURITY.md` threat model.
- Mermaid architecture diagrams, retrospective ADRs, and engineering evidence docs.
- Dispatch logo variants shown in the README.
- Server version is now read from `package.json` instead of being hardcoded.

### Added
- Codex: new `persistent` reasoning effort (`providers.codex.effort_values`), meant only for long-lived sessions, not ordinary tasks.

### Changed
- Antigravity: retired models `gemini-4-argon` and `gemini-3.8-flash` are disabled (`enabled: false`).
- `catalog_sync.ignore_models` now also ignores `claude-mythos-5*` (`claude-mythos-5`, `-5-1`, `-5-2`) and `gpt-5.6-cyber`, so they are not reported as new models.
- `scripts/astra-cost-report.ts`: lists open attempts (no outcome), applies a model threshold of 30 non-blocked finished attempts per effort alongside the router activation threshold, and compares `gpt-6.3-astra` with `gpt-6.2-astra` and `gpt-6.2-sol`.

### Tests
- Tests no longer read the live `config/*.yaml`: every config-dependent test (including the `scripts/demo.ts` run) uses the frozen `test/fixtures/config`.

### Fixed
- Quota forecast fix: a pool's remaining share and reset time always come from one binding window; on equal usage the later-resetting window binds, so 5h and weekly windows are never mixed and the result no longer depends on window order.

## 0.1.0 — 2026-11-19
- First release: an MCP server recommending executors for T3 Code.
- Seed data: Codex (ChatGPT Plus), Claude Code (Claude Pro), Antigravity (Google AI Pro) as of 2026-11-19.
