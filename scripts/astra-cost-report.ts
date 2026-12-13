// Read-only cost-effectiveness report for gpt-6.3-astra on effort levels "low" and "medium".
// Usage: node scripts/astra-cost-report.ts [--json] [--state-dir <dir>] [--db <path>]
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, resolvePaths } from "../src/config.ts";
import { EFFORTS, type Effort, type Outcome } from "../src/types.ts";

// Silence Node 22's experimental SQLite warning, matching src/store.ts.
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const msg = typeof warning === "string" ? warning : warning?.message;
  if (typeof msg === "string" && msg.includes("SQLite")) return;
  return (emitWarning as (...a: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;
const { DatabaseSync } = await import("node:sqlite");
process.emitWarning = emitWarning;

export const TARGET_MODEL = "gpt-6.3-astra";
export const COMPARISON_MODELS = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"] as const;
export const TARGET_EFFORTS = ["low", "medium"] as const;
export const MODEL_MIN_FINISHED_ATTEMPTS = 30;
export type TargetEffort = (typeof TARGET_EFFORTS)[number];

export interface OpenAttempt {
  attempt_id: string;
  decision_id: string;
  model: string;
  effort: string;
  created_at: string;
}

export interface ComparisonRow {
  model: string;
  effort: TargetEffort;
  attempts_total: number;
  attempts_non_blocked: number;
  decisions_started: number;
  decisions_accepted: number;
  first_attempt_success_count: number;
  first_attempt_success_rate: number | null;
  avg_retries_to_accepted: number | null;
  median_time_to_accepted_sec: number | null;
  total_api_usd_to_accepted: number;
}

export interface RawAttemptRow {
  attempt_id: string;
  decision_id: string;
  attempt_no: number;
  role: string;
  created_at: string;
  finished_at: string | null;
  model_key: string;
  model: string;
  effort: string;
  outcome: Outcome | null;
  api_usd: number | null;
  actual_tokens: number | null;
}

export interface EffortReport {
  effort: TargetEffort;
  attempts_total: number;
  attempts_non_blocked: number;
  decisions_started: number;
  decisions_accepted: number;
  first_attempt_success_count: number;
  first_attempt_success_rate: number | null;
  avg_retries_to_accepted: number | null;
  avg_effort_escalations_to_accepted: number | null;
  median_time_to_accepted_sec: number | null;
  total_tokens_to_accepted: number;
  attempts_with_tokens_to_accepted: number;
  total_api_usd_to_accepted: number;
  sufficient_data: boolean;
  verdict: "sufficient data" | "insufficient data";
  router_sufficient_data: boolean;
  router_verdict: "sufficient data" | "insufficient data";
}

export interface AstraCostReport {
  model: string;
  db_path: string;
  threshold: {
    source: string;
    min_finished_attempts: number;
    model_min_finished_attempts: number;
  };
  by_effort: Record<TargetEffort, EffortReport>;
  combined: {
    attempts_total: number;
    attempts_non_blocked: number;
    decisions_started: number;
    decisions_accepted: number;
    sufficient_data: boolean;
    verdict: "sufficient data" | "insufficient data";
    router_sufficient_data: boolean;
    router_verdict: "sufficient data" | "insufficient data";
  };
  open_attempts: OpenAttempt[];
  comparison: ComparisonRow[];
  model_conclusion: string;
  router_conclusion: string;
  conclusion: string;
}

function effortRank(effort: string): number {
  return EFFORTS.indexOf(effort as Effort);
}

function isAccepted(outcome: Outcome | null): boolean {
  return outcome === "success" || outcome === "corrected";
}

function matchesModel(row: Pick<RawAttemptRow, "model" | "model_key">, modelName: string): boolean {
  return row.model === modelName || row.model_key === modelName;
}

function round(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeModelEffortReport(
  executorRows: RawAttemptRow[],
  byDecision: Map<string, RawAttemptRow[]>,
  modelName: string,
  effort: TargetEffort,
  modelMinFinishedAttempts: number,
  routerMinFinishedAttempts: number,
): EffortReport {
  const effortAttempts = executorRows.filter((r) => matchesModel(r, modelName) && r.effort === effort);
  const nonBlockedAttempts = effortAttempts.filter((r) => r.outcome !== "blocked");

  // Decisions whose first executor attempt used this model at this effort.
  const startedDecisions: RawAttemptRow[][] = [];
  for (const attempts of byDecision.values()) {
    const first = attempts.find((a) => a.attempt_no === 1);
    if (first && matchesModel(first, modelName) && first.effort === effort) {
      startedDecisions.push(attempts);
    }
  }

  let firstAttemptSuccessCount = 0;
  let acceptedDecisions = 0;
  let totalRetriesToAccepted = 0;
  let totalEscalationsToAccepted = 0;
  const durationsSec: number[] = [];
  let totalTokensToAccepted = 0;
  let attemptsWithTokensToAccepted = 0;
  let totalApiUsdToAccepted = 0;

  for (const attempts of startedDecisions) {
    const first = attempts.find((a) => a.attempt_no === 1)!;
    if (first.outcome === "success") firstAttemptSuccessCount += 1;

    const acceptedIdx = attempts.findIndex((a) => isAccepted(a.outcome));
    if (acceptedIdx === -1) continue;

    acceptedDecisions += 1;
    const chain = attempts.slice(0, acceptedIdx + 1);
    totalRetriesToAccepted += Math.max(0, chain.length - 1);

    let escalations = 0;
    for (let i = 1; i < chain.length; i++) {
      const prevRank = effortRank(chain[i - 1].effort);
      const currRank = effortRank(chain[i].effort);
      if (prevRank !== -1 && currRank !== -1 && currRank > prevRank) {
        escalations += 1;
      }
    }
    totalEscalationsToAccepted += escalations;

    const startMs = Date.parse(chain[0].created_at);
    const endTs = chain[chain.length - 1].finished_at;
    const endMs = endTs ? Date.parse(endTs) : Number.NaN;
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      durationsSec.push((endMs - startMs) / 1000);
    }

    for (const step of chain) {
      if (typeof step.actual_tokens === "number" && Number.isFinite(step.actual_tokens)) {
        totalTokensToAccepted += step.actual_tokens;
        attemptsWithTokensToAccepted += 1;
      }
      if (typeof step.api_usd === "number" && Number.isFinite(step.api_usd)) {
        totalApiUsdToAccepted += step.api_usd;
      }
    }
  }

  const modelSufficient = nonBlockedAttempts.length >= modelMinFinishedAttempts;
  const routerSufficient = nonBlockedAttempts.length >= routerMinFinishedAttempts;
  const medSec = median(durationsSec);

  return {
    effort,
    attempts_total: effortAttempts.length,
    attempts_non_blocked: nonBlockedAttempts.length,
    decisions_started: startedDecisions.length,
    decisions_accepted: acceptedDecisions,
    first_attempt_success_count: firstAttemptSuccessCount,
    first_attempt_success_rate:
      startedDecisions.length > 0 ? round(firstAttemptSuccessCount / startedDecisions.length, 4) : null,
    avg_retries_to_accepted: acceptedDecisions > 0 ? round(totalRetriesToAccepted / acceptedDecisions, 3) : null,
    avg_effort_escalations_to_accepted:
      acceptedDecisions > 0 ? round(totalEscalationsToAccepted / acceptedDecisions, 3) : null,
    median_time_to_accepted_sec: medSec !== null ? round(medSec, 2) : null,
    total_tokens_to_accepted: totalTokensToAccepted,
    attempts_with_tokens_to_accepted: attemptsWithTokensToAccepted,
    total_api_usd_to_accepted: round(totalApiUsdToAccepted, 4),
    sufficient_data: modelSufficient,
    verdict: modelSufficient ? "sufficient data" : "insufficient data",
    router_sufficient_data: routerSufficient,
    router_verdict: routerSufficient ? "sufficient data" : "insufficient data",
  };
}

export function buildAstraCostReport(
  rows: RawAttemptRow[],
  dbPath: string,
  minFinishedAttempts: number,
  modelMinFinishedAttempts = MODEL_MIN_FINISHED_ATTEMPTS,
): AstraCostReport {
  const executorRows = rows
    .filter((r) => r.role === "executor" && r.outcome !== null)
    .sort((a, b) => a.decision_id.localeCompare(b.decision_id) || a.attempt_no - b.attempt_no);

  const openAttempts: OpenAttempt[] = rows
    .filter(
      (r) =>
        r.role === "executor" &&
        r.outcome === null &&
        COMPARISON_MODELS.some((modelName) => matchesModel(r, modelName)),
    )
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.decision_id.localeCompare(b.decision_id))
    .map((r) => ({
      attempt_id: r.attempt_id,
      decision_id: r.decision_id,
      model: r.model || r.model_key,
      effort: r.effort,
      created_at: r.created_at,
    }));

  const byDecision = new Map<string, RawAttemptRow[]>();
  for (const row of executorRows) {
    const list = byDecision.get(row.decision_id);
    if (list) list.push(row);
    else byDecision.set(row.decision_id, [row]);
  }

  const byEffort = {} as Record<TargetEffort, EffortReport>;
  for (const effort of TARGET_EFFORTS) {
    byEffort[effort] = computeModelEffortReport(
      executorRows,
      byDecision,
      TARGET_MODEL,
      effort,
      modelMinFinishedAttempts,
      minFinishedAttempts,
    );
  }

  const comparison: ComparisonRow[] = [];
  for (const modelName of COMPARISON_MODELS) {
    for (const effort of TARGET_EFFORTS) {
      const m =
        modelName === TARGET_MODEL
          ? byEffort[effort]
          : computeModelEffortReport(
              executorRows,
              byDecision,
              modelName,
              effort,
              modelMinFinishedAttempts,
              minFinishedAttempts,
            );
      comparison.push({
        model: modelName,
        effort,
        attempts_total: m.attempts_total,
        attempts_non_blocked: m.attempts_non_blocked,
        decisions_started: m.decisions_started,
        decisions_accepted: m.decisions_accepted,
        first_attempt_success_count: m.first_attempt_success_count,
        first_attempt_success_rate: m.first_attempt_success_rate,
        avg_retries_to_accepted: m.avg_retries_to_accepted,
        median_time_to_accepted_sec: m.median_time_to_accepted_sec,
        total_api_usd_to_accepted: m.total_api_usd_to_accepted,
      });
    }
  }

  const combinedAttemptsTotal = byEffort.low.attempts_total + byEffort.medium.attempts_total;
  const combinedAttemptsNonBlocked = byEffort.low.attempts_non_blocked + byEffort.medium.attempts_non_blocked;
  const combinedDecisionsStarted = byEffort.low.decisions_started + byEffort.medium.decisions_started;
  const combinedDecisionsAccepted = byEffort.low.decisions_accepted + byEffort.medium.decisions_accepted;
  const modelBothSufficient = byEffort.low.sufficient_data && byEffort.medium.sufficient_data;
  const routerBothSufficient = byEffort.low.router_sufficient_data && byEffort.medium.router_sufficient_data;

  const modelConclusion = modelBothSufficient
    ? `Sufficient data for ${TARGET_MODEL} (model threshold: ${modelMinFinishedAttempts}/effort).`
    : `Insufficient data for ${TARGET_MODEL}: low has ${byEffort.low.attempts_non_blocked}/${modelMinFinishedAttempts} and medium has ${byEffort.medium.attempts_non_blocked}/${modelMinFinishedAttempts} non-blocked finished attempts (model threshold: ${modelMinFinishedAttempts}/effort).`;

  const routerConclusion = routerBothSufficient
    ? `Sufficient data for router activation (threshold: learning.activation.min_finished_attempts = ${minFinishedAttempts}).`
    : `Insufficient data for router activation: low has ${byEffort.low.attempts_non_blocked}/${minFinishedAttempts} and medium has ${byEffort.medium.attempts_non_blocked}/${minFinishedAttempts} non-blocked finished attempts (threshold: learning.activation.min_finished_attempts = ${minFinishedAttempts}).`;

  const conclusion =
    modelBothSufficient && routerBothSufficient
      ? `${modelConclusion} ${routerConclusion}`
      : `${modelConclusion} ${routerConclusion} No conclusions drawn.`;

  return {
    model: TARGET_MODEL,
    db_path: dbPath,
    threshold: {
      source: "learning.activation.min_finished_attempts",
      min_finished_attempts: minFinishedAttempts,
      model_min_finished_attempts: modelMinFinishedAttempts,
    },
    by_effort: byEffort,
    combined: {
      attempts_total: combinedAttemptsTotal,
      attempts_non_blocked: combinedAttemptsNonBlocked,
      decisions_started: combinedDecisionsStarted,
      decisions_accepted: combinedDecisionsAccepted,
      sufficient_data: modelBothSufficient,
      verdict: modelBothSufficient ? "sufficient data" : "insufficient data",
      router_sufficient_data: routerBothSufficient,
      router_verdict: routerBothSufficient ? "sufficient data" : "insufficient data",
    },
    open_attempts: openAttempts,
    comparison,
    model_conclusion: modelConclusion,
    router_conclusion: routerConclusion,
    conclusion,
  };
}

export function readAttemptsReadOnly(dbPath: string): RawAttemptRow[] {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT attempt_id, decision_id, attempt_no, role, created_at, finished_at,
                model_key, model, effort, outcome, api_usd, actual_tokens
         FROM attempts
         WHERE role = 'executor'
         ORDER BY decision_id, attempt_no`,
      )
      .all() as unknown as RawAttemptRow[];
  } finally {
    db.close();
  }
}

export function formatReportText(report: AstraCostReport): string {
  const lines: string[] = [];
  lines.push(`Model: ${report.model} (efforts: low, medium)`);
  lines.push(`Database (read-only): ${report.db_path}`);
  lines.push(
    `Sufficiency thresholds: model = ${report.threshold.model_min_finished_attempts} non-blocked finished attempts/effort; router (${report.threshold.source}) = ${report.threshold.min_finished_attempts}`,
  );
  lines.push("");

  for (const effort of TARGET_EFFORTS) {
    const e = report.by_effort[effort];
    const rate =
      e.first_attempt_success_rate !== null
        ? `${(e.first_attempt_success_rate * 100).toFixed(1)}% (${e.first_attempt_success_count}/${e.decisions_started})`
        : "n/a";
    const retries = e.avg_retries_to_accepted !== null ? String(e.avg_retries_to_accepted) : "n/a";
    const esc = e.avg_effort_escalations_to_accepted !== null ? String(e.avg_effort_escalations_to_accepted) : "n/a";
    const med = e.median_time_to_accepted_sec !== null ? `${e.median_time_to_accepted_sec}s` : "n/a";

    lines.push(`[effort=${effort}]`);
    lines.push(`  attempts (total / non-blocked):   ${e.attempts_total} / ${e.attempts_non_blocked}`);
    lines.push(`  decisions (started / accepted):   ${e.decisions_started} / ${e.decisions_accepted}`);
    lines.push(`  first-attempt success rate:       ${rate}`);
    lines.push(`  avg retries to accepted:          ${retries}`);
    lines.push(`  avg effort escalations to acc.:   ${esc}`);
    lines.push(`  median time to accepted:          ${med}`);
    lines.push(
      `  total tokens to accepted:         ${e.total_tokens_to_accepted} (from ${e.attempts_with_tokens_to_accepted} attempt(s) with token count)`,
    );
    lines.push(`  total est. API USD to accepted:   $${e.total_api_usd_to_accepted.toFixed(4)}`);
    lines.push(
      `  data status (model / router):     ${e.verdict} (${e.attempts_non_blocked}/${report.threshold.model_min_finished_attempts}) / ${e.router_verdict} (${e.attempts_non_blocked}/${report.threshold.min_finished_attempts})`,
    );
    lines.push("");
  }

  lines.push(
    `Combined (low + medium): attempts=${report.combined.attempts_total} (non-blocked=${report.combined.attempts_non_blocked}), decisions=${report.combined.decisions_started} (accepted=${report.combined.decisions_accepted})`,
  );
  lines.push(`MODEL VERDICT:  ${report.model_conclusion}`);
  lines.push(`ROUTER VERDICT: ${report.router_conclusion}`);
  lines.push("");

  lines.push(`Open attempts (no outcome): ${report.open_attempts.length}`);
  for (const oa of report.open_attempts) {
    lines.push(`  - decision_id=${oa.decision_id} model=${oa.model} effort=${oa.effort} created_at=${oa.created_at}`);
  }
  lines.push("");

  lines.push("Comparison (gpt-6.3-astra vs gpt-6.2-astra vs gpt-6.2-sol):");
  const headers = ["Model", "Effort", "Attempts", "1st-try success", "Avg retries", "Median time", "Est. API USD"];
  const tableRows = report.comparison.map((row) => [
    row.model,
    row.effort,
    `${row.attempts_total} (${row.attempts_non_blocked} ok)`,
    row.first_attempt_success_rate !== null
      ? `${(row.first_attempt_success_rate * 100).toFixed(1)}% (${row.first_attempt_success_count}/${row.decisions_started})`
      : "n/a",
    row.avg_retries_to_accepted !== null ? String(row.avg_retries_to_accepted) : "n/a",
    row.median_time_to_accepted_sec !== null ? `${row.median_time_to_accepted_sec}s` : "n/a",
    `$${row.total_api_usd_to_accepted.toFixed(4)}`,
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...tableRows.map((r) => r[i].length)));
  const fmtRow = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i])).join(" | ");
  lines.push(`  ${fmtRow(headers)}`);
  lines.push(`  ${widths.map((w) => "-".repeat(w)).join("-+-")}`);
  for (const r of tableRows) {
    lines.push(`  ${fmtRow(r)}`);
  }

  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const USAGE = "Usage: node scripts/astra-cost-report.ts [--json] [--state-dir <dir>] [--db <path>]";

  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }

  const VALUE_FLAGS = new Set(["--state-dir", "--db"]);
  const BOOL_FLAGS = new Set(["--json"]);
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
  const stateDir = args.includes("--state-dir") ? args[args.indexOf("--state-dir") + 1] : resolvePaths().stateDir;
  const dbPath = args.includes("--db") ? args[args.indexOf("--db") + 1] : join(stateDir, "dispatch.db");

  const cfg = await loadConfig();
  const minFinishedAttempts = cfg.learning.activation?.min_finished_attempts ?? 100;
  const rows = readAttemptsReadOnly(dbPath);
  const report = buildAstraCostReport(rows, dbPath, minFinishedAttempts);

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReportText(report));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
