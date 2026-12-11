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
export const TARGET_EFFORTS = ["low", "medium"] as const;
export type TargetEffort = (typeof TARGET_EFFORTS)[number];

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
}

export interface AstraCostReport {
  model: string;
  db_path: string;
  threshold: {
    source: string;
    min_finished_attempts: number;
  };
  by_effort: Record<TargetEffort, EffortReport>;
  combined: {
    attempts_total: number;
    attempts_non_blocked: number;
    decisions_started: number;
    decisions_accepted: number;
    sufficient_data: boolean;
    verdict: "sufficient data" | "insufficient data";
  };
  conclusion: string;
}

function effortRank(effort: string): number {
  return EFFORTS.indexOf(effort as Effort);
}

function isAccepted(outcome: Outcome | null): boolean {
  return outcome === "success" || outcome === "corrected";
}

function isTargetModel(row: Pick<RawAttemptRow, "model" | "model_key">): boolean {
  return row.model === TARGET_MODEL || row.model_key === TARGET_MODEL;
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

export function buildAstraCostReport(
  rows: RawAttemptRow[],
  dbPath: string,
  minFinishedAttempts: number,
): AstraCostReport {
  const executorRows = rows
    .filter((r) => r.role === "executor" && r.outcome !== null)
    .sort((a, b) => a.decision_id.localeCompare(b.decision_id) || a.attempt_no - b.attempt_no);

  const byDecision = new Map<string, RawAttemptRow[]>();
  for (const row of executorRows) {
    const list = byDecision.get(row.decision_id);
    if (list) list.push(row);
    else byDecision.set(row.decision_id, [row]);
  }

  const byEffort = {} as Record<TargetEffort, EffortReport>;

  for (const effort of TARGET_EFFORTS) {
    const effortAttempts = executorRows.filter((r) => isTargetModel(r) && r.effort === effort);
    const nonBlockedAttempts = effortAttempts.filter((r) => r.outcome !== "blocked");

    // Decisions whose first executor attempt used gpt-6.3-astra at this effort.
    const startedDecisions: RawAttemptRow[][] = [];
    for (const attempts of byDecision.values()) {
      const first = attempts.find((a) => a.attempt_no === 1);
      if (first && isTargetModel(first) && first.effort === effort) {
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

    const sufficient = nonBlockedAttempts.length >= minFinishedAttempts;
    const medSec = median(durationsSec);

    byEffort[effort] = {
      effort,
      attempts_total: effortAttempts.length,
      attempts_non_blocked: nonBlockedAttempts.length,
      decisions_started: startedDecisions.length,
      decisions_accepted: acceptedDecisions,
      first_attempt_success_count: firstAttemptSuccessCount,
      first_attempt_success_rate:
        startedDecisions.length > 0 ? round(firstAttemptSuccessCount / startedDecisions.length, 4) : null,
      avg_retries_to_accepted:
        acceptedDecisions > 0 ? round(totalRetriesToAccepted / acceptedDecisions, 3) : null,
      avg_effort_escalations_to_accepted:
        acceptedDecisions > 0 ? round(totalEscalationsToAccepted / acceptedDecisions, 3) : null,
      median_time_to_accepted_sec: medSec !== null ? round(medSec, 2) : null,
      total_tokens_to_accepted: totalTokensToAccepted,
      attempts_with_tokens_to_accepted: attemptsWithTokensToAccepted,
      total_api_usd_to_accepted: round(totalApiUsdToAccepted, 4),
      sufficient_data: sufficient,
      verdict: sufficient ? "sufficient data" : "insufficient data",
    };
  }

  const combinedAttemptsTotal = byEffort.low.attempts_total + byEffort.medium.attempts_total;
  const combinedAttemptsNonBlocked = byEffort.low.attempts_non_blocked + byEffort.medium.attempts_non_blocked;
  const combinedDecisionsStarted = byEffort.low.decisions_started + byEffort.medium.decisions_started;
  const combinedDecisionsAccepted = byEffort.low.decisions_accepted + byEffort.medium.decisions_accepted;
  const bothSufficient = byEffort.low.sufficient_data && byEffort.medium.sufficient_data;

  const conclusion = bothSufficient
    ? "Sufficient data available for both low and medium efforts."
    : `Insufficient data: low has ${byEffort.low.attempts_non_blocked}/${minFinishedAttempts} and medium has ${byEffort.medium.attempts_non_blocked}/${minFinishedAttempts} non-blocked finished attempts (threshold: learning.activation.min_finished_attempts = ${minFinishedAttempts}). No conclusions drawn.`;

  return {
    model: TARGET_MODEL,
    db_path: dbPath,
    threshold: {
      source: "learning.activation.min_finished_attempts",
      min_finished_attempts: minFinishedAttempts,
    },
    by_effort: byEffort,
    combined: {
      attempts_total: combinedAttemptsTotal,
      attempts_non_blocked: combinedAttemptsNonBlocked,
      decisions_started: combinedDecisionsStarted,
      decisions_accepted: combinedDecisionsAccepted,
      sufficient_data: bothSufficient,
      verdict: bothSufficient ? "sufficient data" : "insufficient data",
    },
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
         WHERE role = 'executor' AND outcome IS NOT NULL
         ORDER BY decision_id, attempt_no`,
      )
      .all() as unknown as RawAttemptRow[];
  } finally {
    db.close();
  }
}

function formatReportText(report: AstraCostReport): string {
  const lines: string[] = [];
  lines.push(`Model: ${report.model} (efforts: low, medium)`);
  lines.push(`Database (read-only): ${report.db_path}`);
  lines.push(
    `Sufficiency threshold: ${report.threshold.source} = ${report.threshold.min_finished_attempts} non-blocked finished attempts`,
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
    lines.push(`  data status:                      ${e.verdict}`);
    lines.push("");
  }

  lines.push(
    `Combined (low + medium): attempts=${report.combined.attempts_total} (non-blocked=${report.combined.attempts_non_blocked}), decisions=${report.combined.decisions_started} (accepted=${report.combined.decisions_accepted})`,
  );
  lines.push(`VERDICT: ${report.conclusion}`);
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
