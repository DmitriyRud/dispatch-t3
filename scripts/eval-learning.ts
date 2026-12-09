// Runs a strictly causal walk-forward evaluation over dispatch.db history and checks learning.mode readiness.
// Usage: npm run eval-learning [-- --json] [-- --simulate-cleanup] [-- --trace <file.jsonl>] [-- --state-dir <dir>]
import { appendFileSync, writeFileSync } from "node:fs";
import { loadConfig, resolvePaths } from "../src/config.ts";
import { evaluateHistory, type PolicyEvalMetrics } from "../src/eval.ts";
import { Store } from "../src/store.ts";

const args = process.argv.slice(2);
const USAGE =
  "Usage: npm run eval-learning [-- --json] [-- --simulate-cleanup] [-- --trace <file.jsonl>] [-- --state-dir <dir>]";

if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const VALUE_FLAGS = new Set(["--state-dir", "--trace"]);
const BOOL_FLAGS = new Set(["--json", "--simulate-cleanup"]);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (VALUE_FLAGS.has(a)) {
    if (!args[i + 1] || args[i + 1].startsWith("-")) {
      console.error(`Missing value for ${a}\n${USAGE}`);
      process.exit(2);
    }
    i++;
    continue;
  }
  if (BOOL_FLAGS.has(a)) continue;
  console.error(`Unknown option: ${a}\n${USAGE}`);
  process.exit(2);
}

const asJson = args.includes("--json");
const simulateCleanup = args.includes("--simulate-cleanup");
const tracePath = args.includes("--trace") ? args[args.indexOf("--trace") + 1] : undefined;
const stateDir = args.includes("--state-dir") ? args[args.indexOf("--state-dir") + 1] : resolvePaths().stateDir;

if (tracePath) writeFileSync(tracePath, "", "utf8");

const cfg = await loadConfig();
const store = new Store(stateDir);
try {
  const report = evaluateHistory(cfg, store, {
    simulateCleanup,
    maxExamples: 10,
    onDecision: tracePath
      ? (row) => {
          appendFileSync(tracePath, JSON.stringify(row) + "\n", "utf8");
        }
      : undefined,
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const ds = report.dataset;
    console.log(`state: ${store.dbPath}`);
    console.log(
      `dataset: decisions=${ds.decisions} (compared=${ds.compared_decisions}), ` +
        `attempts=${ds.finished_attempts} (non-blocked=${ds.non_blocked_attempts}, blocked=${ds.blocked_attempts}), ` +
        `uncleaned_tech_failures=${ds.uncleaned_technical_failures}, learned_cells=${ds.learned_cells}/${ds.total_cells}\n`,
    );

    console.log("Walk-forward p_success calibration:");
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
      matched: p.matched_user,
      base_fail: p.baseline_failed_or_escalated,
      cost_save: p.cost_saving,
      harmful: p.harmful,
      harm_rate: `${(p.harmful_shift_rate * 100).toFixed(1)}%`,
      cost_ratio: `${p.cost_ratio}x`,
    });
    console.log("Policy replay vs baseline:");
    console.table([
      fmtPol("bayesian_learning", report.policies.bayesian_learning),
      fmtPol("bayesian_expected_cost", report.policies.bayesian_expected_cost),
    ]);

    const topMt = report.bayesian_by_model_task.slice(0, 15).map((r) => ({
      model_task: `${r.model} | ${r.task_type}`,
      n: r.n,
      eff_n: r.eff_n,
      raw: r.raw_score,
      post_p: r.posterior_p,
      ci95: `[${r.ci_low}, ${r.ci_high}]`,
    }));
    if (topMt.length) {
      console.log("Bayesian p_success by model × task_type (top 15):");
      console.table(topMt);
    }

    console.log("Activation readiness (learning.mode):");
    for (const c of report.readiness.checks) {
      console.log(`  [${c.passed ? "PASS" : "FAIL"}] ${c.name}: ${c.detail} (required ${c.required})`);
    }
    console.log("Activation readiness (learning.expected_cost):");
    for (const c of report.readiness.expected_cost_checks.slice(-3)) {
      console.log(`  [${c.passed ? "PASS" : "FAIL"}] ${c.name}: ${c.detail} (required ${c.required})`);
    }
    console.log(
      `\nVERDICT: ${report.readiness.summary}\n` +
        `  recommended learning.mode:          ${report.readiness.recommended_mode}\n` +
        `  recommended learning.expected_cost: ${report.readiness.recommended_expected_cost}`,
    );
  }
} finally {
  store.close();
}
