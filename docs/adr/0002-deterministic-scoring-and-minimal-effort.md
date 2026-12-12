# ADR-0002: Deterministic Benchmark-Weighted Scoring with Minimal Sufficient Reasoning Effort

- **Status:** Accepted *(Retrospective ADR)*
- **Date:** 2026-12-12 *(documents scoring architecture implemented in `src/router.ts` and `src/forecast.ts`)*

## Context

In multi-model coding workflows, defaulting to a frontier model at high/max reasoning effort burns subscription windows quickly, while choosing a weak model on a high-risk task causes retries and escalations. Moreover, benchmark data mixes independent leaderboards, vendor self-reports, and missing scores for newly launched models.

## Problem

How should Dispatch rank `(provider, model, effort)` candidates so recommendations are explainable, reproducible, cost- and quota-aware, and resilient to incomplete or vendor-biased benchmark data?

## Alternatives Considered

1. **LLM-as-a-router (prompting a model to pick another model):**
   - *Rejected:* Adds latency and token cost to every routing step, is non-deterministic, cannot enforce hard reserve/availability arithmetic reliably, and relies on stale training-cutoff impressions of model pricing and benchmarks.
2. **Static lookup table (task type → hardcoded model):**
   - *Rejected:* Ignores remaining subscription quota, rate limits, dynamic availability (`orchestrator_capabilities`), task risk/size, and effort granularity.
3. **Deterministic scoring pipeline with minimal sufficient effort:**
   - Hard filters → trust-weighted benchmark quality with prior shrinkage → minimal effort clearing the quality threshold → utility ranking over headroom, log-cost, quota pressure, and uncertainty penalty.

## Decision

Use a **pure, deterministic scoring function** (`recommend` / `routeTask` in `src/router.ts`) that:
1. Applies hard eligibility filters (enabled flag, capabilities `needs`, `available` resolution via `resolveInstance`, rate limits, `high_risk_min_prior`, and post-task quota reserve check `remaining − share − margin < reserve` using `quotaMargin`).
2. Computes `modelQuality` by normalizing benchmark scores (`normaliseScore`), shrinking vendor/derived scores toward `model.prior` via `policy.source_weight` (`independent: 1.0`, `vendor: 0.6`, `derived: 0.4`), and imputing missing benchmarks as `prior × imputed_penalty`.
3. Picks the **lowest** effort level whose `fit = quality × effort_curve[effort]` clears `thresholdFor(cfg, task)` (capping weak models at `weak_max_effort` so the router upgrades the model rather than over-thinking on a weak one).
4. Ranks passing candidates at full floating-point precision by `utility = wq·headroom − wc·log_cost − wp·pressure − uncertainty_penalty·imputed_share`, incorporating burn-rate pressure from `computePoolForecasts` (`src/forecast.ts`), and rounds numbers only on display (`src/card.ts`).

## Rationale

- **Explainability & auditability:** Every decision stores exact candidates, exclusions, stale score warnings (`staleScores`), and human-readable reasons in `dispatch.db`, and produces identical outputs given the same inputs.
- **Sub-millisecond latency & zero routing LLM calls:** Scoring runs locally in Node.js with no network dependency on the critical path.
- **Minimal sufficient effort:** Picking the lowest effort that clears the threshold saves tokens/quota on routine tasks while still allowing `high`/`xhigh`/`max` on high-risk or large tasks.

## Trade-offs

- **Agent-dependent classification:** The orchestrator agent supplies `(task_type, size, risk, needs)`. Misclassification directly affects `thresholdFor` and `estimateCost`.
- **Expert-estimated priors and effort curves:** `prior` and `default_effort_curve` in `config/router.yaml` are starting estimates until sufficient `log_outcome` data is gathered.
- **API price as subscription proxy:** Subscription windows are metered in opaque provider units; `est_api_usd / window_budget_usd` is an approximation refined over time via `calibratePoolBudgets` (`src/forecast.ts`).

## Consequences

- Scoring behavior is exhaustively unit-testable with deterministic fixtures (`test/router.test.ts`, `test/forecast.test.ts`, `test/current-check.test.ts`).
- Decisions can be replayed causally against historical attempts without calling any external API (`evaluateHistory` in `src/eval.ts`).
