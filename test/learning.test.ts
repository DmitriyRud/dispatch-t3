import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { approve } from "../src/approval.ts";
import { ROOT, buildConfig, validateConfig } from "../src/config.ts";
import {
  bayesianCandidateUpdate,
  bayesianCellKey,
  betaCdf,
  betaCredibleInterval,
  betaQuantile,
  buildBayesianStats,
  classifyTechnicalFailure,
  cleanupTechnicalFailures,
  decayWeight,
  modelTaskKey,
  priorSuccessProb,
  summarizeBayesianModelTasks,
} from "../src/learning.ts";
import { recommend } from "../src/router.ts";
import { Store, buildStats, poolStatuses } from "../src/store.ts";
import type { TaskInput } from "../src/types.ts";

const FIXTURES = join(ROOT, "test", "fixtures", "config");
const now = new Date("2026-12-09T14:00:00Z");

function makeCfg() {
  const raw = parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8"));
  const bench = parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8"));
  return buildConfig(raw, bench, undefined, now);
}

describe("Phase 8: Beta distribution and calibrated prior", () => {
  it("computes accurate Beta CDF, quantiles, and 95% credible intervals", () => {
    // Beta(1, 1) is Uniform(0, 1)
    assert.ok(Math.abs(betaCdf(0.3, 1, 1) - 0.3) < 1e-6);
    const [uLo, uHi] = betaCredibleInterval(1, 1, 0.95);
    assert.ok(Math.abs(uLo - 0.025) < 1e-5);
    assert.ok(Math.abs(uHi - 0.975) < 1e-5);

    // Beta(2, 1): CDF(x) = x^2 → quantile(p) = sqrt(p)
    assert.ok(Math.abs(betaQuantile(0.25, 2, 1) - 0.5) < 1e-5);
    assert.ok(Math.abs(betaQuantile(0.025, 2, 1) - Math.sqrt(0.025)) < 1e-5);

    // Symmetry: Beta(a, b) mirrored against Beta(b, a)
    const [loA, hiA] = betaCredibleInterval(18, 2, 0.95);
    const [loB, hiB] = betaCredibleInterval(2, 18, 0.95);
    assert.ok(Math.abs(loA - (1 - hiB)) < 1e-5);
    assert.ok(Math.abs(hiA - (1 - loB)) < 1e-5);
    assert.ok(loA > 0.7 && loA < 0.76 && hiA > 0.98 && hiA < 0.995);
  });

  it("maps (fit - threshold) monotonically to calibrated prior p_success", () => {
    const pAt = priorSuccessProb(0.8, 0.8);
    assert.ok(Math.abs(pAt - 0.85) < 1e-6);
    const pAbove = priorSuccessProb(0.95, 0.8);
    const pBelow = priorSuccessProb(0.65, 0.8);
    assert.ok(pAbove > pAt && pAbove <= 0.98);
    assert.ok(pBelow < pAt && pBelow >= 0.05);
  });

  it("computes exponential recency weights and disables decay when halfLifeDays = 0", () => {
    const half = decayWeight("2026-10-10T14:00:00Z", now, 60); // 60 days old
    assert.ok(Math.abs(half - 0.5) < 1e-6);
    assert.equal(decayWeight("2026-01-01T00:00:00Z", now, 0), 1);
    assert.equal(decayWeight(null, now, 60), 1);
  });
});

describe("Phase 8: hierarchical Bayesian p_success and residual fit adjustment", () => {
  it("excludes blocked attempts and aggregates cell + model×task_type levels", () => {
    const rows = [
      {
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        effort: "high",
        task_type: "feature",
        risk: "high",
        outcome: "success",
        finished_at: now.toISOString(),
      },
      {
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        effort: "high",
        task_type: "feature",
        risk: "high",
        outcome: "blocked",
        finished_at: now.toISOString(),
      },
      {
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        effort: "low",
        task_type: "feature",
        risk: "normal",
        outcome: "corrected",
        finished_at: now.toISOString(),
      },
    ];
    const stats = buildBayesianStats(rows, { now, halfLifeDays: 60 });
    const ck = bayesianCellKey("claudeAgent", "claude-opus-5-5", "high", "feature", "high");
    const mk = modelTaskKey("claudeAgent", "claude-opus-5-5", "feature");
    assert.equal(stats.cells[ck].n, 1);
    assert.equal(stats.cells[ck].score, 1);
    assert.equal(stats.by_model_task[mk].n, 2);
    assert.ok(Math.abs(stats.by_model_task[mk].score - 0.8) < 1e-9);
  });

  it("does not drop fit below a high threshold when performance beats calibrated expectation", () => {
    const cfg = makeCfg();
    // 10 clean successes + 2 minor corrections (0 failures) on a 0.95-threshold task:
    // raw score = 11.2 / 12 = 0.933, which previously dragged fit=0.96 below 0.95.
    const rows = [
      ...Array.from({ length: 10 }, () => ({
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        effort: "high",
        task_type: "feature",
        risk: "high",
        outcome: "success",
        finished_at: now.toISOString(),
      })),
      ...Array.from({ length: 2 }, () => ({
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        effort: "high",
        task_type: "feature",
        risk: "high",
        outcome: "corrected",
        finished_at: now.toISOString(),
      })),
    ];
    const stats = buildBayesianStats(rows, { now, halfLifeDays: 0 });
    const ck = bayesianCellKey("claudeAgent", "claude-opus-5-5", "high", "feature", "high");
    const mk = modelTaskKey("claudeAgent", "claude-opus-5-5", "feature");
    const res = bayesianCandidateUpdate(cfg, {
      fitPrior: 0.96,
      threshold: 0.95,
      exactCell: stats.cells[ck],
      modelTaskCell: stats.by_model_task[mk],
    });
    assert.ok(res.fit >= 0.96, `expected fit >= 0.96, got ${res.fit}`);
    assert.ok(res.p_success > res.bayesian.prior_p);
    assert.equal(res.bayesian.sibling_n, 0, "exact cell outcomes are not double-counted as siblings");
  });

  it("refines p_success from model×task_type siblings without moving exact-cell fit", () => {
    const cfg = makeCfg();
    // 10 clean successes at medium/normal, 0 observations at high/high:
    const rows = Array.from({ length: 10 }, () => ({
      providerInstanceId: "antigravity",
      model: "gemini-4-hydrogen",
      effort: "medium",
      task_type: "feature",
      risk: "normal",
      outcome: "success",
      finished_at: now.toISOString(),
    }));
    const stats = buildBayesianStats(rows, { now, halfLifeDays: 0 });
    const ck = bayesianCellKey("antigravity", "gemini-4-hydrogen", "high", "feature", "high");
    const mk = modelTaskKey("antigravity", "gemini-4-hydrogen", "feature");
    const res = bayesianCandidateUpdate(cfg, {
      fitPrior: 0.9,
      threshold: 0.9,
      exactCell: stats.cells[ck],
      modelTaskCell: stats.by_model_task[mk],
    });
    assert.equal(res.fit, 0.9, "sibling outcomes must not alter exact-cell fit");
    assert.equal(res.learned, undefined);
    assert.equal(res.bayesian.sibling_n, 10);
    assert.ok(res.p_success > res.bayesian.prior_p, "strong sibling record lifts p_success");
  });

  it("drops fit below threshold and lowers p_success when exact cell genuinely fails", () => {
    const cfg = makeCfg();
    const rows = Array.from({ length: 8 }, () => ({
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
      effort: "low",
      task_type: "devops",
      risk: "normal",
      outcome: "failure",
      finished_at: now.toISOString(),
    }));
    const stats = buildBayesianStats(rows, { now, halfLifeDays: 0 });
    const ck = bayesianCellKey("claudeAgent", "claude-sonnet-5-5", "low", "devops", "normal");
    const mk = modelTaskKey("claudeAgent", "claude-sonnet-5-5", "devops");
    const res = bayesianCandidateUpdate(cfg, {
      fitPrior: 0.82,
      threshold: 0.8,
      exactCell: stats.cells[ck],
      modelTaskCell: stats.by_model_task[mk],
    });
    assert.ok(res.fit < 0.8, `expected fit < 0.8, got ${res.fit}`);
    assert.ok(res.p_success < 0.6);
    assert.equal(res.learned?.n, 8);
  });

  it("wires Bayesian evidence into recommend() and summarizes model×task_type posteriors", () => {
    const cfg = makeCfg();
    const task: TaskInput = { task_summary: "build widget", task_type: "feature", size: "small", risk: "normal" };
    const rows = Array.from({ length: 6 }, () => ({
      providerInstanceId: "claudeAgent",
      model: "claude-opus-5-5",
      effort: "low",
      task_type: "feature",
      risk: "normal",
      outcome: "success",
      finished_at: now.toISOString(),
    }));
    const bayesian = buildBayesianStats(rows, { now, halfLifeDays: 60 });
    const rec = recommend(cfg, task, { now, pools: poolStatuses(cfg, { pools: {} }, now), stats: {}, bayesian });
    assert.ok(rec.candidates.length > 0);
    for (const c of rec.candidates) {
      assert.ok(c.evidence.bayesian, "every candidate carries Bayesian diagnostics");
      assert.ok(c.evidence.bayesian.ci_low <= c.p_success && c.p_success <= c.evidence.bayesian.ci_high);
    }
    const summary = summarizeBayesianModelTasks(cfg, bayesian);
    assert.equal(summary.length, 1);
    assert.equal(summary[0].n, 6);
    assert.ok(summary[0].posterior_p > summary[0].prior_p);
  });

  it("validates learning.bayesian and learning.activation config bounds", () => {
    const cfg = makeCfg();
    assert.deepEqual(validateConfig(cfg), []);
    const bad = structuredClone(cfg);
    bad.learning.bayesian!.prior_at_threshold = 1.5;
    bad.learning.activation!.max_cost_ratio = 0.1;
    const errs = validateConfig(bad);
    assert.ok(errs.some((e) => e.includes("prior_at_threshold")));
    assert.ok(errs.some((e) => e.includes("max_cost_ratio")));
  });
});

describe("Phase 8: technical failure classification and SQLite cleanup", () => {
  it("classifies all 6 technical/external failure categories and keeps genuine model failures", () => {
    const technicalSamples: Array<[string, string]> = [
      ["Child thread re-ran dispatch routing and stopped at a new approval card.", "dispatch_routing"],
      ["Делегированный дочерний агент повторно запросил маршрутизацию (task_cancel).", "dispatch_routing"],
      ["T3 delegate_task unavailable; executor did not run.", "tool_unavailable"],
      ["Child task interrupted; initial role=docs was rejected by schema.", "tool_unavailable"],
      ["Delegated child failed: quota reached (resets in 4h).", "quota_exhausted"],
      ["Delegated child was stopped by a thread stop before finishing.", "interrupted"],
      ["Child stopped: rm -rf denied by permission system; no copy done.", "permission_or_env"],
      ["Staging run not executed: no staging DB access and token not configured.", "permission_or_env"],
      ["Child found the premise wrong. Real cause is INSUFFICIENT_MEMORY.", "missing_prerequisite"],
      ["Задача остановлена: без изменения backend сделать нельзя.", "missing_prerequisite"],
    ];
    for (const [note, expectedCat] of technicalSamples) {
      const cls = classifyTechnicalFailure(note);
      assert.equal(cls.technical, true, `expected technical for: ${note}`);
      assert.equal(cls.category, expectedCat);
    }

    const genuineModelFailures = [
      null,
      "",
      "npm run lint exit 1: 2 errors in packages/core; validation-gate exit 1; fixes not applied.",
      "Child report contained only cleanup output and no pass/fail table or totals.",
      "Runner ran 10 calls, but outputs hit the 1024-token cap so results are not conclusive.",
      "Model hallucinated a non-existent API method and broke unit tests.",
    ];
    for (const note of genuineModelFailures) {
      const cls = classifyTechnicalFailure(note);
      assert.equal(cls.technical, false, `must keep genuine failure: ${String(note)}`);
    }
  });

  it("dry-run previews without modifying DB, apply reclassifies atomically, and re-run is idempotent", () => {
    const cfg = makeCfg();
    const dir = mkdtempSync(join(tmpdir(), "dispatch-clean-"));
    const store = new Store(dir);
    try {
      const task: TaskInput = { task_summary: "task", task_type: "bugfix", size: "small", risk: "normal" };
      const addDecision = (id: string, outcome: "success" | "failure", note: string, usd: number) => {
        const rec = recommend(cfg, task, {
          now,
          pools: poolStatuses(cfg, store.readState(), now),
          stats: {},
          decisionId: id,
        });
        store.recordDecision(rec, cfg, now);
        approve(cfg, store, store.getDecision(id)!, { decision_id: id, rank: 1 }, now);
        store.finishAttempt(id, 1, { outcome, api_usd: usd, note }, now);
      };
      addDecision("d1", "success", "clean pass", 0.1);
      addDecision("d2", "failure", "T3 delegate_task unavailable; did not run.", 0.2);
      addDecision("d3", "failure", "Delegated child failed: quota reached before any work.", 0.15);
      addDecision("d4", "failure", "npm run lint exit 1: 2 errors; fixes not applied.", 0.25);

      const preview = cleanupTechnicalFailures(store, { dryRun: true });
      assert.equal(preview.dry_run, true);
      assert.equal(preview.scanned_failures, 3);
      assert.equal(preview.matched_technical, 2);
      assert.equal(preview.updated, 0);
      assert.equal(preview.kept_as_failure, 1);
      assert.equal(store.summary().outcomes.failure, 3, "dry-run must not modify DB");

      const applied = cleanupTechnicalFailures(store, { dryRun: false });
      assert.equal(applied.updated, 2);
      assert.equal(applied.kept_as_failure, 1);
      assert.equal(store.summary().outcomes.blocked, 2);
      assert.equal(store.summary().outcomes.failure, 1);
      assert.equal(store.summary().api_usd_total, 0.7, "cost total must be preserved for blocked attempts");

      // Quality stats now contain only d1 (success) and d4 (genuine failure): n=2, score=0.5
      const cells = Object.values(buildStats(store.outcomeRows()));
      assert.equal(cells.length, 1);
      assert.equal(cells[0].n, 2);
      assert.equal(cells[0].score, 0.5);

      // Re-running is idempotent
      const second = cleanupTechnicalFailures(store, { dryRun: false });
      assert.equal(second.scanned_failures, 1);
      assert.equal(second.matched_technical, 0);
      assert.equal(second.updated, 0);
    } finally {
      store.close();
    }
  });
});
