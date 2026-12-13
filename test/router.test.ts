import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { readCatalog } from "../src/catalog.ts";
import { ROOT, buildConfig, validateConfig } from "../src/config.ts";
import {
  normaliseScore,
  quotaMargin,
  recommend,
  routeTask,
  staleScores,
  statsKey,
  thresholdFor,
} from "../src/router.ts";
import { poolStatuses, type StateFile } from "../src/store.ts";
import type { RouterConfig, TaskInput } from "../src/types.ts";

const FIXTURES = join(ROOT, "test", "fixtures", "config");
const RAW = parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8"));

let cfg: RouterConfig;
const now = new Date("2026-11-19T12:00:00Z");
const route = (task: TaskInput, state: StateFile = { pools: {} }, stats = {}) =>
  recommend(cfg, task, { now, pools: poolStatuses(cfg, state, now), stats, decisionId: "test" });

const bugfix: TaskInput = { task_summary: "fix", task_type: "bugfix", size: "small", risk: "normal" };

before(async () => {
  cfg = buildConfig(structuredClone(RAW), BENCH, readCatalog(null), new Date());
});

describe("config", () => {
  it("fixture config is valid", () => {
    assert.deepEqual(validateConfig(cfg), []);
  });

  it("validates language: accepts en, ru, auto and rejects unknown values", () => {
    const base = buildConfig(structuredClone(RAW), BENCH, undefined, now);
    for (const language of ["en", "ru", "auto"] as const) {
      assert.deepEqual(validateConfig({ ...base, language }), []);
    }
    const errs = validateConfig({ ...base, language: "de" as any });
    assert.ok(
      errs.some((e) => /language must be en \| ru \| auto/.test(e)),
      `expected language error, got: ${errs.join("; ")}`,
    );
  });
});

describe("scoring", () => {
  it("normalises percent and elo scales", () => {
    assert.equal(normaliseScore("percent", 45, 90), 0.5);
    assert.equal(normaliseScore("elo", 1824, 1824), 1);
    assert.ok(normaliseScore("elo", 1424, 1824) === 0);
  });

  it("threshold combines risk, size and task type", () => {
    assert.equal(thresholdFor(cfg, { ...bugfix, risk: "high", size: "large" }), 0.95);
    assert.ok(thresholdFor(cfg, { ...bugfix, task_type: "docs" }) < thresholdFor(cfg, bugfix));
  });

  it("returns up to 3 candidates with explicit effort options", () => {
    const rec = route(bugfix);
    assert.ok(rec.candidates.length > 0 && rec.candidates.length <= 3);
    for (const c of rec.candidates) {
      assert.ok(Array.isArray(c.target.options));
      assert.equal((c.target.options as Array<{ value: string }>)[0].value.length > 0, true);
      assert.ok(c.fit >= c.threshold);
    }
    assert.match(rec.card_markdown, /effort/);
  });

  it("chooses the minimal effort that clears the threshold", () => {
    const rec = route(bugfix);
    const order = ["low", "medium", "high", "xhigh", "max"];
    for (const c of rec.candidates) {
      const m = cfg.models.find((x) => x.key === c.model_key)!;
      const lower = m.efforts.filter((e) => order.indexOf(e) < order.indexOf(c.effort));
      // every lower effort would have produced a fit below threshold
      const ratio =
        c.fit / ({ ...cfg.default_effort_curve, ...(m.effort_curve ?? {}) } as Record<string, number>)[c.effort];
      for (const e of lower) {
        const curve = { ...cfg.default_effort_curve, ...(m.effort_curve ?? {}) } as Record<string, number>;
        assert.ok(ratio * curve[e] < c.threshold + 0.01, `${m.key}@${e} would also pass`);
      }
    }
  });

  it("uses provider-specific option ids", () => {
    const rec = route({ ...bugfix, task_type: "devops", size: "large", profile: "quality" });
    const ids = new Map(Object.values(cfg.providers).map((p) => [p.providerInstanceId, p.effort_option_id]));
    for (const c of rec.candidates) {
      const opt = (c.target.options as Array<{ id: string }>)[0];
      assert.equal(opt.id, ids.get(c.target.providerInstanceId));
    }
  });

  it("object options format is supported", () => {
    const rec = recommend({ ...cfg, options_format: "object" }, bugfix, {
      now,
      pools: poolStatuses(cfg, { pools: {} }, now),
      stats: {},
    });
    assert.ok(!Array.isArray(rec.candidates[0].target.options));
  });

  it("never exceeds an effort the model does not support (Argon caps at high)", () => {
    const rec = route({
      task_summary: "x",
      task_type: "architecture",
      size: "large",
      risk: "high",
      exclude_providers: ["codex", "claude"],
    });
    for (const c of rec.candidates) {
      const m = cfg.models.find((x) => x.key === c.model_key)!;
      assert.ok(m.efforts.includes(c.effort));
    }
  });

  it("high-risk tasks exclude weak models", () => {
    const rec = route({ ...bugfix, risk: "high" });
    for (const c of rec.candidates) {
      const m = cfg.models.find((x) => x.key === c.model_key)!;
      assert.ok(m.prior >= cfg.policy.high_risk_min_prior);
    }
  });

  it("filters by required capabilities", () => {
    const rec = route({ ...bugfix, needs: ["long_context"] });
    for (const c of rec.candidates) {
      const m = cfg.models.find((x) => x.key === c.model_key)!;
      assert.ok(m.capabilities.includes("long_context"));
    }
  });

  it("excludes rate-limited pools", () => {
    const state: StateFile = { pools: { "claude-pro": { rate_limited_until: "2026-11-19T15:00:00Z" } } };
    const rec = route(bugfix, state);
    assert.ok(rec.candidates.every((c) => c.pool.key !== "claude-pro"));
    assert.ok(rec.excluded.some((e) => e.reason.includes("rate-limited")));
  });

  it("keeps the pool reserve for high-risk tasks only", () => {
    const state: StateFile = { pools: { "claude-pro": { remaining: 0.05, reported_at: now.toISOString() } } };
    assert.ok(route(bugfix, state).candidates.every((c) => c.pool.key !== "claude-pro"));
    const high = route({ ...bugfix, risk: "high", exclude_providers: ["codex", "antigravity"] }, state);
    assert.ok(high.candidates.some((c) => c.pool.key === "claude-pro"));
  });

  it("falls back to the same model family via another provider when a pool is exhausted", () => {
    const state: StateFile = { pools: { "claude-pro": { remaining: 0, reported_at: now.toISOString() } } };
    const rec = route({ ...bugfix, exclude_providers: ["codex"] }, state);
    assert.ok(rec.candidates.every((c) => c.target.providerInstanceId !== "claudeAgent"));
  });

  it("does not use fallback_only routes while the primary route is available", () => {
    const rec = route({ ...bugfix, exclude_providers: ["codex"] });
    const fallbackKeys = new Set(cfg.models.filter((m) => m.fallback_only).map((m) => m.key));
    assert.ok(rec.candidates.every((c) => !fallbackKeys.has(c.model_key)));
  });

  it("returns one candidate per model family", () => {
    const rec = route({ ...bugfix, task_type: "feature", size: "medium" });
    const fams = rec.candidates.map((c) => c.family);
    assert.equal(new Set(fams).size, fams.length);
  });

  it("respects `available` from orchestrator_capabilities", () => {
    const rec = route({ ...bugfix, available: [{ providerInstanceId: "codex", model: "gpt-6.2-sol" }] });
    assert.equal(rec.candidates.length, 1);
    assert.equal(rec.candidates[0].target.model, "gpt-6.2-sol");
  });

  it("maps a renamed instance via driverKind", () => {
    const rec = route({
      ...bugfix,
      available: [{ providerInstanceId: "claude-work", model: "claude-sonnet-5-5", driverKind: "claudeAgent" }],
    });
    assert.equal(rec.candidates[0].target.providerInstanceId, "claude-work");
  });

  it("flags below-threshold fallback when nothing qualifies", () => {
    const rec = route({
      ...bugfix,
      risk: "high",
      size: "large",
      available: [{ providerInstanceId: "codex", model: "gpt-6.2-sol" }],
    });
    assert.equal(rec.candidates.length, 1);
    assert.equal(rec.candidates[0].below_threshold, true);
    assert.ok(rec.warnings.length > 0);
  });

  it("P1: empty `available` gives no candidates and no «ок» in the card", () => {
    const rec = route({ ...bugfix, available: [] });
    assert.equal(rec.candidates.length, 0);
    assert.ok(rec.excluded.every((e) => e.reason === "not offered by orchestrator_capabilities"));
    assert.match(rec.card_markdown, /orchestrator_capabilities/);
    assert.doesNotMatch(rec.card_markdown, /«ок»|“ok”/);
  });

  it("P1: missing `available` marks candidates unverified and warns", () => {
    const rec = route(bugfix);
    assert.ok(rec.candidates.length > 0);
    assert.ok(rec.candidates.every((c) => c.availability === "unverified"));
    assert.ok(rec.warnings.some((w) => w.includes("available")));
    const verified = route({ ...bugfix, available: [{ providerInstanceId: "codex", model: "gpt-6.2-sol" }] });
    assert.equal(verified.candidates[0].availability, "verified");
  });

  it("P2: the card numbers options by their real rank", () => {
    const rec = route({ ...bugfix, task_type: "feature", size: "medium" });
    assert.ok(rec.candidates.length >= 2);
    const [top, ...alts] = rec.candidates;
    assert.match(
      rec.card_markdown,
      new RegExp(`★ ${top.rank}\\. ${top.label} · \`${top.effort}\` \\*\\(${top.provider}`),
    );
    for (const c of alts) {
      assert.match(rec.card_markdown, new RegExp(`^\\| \\*\\*${c.rank}\\*\\* \\| ${c.label} \\*\\(${c.provider}`, "m"));
    }
  });

  it("P4: same_as_current requires matching instance, model and effort", () => {
    const top = route(bugfix).candidates[0];
    const cur = { providerInstanceId: top.target.providerInstanceId, model: top.target.model };
    const other = top.effort === "low" ? "max" : "low";
    const find = (r: ReturnType<typeof route>) => r.candidates.find((c) => c.model_key === top.model_key)!;
    assert.equal(
      find(route({ ...bugfix, current: { ...cur, effort: top.effort }, thread_state: { ...cur, effort: top.effort } }))
        .same_as_current,
      true,
    );
    assert.equal(
      find(route({ ...bugfix, current: { ...cur, effort: top.effort } })).same_as_current,
      false,
      "unverified current",
    );
    assert.equal(
      find(route({ ...bugfix, current: { ...cur, effort: other } })).same_as_current,
      false,
      "thread on another effort",
    );
    assert.equal(find(route({ ...bugfix, current: cur })).same_as_current, false, "effort unknown");
    assert.equal(
      find(route({ ...bugfix, current: { model: cur.model, effort: top.effort } })).same_as_current,
      false,
      "instance unknown",
    );
  });

  it("learns from logged outcomes of exactly this cell (active mode)", () => {
    const top = route(bugfix).candidates[0];
    const key = statsKey(top.target.providerInstanceId, top.target.model, top.effort, "bugfix", "normal");
    const after = route(bugfix, { pools: {} }, { [key]: { n: 20, score: 0 } }).candidates.find(
      (c) => c.model_key === top.model_key,
    );
    assert.ok(!after || after.fit < top.fit || after.effort !== top.effort);
  });
});

describe("U1: reserve after the projected spend", () => {
  // Pool budget tuned so that the Claude Pro candidate takes exactly 5% of a window.
  function setup(margin = { auto: 0, manual: 0, per_hour: 0, max: 0 }) {
    const probe = route({ ...bugfix, exclude_providers: ["codex", "antigravity"] }).candidates[0];
    assert.equal(probe.pool.key, "claude-pro");
    const c: RouterConfig = structuredClone(cfg);
    c.pools["claude-pro"].window_budget_usd = probe.est_api_usd / 0.05;
    c.pools["claude-pro"].reserve = 0.15;
    c.policy.quota_margin = margin;
    const task = { ...bugfix, exclude_providers: ["codex", "antigravity"] };
    const at = (remaining: number, extra: Record<string, unknown> = {}) =>
      recommend(c, task, {
        now,
        pools: poolStatuses(
          c,
          { pools: { "claude-pro": { remaining, reported_at: now.toISOString(), ...extra } } },
          now,
        ),
        stats: {},
      });
    return { probe, at, c };
  }

  it("16% left, 15% reserve, task takes 5% → excluded (11% would remain)", () => {
    const { probe, at } = setup();
    const has = (r: ReturnType<typeof at>) => r.candidates.some((x) => x.model_key === probe.model_key);
    const rec = at(0.16);
    assert.ok(!has(rec));
    const reason = rec.excluded.find((e) => e.model_key === probe.model_key)?.reason ?? "";
    assert.match(reason, /would drop below reserve: 0\.16 − task 0\.05 − margin 0 = 0\.11 < 0\.15/);
    assert.ok(has(at(0.25)), "25% − 5% = 20% stays above the reserve");
  });

  it("high-risk tasks may still use the reserve", () => {
    const { c, probe } = setup();
    const rec = recommend(
      c,
      { ...bugfix, risk: "high", exclude_providers: ["codex", "antigravity"] },
      {
        now,
        pools: poolStatuses(c, { pools: { "claude-pro": { remaining: 0.16, reported_at: now.toISOString() } } }, now),
        stats: {},
      },
    );
    assert.ok(rec.candidates.some((x) => x.model_key === probe.model_key));
  });

  it("the margin is wider for manual and old values", () => {
    const { at, probe } = setup({ auto: 0.01, manual: 0.03, per_hour: 0.005, max: 0.1 });
    const find = (r: ReturnType<typeof at>) => r.candidates.find((x) => x.model_key === probe.model_key);
    // 0.22 − 0.05 − 0.03 (manual, fresh) = 0.14 < 0.15
    assert.ok(!find(at(0.22)));
    // 0.22 − 0.05 − 0.01 (automatic, fresh) = 0.16 ≥ 0.15
    const auto = find(at(0.22, { source: "claude-api" }));
    assert.ok(auto);
    assert.equal(auto.pool.margin, 0.01);
    // A day-old manual value hits the cap: 0.30 − 0.05 − 0.10 = 0.15 is fine, 0.29 is not.
    const old = new Date(now.getTime() - 24 * 3_600_000).toISOString();
    assert.ok(find(at(0.31, { reported_at: old })));
    assert.ok(!find(at(0.29, { reported_at: old })));
  });

  it("quotaMargin: 0 for unknown pools, grows with age, capped", () => {
    const base = { key: "p", label: "p", remaining: 0.5, rate_limited: false };
    assert.equal(quotaMargin(cfg, { ...base, known: false }, now), 0);
    const fresh = quotaMargin(cfg, { ...base, known: true, source: "codex-api", reported_at: now.toISOString() }, now);
    const hourOld = quotaMargin(
      cfg,
      { ...base, known: true, source: "codex-api", reported_at: new Date(now.getTime() - 3_600_000).toISOString() },
      now,
    );
    assert.equal(fresh, cfg.policy.quota_margin.auto);
    assert.ok(Math.abs(hourOld - fresh - cfg.policy.quota_margin.per_hour) < 1e-12);
    assert.equal(
      quotaMargin(cfg, { ...base, known: true, source: "manual" }, now),
      cfg.policy.quota_margin.max,
      "no report time = maximum",
    );
  });
});

describe("U2: full precision while ranking", () => {
  it("keeps unrounded fit, cost and utility; the card rounds", () => {
    const rec = route({ ...bugfix, task_type: "feature", size: "medium" });
    const unrounded = (x: number) => Math.abs(x * 100 - Math.round(x * 100)) > 1e-9;
    assert.ok(
      rec.candidates.some((c) => unrounded(c.fit)),
      "some fit has more than 2 decimals",
    );
    assert.ok(rec.candidates.some((c) => unrounded(c.est_api_usd)));
    for (let i = 1; i < rec.candidates.length; i++)
      assert.ok(rec.candidates[i - 1].utility >= rec.candidates[i].utility);
    const [top, ...alts] = rec.candidates;
    assert.match(rec.card_markdown, new RegExp(`Fit \`${Math.round(top.fit * 100) / 100}\``));
    for (const c of alts) assert.match(rec.card_markdown, new RegExp(`\\| ${Math.round(c.fit * 100) / 100}( ⚠️)? \\|`));
    assert.doesNotMatch(rec.card_markdown, /Fit `\d\.\d{3,}`|\| \d\.\d{3,}( ⚠️)? \|/);
  });
});

describe("U5: age of each score that fed the choice", () => {
  // Independent of the dates shipped in config/benchmarks.yaml: every score is fresh unless a test ages it.
  const freshCfg = () => {
    const c: RouterConfig = structuredClone(cfg);
    for (const fam of Object.values(c.scores)) for (const e of Object.values(fam)) e.date = "2026-11-15";
    return c;
  };

  it("staleScores flags old and undated scores", () => {
    const dated = [
      { benchmark: "a", date: "2026-11-01" },
      { benchmark: "b", date: "2026-06-01" },
      { benchmark: "c", date: "" },
    ];
    assert.deepEqual(staleScores(dated, now, 45), ["b (2026-06-01)", "c (?)"]);
  });

  it("names the stale benchmark of a card candidate, even when as_of is fresh", () => {
    const top = route(bugfix).candidates[0];
    const c = freshCfg();
    const bkey = Object.keys(c.scores[top.family])[0];
    c.scores[top.family][bkey].date = "2026-01-15";
    c.benchmarks_as_of = "2026-11-19";
    const rec = recommend(c, bugfix, { now, pools: poolStatuses(c, { pools: {} }, now), stats: {} });
    const cand = rec.candidates.find((x) => x.family === top.family)!;
    assert.deepEqual(cand.evidence.stale, [`${bkey} (2026-01-15)`]);
    const w = rec.warnings.find((x) => x.includes(bkey));
    assert.ok(w && w.includes(cand.label) && w.includes("2026-01-15"));
    for (const other of rec.candidates.filter((x) => x.family !== top.family))
      assert.deepEqual(other.evidence.stale, []);
  });

  it("an old file-wide as_of alone does not warn when every used score is fresh", () => {
    const c: RouterConfig = { ...freshCfg(), benchmarks_as_of: "2025-01-01" };
    const rec = recommend(c, bugfix, { now, pools: poolStatuses(c, { pools: {} }, now), stats: {} });
    assert.ok(rec.candidates.every((x) => x.evidence.stale.length === 0));
    assert.ok(!rec.warnings.some((w) => w.includes("benchmarks.yaml")));
  });
});

describe("U3: shadow learning", () => {
  const failing = (c: { target: { providerInstanceId: string; model: string }; effort: string }, n = 20) => ({
    [statsKey(c.target.providerInstanceId, c.target.model, c.effort, "bugfix", "normal")]: { n, score: 0 },
  });

  it("shadow mode keeps the card and records that history would change the choice", () => {
    const top = route(bugfix).candidates[0];
    const ctx = { now, pools: poolStatuses(cfg, { pools: {} }, now), stats: failing(top) };
    const rec = routeTask({ ...cfg, learning: { mode: "shadow", expected_cost: "off" } }, bugfix, ctx);
    assert.equal(rec.candidates[0].model_key, top.model_key);
    assert.equal(rec.candidates[0].effort, top.effort);
    assert.ok(!rec.candidates[0].evidence.learned);
    const v = rec.shadow?.variants.learning;
    assert.ok(v && v.changed);
    assert.notDeepEqual(v.top, { model_key: top.model_key, effort: top.effort });
    assert.equal(rec.shadow?.variants.expected_cost, undefined);
  });

  it("active mode changes the card", () => {
    const top = route(bugfix).candidates[0];
    const ctx = { now, pools: poolStatuses(cfg, { pools: {} }, now), stats: failing(top) };
    const rec = routeTask({ ...cfg, learning: { mode: "active", expected_cost: "off" } }, bugfix, ctx);
    assert.ok(rec.candidates[0].model_key !== top.model_key || rec.candidates[0].effort !== top.effort);
    assert.equal(rec.shadow?.variants.learning, undefined);
  });

  it("outcomes at another effort, provider or risk do not move this cell", () => {
    const top = route(bugfix).candidates[0];
    const other = top.effort === "max" ? "low" : "max";
    const stats = {
      ...failing({ ...top, effort: other }),
      ...failing({ ...top, target: { ...top.target, providerInstanceId: "elsewhere" } }),
      [statsKey(top.target.providerInstanceId, top.target.model, top.effort, "bugfix", "high")]: { n: 20, score: 0 },
    };
    const rec = route(bugfix, { pools: {} }, stats);
    assert.equal(rec.candidates[0].model_key, top.model_key);
    assert.equal(rec.candidates[0].fit, top.fit);
  });

  it("cells with fewer than min_outcomes_for_learning outcomes are ignored", () => {
    const top = route(bugfix).candidates[0];
    const rec = route(bugfix, { pools: {} }, failing(top, cfg.policy.min_outcomes_for_learning - 1));
    assert.equal(rec.candidates[0].fit, top.fit);
  });
});

describe("U4: expected cost", () => {
  it("every candidate carries p_success and exp_api_usd ≥ est_api_usd", () => {
    for (const c of route({ ...bugfix, task_type: "feature", size: "medium" }).candidates) {
      assert.ok(c.p_success >= 0 && c.p_success <= 1);
      assert.ok(c.exp_api_usd >= c.est_api_usd);
    }
  });

  it("expected-cost ranking is computed in shadow mode by default", () => {
    const rec = routeTask(
      cfg,
      { ...bugfix, task_type: "feature", size: "medium" },
      { now, pools: poolStatuses(cfg, { pools: {} }, now), stats: {} },
    );
    assert.equal(cfg.learning.expected_cost, "shadow");
    const v = rec.shadow?.variants.expected_cost;
    assert.ok(v && v.candidates.length === rec.candidates.length);
  });
});
