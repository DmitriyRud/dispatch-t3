import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { ROOT, buildConfig } from "../src/config.ts";
import {
  attachForecasts,
  buildTokenHistory,
  calibratePoolBudgets,
  computePoolForecasts,
  type ForecastAttemptRow,
} from "../src/forecast.ts";
import { estimateCost, routeTask } from "../src/router.ts";
import { poolStatuses } from "../src/store.ts";

const FIXTURES = join(ROOT, "test", "fixtures", "config");
const now = new Date("2026-12-09T14:00:00Z");

function makeCfg() {
  const raw = parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8"));
  const bench = parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8"));
  return buildConfig(raw, bench, undefined, now);
}

const attempt = (overrides: Partial<ForecastAttemptRow>): ForecastAttemptRow => ({
  pool: "claude-pro",
  created_at: "2026-12-09T13:00:00Z",
  finished_at: "2026-12-09T13:05:00Z",
  api_usd: 2,
  quota_delta: 0.05,
  actual_tokens: null,
  effort: "low",
  size: "medium",
  ...overrides,
});

describe("Phase 6 L2: automatic window_budget_usd calibration", () => {
  it("keeps config budget below min_budget_samples and ignores tiny delta noise", () => {
    const cfg = makeCfg();
    const rows = [
      attempt({ api_usd: 2, quota_delta: 0.05 }),
      attempt({ api_usd: 2, quota_delta: 0.05 }),
      attempt({ api_usd: 2, quota_delta: 0.001 }), // noise, ignored
      attempt({ api_usd: 2, quota_delta: 0.05 }),
      attempt({ api_usd: 2, quota_delta: 0.05 }),
    ];
    const cal = calibratePoolBudgets(cfg, rows);
    assert.equal(cal["claude-pro"].samples, 4);
    assert.equal(cal["claude-pro"].applied, false);
    assert.equal(cal["claude-pro"].effective_usd, cfg.pools["claude-pro"].window_budget_usd);
    assert.equal(cal["claude-pro"].observed_usd, 40);
  });

  it("blends config budget with observed ratio once samples >= min_budget_samples, clamped to 5x", () => {
    const cfg = makeCfg(); // fixture claude-pro window_budget_usd = 5
    const rows = Array.from({ length: 5 }, () => attempt({ api_usd: 2, quota_delta: 0.05 })); // observed = 40
    const cal = calibratePoolBudgets(cfg, rows);
    assert.equal(cal["claude-pro"].samples, 5);
    assert.equal(cal["claude-pro"].applied, true);
    assert.equal(cal["claude-pro"].observed_usd, 40);
    // blended = (5 * 5 + 5 * 40) / 10 = 22.5, within 5 * 5 = 25 clamp
    assert.equal(cal["claude-pro"].effective_usd, 22.5);

    const extreme = Array.from({ length: 20 }, () => attempt({ api_usd: 5, quota_delta: 0.05 })); // observed = 100
    const cal2 = calibratePoolBudgets(cfg, extreme);
    assert.equal(cal2["claude-pro"].effective_usd, 25, "clamped at 5× config seed");
  });
});

describe("Phase 6 L1 + L3: burn-rate forecast and dynamic reserve release", () => {
  it("flags pools projected to exhaust before reset and warns in the card", () => {
    const cfg = makeCfg();
    const rawPools = poolStatuses(
      cfg,
      {
        pools: {
          "claude-pro": {
            remaining: 0.4,
            source: "claude-api",
            reported_at: "2026-12-09T13:58:00Z",
            resets_at: "2026-12-09T18:00:00Z", // 4h to reset
          },
        },
      },
      now,
    );
    // 2 recent attempts over 1h totaling $2 on a $5 budget -> 0.4 share/h -> exhausts in 1h (< 4h to reset)
    const rows = [
      attempt({ finished_at: "2026-12-09T13:00:00Z", api_usd: 1, quota_delta: null }),
      attempt({ finished_at: "2026-12-09T13:45:00Z", api_usd: 1, quota_delta: null }),
      // Old attempt outside 4h lookback — ignored
      attempt({ finished_at: "2026-12-09T08:00:00Z", api_usd: 50, quota_delta: null }),
    ];
    const budgets = calibratePoolBudgets(cfg, rows);
    const forecasts = computePoolForecasts(cfg, rawPools, rows, budgets, now);
    const f = forecasts["claude-pro"];
    assert.equal(f.recent_attempts, 2);
    assert.equal(f.recent_usd, 2);
    assert.equal(f.usd_per_hour, 2);
    assert.equal(f.hours_to_exhaustion, 1);
    assert.equal(f.hours_to_reset, 4);
    assert.equal(f.will_exhaust_before_reset, true);
    assert.equal(f.pressure_multiplier, cfg.quota_forecast.burn_pressure_multiplier);

    const pools = attachForecasts(rawPools, forecasts);
    const rec = routeTask(
      cfg,
      {
        task_summary: "Fix auth bug",
        task_type: "bugfix",
        size: "small",
        risk: "normal",
        available: [{ providerInstanceId: "claudeAgent", model: "claude-opus-5-5", driverKind: "claudeAgent" }],
      },
      { now, pools, stats: {} },
    );
    assert.equal(rec.candidates[0]?.pool.key, "claude-pro");
    assert.ok(
      rec.warnings.some((w) => /темп|burn rate/i.test(w)),
      "card warns about burn rate",
    );
  });

  it("linearly releases high-risk reserve during the final reserve_release_hours before reset", () => {
    const cfg = makeCfg(); // claude-pro base reserve = 0.15, reserve_release_hours = 0.5
    const makePools = (resetsAt: string) => {
      const raw = poolStatuses(
        cfg,
        {
          pools: {
            "claude-pro": {
              remaining: 0.14, // below 0.15 base reserve, above 0.075 released reserve
              source: "claude-api",
              reported_at: "2026-12-09T13:59:00Z",
              resets_at: resetsAt,
            },
          },
        },
        now,
      );
      const budgets = calibratePoolBudgets(cfg, []);
      return attachForecasts(raw, computePoolForecasts(cfg, raw, [], budgets, now));
    };

    const farPools = makePools("2026-12-09T17:00:00Z"); // 3h left -> full 0.15 reserve
    assert.equal(farPools["claude-pro"].forecast?.effective_reserve, 0.15);
    const recFar = routeTask(
      cfg,
      {
        task_summary: "Small docs tweak",
        task_type: "docs",
        size: "small",
        risk: "low",
        available: [{ providerInstanceId: "claudeAgent", model: "claude-haiku-5-5", driverKind: "claudeAgent" }],
      },
      { now, pools: farPools, stats: {} },
    );
    assert.equal(recFar.candidates.length, 0, "blocked by full reserve when reset is 3h away");

    const soonPools = makePools("2026-12-09T14:15:00Z"); // 15m (0.25h) left -> reserve halved to 0.075
    assert.equal(soonPools["claude-pro"].forecast?.effective_reserve, 0.075);
    const recSoon = routeTask(
      cfg,
      {
        task_summary: "Small docs tweak",
        task_type: "docs",
        size: "small",
        risk: "low",
        available: [{ providerInstanceId: "claudeAgent", model: "claude-haiku-5-5", driverKind: "claudeAgent" }],
      },
      { now, pools: soonPools, stats: {} },
    );
    assert.equal(recSoon.candidates.length, 1, "passes once reserve is partially released 15m before reset");
  });
});

describe("Phase 6 L4: observed token history", () => {
  it("blends est_tokens with median actual_tokens once n >= 5", () => {
    const cfg = makeCfg();
    const model = cfg.models.find((m) => m.key === "claude-sonnet-5-5")!;
    const base = estimateCost(cfg, model, "medium", "low");
    const rows = Array.from({ length: 5 }, () => attempt({ size: "medium", effort: "low", actual_tokens: 120_000 }));
    const hist = buildTokenHistory(rows);
    assert.equal(hist["medium|low"].n, 5);
    assert.equal(hist["medium|low"].median_tokens, 120_000);

    const adjusted = estimateCost(cfg, model, "medium", "low", hist);
    assert.equal(adjusted.tokens, Math.round((5 * base.tokens + 5 * 120_000) / 10));
    assert.ok(adjusted.usd > base.usd);
  });
});

describe("forecast uses one binding window for remaining and reset", () => {
  // $1 over the 0.5h min span on the $5 fixture budget -> 0.4 share/h.
  const rows = [attempt({ finished_at: "2026-12-09T13:30:00Z", api_usd: 1, quota_delta: null })];
  const forecastFor = (windows: Array<{ name: string; used: number; resets_at?: string }>) => {
    const cfg = makeCfg();
    const pools = poolStatuses(
      cfg,
      { pools: { "claude-pro": { windows, source: "claude-api", reported_at: "2026-12-09T13:58:00Z" } } },
      now,
    );
    const f = computePoolForecasts(cfg, pools, rows, calibratePoolBudgets(cfg, rows), now)["claude-pro"];
    return { st: pools["claude-pro"], f };
  };
  const fiveH = (used: number) => ({ name: "5h", used, resets_at: "2026-12-09T16:00:00Z" }); // 2h to reset
  const weekly = (used: number) => ({ name: "weekly", used, resets_at: "2026-12-11T14:00:00Z" }); // 48h to reset

  it("takes remaining and reset from the tighter window, never 5h usage with a weekly reset", () => {
    for (const windows of [
      [fiveH(0.2), weekly(0.6)],
      [weekly(0.6), fiveH(0.2)],
    ]) {
      const { st, f } = forecastFor(windows);
      assert.ok(Math.abs(st.remaining - 0.4) < 1e-9);
      assert.equal(st.resets_at, "2026-12-11T14:00:00Z");
      assert.equal(f.hours_to_reset, 48);
      assert.equal(f.hours_to_exhaustion, 1); // 0.4 / 0.4 per hour
      assert.equal(f.will_exhaust_before_reset, true);
    }
    for (const windows of [
      [fiveH(0.9), weekly(0.6)],
      [weekly(0.6), fiveH(0.9)],
    ]) {
      const { st, f } = forecastFor(windows);
      assert.ok(Math.abs(st.remaining - 0.1) < 1e-9);
      assert.equal(st.resets_at, "2026-12-09T16:00:00Z");
      assert.equal(f.hours_to_reset, 2);
      assert.equal(f.hours_to_exhaustion, 0.25);
    }
  });

  it("on equal usage picks the later-resetting window regardless of window order", () => {
    const a = forecastFor([fiveH(0.5), weekly(0.5)]);
    const b = forecastFor([weekly(0.5), fiveH(0.5)]);
    for (const { st, f } of [a, b]) {
      assert.ok(Math.abs(st.remaining - 0.5) < 1e-9);
      assert.equal(st.resets_at, "2026-12-11T14:00:00Z");
      assert.equal(f.hours_to_reset, 48);
      assert.equal(f.hours_to_exhaustion, 1.25);
    }
    assert.deepEqual(a.f, b.f);
    // A tied window without a reset time binds over one that resets.
    const c = forecastFor([fiveH(0.5), { name: "monthly", used: 0.5 }]);
    assert.equal(c.st.resets_at, undefined);
    assert.equal(c.f.hours_to_reset, null);
  });
});
