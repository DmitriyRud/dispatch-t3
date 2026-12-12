# ADR-0004: Hierarchical Beta-Binomial Learning in Shadow Mode Gated by Walk-Forward Evaluation

- **Status:** Accepted *(Retrospective ADR)*
- **Date:** 2026-12-12 *(documents learning and evaluation architecture implemented in Phases 2, 5, and 8)*

## Context

Benchmark scores and effort curves are only priors. Real coding tasks in a user's repositories reveal which `(instance, model, effort, task_type, risk)` cells succeed reliably and which require corrections or escalations. However, early pilot experience exposed two failure modes of naive online learning:
1. External/tooling blockers (missing tools, quota exhaustion, permission prompts, child agents re-triggering routing) were logged as `failure` and falsely penalized capable models.
2. Small per-cell sample sizes and mixing outcomes across efforts or providers caused noisy, harmful recommendation shifts.

## Problem

How should Dispatch learn from historical outcomes to calibrate `p_success` and refine `fit` without overfitting sparse cells, mis-penalizing external blockers, or silently degrading routing quality on new installations?

## Alternatives Considered

1. **Active online bandit / immediate fit updates from raw win rates:**
   - *Rejected:* Noisy on sparse cells, conflates external blockers with model failures, and risks feedback loops where one unlucky attempt permanently demotes a good model.
2. **Purely static benchmarks (no learning):**
   - *Rejected:* Leaves real-world task outcome data unused and cannot correct optimistic vendor benchmarks or miscalibrated effort curves.
3. **Hierarchical Beta-Binomial model in `shadow` mode by default, gated by causal walk-forward evaluation:**
   - Separate external blockers (`blocked` outcome, schema v4) from model failures (`classifyTechnicalFailure` / `cleanupTechnicalFailures` in `src/learning.ts`).
   - Model `p_success` with a calibrated logistic prior `p₀(fit, threshold)` (`priorSuccessProb`), exponential recency decay (`decayWeight`), leave-cell-out `(instance, model, task_type)` sibling pooling (`buildBayesianStats`, `bayesianCandidateUpdate`), and 95% credible intervals (`betaCredibleInterval`).
   - Restrict active `fit` adjustment strictly to the exact cell when `n ≥ min_outcomes_for_learning` via residual shift `(p_cell − p₀) × fit_adjustment_scale`.
   - Ship `learning.mode: shadow` and `learning.expected_cost: shadow` by default; evaluate activation readiness using strictly causal walk-forward replay (`evaluateHistory`, `evaluateReadiness` in `src/eval.ts`).

## Decision

Implement **hierarchical Beta-Binomial learning in `src/learning.ts`** paired with **strictly causal walk-forward evaluation and 7 activation gates in `src/eval.ts`**, keeping `learning.mode: shadow` and `learning.expected_cost: shadow` as the default shipped configuration in `config/router.yaml`.

## Rationale

- **No look-ahead leakage:** `evaluateHistory` replays decisions in chronological order, exposing only attempts whose `finished_at <= decision.created_at` and reconstructing historical pool availability via `reconstructPools`.
- **Calibrated residual shift:** Replacing the raw `p_success = fit` proxy with `p₀(fit, threshold)` prevents models performing as expected from dropping below high thresholds due to prior/score mismatch.
- **Explicit safety gates (`learning.activation`):** Switching to `active` is checked objectively against 7 criteria (`min_finished_attempts`, `min_learned_cells`, `clean_technical_failures`, `calibration_non_regression`, `agreement_non_regression`, `harmful_shift_rate`, `cost_budget`), inspectable via `npm run eval-learning` and `get_stats.learning_eval`.

## Trade-offs

- **Cold-start delay:** Exact-cell keys (`instance × model × effort × task_type × risk`) accumulate observations slowly, so new installations stay on prior scoring until enough outcomes exist.
- **Manual promotion:** Switching `learning.mode` from `shadow` to `active` remains an explicit user edit in `config/router.yaml` after inspecting `eval-learning` rather than automatic self-activation.

## Consequences

- `routeTask` (`src/router.ts`) computes shadow variants alongside the active recommendation and stores `decisions.shadow` so users can inspect counterfactual shifts before enabling active learning.
- `scripts/cleanup-failures.ts` (`npm run cleanup-failures`) provides an idempotent migration path for historical databases recorded before the `blocked` outcome existed.
