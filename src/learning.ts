// Phase 8: Bayesian p_success estimation (hierarchical Beta-Binomial) and technical-failure cleanup.
import type {
  ActivationCriteria,
  BayesianConfig,
  BayesianEstimate,
  Outcome,
  RouterConfig,
} from "./types.ts";

/** Quality score per outcome; `blocked` is intentionally absent so external blockers never penalise model stats. */
export const OUTCOME_SCORE: Partial<Record<Outcome, number>> = {
  success: 1,
  corrected: 0.6,
  escalated: 0.2,
  failure: 0,
};

export const DEFAULT_BAYESIAN_CONFIG: BayesianConfig = {
  prior_at_threshold: 0.85,
  prior_slope: 8.0,
  sibling_weight: 0.35,
  sibling_max_n: 5,
  fit_adjustment_scale: 0.75,
  decay_half_life_days: 60,
};

export const DEFAULT_ACTIVATION_CRITERIA: ActivationCriteria = {
  min_finished_attempts: 100,
  min_learned_cells: 5,
  max_agreement_drop: 0.02,
  max_harmful_shift_rate: 0.25,
  max_cost_ratio: 1.1,
  require_clean_failures: true,
};

export function bayesianConfig(cfg?: Pick<RouterConfig, "learning">): BayesianConfig {
  return { ...DEFAULT_BAYESIAN_CONFIG, ...(cfg?.learning?.bayesian ?? {}) };
}

export function activationCriteria(cfg?: Pick<RouterConfig, "learning">): ActivationCriteria {
  return { ...DEFAULT_ACTIVATION_CRITERIA, ...(cfg?.learning?.activation ?? {}) };
}

/** Exact cell key: instance × model × effort × task type × risk. */
export const bayesianCellKey = (instanceId: string, model: string, effort: string, taskType: string, risk: string) =>
  `${instanceId}|${model}|${effort}|${taskType}|${risk}`;

/** Model × task_type key (within one provider instance) for empirical-Bayes sibling pooling. */
export const modelTaskKey = (instanceId: string, model: string, taskType: string) =>
  `${instanceId}|${model}|${taskType}`;

/** Provider instance × model key for coarse diagnostics. */
export const instanceModelKey = (instanceId: string, model: string) => `${instanceId}|${model}`;

// ---- Beta distribution math (pure TypeScript, zero dependencies) ------------------------------------

const LANCZOS_G = 7;
const LANCZOS_COEFFS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

/** Lanczos approximation of ln(Gamma(z)) for z > 0. */
export function logGamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const zm = z - 1;
  let x = LANCZOS_COEFFS[0];
  for (let i = 1; i < LANCZOS_COEFFS.length; i++) x += LANCZOS_COEFFS[i] / (zm + i);
  const t = zm + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Continued fraction for the regularized incomplete beta function (Numerical Recipes / Lentz). */
function betaCf(a: number, b: number, x: number): number {
  const MAX_ITER = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAX_ITER; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Regularized incomplete beta function I_x(a, b) = CDF of Beta(a, b) at x in [0, 1]. */
export function betaCdf(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (bt * betaCf(a, b, x)) / a;
  return 1 - (bt * betaCf(b, a, 1 - x)) / b;
}

/** Inverse CDF (quantile) of Beta(a, b) at probability p in [0, 1] via monotone bisection. */
export function betaQuantile(p: number, a: number, b: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 42; i++) {
    const mid = (lo + hi) / 2;
    if (betaCdf(mid, a, b) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Equal-tailed credible interval of Beta(alpha, beta) at `level` (default 95%). */
export function betaCredibleInterval(alpha: number, beta: number, level = 0.95): [number, number] {
  const tail = (1 - level) / 2;
  return [betaQuantile(tail, alpha, beta), betaQuantile(1 - tail, alpha, beta)];
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/**
 * Calibrated prior success probability from benchmark `fit` relative to the task `threshold`.
 * Replaces the raw `fit` proxy (which severely underestimated success on low-threshold tasks).
 */
export function priorSuccessProb(fit: number, threshold: number, bcfg: Partial<BayesianConfig> = {}): number {
  const base = clamp(bcfg.prior_at_threshold ?? DEFAULT_BAYESIAN_CONFIG.prior_at_threshold, 0.05, 0.98);
  const slope = bcfg.prior_slope ?? DEFAULT_BAYESIAN_CONFIG.prior_slope;
  const baseLogit = Math.log(base / (1 - base));
  return clamp(sigmoid(baseLogit + slope * (fit - threshold)), 0.05, 0.98);
}

// ---- Bayesian outcome aggregation -------------------------------------------------------------------

export interface DetailedOutcomeRow {
  providerInstanceId?: string;
  model?: string;
  effort?: string;
  task_type?: string;
  risk?: string;
  outcome?: string | null;
  created_at?: string | null;
  finished_at?: string | null;
}

export interface BayesianBucket {
  /** Unweighted count of non-blocked attempts. */
  n: number;
  /** Time-decayed effective count (equals `n` when decay is disabled or timestamps are absent). */
  eff_n: number;
  /** Time-decayed sum of outcome scores in [0, eff_n]. */
  successes: number;
  /** Time-decayed sum of (1 − outcome score) in [0, eff_n]. */
  failures: number;
  /** Time-decayed mean outcome score (successes / eff_n). */
  score: number;
  outcomes: { success: number; corrected: number; escalated: number; failure: number };
}

export interface BayesianStats {
  /** Exact 5-tuple cell: instance|model|effort|task_type|risk. */
  cells: Record<string, BayesianBucket>;
  /** Coarser model × task_type level within an instance: instance|model|task_type. */
  by_model_task: Record<string, BayesianBucket>;
  /** Coarsest instance × model level: instance|model. */
  by_model: Record<string, BayesianBucket>;
}

const DAY_MS = 86_400_000;

/** Exponential recency weight in (0, 1]; returns 1 when decay is disabled or dates are missing. */
export function decayWeight(timestamp: string | null | undefined, now: Date | undefined, halfLifeDays: number): number {
  if (!halfLifeDays || halfLifeDays <= 0 || !timestamp || !now) return 1;
  const t = Date.parse(timestamp);
  if (Number.isNaN(t)) return 1;
  const ageDays = Math.max(0, (now.getTime() - t) / DAY_MS);
  return Math.pow(0.5, ageDays / halfLifeDays);
}

function emptyBucket(): BayesianBucket {
  return {
    n: 0,
    eff_n: 0,
    successes: 0,
    failures: 0,
    score: 0,
    outcomes: { success: 0, corrected: 0, escalated: 0, failure: 0 },
  };
}

function addObservation(bucket: BayesianBucket, outcome: keyof BayesianBucket["outcomes"], score: number, w: number): void {
  bucket.n += 1;
  bucket.eff_n += w;
  bucket.successes += w * score;
  bucket.failures += w * (1 - score);
  bucket.score = bucket.eff_n > 0 ? bucket.successes / bucket.eff_n : 0;
  bucket.outcomes[outcome] += 1;
}

/**
 * Builds hierarchical Bayesian outcome buckets from finished executor rows.
 * `blocked` attempts are excluded automatically via `OUTCOME_SCORE`.
 */
export function buildBayesianStats(
  rows: DetailedOutcomeRow[],
  opts: { now?: Date; halfLifeDays?: number } = {},
): BayesianStats {
  const halfLife = opts.halfLifeDays ?? DEFAULT_BAYESIAN_CONFIG.decay_half_life_days;
  const cells: Record<string, BayesianBucket> = {};
  const by_model_task: Record<string, BayesianBucket> = {};
  const by_model: Record<string, BayesianBucket> = {};

  for (const r of rows) {
    const outcome = r.outcome as Outcome | undefined;
    const score = outcome ? OUTCOME_SCORE[outcome] : undefined;
    if (!r.providerInstanceId || !r.model || !r.effort || !r.task_type || !r.risk || score === undefined) continue;
    const key = outcome as keyof BayesianBucket["outcomes"];
    const w = decayWeight(r.finished_at ?? r.created_at, opts.now, halfLife);

    const ck = bayesianCellKey(r.providerInstanceId, r.model, r.effort, r.task_type, r.risk);
    const mk = modelTaskKey(r.providerInstanceId, r.model, r.task_type);
    const imk = instanceModelKey(r.providerInstanceId, r.model);

    addObservation((cells[ck] ??= emptyBucket()), key, score, w);
    addObservation((by_model_task[mk] ??= emptyBucket()), key, score, w);
    addObservation((by_model[imk] ??= emptyBucket()), key, score, w);
  }
  return { cells, by_model_task, by_model };
}

/**
 * Adapts flat exact-cell `StatsCell` records (used by legacy callers and isolated unit tests) into
 * `BayesianStats` without cross-effort/risk sibling pooling.
 */
export function bayesianStatsFromCells(stats: Record<string, { n: number; score: number }>): BayesianStats {
  const cells: Record<string, BayesianBucket> = {};
  for (const [k, v] of Object.entries(stats)) {
    const score = clamp(v.score, 0, 1);
    cells[k] = {
      n: v.n,
      eff_n: v.n,
      successes: v.n * score,
      failures: v.n * (1 - score),
      score,
      outcomes: { success: 0, corrected: 0, escalated: 0, failure: 0 },
    };
  }
  return { cells, by_model_task: {}, by_model: {} };
}

/**
 * Computes the conjugate Beta-Binomial posterior for one candidate at one effort:
 * - `p_success` combines the calibrated logistic prior `p_0(fit, threshold)`, leave-cell-out sibling
 *   evidence from the same `(instance, model, task_type)` (capped by `sibling_max_n`), and exact-cell evidence.
 * - `fit` is adjusted ONLY from exact-cell evidence (never siblings) and ONLY once `cell.n >= min_outcomes_for_learning`,
 *   shifting `fit` by the Bayesian residual `(p_cell − p_0) × fit_adjustment_scale` so models performing
 *   at or above expectation are never wrongly pushed below a high threshold.
 */
export function bayesianCandidateUpdate(
  cfg: Pick<RouterConfig, "policy" | "learning">,
  params: {
    fitPrior: number;
    threshold: number;
    exactCell?: BayesianBucket;
    modelTaskCell?: BayesianBucket;
  },
): {
  fit: number;
  p_success: number;
  learned?: { n: number; score: number };
  bayesian: BayesianEstimate;
} {
  const bcfg = bayesianConfig(cfg);
  const k = Math.max(0.01, cfg.policy.learning_prior_weight);
  const priorP = priorSuccessProb(params.fitPrior, params.threshold, bcfg);

  const cellN = params.exactCell?.n ?? 0;
  const cellEffN = params.exactCell?.eff_n ?? 0;
  const cellS = params.exactCell?.successes ?? 0;
  const cellF = params.exactCell?.failures ?? 0;

  // Exact-cell posterior (isolated from other efforts/risks/providers).
  const alphaCell = k * priorP + cellS;
  const betaCell = k * (1 - priorP) + cellF;
  const pCell = alphaCell / (alphaCell + betaCell);

  // Leave-cell-out sibling evidence at (instance, model, task_type) refines the p_success prior.
  const sibN = params.modelTaskCell ? Math.max(0, params.modelTaskCell.n - cellN) : 0;
  const sibEffN = params.modelTaskCell ? Math.max(0, params.modelTaskCell.eff_n - cellEffN) : 0;
  const sibS = params.modelTaskCell ? Math.max(0, params.modelTaskCell.successes - cellS) : 0;
  const wSib = sibEffN > 0 ? Math.min(bcfg.sibling_max_n, bcfg.sibling_weight * sibEffN) : 0;
  const sibRate = sibEffN > 0 ? clamp(sibS / sibEffN, 0, 1) : priorP;

  const alpha = k * priorP + wSib * sibRate + cellS;
  const beta = k * (1 - priorP) + wSib * (1 - sibRate) + cellF;
  const total = alpha + beta;
  const posteriorP = alpha / total;
  const sd = Math.sqrt((alpha * beta) / (total * total * (total + 1)));
  const [ciLow, ciHigh] = betaCredibleInterval(alpha, beta, 0.95);

  const learnedEnough = cellN >= cfg.policy.min_outcomes_for_learning;
  const fit = learnedEnough
    ? clamp(params.fitPrior + (pCell - priorP) * bcfg.fit_adjustment_scale, 0, 1.05)
    : params.fitPrior;

  return {
    fit,
    p_success: posteriorP,
    learned: learnedEnough ? { n: cellN, score: params.exactCell!.score } : undefined,
    bayesian: {
      prior_p: priorP,
      posterior_p: posteriorP,
      alpha,
      beta,
      sd,
      ci_low: ciLow,
      ci_high: ciHigh,
      cell_n: cellN,
      cell_eff_n: cellEffN,
      sibling_n: sibN,
    },
  };
}

export interface ModelTaskPosteriorRow {
  key: string;
  instance: string;
  model: string;
  task_type: string;
  n: number;
  eff_n: number;
  raw_score: number;
  prior_p: number;
  posterior_p: number;
  sd: number;
  ci_low: number;
  ci_high: number;
  outcomes: BayesianBucket["outcomes"];
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r2 = (x: number) => Math.round(x * 100) / 100;

/** Summarises Bayesian posterior `p_success` per (instance × model × task_type) for `get_stats` and CLI eval. */
export function summarizeBayesianModelTasks(
  cfg: Pick<RouterConfig, "policy" | "learning">,
  stats: BayesianStats,
): ModelTaskPosteriorRow[] {
  const bcfg = bayesianConfig(cfg);
  const k = Math.max(0.01, cfg.policy.learning_prior_weight);
  const priorP = clamp(bcfg.prior_at_threshold, 0.05, 0.98);
  const rows: ModelTaskPosteriorRow[] = [];
  for (const [key, b] of Object.entries(stats.by_model_task)) {
    const [instance, model, task_type] = key.split("|");
    const alpha = k * priorP + b.successes;
    const beta = k * (1 - priorP) + b.failures;
    const total = alpha + beta;
    const post = alpha / total;
    const sd = Math.sqrt((alpha * beta) / (total * total * (total + 1)));
    const [ciLow, ciHigh] = betaCredibleInterval(alpha, beta, 0.95);
    rows.push({
      key,
      instance,
      model,
      task_type,
      n: b.n,
      eff_n: r2(b.eff_n),
      raw_score: r3(b.score),
      prior_p: r3(priorP),
      posterior_p: r3(post),
      sd: r3(sd),
      ci_low: r3(ciLow),
      ci_high: r3(ciHigh),
      outcomes: { ...b.outcomes },
    });
  }
  return rows.sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
}

// ---- Technical / external failure classification and cleanup ----------------------------------------

export type TechnicalFailureCategory =
  | "dispatch_routing"
  | "tool_unavailable"
  | "quota_exhausted"
  | "interrupted"
  | "permission_or_env"
  | "missing_prerequisite";

export interface FailureClassification {
  technical: boolean;
  category?: TechnicalFailureCategory;
  reason?: string;
}

const TECHNICAL_FAILURE_RULES: Array<{
  category: TechnicalFailureCategory;
  reason: string;
  pattern: RegExp;
}> = [
  {
    category: "dispatch_routing",
    reason: "delegated child re-ran dispatch routing instead of executing the task",
    pattern:
      /re-ran dispatch routing|returned a new routing card|stopped at a new approval card|повторно запросил маршрутизацию|ожидаю выбор модели/i,
  },
  {
    category: "tool_unavailable",
    reason: "delegation tool unavailable or rejected by tool schema",
    pattern:
      /delegate_task.*(unavailable|not found|не найден)|toolsearch не нашёл|rejected by schema/i,
  },
  {
    category: "quota_exhausted",
    reason: "provider quota or rate limit hit before task completion",
    pattern:
      /quota reached|failed on .*quota|rate[- ]?limit(ed)?|usage limit reached|лимит .*исчерпан/i,
  },
  {
    category: "interrupted",
    reason: "child execution was cancelled or interrupted externally",
    pattern:
      /interrupted before|stopped by a thread stop|task_cancel|was cancelled|бы[лл]а? остановлен/i,
  },
  {
    category: "permission_or_env",
    reason: "blocked by permissions, hooks, missing credentials, or environment access",
    pattern:
      /denied by permission|permission system|хук блокирует|blocked before launch|заблокирован[аыо]?:|no\s+\S*\s*db access|token not configured|missing (credentials|access|staging)|refused to let .*\.env/i,
  },
  {
    category: "missing_prerequisite",
    reason: "blocked by wrong premise, missing prerequisite component/data, or hardware limits",
    pattern:
      /premise wrong|insufficient_memory|нельзя собрать из данных|без изменения backend|нужно решение владельца|no cloud adapter|scenarios undefined|no direct-cloud runner|case definitions conflict|not implemented.*conflict/i,
  },
];

/**
 * Classifies an attempt's `note` to detect technical/external failures that were logged as `failure`
 * before the `blocked` outcome existed (schema v4). Genuine model quality failures return `{ technical: false }`.
 */
export function classifyTechnicalFailure(note: string | null | undefined): FailureClassification {
  if (!note || !note.trim()) return { technical: false };
  for (const rule of TECHNICAL_FAILURE_RULES) {
    if (rule.pattern.test(note)) {
      return { technical: true, category: rule.category, reason: rule.reason };
    }
  }
  return { technical: false };
}

export interface CleanupFailureItem {
  attempt_id: string;
  decision_id: string;
  created_at: string;
  model_key: string;
  effort: string;
  task_type: string;
  risk: string;
  category: TechnicalFailureCategory;
  reason: string;
}

export interface CleanupFailureReport {
  dry_run: boolean;
  scanned_failures: number;
  matched_technical: number;
  updated: number;
  kept_as_failure: number;
  by_category: Partial<Record<TechnicalFailureCategory, number>>;
  items: CleanupFailureItem[];
}

export interface FailureRowForCleanup {
  attempt_id: string;
  decision_id: string;
  created_at: string;
  model_key: string;
  effort: string;
  task_type: string;
  risk: string;
  note: string | null;
}

export interface FailureCleanupStore {
  failureAttempts(): FailureRowForCleanup[];
  reclassifyFailuresToBlocked(attemptIds: string[]): number;
}

/**
 * Scans all `outcome = 'failure'` executor attempts, classifies technical/external blockers, and
 * (when `dryRun` is false) reclassifies matching rows to `outcome = 'blocked'` atomically.
 * Safe to re-run (idempotent): already-blocked rows are not scanned.
 */
export function cleanupTechnicalFailures(
  store: FailureCleanupStore,
  opts: { dryRun?: boolean; onItem?: (item: CleanupFailureItem) => void } = {},
): CleanupFailureReport {
  const dryRun = opts.dryRun ?? true;
  const rows = store.failureAttempts();
  const items: CleanupFailureItem[] = [];
  const byCategory: Partial<Record<TechnicalFailureCategory, number>> = {};

  for (const r of rows) {
    const cls = classifyTechnicalFailure(r.note);
    if (!cls.technical || !cls.category || !cls.reason) continue;
    const item: CleanupFailureItem = {
      attempt_id: r.attempt_id,
      decision_id: r.decision_id,
      created_at: r.created_at,
      model_key: r.model_key,
      effort: r.effort,
      task_type: r.task_type,
      risk: r.risk,
      category: cls.category,
      reason: cls.reason,
    };
    items.push(item);
    byCategory[cls.category] = (byCategory[cls.category] ?? 0) + 1;
    opts.onItem?.(item);
  }

  const updated = !dryRun && items.length > 0 ? store.reclassifyFailuresToBlocked(items.map((x) => x.attempt_id)) : 0;

  return {
    dry_run: dryRun,
    scanned_failures: rows.length,
    matched_technical: items.length,
    updated,
    kept_as_failure: rows.length - items.length,
    by_category: byCategory,
    items,
  };
}
