import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { loadConfig, validateConfig } from "../src/config.ts";
import { normaliseScore, recommend, thresholdFor } from "../src/router.ts";
import { buildStats, poolStatuses, type StateFile } from "../src/store.ts";
import type { RouterConfig, TaskInput } from "../src/types.ts";

let cfg: RouterConfig;
const now = new Date("2026-11-19T12:00:00Z");
const route = (task: TaskInput, state: StateFile = { pools: {} }, stats = {}) =>
  recommend(cfg, task, { now, pools: poolStatuses(cfg, state, now), stats, decisionId: "test" });

const bugfix: TaskInput = { task_summary: "fix", task_type: "bugfix", size: "small", risk: "normal" };

before(async () => {
  cfg = await loadConfig();
});

describe("config", () => {
  it("shipped config is valid", () => {
    assert.deepEqual(validateConfig(cfg), []);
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
      const ratio = c.fit / ({ ...cfg.default_effort_curve, ...(m.effort_curve ?? {}) } as Record<string, number>)[c.effort];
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
    const rec = recommend({ ...cfg, options_format: "object" }, bugfix, { now, pools: poolStatuses(cfg, { pools: {} }, now), stats: {} });
    assert.ok(!Array.isArray(rec.candidates[0].target.options));
  });

  it("never exceeds an effort the model does not support (Argon caps at high)", () => {
    const rec = route({ task_summary: "x", task_type: "architecture", size: "large", risk: "high", exclude_providers: ["codex", "claude"] });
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
    const rec = route({ ...bugfix, available: [{ providerInstanceId: "claude-work", model: "claude-sonnet-5-5", driverKind: "claudeAgent" }] });
    assert.equal(rec.candidates[0].target.providerInstanceId, "claude-work");
  });

  it("flags below-threshold fallback when nothing qualifies", () => {
    const rec = route({ ...bugfix, risk: "high", size: "large", available: [{ providerInstanceId: "codex", model: "gpt-6.2-sol" }] });
    assert.equal(rec.candidates.length, 1);
    assert.equal(rec.candidates[0].below_threshold, true);
    assert.ok(rec.warnings.length > 0);
  });

  it("П1: empty `available` gives no candidates and no «ок» in the card", () => {
    const rec = route({ ...bugfix, available: [] });
    assert.equal(rec.candidates.length, 0);
    assert.ok(rec.excluded.every((e) => e.reason === "not offered by orchestrator_capabilities"));
    assert.match(rec.card_markdown, /orchestrator_capabilities/);
    assert.doesNotMatch(rec.card_markdown, /«ок»/);
  });

  it("П1: missing `available` marks candidates unverified and warns", () => {
    const rec = route(bugfix);
    assert.ok(rec.candidates.length > 0);
    assert.ok(rec.candidates.every((c) => c.availability === "unverified"));
    assert.ok(rec.warnings.some((w) => w.includes("available")));
    const verified = route({ ...bugfix, available: [{ providerInstanceId: "codex", model: "gpt-6.2-sol" }] });
    assert.equal(verified.candidates[0].availability, "verified");
  });

  it("П2: the card numbers options by their real rank", () => {
    const rec = route({ ...bugfix, task_type: "feature", size: "medium" });
    assert.ok(rec.candidates.length >= 2);
    for (const c of rec.candidates) assert.match(rec.card_markdown, new RegExp(`^(\\*\\*[^*]+:\\*\\* )?${c.rank}\\. ${c.provider} · \\*\\*${c.label}\\*\\*`, "m"));
  });

  it("П4: same_as_current requires matching instance, model and effort", () => {
    const top = route(bugfix).candidates[0];
    const cur = { providerInstanceId: top.target.providerInstanceId, model: top.target.model };
    const other = top.effort === "low" ? "max" : "low";
    const find = (r: ReturnType<typeof route>) => r.candidates.find((c) => c.model_key === top.model_key)!;
    assert.equal(find(route({ ...bugfix, current: { ...cur, effort: top.effort } })).same_as_current, true);
    assert.equal(find(route({ ...bugfix, current: { ...cur, effort: other } })).same_as_current, false, "thread on another effort");
    assert.equal(find(route({ ...bugfix, current: cur })).same_as_current, false, "effort unknown");
    assert.equal(find(route({ ...bugfix, current: { model: cur.model, effort: top.effort } })).same_as_current, false, "instance unknown");
  });

  it("learns from logged outcomes", () => {
    const log = Array.from({ length: 20 }, () => ({ ts: "", kind: "outcome" as const, decision_id: "d", family: "claude-sonnet-5-5", task_type: "bugfix", outcome: "failure" }));
    const stats = buildStats(log);
    const before = route(bugfix).candidates.find((c) => c.family === "claude-sonnet-5-5");
    const after = route(bugfix, { pools: {} }, stats).candidates.find((c) => c.family === "claude-sonnet-5-5");
    assert.ok(before);
    assert.ok(!after || after.fit < before.fit || after.effort !== before.effort);
  });
});
