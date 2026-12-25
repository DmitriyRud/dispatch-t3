// Runs a strictly causal walk-forward evaluation over dispatch.db history and checks learning.mode readiness.
// Usage: npm run eval-learning [-- --json] [-- --simulate-cleanup] [-- --trace <file.jsonl>] [-- --state-dir <dir>]
import { appendFileSync, writeFileSync } from "node:fs";
import { loadConfig, resolvePaths } from "../src/config.ts";
import { evaluateHistory, type EvalStore, type EvalTraceRow, type PolicyEvalMetrics } from "../src/eval.ts";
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

type Policy = "learning" | "expected_cost";

const isHarmful = (r: EvalTraceRow, policy: Policy) =>
  r[`${policy}_changed`] && r.user !== null && r.user === r.baseline && r.outcome === "success";

/** Per chosen model: how often the learning policy moves away from it, and how often that is harmful. */
function byChosenModel(rows: EvalTraceRow[]) {
  const out = new Map<string, { model: string; decisions: number; shifts: number; harmful: number }>();
  for (const r of rows) {
    if (!r.user) continue;
    const model = r.user.slice(0, r.user.lastIndexOf("@"));
    const row = out.get(model) ?? { model, decisions: 0, shifts: 0, harmful: 0 };
    row.decisions += 1;
    if (r.learning_changed) row.shifts += 1;
    if (isHarmful(r, "learning")) row.harmful += 1;
    out.set(model, row);
  }
  return [...out.values()].sort((a, b) => b.decisions - a.decisions);
}

function evaluate(source: EvalStore, onDecision?: (row: EvalTraceRow) => void) {
  const rows: EvalTraceRow[] = [];
  const report = evaluateHistory(cfg, source, {
    simulateCleanup,
    maxExamples: 10,
    onDecision: (row) => {
      rows.push(row);
      onDecision?.(row);
    },
  });
  return {
    ...report,
    by_chosen_model: byChosenModel(rows),
  };
}

const cfg = await loadConfig();
const store = new Store(stateDir);
// The replay can only recommend models enabled now, so agreement with a choice of a retired model is impossible.
const availableModels = cfg.models.filter((m) => m.enabled).map((m) => m.key);
const availableStore: EvalStore = {
  evalDataset() {
    const { decisions, attempts } = store.evalDataset();
    const available = new Set(availableModels);
    return {
      decisions: decisions.filter((d) => d.approval_model_key !== null && available.has(d.approval_model_key)),
      attempts: attempts.filter((a) => available.has(a.model_key)),
    };
  },
};
try {
  const full = evaluate(
    store,
    tracePath ? (row) => appendFileSync(tracePath, JSON.stringify(row) + "\n", "utf8") : undefined,
  );
  const report = { ...full, available_now: { models: availableModels, ...evaluate(availableStore) } };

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

    const now = report.available_now;
    console.log(
      `Decisions whose chosen model is available now: ${now.dataset.decisions} of ${ds.decisions} (${now.models.join(", ")})`,
    );
    console.table([
      fmtPol("bayesian_learning", now.policies.bayesian_learning),
      fmtPol("bayesian_expected_cost", now.policies.bayesian_expected_cost),
    ]);
    console.table(now.by_chosen_model);
    console.log(`Readiness on this slice (informational): ${now.readiness.summary}\n`);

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
