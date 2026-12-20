# Roadmap

This document tracks the product status of **Dispatch for T3 Code**, separating implemented capabilities from planned work and open research directions.

Archived development notes and the historical session log (in Russian) are kept in [archive/roadmap.md](archive/roadmap.md).

## Status Legend

- **Implemented** — shipped in the repository and covered by automated tests.
- **Planned** — scoped next steps with a known design or pending calibration/upstream dependency.
- **Research** — exploratory directions without a committed implementation design.

---

## Implemented

### Core MCP Server & Selection Engine
- MCP server over stdio exposing 10 tools: `recommend_executor`, `answer_discovery`, `approve_executor`, `log_outcome`, `update_quota`, `sync_quota`, `mark_rate_limited`, `router_status`, `refresh_catalog`, and `get_stats` (`src/index.ts`).
- Deterministic scoring with minimal sufficient reasoning effort, cost profiles (`economy` / `balanced` / `quality`), dynamic high-risk quota reserve, and provider-specific effort options (`reasoningEffort` / `effort` / `thought_level`).
- Bilingual approval cards (`en | ru | auto`) and explicit `current` thread verification against `thread_state` (`t3_thread_read`).
- SQLite decision, approval, and attempt journal (`node:sqlite`, WAL mode, schema v5) with idempotent `log_outcome`, `blocked` outcome, data versioning, and whole-task cost accounting (executor attempts + orchestrator).
- Manual escalation attempt planning via repeated `approve_executor` calls after a failed attempt.

### Data Freshness & Quota Management
- Automatic quota reading from local logins and snapshots: `claude_code`, `codex`, `antigravity_hub`, and `t3_snapshot`, with source fallback chains and API-vs-snapshot divergence warnings (`quota_source_divergence_pp`).
- Burn-rate exhaustion forecasting (rolling lookback window, ETA vs reset), dynamic reserve release near window reset, and auto-calibration of `window_budget_usd` from observed `quota_delta` samples (`src/forecast.ts`).
- Token-spend blending from `actual_tokens` history once `n >= 5` samples per `(size, effort)` cell exist (`buildTokenHistory` in `src/forecast.ts`; automated population of `actual_tokens` remains planned).
- Catalog overlay (`catalog.json`) with daily background refresh (`catalog_refresh`), LiteLLM / OpenRouter price sync, T3 Code provider snapshot parsing, auto-instance discovery, and new/missing model detection (`src/catalog.ts`, `src/refresh.ts`, `src/t3snapshot.ts`, `src/changes.ts`, `src/autorefresh.ts`).
- Weekly benchmark and seed-price PR automation (`npm run update-data`, `.github/workflows/update-data.yml`) with surgical YAML edits and config validation (`src/updatedata.ts`, `src/benchdata.ts`).

### Bayesian Learning & Evaluation
- Hierarchical Beta-Binomial `p_success` learning with calibrated logistic prior `p₀(fit, threshold)`, exponential recency decay, leave-cell-out sibling pooling, and exact-cell residual `fit` adjustment (`src/learning.ts`; defaults to `learning.mode: shadow`).
- Technical failure reclassification tool (`npm run cleanup-failures`) converting external/tooling blockers from `failure` to `blocked` without erasing cost.
- Strictly causal walk-forward evaluation (`src/eval.ts`, `npm run eval-learning`, `get_stats.learning_eval`) with 7 readiness gates for activating `learning.mode` and `learning.expected_cost`.

### Client-Side Guardrails & T3 Code Integration
- Claude Code hooks (`hooks/user-prompt-submit.mjs`, `hooks/pre-delegate-guard.mjs`, `hooks/pre-tool-action-guard.mjs`), coverage counter (`src/coverage.ts`), agent instructions (`templates/AGENTS.md`, `skills/dispatch/SKILL.md`), provider templates (`templates/`), and hook installer (`scripts/install-hooks.mjs`).
- Path A enforced delegation/action checking via `PreToolUse` hooks against `dispatch.db` (`src/guard.ts`, `src/action-guard.ts`).
- Path B server-side T3 Code integration design specification (`docs/T3_INTEGRATION_DESIGN.md`).

---

## Planned

- **Model calibration (`gpt-6.3-astra`)** — collect sufficient shadow-mode attempts on `low` and `medium` effort (`npm run astra-cost-report`) to confirm or recalibrate the inherited `prior` and effort curve.
- **Automated `actual_tokens` capture** — populate `attempts.actual_tokens` automatically once the T3 Code thread-to-provider-transcript link is confirmed across providers (the blending math in `src/forecast.ts` is already implemented).
- **Automated escalation ladder recommendations** — suggest structured escalation paths (same provider with higher effort → next ranked candidate → strongest eligible model) directly after a failed or corrected attempt.
- **Repository-specific evaluation datasets** — the baseline offline synthetic benchmark (`npm run eval:synthetic`) is already implemented; expand offline evaluation fixtures and task sets to calibrate new models and policy changes reproducibly without relying on a local `dispatch.db`.
- **Server-side enforced routing in T3 Code (Path B)** — virtual "Auto" provider, server-side `delegate_task` interception, and native approval card in the T3 Code UI (designed in [T3_INTEGRATION_DESIGN.md](T3_INTEGRATION_DESIGN.md); requires an upstream `pingdotgg/t3code` PR or fork).

---

## Research

- **Lightweight local task classifier** — rules or small local embeddings to classify task type, size, and risk without spending orchestrator tokens.
- **Cross-provider context transfer** — portable session handoff when escalating or switching providers mid-task.
- **Policy-based auto-approval** — opt-in rules to auto-approve low-risk routine recommendations while keeping human approval for normal/high-risk tasks.
