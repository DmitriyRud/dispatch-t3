# Engineering Evidence

This document maps concrete engineering capabilities demonstrated in **Dispatch for T3 Code** directly to source files, functions, tests, and reproducible verification commands.

Every claim below is verifiable directly in this repository. Where a metric or runtime feature depends on external services or local user history not bundled in git, that limitation is stated explicitly.

---

## 1. MCP Protocol & AI Developer Tooling

- **Competency:** Model Context Protocol (MCP) server design, strict input schema validation, bilingual operator UX, and end-to-end stdio integration testing.
- **Problem:** Multi-provider coding workflows in T3 Code require an agent-callable interface that exposes routing, explicit user approval, quota tracking, catalog inspection, and statistics without fragile prompt-only conventions.
- **Decision:** Build a local stdio MCP server exposing 9 Zod-validated tools (`recommend_executor`, `approve_executor`, `log_outcome`, `update_quota`, `sync_quota`, `mark_rate_limited`, `router_status`, `refresh_catalog`, `get_stats`) paired with deterministic Markdown approval cards supporting `en | ru | auto` language resolution.
- **Implementation:**
  - Server and tool handlers: [src/index.ts](../src/index.ts)
  - Card rendering and language resolution (`resolveLanguage`, `currentWarning`, `renderCard`): [src/card.ts](../src/card.ts)
  - Approval resolution and escalation planning (`resolveChoice`, `approve`, `planEscalation`, `normaliseActions`): [src/approval.ts](../src/approval.ts)
  - Provider templates and agent skill: [templates/AGENTS.md](../templates/AGENTS.md), [skills/dispatch/SKILL.md](../skills/dispatch/SKILL.md), [scripts/install-hooks.mjs](../scripts/install-hooks.mjs)
- **Verification:**
  - Real MCP client/server stdio round-trip tests (empty `available`, alternative selection by rank, duplicate `log_outcome` idempotency, effort mismatch, unverified `current`, `get_stats.learning_eval`): [test/integration.stdio.test.ts](../test/integration.stdio.test.ts)
  - Bilingual card and warning tests: [test/card.test.ts](../test/card.test.ts)
  - Hook installer tests: [test/install-hooks.test.ts](../test/install-hooks.test.ts)
  - Command: `npm test` (or `node --test test/integration.stdio.test.ts test/card.test.ts test/install-hooks.test.ts`)
- **Limitations:** Dispatch is an advisory server; invoking `recommend_executor` depends on agent instructions outside Claude Code hooks. Server-side enforcement inside T3 Code is designed ([docs/T3_INTEGRATION_DESIGN.md](T3_INTEGRATION_DESIGN.md)) but not yet implemented.

---

## 2. Cost- & Resource-Aware Model Selection

- **Competency:** Deterministic multi-criteria decision systems, reasoning-effort optimization, and subscription quota forecasting.
- **Problem:** Always selecting a frontier model at high reasoning effort exhausts subscription windows prematurely, while under-provisioning high-risk tasks causes costly retries and escalations.
- **Decision:** Implement a deterministic scoring pipeline that blends source-weighted benchmarks with model priors, selects the minimal effort clearing a risk/size/task-adjusted threshold, protects a dynamic high-risk quota reserve with staleness margins, and applies burn-rate pressure when a subscription pool is projected to exhaust before reset.
- **Implementation:**
  - Core scoring (`normaliseScore`, `modelQuality`, `staleScores`, `quotaMargin`, `resolveInstance`, `estimateCost`, `thresholdFor`, `recommend`, `routeTask`): [src/router.ts](../src/router.ts)
  - Burn-rate forecast, dynamic reserve release, budget auto-calibration, and token history blending (`computePoolForecasts`, `attachForecasts`, `calibratePoolBudgets`, `buildTokenHistory`): [src/forecast.ts](../src/forecast.ts)
  - Configuration & validation (`loadConfig`, `buildConfig`, `validateConfig`): [src/config.ts](../src/config.ts), [config/router.yaml](../config/router.yaml), [config/benchmarks.yaml](../config/benchmarks.yaml)
  - Offline CLI demonstration: [scripts/demo.ts](../scripts/demo.ts)
- **Verification:**
  - Unit tests covering hard filters, reserve-after-spend arithmetic, precision preservation, effort curves, and profiles: [test/router.test.ts](../test/router.test.ts)
  - Forecast, budget calibration, reserve release, and token history tests: [test/forecast.test.ts](../test/forecast.test.ts)
  - Commands: `npm run validate`, `npm run demo`, `node --test test/router.test.ts test/forecast.test.ts`
- **Limitations:** Task classification (`task_type`, `size`, `risk`, `needs`) is supplied by the calling agent. API prices are a proxy for subscription drain, and automated `actual_tokens` collection from provider transcripts is not yet wired in, so `est_tokens` remains the default token estimate. Real-world cost savings are not claimed from repository tests alone.

---

## 3. Bayesian Learning & Causal Offline Evaluation

- **Competency:** Applied probabilistic modeling (hierarchical Beta-Binomial updating), temporal decay, counterfactual evaluation, and activation gating for ML/adaptive policies.
- **Problem:** Naive empirical outcome averages mis-penalize models for external/tooling failures and produce noisy, harmful shifts on sparse `(model, effort, task_type, risk)` cells.
- **Decision:** Separate external blockers (`blocked` outcome) from model failures, model `p_success` with a calibrated logistic prior and leave-cell-out sibling pooling, apply residual `fit` adjustments only on exact cells with sufficient samples, keep learning in `shadow` mode by default, and gate activation behind strictly causal walk-forward evaluation.
- **Implementation:**
  - Bayesian model and technical failure classifier (`priorSuccessProb`, `decayWeight`, `buildBayesianStats`, `bayesianCandidateUpdate`, `betaCredibleInterval`, `summarizeBayesianModelTasks`, `classifyTechnicalFailure`, `cleanupTechnicalFailures`): [src/learning.ts](../src/learning.ts)
  - Causal walk-forward replay and 7-gate readiness verdict (`reconstructPools`, `evaluateHistory`, `evaluateReadiness`): [src/eval.ts](../src/eval.ts)
  - Operator CLIs: [scripts/cleanup-failures.ts](../scripts/cleanup-failures.ts), [scripts/eval-learning.ts](../scripts/eval-learning.ts), [scripts/astra-cost-report.ts](../scripts/astra-cost-report.ts)
- **Verification:**
  - Mathematical and behavioral tests (Beta quantiles/credible intervals, recency decay, sibling pooling, failure classification): [test/learning.test.ts](../test/learning.test.ts)
  - Walk-forward causality, Brier/log-loss metrics, and readiness gate tests: [test/eval.test.ts](../test/eval.test.ts)
  - Read-only Astra report tests: [test/astra-cost-report.test.ts](../test/astra-cost-report.test.ts)
  - Command: `node --test test/learning.test.ts test/eval.test.ts test/astra-cost-report.test.ts`
- **Limitations:** `npm run eval-learning` evaluates the local user's `~/.dispatch-t3/dispatch.db`; personal pilot logs are intentionally not committed to the repository, so historical numbers mentioned in archived session notes cannot be re-verified without a local or synthetic dataset.

---

## 4. Transactional Persistence & Schema Evolution

- **Competency:** Embedded relational storage design, concurrency safety across processes, idempotent state transitions, and zero-downtime schema migrations.
- **Problem:** Concurrent MCP servers and hook processes sharing one state directory risk race conditions, duplicate quota charges on retried `log_outcome` calls, and silent schema breakage across upgrades.
- **Decision:** Persist pools, decisions, approvals, and attempts in SQLite via built-in `node:sqlite` (`WAL` mode, 5 s `busy_timeout`, `BEGIN IMMEDIATE` transactions) with automatic v1 → v5 schema upgrades, legacy JSON/JSONL migration, and decision-level `data_version` hashing.
- **Implementation:**
  - Storage engine (`Store`, `attemptId`, `aggregateTaskCosts`, `observedRemaining`, `quotaDelta`, `poolStatuses`, `buildStats`, `changedParts`): [src/store.ts](../src/store.ts)
  - Deterministic config/catalog version hashing (`dataVersion`): [src/config.ts](../src/config.ts)
- **Verification:**
  - Persistence, legacy migration, idempotency, transaction, and cost aggregation tests: [test/store.test.ts](../test/store.test.ts)
  - Data version tracking and recommendation-change attribution tests: [test/dataversion.test.ts](../test/dataversion.test.ts)
  - Command: `node --test test/store.test.ts test/dataversion.test.ts`
- **Limitations:** Uses Node.js built-in `node:sqlite` (requires Node ≥ 22.18) designed for single-machine local state; not intended for distributed multi-host deployments.

---

## 5. External Data Pipelines, Catalog Overlay & Snapshot Parsing

- **Competency:** Resilient data ingestion, non-destructive configuration overlays, AST-preserving YAML patching, and schema-validated parsing of third-party/internal formats.
- **Problem:** Model catalogs, API prices, provider effort options, and public leaderboards change rapidly, yet silently rewriting tracked YAML configs risks breaking user settings, clobbering comments, or applying anomalous price jumps.
- **Decision:** Layer a runtime `catalog.json` overlay over YAML seeds with `pinned` overrides, 10% price-jump protection, promotional price expiration, background rate-limited refresh, and a separate weekly PR workflow that applies AST-positioned YAML edits validated before commit.
- **Implementation:**
  - Catalog overlay and instance merging (`readCatalog`, `writeCatalog`, `setCatalogField`, `applyCatalog`, `applyInstances`): [src/catalog.ts](../src/catalog.ts)
  - Price and model cache refresh (`refreshCatalog`, `parseLiteLLM`, `parseOpenRouter`, `parseCodexModelsCache`, `sourceIds`, `markFirstSeen`): [src/refresh.ts](../src/refresh.ts)
  - T3 Code provider snapshot parser (`parseT3Snapshot`, `analyseSnapshot`, `mapEffortValues`, `effortMismatches`, `matchesWindowPatterns`): [src/t3snapshot.ts](../src/t3snapshot.ts)
  - New/missing model detection and YAML draft generation (`modelChanges`, `unknownAvailable`, `yamlDraft`): [src/changes.ts](../src/changes.ts)
  - Background refresh scheduler (`readRefreshState`, `refreshDue`, `runRefresh`, `maybeRefreshCatalog`, `refreshStatus`): [src/autorefresh.ts](../src/autorefresh.ts)
  - Leaderboard parsers (`parseTbench`, `parseLlmStats`, `parseArena`): [src/benchdata.ts](../src/benchdata.ts)
  - Surgical YAML updater (`updateData`, `reportMarkdown`): [src/updatedata.ts](../src/updatedata.ts)
  - Refresh & weekly update CLIs / workflow: [scripts/refresh-catalog.ts](../scripts/refresh-catalog.ts), [scripts/update-data.ts](../scripts/update-data.ts), [.github/workflows/update-data.yml](../.github/workflows/update-data.yml)
- **Verification:**
  - Unit and fixture tests across all pipeline stages: [test/catalog.test.ts](../test/catalog.test.ts), [test/refresh.test.ts](../test/refresh.test.ts), [test/t3snapshot.test.ts](../test/t3snapshot.test.ts), [test/changes.test.ts](../test/changes.test.ts), [test/autorefresh.test.ts](../test/autorefresh.test.ts), [test/updatedata.test.ts](../test/updatedata.test.ts)
  - Command: `node --test test/catalog.test.ts test/refresh.test.ts test/t3snapshot.test.ts test/changes.test.ts test/autorefresh.test.ts test/updatedata.test.ts`
- **Limitations:** Leaderboard HTML/JSON scraping (`tbench.ai`, `llm-stats.com`, Hugging Face datasets-server) and T3 Code cache files (`~/.t3/caches/*.json`) depend on external formats without formal stability contracts; source failures degrade gracefully into warnings rather than breaking routing.

---

## 6. Agent Guardrails, Verification & Shell Command Analysis

- **Competency:** Runtime policy enforcement for AI coding agents, shell command tokenization/classification, and closing accounting/identity verification gaps.
- **Problem:** Agents in long sessions can delegate to an unapproved model, silently escalate effort, claim the wrong `current` thread model, or trigger unplanned side-effect actions (dev servers, browser checks, publishes, deploys) without approval.
- **Decision:** Enforce approval boundaries via two read-only Claude Code `PreToolUse` hooks against `dispatch.db`, parse shell segments (including heredocs and quotes) before classifying side-effect commands, and require `thread_state` verification before trusting `current` for `same_as_current` or `orchestrator_tokens`.
- **Implementation:**
  - Delegation guard (`normaliseOptions`, `evaluateDelegateGuard`, `readPendingApprovedAttempts`): [src/guard.ts](../src/guard.ts), [hooks/pre-delegate-guard.mjs](../hooks/pre-delegate-guard.mjs)
  - Side-effect action guard (`splitShellSegments`, `tokenizeSegment`, `classifyToolAction`, `isAllowedDevCommand`, `evaluateActionGuard`, `readActiveApprovedActions`): [src/action-guard.ts](../src/action-guard.ts), [hooks/pre-tool-action-guard.mjs](../hooks/pre-tool-action-guard.mjs)
  - Prompt reminder and privacy-safe coverage hook: [hooks/user-prompt-submit.mjs](../hooks/user-prompt-submit.mjs), [hooks/lib/node-version.mjs](../hooks/lib/node-version.mjs)
  - Current-thread verification (`verifyCurrent`, `trustedCurrent`, `sameAsCurrent`): [src/router.ts](../src/router.ts)
- **Verification:**
  - Guard unit and SQLite hook integration tests: [test/guard.test.ts](../test/guard.test.ts), [test/action-guard.test.ts](../test/action-guard.test.ts)
  - Current-thread verification tests: [test/current-check.test.ts](../test/current-check.test.ts)
  - Command: `node --test test/guard.test.ts test/action-guard.test.ts test/current-check.test.ts`
- **Limitations:** Hooks intentionally fail open on runtime/Node/DB errors to avoid blocking interactive sessions, and only run inside Claude Code (not Codex or Antigravity). `verifyCurrent` cannot query `t3_thread_read` directly and relies on `thread_state` forwarded by the agent.

---

## 7. Defensive Integration, Security Boundaries & Quota Observability

- **Competency:** Least-privilege credential handling, loopback network safety, multi-source fallback chains, divergence detection, and privacy-preserving observability.
- **Problem:** Reading real subscription quotas requires interacting with local CLI credentials, local daemons, and cached snapshots across heterogeneous providers without leaking tokens, weakening TLS, or silently trusting conflicting quota readings.
- **Decision:** Keep credential reads strictly read-only with hardcoded provider hosts and redacted errors, restrict Antigravity hub RPC to `127.0.0.1` with `redirect: "error"`, warn when direct API and snapshot readings diverge (`quota_source_divergence_pp`), recover missing provider availability via fallback sources, and hash prompt-coverage metadata.
- **Implementation:**
  - Multi-source quota sync (`fetchClaudeUsage`, `fetchCodexUsage`, `readT3SnapshotUsage`, `readAntigravityHubUsage`, `fetchPoolUsage`, `windowDivergence`, `remainingFromWindows`, `syncPools`, `readHubFiles`, `parseHubQuotas`): [src/usage.ts](../src/usage.ts)
  - Provider availability fallback (`augmentAvailable`): [src/availability.ts](../src/availability.ts)
  - Anonymised coverage reader (`readPromptCoverage`): [src/coverage.ts](../src/coverage.ts)
  - Threat model and compliance boundaries: [SECURITY.md](../SECURITY.md)
- **Verification:**
  - Quota parser, Keychain/token redaction, Antigravity loopback hub, T3 snapshot, and divergence tests: [test/usage.test.ts](../test/usage.test.ts), [test/usage-antigravity.test.ts](../test/usage-antigravity.test.ts), [test/usage-t3.test.ts](../test/usage-t3.test.ts), [test/quota-divergence.test.ts](../test/quota-divergence.test.ts)
  - Availability fallback and coverage tests: [test/availability.test.ts](../test/availability.test.ts), [test/coverage.test.ts](../test/coverage.test.ts)
  - Command: `node --test test/usage.test.ts test/usage-antigravity.test.ts test/usage-t3.test.ts test/quota-divergence.test.ts test/availability.test.ts test/coverage.test.ts`
- **Limitations:** Direct quota endpoints (`claude_code`, `codex`, `antigravity_hub`) are internal/undocumented provider interfaces that may change without notice; users can disable them via `quota_sync.enabled: false` (documented in [SECURITY.md](../SECURITY.md)).
