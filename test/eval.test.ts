import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { approve } from "../src/approval.ts";
import { ROOT, buildConfig } from "../src/config.ts";
import { evaluateHistory, evaluateReadiness, type EvalTraceRow, type LearningEvalReport } from "../src/eval.ts";
import { cleanupTechnicalFailures } from "../src/learning.ts";
import { recommend } from "../src/router.ts";
import { Store, poolStatuses } from "../src/store.ts";
import type { Outcome, Risk, Size, TaskInput, TaskType } from "../src/types.ts";

const FIXTURES = join(ROOT, "test", "fixtures", "config");
const baseTime = new Date("2026-11-20T10:00:00Z");

function makeCfg() {
  const raw = parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8"));
  const bench = parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8"));
  return buildConfig(raw, bench, undefined, baseTime);
}

function seedDecision(
  cfg: ReturnType<typeof makeCfg>,
  store: Store,
  opts: {
    id: string;
    minutesOffset: number;
    task_type: TaskType;
    size: Size;
    risk: Risk;
    outcome: Outcome;
    note?: string;
    rank?: number;
  },
) {
  const created = new Date(baseTime.getTime() + opts.minutesOffset * 60_000);
  const finished = new Date(created.getTime() + 30_000);
  const task: TaskInput = {
    task_summary: `task ${opts.id}`,
    task_type: opts.task_type,
    size: opts.size,
    risk: opts.risk,
  };
  const rec = recommend(cfg, task, {
    now: created,
    pools: poolStatuses(cfg, store.readState(), created),
    stats: {},
    decisionId: opts.id,
  });
  store.recordDecision(rec, cfg, created);
  approve(cfg, store, store.getDecision(opts.id)!, { decision_id: opts.id, rank: opts.rank ?? 1 }, created);
  store.finishAttempt(
    opts.id,
    1,
    { outcome: opts.outcome, api_usd: rec.candidates[0]?.est_api_usd ?? 0.1, note: opts.note },
    finished,
  );
}

describe("Phase 8: walk-forward causal eval and readiness gate", () => {
  it("reports not ready when attempts or learned cells are below thresholds", () => {
    const cfg = makeCfg();
    const dir = mkdtempSync(join(tmpdir(), "dispatch-eval-small-"));
    const store = new Store(dir);
    try {
      for (let i = 0; i < 6; i++) {
        seedDecision(cfg, store, {
          id: `d${i}`,
          minutesOffset: i * 5,
          task_type: "bugfix",
          size: "small",
          risk: "normal",
          outcome: "success",
        });
      }
      const traces: EvalTraceRow[] = [];
      const report = evaluateHistory(cfg, store, {
        now: new Date("2026-12-09T14:00:00Z"),
        onDecision: (r) => traces.push(r),
      });
      assert.equal(report.dataset.decisions, 6);
      assert.equal(report.dataset.non_blocked_attempts, 6);
      assert.equal(report.dataset.learned_cells, 1);
      assert.equal(traces.length, 6, "streams one trace row per compared decision");
      assert.equal(report.readiness.ready, false);
      assert.equal(report.readiness.recommended_mode, "shadow");
      const failed = report.readiness.checks.filter((c) => !c.passed).map((c) => c.name);
      assert.ok(failed.includes("min_finished_attempts"));
      assert.ok(failed.includes("min_learned_cells"));
    } finally {
      store.close();
    }
  });

  it("blocks activation when uncleaned technical failures remain, and unlocks after cleanup", () => {
    const cfg = makeCfg();
    cfg.learning.activation = {
      ...cfg.learning.activation!,
      min_finished_attempts: 25,
      min_learned_cells: 5,
    };
    const dir = mkdtempSync(join(tmpdir(), "dispatch-eval-clean-"));
    const store = new Store(dir);
    try {
      const classes: Array<[TaskType, Size, Risk]> = [
        ["bugfix", "small", "normal"],
        ["feature", "medium", "normal"],
        ["docs", "small", "low"],
        ["tests", "small", "normal"],
        ["ui", "small", "low"],
      ];
      let idx = 0;
      for (const [task_type, size, risk] of classes) {
        for (let k = 0; k < 6; k++) {
          seedDecision(cfg, store, {
            id: `ok-${idx}`,
            minutesOffset: idx * 5,
            task_type,
            size,
            risk,
            outcome: "success",
          });
          idx++;
        }
      }
      // Add 2 technical failures logged as 'failure'
      seedDecision(cfg, store, {
        id: "tech-1",
        minutesOffset: idx++ * 5,
        task_type: "bugfix",
        size: "small",
        risk: "normal",
        outcome: "failure",
        note: "T3 delegate_task unavailable; did not run.",
      });
      seedDecision(cfg, store, {
        id: "tech-2",
        minutesOffset: idx++ * 5,
        task_type: "feature",
        size: "medium",
        risk: "normal",
        outcome: "failure",
        note: "Delegated child failed: quota reached.",
      });

      const evalNow = new Date(baseTime.getTime() + 500 * 60_000);
      const before = evaluateHistory(cfg, store, { now: evalNow });
      assert.equal(before.dataset.uncleaned_technical_failures, 2);
      assert.equal(before.readiness.ready, false);
      assert.equal(before.readiness.checks.find((c) => c.name === "clean_technical_failures")?.passed, false);

      // simulateCleanup previews post-cleanup readiness without writing to DB
      const sim = evaluateHistory(cfg, store, { now: evalNow, simulateCleanup: true });
      assert.equal(sim.dataset.uncleaned_technical_failures, 0);
      assert.equal(sim.dataset.blocked_attempts, 2);
      assert.equal(sim.readiness.ready, true);
      assert.equal(sim.readiness.recommended_mode, "active");
      assert.ok(sim.calibration.bayesian_hierarchical.brier <= sim.calibration.calibrated_prior.brier + 1e-4);

      // Actual DB cleanup then unlocks readiness persistently
      cleanupTechnicalFailures(store, { dryRun: false });
      const after = evaluateHistory(cfg, store, { now: evalNow });
      assert.equal(after.dataset.uncleaned_technical_failures, 0);
      assert.equal(after.dataset.blocked_attempts, 2);
      assert.equal(after.readiness.ready, true);
      assert.equal(after.readiness.recommended_mode, "active");
    } finally {
      store.close();
    }
  });

  it("is strictly causal: future failures do not leak into earlier decisions", () => {
    const cfg = makeCfg();
    const dir = mkdtempSync(join(tmpdir(), "dispatch-eval-causal-"));
    const store = new Store(dir);
    try {
      // First decision runs cleanly; then 15 later failures happen in the same cell.
      seedDecision(cfg, store, {
        id: "first",
        minutesOffset: 0,
        task_type: "bugfix",
        size: "small",
        risk: "normal",
        outcome: "success",
      });
      for (let i = 1; i <= 15; i++) {
        seedDecision(cfg, store, {
          id: `fail-${i}`,
          minutesOffset: i * 10,
          task_type: "bugfix",
          size: "small",
          risk: "normal",
          outcome: "failure",
          note: "model produced broken code",
        });
      }
      const traces: EvalTraceRow[] = [];
      evaluateHistory(cfg, store, {
        now: new Date(baseTime.getTime() + 400 * 60_000),
        onDecision: (r) => traces.push(r),
      });
      assert.equal(traces[0].decision_id, "first");
      assert.equal(traces[0].learning_changed, false, "earliest decision must not see future failures");
      assert.ok(
        traces.slice(6).some((t) => t.learning_changed),
        "later decisions react after >= min_outcomes_for_learning failures",
      );
    } finally {
      store.close();
    }
  });

  it("gates learning.mode and learning.expected_cost independently on agreement, churn, and cost", () => {
    const cfg = makeCfg();
    const dataset: LearningEvalReport["dataset"] = {
      decisions: 200,
      compared_decisions: 200,
      finished_attempts: 180,
      non_blocked_attempts: 170,
      blocked_attempts: 10,
      uncleaned_technical_failures: 0,
      learned_cells: 8,
      total_cells: 40,
    };
    const calibration: LearningEvalReport["calibration"] = {
      legacy_fit: {
        n: 170,
        brier: 0.055,
        log_loss: 0.3,
        mean_predicted: 0.82,
        mean_observed: 0.94,
        calibration_bias: -0.12,
      },
      calibrated_prior: {
        n: 170,
        brier: 0.032,
        log_loss: 0.23,
        mean_predicted: 0.9,
        mean_observed: 0.94,
        calibration_bias: -0.04,
      },
      bayesian_cell: {
        n: 170,
        brier: 0.031,
        log_loss: 0.225,
        mean_predicted: 0.91,
        mean_observed: 0.94,
        calibration_bias: -0.03,
      },
      bayesian_hierarchical: {
        n: 170,
        brier: 0.03,
        log_loss: 0.22,
        mean_predicted: 0.915,
        mean_observed: 0.94,
        calibration_bias: -0.025,
      },
    };
    const goodPolicy = {
      compared_decisions: 200,
      approved_decisions: 190,
      baseline_user_agreement: 0.72,
      policy_user_agreement: 0.71,
      agreement_delta: -0.01,
      baseline_model_agreement: 0.75,
      policy_model_agreement: 0.75,
      shifts: 10,
      matched_user: 4,
      baseline_failed_or_escalated: 1,
      cost_saving: 4,
      harmful: 1,
      other: 0,
      harmful_shift_rate: 0.1,
      baseline_est_usd: 100,
      policy_est_usd: 98,
      cost_ratio: 0.98,
      examples: [],
    };
    const badEcPolicy = {
      ...goodPolicy,
      policy_user_agreement: 0.6,
      agreement_delta: -0.12,
      shifts: 50,
      harmful: 20,
      harmful_shift_rate: 0.4,
      policy_est_usd: 120,
      cost_ratio: 1.2,
    };

    const res = evaluateReadiness(cfg, dataset, calibration, {
      bayesian_learning: goodPolicy,
      bayesian_expected_cost: badEcPolicy,
    });
    assert.equal(res.ready, true);
    assert.equal(res.recommended_mode, "active");
    assert.equal(res.recommended_expected_cost, "shadow");
    assert.equal(res.expected_cost_checks.find((c) => c.name === "agreement_non_regression")?.passed, false);
    assert.equal(res.expected_cost_checks.find((c) => c.name === "harmful_shift_rate")?.passed, false);
    assert.equal(res.expected_cost_checks.find((c) => c.name === "cost_budget")?.passed, false);
  });
});
