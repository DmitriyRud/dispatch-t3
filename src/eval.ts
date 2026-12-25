// Phase 8: Strictly causal walk-forward evaluation over dispatch.db history and readiness gate for learning.mode.
import {
  OUTCOME_SCORE,
  activationCriteria,
  bayesianCandidateUpdate,
  bayesianCellKey,
  bayesianConfig,
  buildBayesianStats,
  classifyTechnicalFailure,
  modelTaskKey,
  priorSuccessProb,
  summarizeBayesianModelTasks,
  type DetailedOutcomeRow,
  type ModelTaskPosteriorRow,
} from "./learning.ts";
import { modelQuality, recommend, round } from "./router.ts";
import type { EvalAttemptRow, EvalDecisionRow } from "./store.ts";
import type { Candidate, ExpectedCostMode, LearningMode, Outcome, PoolStatus, RouterConfig } from "./types.ts";

export interface CalibrationMetrics {
  n: number;
  brier: number;
  log_loss: number;
  mean_predicted: number;
  mean_observed: number;
  calibration_bias: number;
}

export type ShiftVerdict = "matched_user" | "baseline_failed_or_escalated" | "cost_saving" | "harmful" | "other";

export interface ShiftExample {
  decision_id: string;
  created_at: string;
  task_class: string;
  baseline: string;
  policy: string;
  user: string | null;
  outcome: Outcome | null;
  verdict: ShiftVerdict;
  baseline_usd: number;
  policy_usd: number;
  policy_p_success: number;
}

export interface PolicyEvalMetrics {
  compared_decisions: number;
  approved_decisions: number;
  baseline_user_agreement: number;
  policy_user_agreement: number;
  agreement_delta: number;
  baseline_model_agreement: number;
  policy_model_agreement: number;
  shifts: number;
  matched_user: number;
  baseline_failed_or_escalated: number;
  cost_saving: number;
  harmful: number;
  other: number;
  harmful_shift_rate: number;
  baseline_est_usd: number;
  policy_est_usd: number;
  cost_ratio: number;
  examples: ShiftExample[];
}

export interface ReadinessCheck {
  name: string;
  passed: boolean;
  actual: number | boolean | string;
  required: string;
  detail: string;
}

export interface ActivationReadiness {
  ready: boolean;
  recommended_mode: LearningMode;
  recommended_expected_cost: ExpectedCostMode;
  checks: ReadinessCheck[];
  expected_cost_checks: ReadinessCheck[];
  summary: string;
}

export interface EvalTraceRow {
  decision_id: string;
  created_at: string;
  task_class: string;
  baseline: string | null;
  learning: string | null;
  expected_cost: string | null;
  user: string | null;
  outcome: Outcome | null;
  learning_changed: boolean;
  expected_cost_changed: boolean;
}

export interface LearningEvalReport {
  evaluated_at: string;
  simulated_cleanup: boolean;
  dataset: {
    decisions: number;
    compared_decisions: number;
    finished_attempts: number;
    non_blocked_attempts: number;
    blocked_attempts: number;
    uncleaned_technical_failures: number;
    learned_cells: number;
    total_cells: number;
  };
  calibration: {
    legacy_fit: CalibrationMetrics;
    calibrated_prior: CalibrationMetrics;
    bayesian_cell: CalibrationMetrics;
    bayesian_hierarchical: CalibrationMetrics;
  };
  policies: {
    bayesian_learning: PolicyEvalMetrics;
    bayesian_expected_cost: PolicyEvalMetrics;
  };
  bayesian_by_model_task: ModelTaskPosteriorRow[];
  readiness: ActivationReadiness;
}

export interface EvalStore {
  evalDataset(): { decisions: EvalDecisionRow[]; attempts: EvalAttemptRow[] };
}

const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r2 = (x: number) => Math.round(x * 100) / 100;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

interface CalAcc {
  n: number;
  brier: number;
  logLoss: number;
  sumP: number;
  sumY: number;
}

const emptyCal = (): CalAcc => ({ n: 0, brier: 0, logLoss: 0, sumP: 0, sumY: 0 });

function addCal(acc: CalAcc, pRaw: number, y: number): void {
  const p = clamp(pRaw, 1e-6, 1 - 1e-6);
  acc.n += 1;
  acc.brier += (pRaw - y) ** 2;
  acc.logLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
  acc.sumP += pRaw;
  acc.sumY += y;
}

function finalizeCal(acc: CalAcc): CalibrationMetrics {
  if (!acc.n) {
    return { n: 0, brier: 0, log_loss: 0, mean_predicted: 0, mean_observed: 0, calibration_bias: 0 };
  }
  const meanP = acc.sumP / acc.n;
  const meanY = acc.sumY / acc.n;
  return {
    n: acc.n,
    brier: r4(acc.brier / acc.n),
    log_loss: r4(acc.logLoss / acc.n),
    mean_predicted: r4(meanP),
    mean_observed: r4(meanY),
    calibration_bias: r4(meanP - meanY),
  };
}

/** Reconstructs pool status at the time of a historical decision from its logged candidates and exclusions. */
export function reconstructPools(cfg: RouterConfig, d: EvalDecisionRow): Record<string, PoolStatus> {
  const pools: Record<string, PoolStatus> = {};
  for (const p of Object.values(cfg.pools)) {
    pools[p.key] = {
      key: p.key,
      label: p.label,
      remaining: cfg.policy.unknown_quota_assumption,
      known: false,
      rate_limited: false,
    };
  }
  for (const c of d.candidates) {
    if (!c.pool || !pools[c.pool.key]) continue;
    const isAuto = typeof c.pool.margin === "number" && c.pool.margin <= cfg.policy.quota_margin.auto + 0.015;
    pools[c.pool.key] = {
      key: c.pool.key,
      label: c.pool.label,
      remaining: c.pool.remaining,
      known: c.pool.known,
      rate_limited: false,
      ...(c.pool.known ? { source: isAuto ? "auto" : "manual", reported_at: d.created_at } : {}),
    };
  }
  for (const ex of d.excluded) {
    const mRl = ex.reason.match(/^pool (\S+) rate-limited/);
    if (mRl && pools[mRl[1]]) pools[mRl[1]].rate_limited = true;
    const mEx = ex.reason.match(/^pool (\S+) exhausted/);
    if (mEx && pools[mEx[1]]) {
      pools[mEx[1]].remaining = 0;
      pools[mEx[1]].known = true;
      pools[mEx[1]].reported_at = d.created_at;
    }
    const mRes = ex.reason.match(/^pool (\S+) would drop below reserve: ([0-9.]+)/);
    if (mRes && pools[mRes[1]]) {
      pools[mRes[1]].remaining = Number(mRes[2]);
      pools[mRes[1]].known = true;
      pools[mRes[1]].source = "auto";
      pools[mRes[1]].reported_at = d.created_at;
    }
  }
  return pools;
}

interface PolicyAcc {
  compared: number;
  approved: number;
  baseExact: number;
  polExact: number;
  baseModel: number;
  polModel: number;
  shifts: number;
  matchedUser: number;
  baseFailed: number;
  costSaving: number;
  harmful: number;
  other: number;
  baseUsd: number;
  polUsd: number;
  examples: ShiftExample[];
}

const emptyPolicyAcc = (): PolicyAcc => ({
  compared: 0,
  approved: 0,
  baseExact: 0,
  polExact: 0,
  baseModel: 0,
  polModel: 0,
  shifts: 0,
  matchedUser: 0,
  baseFailed: 0,
  costSaving: 0,
  harmful: 0,
  other: 0,
  baseUsd: 0,
  polUsd: 0,
  examples: [],
});

function recordPolicyStep(
  acc: PolicyAcc,
  d: EvalDecisionRow,
  b0: Candidate,
  p0: Candidate,
  firstAttempt: { model_key: string; effort: string; outcome: Outcome } | undefined,
  maxExamples: number,
): boolean {
  acc.compared += 1;
  acc.baseUsd += b0.est_api_usd;
  acc.polUsd += p0.est_api_usd;

  const hasApproval = !!(d.approval_choice && d.approval_choice !== "declined" && d.approval_model_key);
  if (hasApproval) {
    acc.approved += 1;
    if (b0.model_key === d.approval_model_key && b0.effort === d.approval_effort) acc.baseExact += 1;
    if (p0.model_key === d.approval_model_key && p0.effort === d.approval_effort) acc.polExact += 1;
    if (b0.model_key === d.approval_model_key) acc.baseModel += 1;
    if (p0.model_key === d.approval_model_key) acc.polModel += 1;
  }

  const changed = b0.model_key !== p0.model_key || b0.effort !== p0.effort;
  if (!changed) return false;

  acc.shifts += 1;
  const userMatchedPolicy = hasApproval && p0.model_key === d.approval_model_key && p0.effort === d.approval_effort;
  const userMatchedBase = hasApproval && b0.model_key === d.approval_model_key && b0.effort === d.approval_effort;
  const baseRanAndFailed =
    !!firstAttempt &&
    firstAttempt.model_key === b0.model_key &&
    firstAttempt.effort === b0.effort &&
    (firstAttempt.outcome === "failure" || firstAttempt.outcome === "escalated");

  let verdict: ShiftVerdict;
  if (userMatchedPolicy) {
    verdict = "matched_user";
    acc.matchedUser += 1;
  } else if (baseRanAndFailed) {
    verdict = "baseline_failed_or_escalated";
    acc.baseFailed += 1;
  } else if (userMatchedBase && firstAttempt?.outcome === "success") {
    // Harm is counted before savings: moving off an accepted, successful choice stays harmful even when cheaper.
    verdict = "harmful";
    acc.harmful += 1;
  } else if (p0.est_api_usd < b0.est_api_usd && p0.p_success >= 0.85) {
    verdict = "cost_saving";
    acc.costSaving += 1;
  } else {
    verdict = "other";
    acc.other += 1;
  }

  if (acc.examples.length < maxExamples) {
    const t = d.task;
    acc.examples.push({
      decision_id: d.decision_id,
      created_at: d.created_at,
      task_class: `${t.task_type ?? "?"}/${t.size ?? "?"}/${t.risk ?? "?"}`,
      baseline: `${b0.model_key}@${b0.effort}`,
      policy: `${p0.model_key}@${p0.effort}`,
      user: hasApproval ? `${d.approval_model_key}@${d.approval_effort ?? "?"}` : null,
      outcome: firstAttempt?.outcome ?? null,
      verdict,
      baseline_usd: round(b0.est_api_usd),
      policy_usd: round(p0.est_api_usd),
      policy_p_success: r3(p0.p_success),
    });
  }
  return true;
}

function finalizePolicy(acc: PolicyAcc): PolicyEvalMetrics {
  const baseAgree = acc.approved ? acc.baseExact / acc.approved : 0;
  const polAgree = acc.approved ? acc.polExact / acc.approved : 0;
  const baseModel = acc.approved ? acc.baseModel / acc.approved : 0;
  const polModel = acc.approved ? acc.polModel / acc.approved : 0;
  return {
    compared_decisions: acc.compared,
    approved_decisions: acc.approved,
    baseline_user_agreement: r4(baseAgree),
    policy_user_agreement: r4(polAgree),
    agreement_delta: r4(polAgree - baseAgree),
    baseline_model_agreement: r4(baseModel),
    policy_model_agreement: r4(polModel),
    shifts: acc.shifts,
    matched_user: acc.matchedUser,
    baseline_failed_or_escalated: acc.baseFailed,
    cost_saving: acc.costSaving,
    harmful: acc.harmful,
    other: acc.other,
    harmful_shift_rate: acc.shifts ? r4(acc.harmful / acc.shifts) : 0,
    baseline_est_usd: r2(acc.baseUsd),
    policy_est_usd: r2(acc.polUsd),
    cost_ratio: acc.baseUsd > 0 ? r3(acc.polUsd / acc.baseUsd) : 1,
    examples: acc.examples,
  };
}

/** Evaluates explicit activation gates for switching `learning.mode` (and `expected_cost`) to `active`. */
export function evaluateReadiness(
  cfg: Pick<RouterConfig, "learning">,
  dataset: LearningEvalReport["dataset"],
  calibration: LearningEvalReport["calibration"],
  policies: LearningEvalReport["policies"],
): ActivationReadiness {
  const crit = activationCriteria(cfg);

  const sharedChecks: ReadinessCheck[] = [
    {
      name: "min_finished_attempts",
      passed: dataset.non_blocked_attempts >= crit.min_finished_attempts,
      actual: dataset.non_blocked_attempts,
      required: `>= ${crit.min_finished_attempts}`,
      detail: `${dataset.non_blocked_attempts} non-blocked finished executor attempts`,
    },
    {
      name: "min_learned_cells",
      passed: dataset.learned_cells >= crit.min_learned_cells,
      actual: dataset.learned_cells,
      required: `>= ${crit.min_learned_cells}`,
      detail: `${dataset.learned_cells} exact cells reached min_outcomes_for_learning`,
    },
    {
      name: "clean_technical_failures",
      passed: !crit.require_clean_failures || dataset.uncleaned_technical_failures === 0,
      actual: dataset.uncleaned_technical_failures,
      required: crit.require_clean_failures ? "== 0" : "not required",
      detail:
        dataset.uncleaned_technical_failures === 0
          ? "no uncleaned technical failures in dispatch.db"
          : `${dataset.uncleaned_technical_failures} technical failure(s) still logged as 'failure'; run cleanup-failures --apply`,
    },
    {
      name: "calibration_non_regression",
      passed:
        calibration.bayesian_hierarchical.n > 0 &&
        calibration.bayesian_hierarchical.brier <= calibration.calibrated_prior.brier + 1e-4,
      actual: calibration.bayesian_hierarchical.brier,
      required: `<= ${calibration.calibrated_prior.brier} (prior)`,
      detail: `Brier ${calibration.bayesian_hierarchical.brier} vs calibrated prior ${calibration.calibrated_prior.brier} (legacy fit: ${calibration.legacy_fit.brier})`,
    },
  ];

  const policyChecks = (p: PolicyEvalMetrics): ReadinessCheck[] => [
    {
      name: "agreement_non_regression",
      passed: p.agreement_delta >= -crit.max_agreement_drop - 1e-9,
      actual: p.agreement_delta,
      required: `>= -${crit.max_agreement_drop}`,
      detail: `agreement ${(p.policy_user_agreement * 100).toFixed(1)}% vs baseline ${(p.baseline_user_agreement * 100).toFixed(1)}% (delta ${(p.agreement_delta * 100).toFixed(2)}pp)`,
    },
    {
      name: "harmful_shift_rate",
      passed: p.harmful_shift_rate <= crit.max_harmful_shift_rate + 1e-9,
      actual: p.harmful_shift_rate,
      required: `<= ${crit.max_harmful_shift_rate}`,
      detail: `${p.harmful}/${p.shifts} shifts judged harmful (${(p.harmful_shift_rate * 100).toFixed(1)}%)`,
    },
    {
      name: "cost_budget",
      passed: p.cost_ratio <= crit.max_cost_ratio + 1e-9,
      actual: p.cost_ratio,
      required: `<= ${crit.max_cost_ratio}`,
      detail: `top-1 est_api_usd ratio ${p.cost_ratio}x ($${p.policy_est_usd} vs $${p.baseline_est_usd})`,
    },
  ];

  const checks = [...sharedChecks, ...policyChecks(policies.bayesian_learning)];
  const expectedCostChecks = [...sharedChecks, ...policyChecks(policies.bayesian_expected_cost)];
  const ready = checks.every((c) => c.passed);
  const ecReady = ready && expectedCostChecks.every((c) => c.passed);

  const failedMain = checks.filter((c) => !c.passed).map((c) => c.name);
  const failedEc = expectedCostChecks.filter((c) => !c.passed).map((c) => c.name);
  const summary = ready
    ? ecReady
      ? "Both learning.mode and learning.expected_cost meet all activation criteria."
      : `learning.mode is READY for active (all ${checks.length} checks passed); learning.expected_cost stays shadow (failed: ${failedEc.join(", ")}).`
    : `learning.mode stays shadow (failed: ${failedMain.join(", ")}).`;

  return {
    ready,
    recommended_mode: ready ? "active" : "shadow",
    recommended_expected_cost: ecReady ? "active" : "shadow",
    checks,
    expected_cost_checks: expectedCostChecks,
    summary,
  };
}

/**
 * Runs a strictly causal walk-forward evaluation across every decision in `store`:
 * at decision `d`, only finished non-blocked attempts with `(finished_at ?? created_at) < d.created_at`
 * are visible to the Bayesian model.
 */
export function evaluateHistory(
  cfg: RouterConfig,
  store: EvalStore,
  opts: {
    now?: Date;
    simulateCleanup?: boolean;
    maxExamples?: number;
    onDecision?: (row: EvalTraceRow) => void;
  } = {},
): LearningEvalReport {
  const now = opts.now ?? new Date();
  const simulateCleanup = opts.simulateCleanup ?? false;
  const maxExamples = opts.maxExamples ?? 10;
  const bcfg = bayesianConfig(cfg);

  const { decisions, attempts: rawAttempts } = store.evalDataset();
  let uncleanedTech = 0;
  const effectiveAttempts = rawAttempts.map((a) => {
    const isTech = a.outcome === "failure" && classifyTechnicalFailure(a.note).technical;
    if (isTech) uncleanedTech += 1;
    const effOutcome: Outcome = simulateCleanup && isTech ? "blocked" : a.outcome;
    return { ...a, effOutcome, ts: a.finished_at ?? a.created_at };
  });
  effectiveAttempts.sort((a, b) => a.ts.localeCompare(b.ts) || a.attempt_no - b.attempt_no);

  const attemptsByDecision = new Map<string, typeof effectiveAttempts>();
  for (const a of effectiveAttempts) {
    const list = attemptsByDecision.get(a.decision_id) ?? [];
    list.push(a);
    attemptsByDecision.set(a.decision_id, list);
  }
  for (const list of attemptsByDecision.values()) list.sort((a, b) => a.attempt_no - b.attempt_no);

  const calLegacy = emptyCal();
  const calPrior = emptyCal();
  const calCell = emptyCal();
  const calHier = emptyCal();
  const learnAcc = emptyPolicyAcc();
  const ecAcc = emptyPolicyAcc();

  const pastRows: DetailedOutcomeRow[] = [];
  let ptr = 0;
  let comparedDecisions = 0;

  for (const d of decisions) {
    while (ptr < effectiveAttempts.length && effectiveAttempts[ptr].ts < d.created_at) {
      const a = effectiveAttempts[ptr++];
      pastRows.push({
        providerInstanceId: a.providerInstanceId,
        model: a.model,
        effort: a.effort,
        task_type: a.task_type,
        risk: a.risk,
        outcome: a.effOutcome,
        created_at: a.created_at,
        finished_at: a.finished_at,
      });
    }

    const dNow = new Date(d.created_at);
    const pastBayesian = buildBayesianStats(pastRows, { now: dNow, halfLifeDays: bcfg.decay_half_life_days });

    // Walk-forward calibration of p_success on finished non-blocked attempts of this decision.
    const decAttempts = attemptsByDecision.get(d.decision_id) ?? [];
    for (const a of decAttempts) {
      if (a.effOutcome === "blocked") continue;
      const y = OUTCOME_SCORE[a.effOutcome];
      if (y === undefined) continue;
      const cand =
        d.candidates.find((c) => c.model_key === a.model_key && c.effort === a.effort) ??
        d.candidates.find((c) => c.model_key === a.model_key);
      let fitPrior: number | null = cand ? cand.fit : null;
      if (fitPrior === null) {
        const m = cfg.models.find((x) => x.key === a.model_key || x.model === a.model);
        if (m && d.task.task_type && cfg.task_benchmarks[d.task.task_type]) {
          const base = modelQuality(cfg, m, d.task.task_type);
          const curve = { ...cfg.default_effort_curve, ...(m.effort_curve ?? {}) };
          fitPrior = base.quality * (curve[a.effort] ?? 1);
        }
      }
      if (fitPrior === null) continue;

      const ck = bayesianCellKey(a.providerInstanceId, a.model, a.effort, a.task_type, a.risk);
      const mk = modelTaskKey(a.providerInstanceId, a.model, a.task_type);
      const exactCell = pastBayesian.cells[ck];
      const mtCell = pastBayesian.by_model_task[mk];

      const pLegacy = clamp(fitPrior, 0, 1);
      const pPrior = priorSuccessProb(fitPrior, d.threshold, bcfg);
      const pCell = bayesianCandidateUpdate(cfg, { fitPrior, threshold: d.threshold, exactCell }).p_success;
      const pHier = bayesianCandidateUpdate(cfg, {
        fitPrior,
        threshold: d.threshold,
        exactCell,
        modelTaskCell: mtCell,
      }).p_success;

      addCal(calLegacy, pLegacy, y);
      addCal(calPrior, pPrior, y);
      addCal(calCell, pCell, y);
      addCal(calHier, pHier, y);
    }

    if (!d.candidates.length || !d.task.task_type || !d.task.size || !d.task.risk) continue;
    const pools = reconstructPools(cfg, d);
    const task = { ...d.task, profile: (d.task.profile ?? d.profile) as RouterConfig["profile"] };
    const baseRec = recommend(cfg, task, {
      now: dNow,
      pools,
      stats: {},
      expectedCost: false,
      decisionId: d.decision_id,
    });
    const learnRec = recommend(cfg, task, {
      now: dNow,
      pools,
      stats: {},
      bayesian: pastBayesian,
      expectedCost: false,
      decisionId: d.decision_id,
    });
    const ecRec = recommend(cfg, task, {
      now: dNow,
      pools,
      stats: {},
      bayesian: pastBayesian,
      expectedCost: true,
      decisionId: d.decision_id,
    });

    const b0 = baseRec.candidates[0];
    const l0 = learnRec.candidates[0];
    const e0 = ecRec.candidates[0];
    if (!b0 || !l0 || !e0) continue;
    comparedDecisions += 1;

    const first = decAttempts[0]
      ? { model_key: decAttempts[0].model_key, effort: decAttempts[0].effort, outcome: decAttempts[0].effOutcome }
      : undefined;

    const learnChanged = recordPolicyStep(learnAcc, d, b0, l0, first, maxExamples);
    const ecChanged = recordPolicyStep(ecAcc, d, b0, e0, first, maxExamples);

    opts.onDecision?.({
      decision_id: d.decision_id,
      created_at: d.created_at,
      task_class: `${d.task.task_type}/${d.task.size}/${d.task.risk}`,
      baseline: `${b0.model_key}@${b0.effort}`,
      learning: `${l0.model_key}@${l0.effort}`,
      expected_cost: `${e0.model_key}@${e0.effort}`,
      user:
        d.approval_choice && d.approval_choice !== "declined" && d.approval_model_key
          ? `${d.approval_model_key}@${d.approval_effort ?? "?"}`
          : null,
      outcome: first?.outcome ?? null,
      learning_changed: learnChanged,
      expected_cost_changed: ecChanged,
    });
  }

  // Final Bayesian summary over all effective attempts at `now`.
  const allRows: DetailedOutcomeRow[] = effectiveAttempts.map((a) => ({
    providerInstanceId: a.providerInstanceId,
    model: a.model,
    effort: a.effort,
    task_type: a.task_type,
    risk: a.risk,
    outcome: a.effOutcome,
    created_at: a.created_at,
    finished_at: a.finished_at,
  }));
  const finalBayesian = buildBayesianStats(allRows, { now, halfLifeDays: bcfg.decay_half_life_days });
  const learnedCells = Object.values(finalBayesian.cells).filter(
    (c) => c.n >= cfg.policy.min_outcomes_for_learning,
  ).length;
  const blockedCount = effectiveAttempts.filter((a) => a.effOutcome === "blocked").length;

  const dataset: LearningEvalReport["dataset"] = {
    decisions: decisions.length,
    compared_decisions: comparedDecisions,
    finished_attempts: effectiveAttempts.length,
    non_blocked_attempts: effectiveAttempts.length - blockedCount,
    blocked_attempts: blockedCount,
    uncleaned_technical_failures: simulateCleanup ? 0 : uncleanedTech,
    learned_cells: learnedCells,
    total_cells: Object.keys(finalBayesian.cells).length,
  };

  const calibration: LearningEvalReport["calibration"] = {
    legacy_fit: finalizeCal(calLegacy),
    calibrated_prior: finalizeCal(calPrior),
    bayesian_cell: finalizeCal(calCell),
    bayesian_hierarchical: finalizeCal(calHier),
  };

  const policies: LearningEvalReport["policies"] = {
    bayesian_learning: finalizePolicy(learnAcc),
    bayesian_expected_cost: finalizePolicy(ecAcc),
  };

  return {
    evaluated_at: now.toISOString(),
    simulated_cleanup: simulateCleanup,
    dataset,
    calibration,
    policies,
    bayesian_by_model_task: summarizeBayesianModelTasks(cfg, finalBayesian),
    readiness: evaluateReadiness(cfg, dataset, calibration, policies),
  };
}
