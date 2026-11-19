import { randomUUID } from "node:crypto";
import { renderCard } from "./card.ts";
import type { StatsCell } from "./store.ts";
import {
  EFFORTS,
  type Candidate,
  type DelegateTarget,
  type Effort,
  type ModelConfig,
  type PoolStatus,
  type ProviderConfig,
  type Recommendation,
  type RouterConfig,
  type TaskInput,
} from "./types.ts";

export interface RouteContext {
  now: Date;
  pools: Record<string, PoolStatus>;
  stats: Record<string, StatsCell>;
  decisionId?: string;
}

const modelByKey = (cfg: RouterConfig, key: string) => cfg.models.find((m) => m.key === key);
const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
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
      measured.push(`${bkey} ${entry.value} (${entry.kind}, ${entry.date})`);
    } else {
      q = m.prior * cfg.policy.imputed_penalty;
      imputed.push(bkey);
    }
    sum += w * q;
    wsum += w;
  }
  const quality = wsum ? sum / wsum : m.prior;
  const imputedShare = wsum ? imputed.reduce((a, b) => a + (weights[b] ?? 0), 0) / wsum : 1;
  return { quality, measured, imputed, imputedShare };
}

function blendWithStats(cfg: RouterConfig, quality: number, cell: StatsCell | undefined) {
  if (!cell || cell.n < cfg.policy.min_outcomes_for_learning) return { quality, learned: undefined };
  const k = cfg.policy.learning_prior_weight;
  return { quality: (k * quality + cell.n * cell.score) / (k + cell.n), learned: { n: cell.n, score: round(cell.score) } };
}

export function buildTarget(cfg: RouterConfig, provider: ProviderConfig, instanceId: string, model: string, effort: Effort): DelegateTarget {
  const value = provider.effort_values[effort] ?? effort;
  const options =
    cfg.options_format === "object"
      ? { [provider.effort_option_id]: value }
      : [{ id: provider.effort_option_id, value }];
  return { providerInstanceId: instanceId, model, options };
}

/**
 * Resolves the provider instance id, honouring `available` from orchestrator_capabilities.
 * `available: undefined` means "not checked" (configured instance, unverified); `available: []` means
 * "checked, nothing is runnable" and yields null for every model.
 */
export function resolveInstance(m: ModelConfig, p: ProviderConfig, task: Pick<TaskInput, "available">): string | null {
  if (task.available === undefined) return p.providerInstanceId;
  const sameModel = task.available.filter((a) => a.model === m.model);
  const exact = sameModel.find((a) => a.providerInstanceId === p.providerInstanceId);
  if (exact) return exact.providerInstanceId;
  const byDriver = sameModel.find((a) => a.driverKind && a.driverKind === p.driver_kind);
  return byDriver ? byDriver.providerInstanceId : null;
}

/** Estimated tokens and API-equivalent USD of one attempt of model `m` at `effort`. */
export function estimateCost(cfg: RouterConfig, m: ModelConfig, size: TaskInput["size"], effort: Effort) {
  const tokens = Math.round(cfg.est_tokens[size] * cfg.effort_token_multiplier[effort]);
  const perM = cfg.input_share * m.price.input + (1 - cfg.input_share) * m.price.output;
  return { tokens, usd: (tokens / 1e6) * perM };
}

/** The current thread can do the work itself only if instance, model and effort are all known and equal. */
export function sameAsCurrent(current: TaskInput["current"], instanceId: string, model: string, effort: Effort): boolean {
  return !!current?.providerInstanceId && !!current.model && !!current.effort &&
    current.providerInstanceId === instanceId && current.model === model && current.effort === effort;
}

export function thresholdFor(cfg: RouterConfig, task: TaskInput): number {
  const t =
    cfg.thresholds[task.risk] +
    (cfg.size_threshold_shift[task.size] ?? 0) +
    (cfg.task_threshold_shift[task.task_type] ?? 0);
  return round(Math.min(0.99, Math.max(0.3, t)), 3);
}

export function recommend(cfg: RouterConfig, task: TaskInput, ctx: RouteContext): Recommendation {
  const profile = task.profile ?? cfg.profile;
  const weights = cfg.profiles[profile];
  const threshold = thresholdFor(cfg, task);
  const needs = task.needs ?? [];
  const excluded: Recommendation["excluded"] = [];
  const warnings: string[] = [];
  const maxEffortIdx = effortIndex(cfg.policy.max_effort);

  type Draft = Omit<Candidate, "rank" | "utility" | "reasons"> & { pressure: number; imputedShare: number };
  const drafts: Draft[] = [];
  const fallbacks: Draft[] = [];

  for (const m of cfg.models) {
    const p = cfg.providers[m.provider];
    if (!m.enabled) continue;
    if (task.exclude_providers?.includes(m.provider)) {
      excluded.push({ model_key: m.key, reason: "provider excluded by request" });
      continue;
    }
    const missing = needs.filter((n) => !m.capabilities.includes(n));
    if (missing.length) {
      excluded.push({ model_key: m.key, reason: `missing capability: ${missing.join(", ")}` });
      continue;
    }
    const instanceId = resolveInstance(m, p, task);
    if (!instanceId) {
      excluded.push({ model_key: m.key, reason: "not offered by orchestrator_capabilities" });
      continue;
    }
    const pool = ctx.pools[m.pool];
    if (pool.rate_limited) {
      excluded.push({ model_key: m.key, reason: `pool ${m.pool} rate-limited until ${pool.rate_limited_until}` });
      continue;
    }
    if (pool.remaining <= 0.0001) {
      excluded.push({ model_key: m.key, reason: `pool ${m.pool} exhausted` });
      continue;
    }
    const reserve = cfg.pools[m.pool].reserve;
    if (task.risk !== "high" && pool.known && pool.remaining < reserve) {
      excluded.push({ model_key: m.key, reason: `pool ${m.pool} below reserve (${round(pool.remaining)} < ${reserve}), kept for high-risk tasks` });
      continue;
    }
    if (task.risk === "high" && m.prior < cfg.policy.high_risk_min_prior) {
      excluded.push({ model_key: m.key, reason: `prior ${m.prior} < high_risk_min_prior ${cfg.policy.high_risk_min_prior}` });
      continue;
    }

    const base = modelQuality(cfg, m, task.task_type);
    const blended = blendWithStats(cfg, base.quality, ctx.stats[`${m.family}|${task.task_type}`]);
    const curve = { ...cfg.default_effort_curve, ...(m.effort_curve ?? {}) };
    // Weak models: if `weak_max_effort` is not enough, escalate the model rather than the effort.
    const capIdx = m.prior < cfg.policy.weak_prior_below ? Math.min(maxEffortIdx, effortIndex(cfg.policy.weak_max_effort)) : maxEffortIdx;
    const efforts = m.efforts.filter((e) => effortIndex(e) <= capIdx).sort((a, b) => effortIndex(a) - effortIndex(b));
    if (!efforts.length) {
      excluded.push({ model_key: m.key, reason: `no effort within policy.max_effort=${cfg.policy.max_effort}` });
      continue;
    }

    const make = (effort: Effort, fit: number, below: boolean): Draft => {
      const { tokens, usd } = estimateCost(cfg, m, task.size, effort);
      const share = usd / Math.max(cfg.pools[m.pool].window_budget_usd, 0.01);
      const pressure = Math.min(1, share / Math.max(pool.remaining, 0.05));
      return {
        model_key: m.key,
        label: m.label,
        provider: p.label,
        family: m.family,
        effort,
        target: buildTarget(cfg, p, instanceId, m.model, effort),
        fit: round(fit),
        threshold,
        below_threshold: below,
        est_tokens: tokens,
        est_api_usd: round(usd),
        pool: { key: m.pool, label: pool.label, remaining: round(pool.remaining), known: pool.known, remaining_after: round(Math.max(0, pool.remaining - share)) },
        evidence: { measured: base.measured, imputed: base.imputed, learned: blended.learned },
        same_as_current: sameAsCurrent(task.current, instanceId, m.model, effort),
        availability: task.available === undefined ? "unverified" : "verified",
        pressure,
        imputedShare: base.imputedShare,
      };
    };

    // Minimal effort that clears the threshold.
    let chosen: Draft | null = null;
    for (const e of efforts) {
      const fit = blended.quality * (curve[e] ?? 1);
      if (fit >= threshold) {
        chosen = make(e, fit, false);
        break;
      }
    }
    if (chosen) drafts.push(chosen);
    else {
      const top = efforts[efforts.length - 1];
      fallbacks.push(make(top, blended.quality * (curve[top] ?? 1), true));
      excluded.push({ model_key: m.key, reason: `fit ${round(blended.quality * (curve[top] ?? 1))} at ${top} < threshold ${threshold}` });
    }
  }

  // fallback_only models (same family via another subscription) are used only if the primary route is unavailable.
  const primaryFamilies = new Set(drafts.filter((d) => !modelByKey(cfg, d.model_key)?.fallback_only).map((d) => d.family));
  let finalists = drafts.filter((d) => {
    const keep = !(modelByKey(cfg, d.model_key)?.fallback_only && primaryFamilies.has(d.family));
    if (!keep) excluded.push({ model_key: d.model_key, reason: "fallback_only: primary route for this model is available" });
    return keep;
  });
  if (!finalists.length && fallbacks.length) {
    fallbacks.sort((a, b) => b.fit - a.fit);
    finalists = fallbacks.slice(0, 1);
    warnings.push(cfg.language === "ru"
      ? "Ни одна модель не проходит порог — показан сильнейший доступный вариант. Нужна явная проверка пользователем."
      : "No model clears the threshold — showing the strongest available option. Requires explicit user review.");
  }

  // Utility among adequate candidates: extra quality above the threshold saturates quickly,
  // cost is compared on a log scale (10× cheaper matters, 5% cheaper does not).
  const usd = finalists.map((d) => Math.max(d.est_api_usd, 0.001));
  const minUsd = Math.min(...usd);
  const span = Math.log(Math.max(cfg.policy.cost_log_span, 1.0001));
  const scored = finalists.map((d) => {
    const headroom = Math.min(1, Math.max(0, (d.fit - threshold) / cfg.policy.headroom_scale));
    const costTerm = Math.min(1, Math.log(Math.max(d.est_api_usd, 0.001) / minUsd) / span);
    const utility =
      weights.quality * headroom - weights.cost * costTerm - weights.quota * d.pressure - cfg.policy.uncertainty_penalty * d.imputedShare;
    return { ...d, utility: round(utility, 4) };
  });
  scored.sort((a, b) => b.utility - a.utility || b.fit - a.fit);

  // One candidate per model family (e.g. Claude via Claude Pro vs via Antigravity): keep the best.
  const seen = new Set<string>();
  const unique = scored.filter((d) => (seen.has(d.family) ? false : (seen.add(d.family), true)));

  const bestFit = Math.max(...unique.map((d) => d.fit), 0);
  const leader = [...unique].sort((a, b) => b.fit - a.fit)[0];
  const candidates: Candidate[] = unique.slice(0, 3).map((d, i) => {
    const reasons: string[] = [];
    const ru = cfg.language === "ru";
    if (!d.below_threshold) {
      reasons.push(ru
        ? `минимальный effort, проходящий порог ${threshold}: ${d.effort} (fit ${d.fit})`
        : `minimal effort that clears threshold ${threshold}: ${d.effort} (fit ${d.fit})`);
    }
    const ratio = d.est_api_usd > 0 && leader ? round(leader.est_api_usd / d.est_api_usd, 1) : 0;
    if (i === 0 && leader && leader.model_key !== d.model_key && ratio > 1.1) {
      reasons.push(ru
        ? `лидер по качеству — ${leader.label} (fit ${leader.fit}), но ~в ${ratio}× дороже/тяжелее для лимита`
        : `quality leader is ${leader.label} (fit ${leader.fit}) but ~${ratio}× more expensive`);
    }
    if (d.fit === bestFit && i === 0) reasons.push(ru ? "лучший fit среди кандидатов" : "best fit among candidates");
    if (d.pool.known && d.pool.remaining < 0.35) reasons.push(ru ? `мало лимита в ${d.pool.label}` : `low quota left in ${d.pool.label}`);
    if (d.evidence.imputed.length) reasons.push(ru ? `нет данных по: ${d.evidence.imputed.join(", ")} — использован приор` : `no data for: ${d.evidence.imputed.join(", ")} — prior used`);
    if (d.evidence.learned) reasons.push(ru ? `учтена ваша статистика: n=${d.evidence.learned.n}, score=${d.evidence.learned.score}` : `your history applied: n=${d.evidence.learned.n}, score=${d.evidence.learned.score}`);
    const { pressure: _p, imputedShare: _i, ...rest } = d;
    return { ...rest, rank: i + 1, reasons };
  });

  // Global warnings.
  const ru = cfg.language === "ru";
  if (task.available === undefined) {
    warnings.push(ru
      ? "Список доступных моделей (available из orchestrator_capabilities) не передан: кандидаты не проверены, T3 Code может не запустить их."
      : "No `available` list from orchestrator_capabilities: candidates are unverified and T3 Code may be unable to run them.");
  } else if (!task.available.length) {
    warnings.push(ru
      ? "orchestrator_capabilities не вернул ни одной модели, способной выполнить дочернюю задачу: делегировать некому."
      : "orchestrator_capabilities returned no model that can run a child task: there is nothing to delegate to.");
  }
  const ageDays = cfg.benchmarks_as_of ? (ctx.now.getTime() - new Date(cfg.benchmarks_as_of).getTime()) / 86_400_000 : Infinity;
  if (ageDays > cfg.data_stale_after_days) {
    warnings.push(cfg.language === "ru"
      ? `Данные бенчмарков устарели (${cfg.benchmarks_as_of || "дата неизвестна"}). Обновите config/benchmarks.yaml.`
      : `Benchmark data is stale (${cfg.benchmarks_as_of || "unknown date"}). Update config/benchmarks.yaml.`);
  }
  const unknownPools = [...new Set(candidates.filter((c) => !c.pool.known).map((c) => c.pool.label))];
  if (unknownPools.length) {
    warnings.push(cfg.language === "ru"
      ? `Остаток лимита неизвестен: ${unknownPools.join(", ")}. Сообщите его через update_quota для точного выбора.`
      : `Remaining quota unknown: ${unknownPools.join(", ")}. Report it with update_quota.`);
  }
  if (task.current?.providerInstanceId) {
    const cur = Object.values(cfg.providers).find((p) => p.providerInstanceId === task.current?.providerInstanceId);
    if (cur && !cur.can_orchestrate) {
      warnings.push(cfg.language === "ru"
        ? `Текущий провайдер (${cur.label}) может не иметь delegate_task — переключите модель треда вручную.`
        : `Current provider (${cur.label}) may lack delegate_task — switch the thread model manually.`);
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
  rec.card_markdown = renderCard(cfg, rec);
  return rec;
}
