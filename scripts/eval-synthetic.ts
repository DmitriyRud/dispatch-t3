// Runs a reproducible, offline synthetic benchmark over test/fixtures/eval-synthetic.json.
// Zero dependency on ~/.dispatch-t3, local credentials, or network access.
// NOTE: All tasks, outcomes, and cost figures are from a synthetic benchmark fixture,
// not empirical production telemetry.
// Usage: npm run eval:synthetic [-- --json] [-- --live-config]
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { approve } from "../src/approval.ts";
import { ROOT, buildConfig } from "../src/config.ts";
import { evaluateHistory, type PolicyEvalMetrics } from "../src/eval.ts";
import { estimateCost, modelQuality, recommend, round, thresholdFor } from "../src/router.ts";
import { Store, poolStatuses } from "../src/store.ts";
import type { Effort, Need, Outcome, Risk, RouterConfig, Size, TaskInput, TaskType } from "../src/types.ts";

interface SyntheticDecisionSpec {
  id: string;
  offset_minutes: number;
  task_summary: string;
  task_type: TaskType;
  size: Size;
  risk: Risk;
  needs?: Need[];
  chosen_rank: number;
  outcome: Outcome;
  note?: string;
}

interface SyntheticFixture {
  kind: "synthetic benchmark";
  schema: number;
  disclaimer: string;
  base_time: string;
  eval_now: string;
  config_fixture: string;
  decisions: SyntheticDecisionSpec[];
}

const args = process.argv.slice(2);
const USAGE = "Usage: npm run eval:synthetic [-- --json] [-- --live-config]";

if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

for (const a of args) {
  if (a === "--json" || a === "--live-config") continue;
  console.error(`Unknown option: ${a}\n${USAGE}`);
  process.exit(2);
}

const asJson = args.includes("--json");
const useLiveConfig = args.includes("--live-config");

const fixturePath = join(ROOT, "test", "fixtures", "eval-synthetic.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as SyntheticFixture;
if (fixture.kind !== "synthetic benchmark" || !Array.isArray(fixture.decisions) || fixture.decisions.length === 0) {
  throw new Error(`Invalid synthetic benchmark fixture: ${fixturePath}`);
}

const baseTime = new Date(fixture.base_time);
const evalNow = new Date(fixture.eval_now);
const configDir = useLiveConfig ? join(ROOT, "config") : join(ROOT, fixture.config_fixture);
const rawRouter = parse(readFileSync(join(configDir, "router.yaml"), "utf8"));
const rawBench = parse(readFileSync(join(configDir, "benchmarks.yaml"), "utf8"));
const cfg: RouterConfig = buildConfig(rawRouter, rawBench, undefined, baseTime);

interface StrategyTotals {
  strategy: string;
  decisions: number;
  cleared_threshold: number;
  threshold_pass_rate: number;
  total_est_api_usd: number;
  mean_est_api_usd: number;
}

function eligibleModels(config: RouterConfig, task: TaskInput) {
  return Object.values(config.models).filter((m) => {
    if (!m.enabled || m.fallback_only) return false;
    if (task.risk === "high" && m.prior < config.policy.high_risk_min_prior) return false;
    if (task.needs?.some((n) => !m.capabilities.includes(n))) return false;
    return m.efforts.length > 0;
  });
}

function compareBaselines(config: RouterConfig, decisions: SyntheticDecisionSpec[]): StrategyTotals[] {
  const totals = {
    always_strongest: { cleared: 0, usd: 0 },
    always_cheapest: { cleared: 0, usd: 0 },
    dispatch_baseline: { cleared: 0, usd: 0 },
  };
  const pools = poolStatuses(config, { pools: {} }, baseTime);

  for (const d of decisions) {
    const task: TaskInput = {
      task_summary: d.task_summary,
      task_type: d.task_type,
      size: d.size,
      risk: d.risk,
      ...(d.needs?.length ? { needs: d.needs } : {}),
    };
    const threshold = thresholdFor(config, task);
    const eligible = eligibleModels(config, task);

    // 1. Always strongest: highest fit at max allowed effort among eligible models
    let strongest: { fit: number; usd: number } | undefined;
    // 2. Always cheapest: lowest est_api_usd at lowest effort among eligible models
    let cheapest: { fit: number; usd: number } | undefined;

    for (const m of eligible) {
      const { quality } = modelQuality(config, m, task.task_type);
      const allowedEfforts = m.efforts.filter((e) => e !== "ultra");
      const maxEffort: Effort = allowedEfforts[allowedEfforts.length - 1] ?? m.efforts[0];
      const minEffort: Effort = allowedEfforts[0] ?? m.efforts[0];

      const strongFit = quality * (m.effort_curve?.[maxEffort] ?? config.default_effort_curve[maxEffort] ?? 1);
      const strongUsd = estimateCost(config, m, task.size, maxEffort).usd;
      if (!strongest || strongFit > strongest.fit || (strongFit === strongest.fit && strongUsd > strongest.usd)) {
        strongest = { fit: strongFit, usd: strongUsd };
      }

      const cheapFit = quality * (m.effort_curve?.[minEffort] ?? config.default_effort_curve[minEffort] ?? 1);
      const cheapUsd = estimateCost(config, m, task.size, minEffort).usd;
      if (!cheapest || cheapUsd < cheapest.usd || (cheapUsd === cheapest.usd && cheapFit > cheapest.fit)) {
        cheapest = { fit: cheapFit, usd: cheapUsd };
      }
    }

    if (strongest) {
      if (strongest.fit >= threshold) totals.always_strongest.cleared++;
      totals.always_strongest.usd += strongest.usd;
    }
    if (cheapest) {
      if (cheapest.fit >= threshold) totals.always_cheapest.cleared++;
      totals.always_cheapest.usd += cheapest.usd;
    }

    // 3. Dispatch deterministic baseline
    const rec = recommend(config, task, { now: baseTime, pools, stats: {}, decisionId: d.id });
    const top = rec.candidates[0];
    if (top) {
      if (!top.below_threshold && top.fit >= threshold) totals.dispatch_baseline.cleared++;
      totals.dispatch_baseline.usd += top.est_api_usd;
    }
  }

  const n = decisions.length;
  const fmt = (strategy: string, t: { cleared: number; usd: number }): StrategyTotals => ({
    strategy,
    decisions: n,
    cleared_threshold: t.cleared,
    threshold_pass_rate: round(t.cleared / n, 3),
    total_est_api_usd: round(t.usd, 2),
    mean_est_api_usd: round(t.usd / n, 3),
  });

  return [
    fmt("always_strongest", totals.always_strongest),
    fmt("always_cheapest", totals.always_cheapest),
    fmt("dispatch_baseline", totals.dispatch_baseline),
  ];
}

const tmpDir = mkdtempSync(join(tmpdir(), "dispatch-eval-synthetic-"));
const store = new Store(tmpDir);
try {
  for (const d of fixture.decisions) {
    const created = new Date(baseTime.getTime() + d.offset_minutes * 60_000);
    const finished = new Date(created.getTime() + 30_000);
    const task: TaskInput = {
      task_summary: d.task_summary,
      task_type: d.task_type,
      size: d.size,
      risk: d.risk,
      ...(d.needs?.length ? { needs: d.needs } : {}),
    };
    const pools = poolStatuses(cfg, { pools: {} }, created);
    const rec = recommend(cfg, task, { now: created, pools, stats: {}, decisionId: d.id });
    store.recordDecision(rec, cfg, created);

    const validRank = Math.min(Math.max(1, d.chosen_rank), Math.max(1, rec.candidates.length));
    approve(cfg, store, store.getDecision(d.id)!, { decision_id: d.id, rank: validRank }, created);
    const chosenCand = rec.candidates[validRank - 1] ?? rec.candidates[0];
    store.finishAttempt(
      d.id,
      1,
      {
        outcome: d.outcome,
        api_usd: chosenCand?.est_api_usd ?? 0.1,
        note: d.note,
      },
      finished,
    );
  }

  const strategyComparison = compareBaselines(cfg, fixture.decisions);
  const report = evaluateHistory(cfg, store, { now: evalNow, maxExamples: 5 });

  const output = {
    benchmark_type: "synthetic benchmark" as const,
    disclaimer: fixture.disclaimer,
    methodology: {
      fixture: "test/fixtures/eval-synthetic.json",
      config_source: useLiveConfig ? "config/ (catalog: null)" : `${fixture.config_fixture} (frozen, catalog: null)`,
      sample_size: fixture.decisions.length,
      base_time: fixture.base_time,
      eval_now: fixture.eval_now,
      state_isolation: "temporary SQLite directory deleted on exit (no ~/.dispatch-t3 dependency)",
    },
    strategy_comparison: strategyComparison,
    walk_forward_eval: report,
  };

  if (asJson) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log("=== SYNTHETIC BENCHMARK (offline reproducible fixture — not real production data) ===");
    console.log(`Note: ${fixture.disclaimer}`);
    console.log(
      `Methodology: fixture=test/fixtures/eval-synthetic.json, config=${output.methodology.config_source}, ` +
        `n=${fixture.decisions.length}, base_time=${fixture.base_time}, eval_now=${fixture.eval_now}\n`,
    );

    console.log("Strategy comparison on synthetic task set (API-equivalent estimates, not measured billing):");
    console.table(strategyComparison);

    const ds = report.dataset;
    console.log(
      `Synthetic walk-forward dataset: decisions=${ds.decisions} (compared=${ds.compared_decisions}), ` +
        `attempts=${ds.finished_attempts} (non-blocked=${ds.non_blocked_attempts}, blocked=${ds.blocked_attempts}), ` +
        `uncleaned_tech_failures=${ds.uncleaned_technical_failures}, learned_cells=${ds.learned_cells}/${ds.total_cells}\n`,
    );

    console.log("Walk-forward p_success calibration (synthetic benchmark):");
    console.table([
      { estimator: "legacy_fit", ...report.calibration.legacy_fit },
      { estimator: "calibrated_prior", ...report.calibration.calibrated_prior },
      { estimator: "bayesian_cell", ...report.calibration.bayesian_cell },
      { estimator: "bayesian_hierarchical", ...report.calibration.bayesian_hierarchical },
    ]);

    const fmtPol = (name: string, p: PolicyEvalMetrics) => ({
      policy: name,
      approved: p.approved_decisions,
      base_agree: `${(p.baseline_user_agreement * 100).toFixed(1)}%`,
      pol_agree: `${(p.policy_user_agreement * 100).toFixed(1)}%`,
      delta_pp: `${(p.agreement_delta * 100).toFixed(2)}`,
      shifts: p.shifts,
      harmful: p.harmful,
      harm_rate: `${(p.harmful_shift_rate * 100).toFixed(1)}%`,
      cost_ratio: `${p.cost_ratio}x`,
    });
    console.log("Policy replay vs baseline (synthetic benchmark):");
    console.table([
      fmtPol("bayesian_learning", report.policies.bayesian_learning),
      fmtPol("bayesian_expected_cost", report.policies.bayesian_expected_cost),
    ]);

    console.log("Activation readiness gates (synthetic benchmark):");
    for (const c of report.readiness.checks) {
      console.log(`  [${c.passed ? "PASS" : "FAIL"}] ${c.name}: ${c.detail} (required ${c.required})`);
    }
    console.log(
      `\nSYNTHETIC BENCHMARK VERDICT: ${report.readiness.summary}\n` +
        `  recommended learning.mode:          ${report.readiness.recommended_mode}\n` +
        `  recommended learning.expected_cost: ${report.readiness.recommended_expected_cost}`,
    );
  }
} finally {
  store.close();
  rmSync(tmpDir, { recursive: true, force: true });
}
