import type { BudgetCalibration, Effort, PoolForecast, PoolStatus, RouterConfig, Size } from "./types.ts";

export interface ForecastAttemptRow {
  pool: string;
  created_at: string;
  finished_at: string | null;
  api_usd: number | null;
  quota_delta: number | null;
  actual_tokens: number | null;
  effort: string;
  size: string | null;
}

export interface TokenHistoryCell {
  n: number;
  median_tokens: number;
}

const HOUR_MS = 3_600_000;
const MIN_DELTA_FOR_CALIBRATION = 0.005;
const round2 = (x: number) => Math.round(x * 100) / 100;
const round3 = (x: number) => Math.round(x * 1000) / 1000;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Phase 6 (L2): calibrates each pool's `window_budget_usd` from observed `quota_delta > 0` samples.
 * When `quota_forecast.auto_budget` is true and a pool has at least `min_budget_samples`, blends
 * the YAML seed with the observed ratio-of-sums using `budget_prior_weight` (clamped to 0.2×..5× seed).
 */
export function calibratePoolBudgets(
  cfg: RouterConfig,
  attempts: ForecastAttemptRow[],
): Record<string, BudgetCalibration> {
  const qf = cfg.quota_forecast;
  const byPool = new Map<string, Array<{ usd: number; delta: number; implied: number }>>();
  for (const a of attempts) {
    if (typeof a.api_usd !== "number" || a.api_usd <= 0) continue;
    if (typeof a.quota_delta !== "number" || a.quota_delta < MIN_DELTA_FOR_CALIBRATION) continue;
    const list = byPool.get(a.pool) ?? [];
    list.push({ usd: a.api_usd, delta: a.quota_delta, implied: a.api_usd / a.quota_delta });
    byPool.set(a.pool, list);
  }

  const out: Record<string, BudgetCalibration> = {};
  for (const p of Object.values(cfg.pools)) {
    const samples = byPool.get(p.key) ?? [];
    const n = samples.length;
    if (!n) {
      out[p.key] = {
        pool: p.key,
        config_usd: p.window_budget_usd,
        observed_usd: null,
        median_usd: null,
        effective_usd: p.window_budget_usd,
        samples: 0,
        applied: false,
      };
      continue;
    }
    const sumUsd = samples.reduce((s, x) => s + x.usd, 0);
    const sumDelta = samples.reduce((s, x) => s + x.delta, 0);
    const observed = sumUsd / sumDelta;
    const med = median(samples.map((x) => x.implied));
    let effective = p.window_budget_usd;
    let applied = false;
    if (qf.auto_budget && n >= qf.min_budget_samples) {
      const w = Math.max(0, qf.budget_prior_weight);
      const blended = (w * p.window_budget_usd + n * observed) / (w + n);
      effective = Math.min(p.window_budget_usd * 5, Math.max(p.window_budget_usd * 0.2, blended));
      applied = true;
    }
    out[p.key] = {
      pool: p.key,
      config_usd: p.window_budget_usd,
      observed_usd: round2(observed),
      median_usd: round2(med),
      effective_usd: round2(effective),
      samples: n,
      applied,
    };
  }
  return out;
}

/**
 * Phase 6 (L1 + L3): computes rolling burn rate, projected hours until exhaustion vs. reset,
 * dynamic high-risk reserve release near window reset, and burn-rate pressure multiplier per pool.
 */
export function computePoolForecasts(
  cfg: RouterConfig,
  pools: Record<string, PoolStatus>,
  attempts: ForecastAttemptRow[],
  budgets: Record<string, BudgetCalibration>,
  now: Date,
): Record<string, PoolForecast> {
  const qf = cfg.quota_forecast;
  const lookbackMs = qf.lookback_hours * HOUR_MS;
  const cutoff = now.getTime() - lookbackMs;

  const recentByPool = new Map<string, Array<{ ts: number; usd: number }>>();
  for (const a of attempts) {
    if (typeof a.api_usd !== "number" || a.api_usd <= 0) continue;
    const ts = Date.parse(a.finished_at ?? a.created_at);
    if (Number.isNaN(ts) || ts < cutoff || ts > now.getTime() + 60_000) continue;
    const list = recentByPool.get(a.pool) ?? [];
    list.push({ ts, usd: a.api_usd });
    recentByPool.set(a.pool, list);
  }

  const out: Record<string, PoolForecast> = {};
  for (const p of Object.values(cfg.pools)) {
    const st = pools[p.key];
    const effectiveBudget = Math.max(0.01, budgets[p.key]?.effective_usd ?? p.window_budget_usd);
    const recent = recentByPool.get(p.key) ?? [];
    const recentUsd = recent.reduce((s, x) => s + x.usd, 0);
    let usdPerHour = 0;
    if (recent.length > 0 && recentUsd > 0) {
      const oldest = Math.min(...recent.map((x) => x.ts));
      const spanHours = Math.min(qf.lookback_hours, Math.max(qf.min_span_hours, (now.getTime() - oldest) / HOUR_MS));
      usdPerHour = recentUsd / spanHours;
    }
    const sharePerHour = usdPerHour / effectiveBudget;

    // st.remaining and st.resets_at describe the same (binding) window, see remainingFromWindows in usage.ts.
    let hoursToReset: number | null = null;
    if (st?.resets_at) {
      const resetMs = Date.parse(st.resets_at) - now.getTime();
      if (!Number.isNaN(resetMs) && resetMs > 0) hoursToReset = resetMs / HOUR_MS;
    }

    const hoursToExhaustion = st?.known && sharePerHour > 0 ? st.remaining / sharePerHour : null;
    const willExhaustBeforeReset =
      hoursToExhaustion !== null && hoursToReset !== null && hoursToExhaustion < hoursToReset;

    // L3: linearly release the high-risk reserve during the final `reserve_release_hours` before reset
    // so unused quota is not wasted right before the window refreshes.
    const baseReserve = p.reserve;
    const effectiveReserve =
      hoursToReset !== null && qf.reserve_release_hours > 0 && hoursToReset < qf.reserve_release_hours
        ? baseReserve * Math.max(0, hoursToReset / qf.reserve_release_hours)
        : baseReserve;

    out[p.key] = {
      effective_budget_usd: round2(effectiveBudget),
      recent_attempts: recent.length,
      recent_usd: round2(recentUsd),
      usd_per_hour: round2(usdPerHour),
      share_per_hour: round3(sharePerHour),
      hours_to_exhaustion: hoursToExhaustion !== null ? round2(hoursToExhaustion) : null,
      hours_to_reset: hoursToReset !== null ? round2(hoursToReset) : null,
      will_exhaust_before_reset: willExhaustBeforeReset,
      base_reserve: baseReserve,
      effective_reserve: round3(effectiveReserve),
      pressure_multiplier: willExhaustBeforeReset ? qf.burn_pressure_multiplier : 1,
    };
  }
  return out;
}

/** Attaches computed forecasts onto pool statuses (returns a shallow copy). */
export function attachForecasts(
  pools: Record<string, PoolStatus>,
  forecasts: Record<string, PoolForecast>,
): Record<string, PoolStatus> {
  const out: Record<string, PoolStatus> = {};
  for (const [k, v] of Object.entries(pools)) {
    out[k] = forecasts[k] ? { ...v, forecast: forecasts[k] } : v;
  }
  return out;
}

/** Key for observed token history (L4). */
export const tokenHistoryKey = (size: Size | string, effort: Effort | string) => `${size}|${effort}`;

/** Phase 6 (L4): builds median observed token counts per `size|effort` from finished attempts with `actual_tokens`. */
export function buildTokenHistory(attempts: ForecastAttemptRow[]): Record<string, TokenHistoryCell> {
  const buckets = new Map<string, number[]>();
  for (const a of attempts) {
    if (!a.size || !a.effort || typeof a.actual_tokens !== "number" || a.actual_tokens <= 0) continue;
    const k = tokenHistoryKey(a.size, a.effort);
    const list = buckets.get(k) ?? [];
    list.push(a.actual_tokens);
    buckets.set(k, list);
  }
  const out: Record<string, TokenHistoryCell> = {};
  for (const [k, vals] of buckets.entries()) {
    out[k] = { n: vals.length, median_tokens: Math.round(median(vals)) };
  }
  return out;
}
