import { randomUUID } from "node:crypto";
import { currentWarning, renderCard, resolveLanguage } from "./card.ts";
import { tokenHistoryKey, type TokenHistoryCell } from "./forecast.ts";
import { bayesianCandidateUpdate, bayesianStatsFromCells, modelTaskKey, type BayesianStats } from "./learning.ts";
import type { StatsCell } from "./store.ts";
import {
  EFFORTS,
  type Candidate,
  type CurrentCheck,
  type DelegateTarget,
  type Effort,
  type ModelConfig,
  type PoolStatus,
  type ProviderConfig,
  type Recommendation,
  type RouterConfig,
  type ShadowInfo,
  type ShadowVariant,
  type TaskInput,
} from "./types.ts";

export interface RouteContext {
  now: Date;
  pools: Record<string, PoolStatus>;
  /** Own outcome statistics keyed by `statsKey`; empty = no learning. */
  stats: Record<string, StatsCell>;
  /** Phase 8: hierarchical Bayesian outcome buckets (exact cell + model×task_type); derived from `stats` if omitted. */
  bayesian?: BayesianStats;
  /** Phase 6 (L4): observed median tokens per `size|effort` from finished attempts with `actual_tokens`. */
  tokenHistory?: Record<string, TokenHistoryCell>;
  decisionId?: string;
  /** Rank by expected cost (incl. a possible escalation) instead of the single-attempt estimate. */
  expectedCost?: boolean;
}

const modelByKey = (cfg: RouterConfig, key: string) => cfg.models.find((m) => m.key === key);
/** Rounding for display only (card text, reasons, tool responses); ranking always uses full precision. */
export const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

/** Key of one cell of own outcome statistics: instance × model × effort × task type × risk. */
export const statsKey = (instanceId: string, model: string, effort: string, taskType: string, risk: string) =>
  `${instanceId}|${model}|${effort}|${taskType}|${risk}`;
const effortIndex = (e: Effort) => EFFORTS.indexOf(e);

/** Normalised (0..1) score of one benchmark value relative to the leaderboard reference. */
export function normaliseScore(scale: "percent" | "elo", value: number, reference: number): number {
  if (scale === "elo") return Math.min(1, Math.max(0, 1 - (reference - value) / 400));
  return Math.min(1, Math.max(0, value / reference));
}

/** Task-specific quality of a model at its best effort, in 0..1 (1 = best known model). */
export function modelQuality(cfg: RouterConfig, m: ModelConfig, taskType: TaskInput["task_type"]) {
  const weights = cfg.task_benchmarks[taskType];
  const measured: string[] = [];
  const derived: string[] = [];
  const dated: Array<{ benchmark: string; date: string }> = [];
  const imputed: string[] = [];
  let sum = 0;
  let wsum = 0;
  for (const [bkey, w] of Object.entries(weights)) {
    const def = cfg.benchmarks[bkey];
    const entry = cfg.scores[m.family]?.[bkey];
    let q: number;
    if (def && entry) {
      const norm = normaliseScore(def.scale, entry.value, def.reference);
      const sw = cfg.policy.source_weight[entry.kind] ?? 0.5;
      // Vendor and derived scores are shrunk towards the prior; independent ones are trusted more.
      q = sw * norm + (1 - sw) * m.prior;
      (entry.kind === "derived" ? derived : measured).push(`${bkey} ${entry.value} (${entry.kind}, ${entry.date})`);
      dated.push({ benchmark: bkey, date: entry.date });
    } else {
      q = m.prior * cfg.policy.imputed_penalty;
      imputed.push(bkey);
    }
    sum += w * q;
    wsum += w;
  }
  const quality = wsum ? sum / wsum : m.prior;
  const imputedShare = wsum ? imputed.reduce((a, b) => a + (weights[b] ?? 0), 0) / wsum : 1;
  return { quality, measured, derived, dated, imputed, imputedShare };
}

/** Scores among `dated` older than `maxAgeDays` at `now` (or without a valid date), as "benchmark (date)". */
export function staleScores(
  dated: Array<{ benchmark: string; date: string }>,
  now: Date,
  maxAgeDays: number,
): string[] {
  return dated
    .filter(({ date }) => {
      const t = Date.parse(date);
      return Number.isNaN(t) || (now.getTime() - t) / 86_400_000 > maxAgeDays;
    })
    .map(({ benchmark, date }) => `${benchmark} (${date || "?"})`);
}

/**
 * Safety margin for the reserve check: wider for manual reports and old values. Unknown pools get 0
 * because the reserve check only applies to pools whose remaining share is known.
 */
export function quotaMargin(cfg: RouterConfig, pool: PoolStatus, now: Date): number {
  if (!pool.known) return 0;
  const q = cfg.policy.quota_margin;
  const base = !pool.source || pool.source === "manual" ? q.manual : q.auto;
  const t = pool.reported_at ? Date.parse(pool.reported_at) : NaN;
  const hours = Number.isNaN(t) ? Infinity : Math.max(0, (now.getTime() - t) / 3_600_000);
  return Math.min(q.max, base + q.per_hour * hours);
}

/** Instance ids of the other configured providers. */
export const otherInstances = (cfg: RouterConfig, p: ProviderConfig): Set<string> =>
  new Set([
    ...Object.values(cfg.providers)
      .filter((x) => x.key !== p.key)
      .map((x) => x.providerInstanceId),
    ...(cfg.catalog.inventory?.disabled ?? []),
    ...(cfg.catalog.inventory?.runnable ?? [])
      .filter((a) => a.providerInstanceId !== p.providerInstanceId)
      .map((a) => a.providerInstanceId),
  ]);

/** delegate_task target; a model with `effort_slugs` (Antigravity Flash) gets effort through the slug and no effort option. */
export function buildTarget(
  cfg: RouterConfig,
  provider: ProviderConfig,
  instanceId: string,
  m: Pick<ModelConfig, "model" | "effort_slugs" | "effort_option_id">,
  effort: Effort,
): DelegateTarget {
  const slug = m.effort_slugs?.[effort];
  if (slug) return { providerInstanceId: instanceId, model: slug, options: cfg.options_format === "object" ? {} : [] };
  const model = m.model;
  const option = m.effort_option_id ?? provider.effort_option_id;
  const value = provider.effort_values[effort] ?? effort;
  const options = cfg.options_format === "object" ? { [option]: value } : [{ id: option, value }];
  return { providerInstanceId: instanceId, model, options };
}

/**
 * Resolves the provider instance id, honouring `available` from orchestrator_capabilities.
 * `available: undefined` means "not checked" (configured instance, unverified); `available: []` means
 * "checked, nothing is runnable" and yields null for every model.
 */
export function resolveInstance(
  m: ModelConfig,
  p: ProviderConfig,
  task: Pick<TaskInput, "available">,
  /** Instance ids configured for other providers: never borrowed by the driver fallback (their quota is another pool). */
  taken: ReadonlySet<string> = new Set(),
): string | null {
  if (task.available === undefined) return p.providerInstanceId;
  const slugs = new Set([m.model, ...Object.values(m.effort_slugs ?? {})]);
  const sameModel = task.available.filter((a) => a.canRunChildTask !== false && slugs.has(a.model));
  const exact = sameModel.find(
    (a) => a.providerInstanceId === p.providerInstanceId && (!a.driverKind || a.driverKind === p.driver_kind),
  );
  if (exact) return exact.providerInstanceId;
  const byDriver = sameModel.find(
    (a) => a.driverKind && a.driverKind === p.driver_kind && !taken.has(a.providerInstanceId),
  );
  return byDriver ? byDriver.providerInstanceId : null;
}

function resolveAvailability(
  m: ModelConfig,
  p: ProviderConfig,
  task: Pick<TaskInput, "available">,
  instanceId: string,
): Candidate["availability"] {
  if (task.available === undefined) return "unverified";
  const slugs = new Set([m.model, ...Object.values(m.effort_slugs ?? {})]);
  const match =
    task.available.find((a) => slugs.has(a.model) && a.providerInstanceId === instanceId) ??
    task.available.find((a) => slugs.has(a.model) && a.driverKind === p.driver_kind);
  return match?.availability ?? "verified";
}

/** Estimated tokens and API-equivalent USD of one attempt of model `m` at `effort`. */
export function estimateCost(
  cfg: RouterConfig,
  m: ModelConfig,
  size: TaskInput["size"],
  effort: Effort,
  tokenHistory?: Record<string, TokenHistoryCell>,
) {
  let tokens = Math.round(cfg.est_tokens[size] * cfg.effort_token_multiplier[effort]);
  const cell = tokenHistory?.[tokenHistoryKey(size, effort)];
  if (cell && cell.n >= 5) {
    tokens = Math.round((5 * tokens + cell.n * cell.median_tokens) / (5 + cell.n));
  }
  const perM = cfg.input_share * m.price.input + (1 - cfg.input_share) * m.price.output;
  return { tokens, usd: (tokens / 1e6) * perM };
}

const CURRENT_FIELDS = ["providerInstanceId", "model", "effort"] as const;

/** Compares `current` (the caller's claim) with `thread_state` (what t3_thread_read reported). Null when `current` is absent. */
export function verifyCurrent(
  current: TaskInput["current"],
  threadState: TaskInput["thread_state"],
): CurrentCheck | null {
  const given = CURRENT_FIELDS.filter((f) => current?.[f]);
  if (!given.length) return null;
  const mismatches: CurrentCheck["mismatches"] = [];
  let unknown = 0;
  for (const f of given) {
    const actual = threadState?.[f];
    if (!actual) unknown++;
    else if (actual !== current![f]) mismatches.push({ field: f, current: String(current![f]), actual });
  }
  if (mismatches.length) return { status: "mismatch", mismatches };
  return { status: unknown ? "unverified" : "verified", mismatches: [] };
}

/**
 * `current` is trusted for same_as_current only when the thread data confirms it (`verified`).
 * An `unverified` current counts only after the user confirmed the thread (`confirmed`); a `mismatch` never does.
 */
export function trustedCurrent(task: TaskInput, confirmed = false): TaskInput["current"] {
  const status = task.current_check?.status;
  return status === "verified" || (status === "unverified" && confirmed) ? task.current : undefined;
}

/** The current thread can do the work itself only if instance, model and effort are all known and equal. */
export function sameAsCurrent(
  current: TaskInput["current"],
  instanceId: string,
  model: string,
  effort: Effort,
): boolean {
  return (
    !!current?.providerInstanceId &&
    !!current.model &&
    !!current.effort &&
    current.providerInstanceId === instanceId &&
    current.model === model &&
    current.effort === effort
  );
}

export function thresholdFor(cfg: RouterConfig, task: TaskInput): number {
  const t =
    cfg.thresholds[task.risk] +
    (cfg.size_threshold_shift[task.size] ?? 0) +
    (cfg.task_threshold_shift[task.task_type] ?? 0);
  return round(Math.min(0.99, Math.max(0.3, t)), 3);
}

export function recommend(cfg: RouterConfig, input: TaskInput, ctx: RouteContext): Recommendation {
  const currentCheck = verifyCurrent(input.current, input.thread_state);
  const task: TaskInput = currentCheck ? { ...input, current_check: currentCheck } : input;
  const profile = task.profile ?? cfg.profile;
  const weights = cfg.profiles[profile];
  const threshold = thresholdFor(cfg, task);
  const needs = task.needs ?? [];
  const excluded: Recommendation["excluded"] = [];
  const warnings: string[] = [];
  const maxEffortIdx = effortIndex(cfg.policy.max_effort);
  const bayesian = ctx.bayesian ?? bayesianStatsFromCells(ctx.stats);

  type Draft = Omit<Candidate, "rank" | "utility" | "reasons"> & {
    pressure: number;
    imputedShare: number;
    share: number;
  };
  const drafts: Draft[] = [];
  const fallbacks: Draft[] = [];

  for (const m of cfg.models) {
    const p = cfg.providers[m.provider];
    if (!m.enabled) continue;
    if (
      task.exclude_providers?.some((key) => key === m.provider || key === p.providerInstanceId || key === p.driver_kind)
    ) {
      excluded.push({ model_key: m.key, reason: "provider excluded by request" });
      continue;
    }
    const missing = needs.filter((n) => !m.capabilities.includes(n));
    if (missing.length) {
      excluded.push({ model_key: m.key, reason: `missing capability: ${missing.join(", ")}` });
      continue;
    }
    const instanceId = resolveInstance(m, p, task, otherInstances(cfg, p));
    if (!instanceId) {
      excluded.push({ model_key: m.key, reason: "not offered by orchestrator_capabilities" });
      continue;
    }
    const localSource =
      task.available === undefined && cfg.catalog.inventory?.local?.[instanceId]?.includes(m.model)
        ? cfg.catalog.instances.find((i) => i.id === instanceId && i.status === "ready")?.source
        : undefined;
    const pool = ctx.pools[m.pool];
    if (pool.rate_limited) {
      excluded.push({ model_key: m.key, reason: `pool ${m.pool} rate-limited until ${pool.rate_limited_until}` });
      continue;
    }
    if (pool.remaining <= 0.0001) {
      excluded.push({ model_key: m.key, reason: `pool ${m.pool} exhausted` });
      continue;
    }
    const reserve = pool.forecast?.effective_reserve ?? cfg.pools[m.pool].reserve;
    const margin = quotaMargin(cfg, pool, ctx.now);
    const effectiveBudget = pool.forecast?.effective_budget_usd ?? cfg.pools[m.pool].window_budget_usd;
    const pressureMult = pool.forecast?.pressure_multiplier ?? 1;
    if (task.risk === "high" && m.prior < cfg.policy.high_risk_min_prior) {
      excluded.push({
        model_key: m.key,
        reason: `prior ${m.prior} < high_risk_min_prior ${cfg.policy.high_risk_min_prior}`,
      });
      continue;
    }

    const base = modelQuality(cfg, m, task.task_type);
    const stale = staleScores(base.dated, ctx.now, cfg.data_stale_after_days);
    const curve = { ...cfg.default_effort_curve, ...(m.effort_curve ?? {}) };
    // Weak models: if `weak_max_effort` is not enough, escalate the model rather than the effort.
    const capIdx =
      m.prior < cfg.policy.weak_prior_below
        ? Math.min(maxEffortIdx, effortIndex(cfg.policy.weak_max_effort))
        : maxEffortIdx;
    const efforts = m.efforts
      .filter(
        (e) =>
          effortIndex(e) <= capIdx &&
          (!m.effort_slugs ||
            !task.available ||
            task.available.some(
              (a) => a.providerInstanceId === instanceId && (a.model === m.model || a.model === m.effort_slugs?.[e]),
            )),
      )
      .sort((a, b) => effortIndex(a) - effortIndex(b));
    if (!efforts.length) {
      excluded.push({ model_key: m.key, reason: `no effort within policy.max_effort=${cfg.policy.max_effort}` });
      continue;
    }

    // Fit and p_success at one effort: Bayesian Beta-Binomial update over calibrated prior + exact cell
    // (with leave-cell-out model×task_type sibling pooling for p_success only; fit stays strictly cell-isolated).
    const mtCell = bayesian.by_model_task[modelTaskKey(instanceId, m.model, task.task_type)];
    const fitAt = (e: Effort) =>
      bayesianCandidateUpdate(cfg, {
        fitPrior: base.quality * (curve[e] ?? 1),
        threshold,
        exactCell: bayesian.cells[statsKey(instanceId, m.model, e, task.task_type, task.risk)],
        modelTaskCell: mtCell,
      });

    const make = (effort: Effort, below: boolean): Draft => {
      const { tokens, usd } = estimateCost(cfg, m, task.size, effort, ctx.tokenHistory);
      const share = usd / Math.max(effectiveBudget, 0.01);
      const pressure = Math.min(1, (share / Math.max(pool.remaining, 0.05)) * pressureMult);
      const { fit, p_success, learned, bayesian: bayesEst } = fitAt(effort);
      return {
        model_key: m.key,
        label: m.label,
        provider: p.label,
        family: m.family,
        effort,
        target: buildTarget(cfg, p, instanceId, m, effort),
        fit,
        threshold,
        below_threshold: below,
        est_tokens: tokens,
        est_api_usd: usd,
        exp_api_usd: usd,
        p_success,
        pool: {
          key: m.pool,
          label: pool.label,
          remaining: pool.remaining,
          known: pool.known,
          remaining_after: Math.max(0, pool.remaining - share),
          margin,
        },
        evidence: {
          measured: base.measured,
          derived: base.derived,
          imputed: base.imputed,
          stale,
          learned,
          bayesian: bayesEst,
          availability_source:
            task.available === undefined
              ? (localSource ?? "config")
              : (task.available.find(
                  (a) =>
                    a.providerInstanceId === instanceId &&
                    (a.model === m.model || a.model === m.effort_slugs?.[effort]),
                )?.availabilitySource ?? "orchestrator_capabilities"),
          price_sources: [...new Set(["price.input", "price.output"].map((k) => m.origin?.[k]?.source ?? "yaml"))],
          ...(m.provisional ? { provisional_prior: m.prior } : {}),
          pending:
            !!cfg.catalog.inventory &&
            cfg.catalog_refresh.enabled &&
            base.imputed.some(
              (k) =>
                cfg.benchmarks[k]?.sync &&
                !cfg.catalog.benchmark_sources?.[k]?.review &&
                !Object.hasOwn(cfg.catalog.benchmark_sources?.[k]?.matches ?? {}, m.family),
            ),
        },
        same_as_current: sameAsCurrent(trustedCurrent(task), instanceId, m.effort_slugs?.[effort] ?? m.model, effort),
        availability: localSource ? "inferred" : resolveAvailability(m, p, task, instanceId),
        pressure,
        imputedShare: base.imputedShare,
        share,
      };
    };

    // The reserve is checked against the remaining share *after* this task, minus a margin for estimate error.
    const breaksReserve = (d: Draft) =>
      task.risk !== "high" && pool.known && pool.remaining - d.share - margin < reserve;
    const reserveReason = (d: Draft) =>
      `pool ${m.pool} would drop below reserve: ${round(pool.remaining)} − task ${round(d.share)} − margin ${round(margin)} = ` +
      `${round(pool.remaining - d.share - margin)} < ${reserve}, kept for high-risk tasks`;

    // Minimal effort that clears the threshold.
    const minEffort = efforts.find((e) => fitAt(e).fit >= threshold);
    const draft = make(minEffort ?? efforts[efforts.length - 1], !minEffort);
    if (breaksReserve(draft)) {
      excluded.push({ model_key: m.key, reason: reserveReason(draft) });
      continue;
    }
    if (minEffort) drafts.push(draft);
    else {
      fallbacks.push(draft);
      excluded.push({
        model_key: m.key,
        reason: `fit ${round(draft.fit)} at ${draft.effort} < threshold ${threshold}`,
      });
    }
  }

  // fallback_only models (same family via another subscription) are used only if the primary route is unavailable.
  const primaryFamilies = new Set(
    drafts.filter((d) => !modelByKey(cfg, d.model_key)?.fallback_only).map((d) => d.family),
  );
  let finalists = drafts.filter((d) => {
    const keep = !(modelByKey(cfg, d.model_key)?.fallback_only && primaryFamilies.has(d.family));
    if (!keep)
      excluded.push({ model_key: d.model_key, reason: "fallback_only: primary route for this model is available" });
    return keep;
  });
  const lang = resolveLanguage(cfg.language, task.language);
  const ru = lang === "ru";
  if (!finalists.length && fallbacks.length) {
    fallbacks.sort((a, b) => b.fit - a.fit);
    finalists = fallbacks.slice(0, 1);
    warnings.push(
      ru
        ? "Ни одна модель не проходит порог — показан сильнейший доступный вариант. Нужна явная проверка пользователем."
        : "No model clears the threshold — showing the strongest available option. Requires explicit user review.",
    );
  }

  // Expected cost of the whole task: if this attempt fails, the user escalates to the strongest finalist
  // (or retries the same model if it already is the strongest).
  const strongest = [...finalists].sort((a, b) => b.fit - a.fit || b.est_api_usd - a.est_api_usd)[0];
  for (const d of finalists)
    d.exp_api_usd = d.est_api_usd + (1 - d.p_success) * (strongest?.est_api_usd ?? d.est_api_usd);

  // Utility among adequate candidates: extra quality above the threshold saturates quickly,
  // cost is compared on a log scale (10× cheaper matters, 5% cheaper does not).
  const costOf = (d: Draft) => Math.max(ctx.expectedCost ? d.exp_api_usd : d.est_api_usd, 0.001);
  const minUsd = Math.min(...finalists.map(costOf));
  const span = Math.log(Math.max(cfg.policy.cost_log_span, 1.0001));
  const scored = finalists.map((d) => {
    const headroom = Math.min(1, Math.max(0, (d.fit - threshold) / cfg.policy.headroom_scale));
    const costTerm = Math.min(1, Math.log(costOf(d) / minUsd) / span);
    const utility =
      weights.quality * headroom -
      weights.cost * costTerm -
      weights.quota * d.pressure -
      cfg.policy.uncertainty_penalty * d.imputedShare;
    return { ...d, utility };
  });
  scored.sort((a, b) => b.utility - a.utility || b.fit - a.fit);

  // One candidate per model family (e.g. Claude via Claude Pro vs via Antigravity): keep the best.
  const seen = new Set<string>();
  const unique = scored.filter((d) => (seen.has(d.family) ? false : (seen.add(d.family), true)));

  const bestFit = Math.max(...unique.map((d) => d.fit), 0);
  const leader = [...unique].sort((a, b) => b.fit - a.fit)[0];
  const candidates: Candidate[] = unique.slice(0, 3).map((d, i) => {
    const reasons: string[] = [];
    if (!d.below_threshold) {
      reasons.push(
        ru
          ? `минимальный effort, проходящий порог ${threshold}: ${d.effort} (fit ${round(d.fit)})`
          : `minimal effort that clears threshold ${threshold}: ${d.effort} (fit ${round(d.fit)})`,
      );
    }
    const ratio = d.est_api_usd > 0 && leader ? round(leader.est_api_usd / d.est_api_usd, 1) : 0;
    if (i === 0 && leader && leader.model_key !== d.model_key && ratio > 1.1) {
      reasons.push(
        ru
          ? `лидер по качеству — ${leader.label} (fit ${round(leader.fit)}), но ~в ${ratio}× дороже/тяжелее для лимита`
          : `quality leader is ${leader.label} (fit ${round(leader.fit)}) but ~${ratio}× more expensive`,
      );
    }
    if (d.fit === bestFit && i === 0) reasons.push(ru ? "лучший fit среди кандидатов" : "best fit among candidates");
    if (d.pool.known && d.pool.remaining < 0.35)
      reasons.push(ru ? `мало лимита в ${d.pool.label}` : `low quota left in ${d.pool.label}`);
    if (d.evidence.imputed.length)
      reasons.push(
        ru
          ? `нет данных по: ${d.evidence.imputed.join(", ")} — использован приор`
          : `no data for: ${d.evidence.imputed.join(", ")} — prior used`,
      );
    if (d.evidence.learned)
      reasons.push(
        ru
          ? `учтена ваша статистика: n=${d.evidence.learned.n}, p_успех=${round(d.p_success)} (score=${round(d.evidence.learned.score)})`
          : `your history applied: n=${d.evidence.learned.n}, p_success=${round(d.p_success)} (score=${round(d.evidence.learned.score)})`,
      );
    const { pressure: _p, imputedShare: _i, share: _s, ...rest } = d;
    return { ...rest, rank: i + 1, reasons };
  });

  // Incomplete targets never enter scoring. Mention relevant ones even on an empty card.
  const pending = cfg.catalog.discovery.filter(
    (d) => d.missing.length && task.available?.some((a) => a.providerInstanceId === d.instance && a.model === d.model),
  );
  if (pending.length)
    warnings.push(
      ru
        ? `Для ${pending.length} моделей не хватает параметров запуска или цены. Подробности в router_status.catalog.discovery.`
        : `${pending.length} model(s) lack execution metadata or a price. See router_status.catalog.discovery.`,
    );
  // Global warnings.
  if (task.available === undefined) {
    if (candidates.some((c) => c.availability === "unverified"))
      warnings.push(
        ru
          ? "Список available не передан. Для моделей без локальных данных доступность не проверена."
          : "No `available` list supplied. Candidates lacking local evidence are unverified.",
      );
  } else if (!task.available.length) {
    warnings.push(
      ru
        ? "orchestrator_capabilities не вернул ни одной модели, способной выполнить дочернюю задачу: делегировать некому."
        : "orchestrator_capabilities returned no model that can run a child task: there is nothing to delegate to.",
    );
  }
  // Age of each score that actually fed a candidate in the card, not the file-wide `as_of`.
  const stale = candidates
    .filter((c) => c.evidence.stale.length)
    .map((c) => `${c.label} — ${c.evidence.stale.join(", ")}`);
  if (stale.length) {
    warnings.push(
      ru
        ? `Устарели оценки, повлиявшие на выбор (старше ${cfg.data_stale_after_days} дн.): ${stale.join("; ")}.`
        : `Scores behind this choice are older than ${cfg.data_stale_after_days} days: ${stale.join("; ")}.`,
    );
  }
  const unknownPools = [...new Set(candidates.filter((c) => !c.pool.known).map((c) => c.pool.label))];
  if (unknownPools.length) {
    warnings.push(
      ru
        ? `Остаток лимита неизвестен: ${unknownPools.join(", ")}. Сообщите его через update_quota для точного выбора.`
        : `Remaining quota unknown: ${unknownPools.join(", ")}. Report it with update_quota.`,
    );
  }
  const topPool = candidates[0] ? ctx.pools[candidates[0].pool.key] : undefined;
  if (
    topPool?.forecast?.will_exhaust_before_reset &&
    topPool.forecast.hours_to_exhaustion !== null &&
    topPool.forecast.hours_to_reset !== null
  ) {
    const f = topPool.forecast;
    warnings.push(
      ru
        ? `Высокий темп расхода ${topPool.label}: при текущем темпе (~$${f.usd_per_hour}/ч) лимит закончится через ~${f.hours_to_exhaustion} ч, раньше сброса (~${f.hours_to_reset} ч).`
        : `High burn rate on ${topPool.label}: at ~$${f.usd_per_hour}/h quota may run out in ~${f.hours_to_exhaustion}h, before reset (~${f.hours_to_reset}h).`,
    );
  }
  if (currentCheck && currentCheck.status !== "verified") warnings.push(currentWarning(lang, currentCheck));
  if (task.current?.providerInstanceId) {
    const cur = Object.values(cfg.providers).find((p) => p.providerInstanceId === task.current?.providerInstanceId);
    if (cur && !cur.can_orchestrate) {
      // An unverified or contradicted `current` is only a claim: flag it instead of stating it as fact.
      const claimed = currentCheck && currentCheck.status !== "verified";
      warnings.push(
        ru
          ? `Текущий провайдер (${cur.label})${claimed ? " (по непроверенному `current`)" : ""} может не иметь delegate_task — переключите модель треда вручную.`
          : `Current provider (${cur.label})${claimed ? " (per unverified `current`)" : ""} may lack delegate_task — switch the thread model manually.`,
      );
    }
  }

  const rec: Recommendation = {
    decision_id: ctx.decisionId ?? randomUUID(),
    task,
    profile,
    threshold,
    candidates,
    excluded,
    warnings,
    card_markdown: "",
  };
  rec.card_markdown = renderCard(cfg, rec, lang);
  return rec;
}

function variant(rec: Recommendation, real: Recommendation): ShadowVariant {
  const top = rec.candidates[0];
  const realTop = real.candidates[0];
  return {
    top: top ? { model_key: top.model_key, effort: top.effort } : null,
    changed:
      (top?.model_key ?? null) !== (realTop?.model_key ?? null) || (top?.effort ?? null) !== (realTop?.effort ?? null),
    learned_cells: rec.candidates.filter((c) => c.evidence.learned).length,
    candidates: rec.candidates.map((c) => ({
      rank: c.rank,
      model_key: c.model_key,
      effort: c.effort,
      fit: c.fit,
      est_api_usd: c.est_api_usd,
      exp_api_usd: c.exp_api_usd,
      utility: c.utility,
    })),
  };
}

/**
 * Recommendation as configured in `learning`: own history and expected cost change the card only in
 * `active` mode; in `shadow` mode the alternative ranking is computed in parallel and kept in `rec.shadow`
 * so the pilot can show in which tasks it would have changed the choice.
 */
export function routeTask(cfg: RouterConfig, task: TaskInput, ctx: RouteContext): Recommendation {
  const learnActive = cfg.learning.mode === "active";
  const costActive = cfg.learning.expected_cost === "active";
  const stats = learnActive ? ctx.stats : {};
  const bayesian = learnActive ? ctx.bayesian : undefined;
  const decisionId = ctx.decisionId ?? randomUUID();
  const real = recommend(cfg, task, { ...ctx, decisionId, stats, bayesian, expectedCost: costActive });
  const shadow: ShadowInfo = {
    learning_mode: cfg.learning.mode,
    expected_cost_mode: cfg.learning.expected_cost,
    variants: {},
  };
  if (!learnActive)
    shadow.variants.learning = variant(
      recommend(cfg, task, { ...ctx, decisionId, stats: ctx.stats, bayesian: ctx.bayesian, expectedCost: costActive }),
      real,
    );
  if (cfg.learning.expected_cost === "shadow")
    shadow.variants.expected_cost = variant(
      recommend(cfg, task, { ...ctx, decisionId, stats, bayesian, expectedCost: true }),
      real,
    );
  real.shadow = shadow;
  return real;
}
