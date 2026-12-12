# ADR-0003: Built-In `node:sqlite` Transactional Journal and Non-Destructive Catalog Overlay

- **Status:** Accepted *(Retrospective ADR)*
- **Date:** 2026-12-12 *(documents storage and catalog architecture implemented in Phases 1–3)*

## Context

Dispatch runs across multiple concurrent T3 Code threads (separate MCP server processes plus short-lived Claude `PreToolUse` hook processes) sharing one state directory (`~/.dispatch-t3`, overridable via `DISPATCH_STATE_DIR`). At the same time, model prices, available slugs, and effort options change frequently, while `config/router.yaml` and `config/benchmarks.yaml` contain hand-curated priors, comments, and pinned fields.

## Problem

1. How can multiple MCP and hook processes record decisions, approvals, outcomes, and quota spend atomically without double-charging or adding native C++ build dependencies?
2. How can Dispatch refresh objective model metadata (prices, efforts, T3 Code snapshots) automatically without corrupting or rewriting user-maintained YAML files at runtime?

## Alternatives Considered

1. **Flat files (`state.json` + `log.jsonl`) and direct YAML mutation:**
   - *Rejected:* Early prototype storage suffered from non-atomic spend + outcome writes (allowing duplicate `log_outcome` calls to charge twice) and lacked indexed queries for guards and walk-forward eval. Mutating `config/router.yaml` at runtime would create noisy git diffs and overwrite user comments.
2. **Native SQLite addon (`better-sqlite3`) or external DB server:**
   - *Rejected:* Adds native compilation/ABI friction across Node versions or operational overhead for a local developer tool.
3. **Node.js built-in `node:sqlite` + separate `catalog.json` overlay + surgical PR script:**
   - Use `DatabaseSync` from `node:sqlite` (Node ≥ 22.18) with WAL mode, `busy_timeout`, `BEGIN IMMEDIATE` transactions, and automatic schema migrations (`Store` in `src/store.ts`).
   - Keep `config/*.yaml` read-only at runtime; store refreshed prices/efforts/snapshots in `<stateDir>/catalog.json` (`src/catalog.ts`, `src/refresh.ts`, `src/t3snapshot.ts`, `src/autorefresh.ts`), and propose YAML updates only via explicit PRs (`scripts/update-data.ts`, `src/updatedata.ts`).

## Decision

Adopt:
- **`Store` (`src/store.ts`) on `node:sqlite`** with four tables (`pools`, `decisions`, `approvals`, `attempts`), WAL mode, 5 s `busy_timeout`, `BEGIN IMMEDIATE` atomic commits, idempotent `finishAttempt` keyed by `attempt_id` (`<decision_id>#<n>`), and automatic v1 → v5 schema migrations plus one-time import of legacy `state.json` / `log.jsonl`.
- **Non-destructive catalog overlay (`src/catalog.ts`)** where `applyCatalog` and `applyInstances` merge `catalog.json` over YAML seeds at load time, respecting `pinned` fields, `max_price_change` guardrails (10%), temporary `promo` expiration dates, and `dataVersion` hashing (`src/config.ts`) recorded on every decision.

## Rationale

- **Zero native-build dependencies:** Node 22.18+ provides both native TypeScript type-stripping and built-in `node:sqlite`, keeping installation fast (`npm ci` with 3 runtime packages).
- **Safe concurrency:** Read-only `PreToolUse` hooks (`readPendingApprovedAttempts` in `src/guard.ts`, `readActiveApprovedActions` in `src/action-guard.ts`) read `dispatch.db` safely alongside concurrent MCP writers.
- **Clean separation of config vs. live state:** `config/*.yaml` stays clean in git; `updateData` (`src/updatedata.ts`) edits YAML only through AST byte positions in a weekly PR reviewed by a human.

## Trade-offs

- **Node.js version floor:** Requires Node ≥ 22.18 (and suppresses Node's experimental `node:sqlite` warning in `Store` and hooks). Older default Node versions in host environments require an explicit Node path (`scripts/install-hooks.mjs`).
- **Two-layer mental model:** Debugging a model's active price or effort list requires checking both `config/router.yaml` and `catalog.json` (mitigated by `origin` / `shadowed` reporting in `router_status` and `scripts/validate-config.ts`).

## Consequences

- `log_outcome` is strictly idempotent (`duplicate: true`, `spent_usd_added: 0` on retries) and `data_version` lets `get_stats` distinguish data-driven recommendation changes (`data_changed`) from state/policy changes (`same_data`).
- Background catalog refresh (`maybeRefreshCatalog` in `src/autorefresh.ts`) runs off the critical path without blocking `recommend_executor`.
