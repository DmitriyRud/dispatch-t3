// Reads provider-reported token usage of a delegated run from T3 Code's local database (read-only, best effort).
// Agents cannot supply `actual_tokens`: neither delegate_task nor task_status returns usage. T3 Code stores it per
// provider turn, and links the delegated child thread to its parent, so both numbers can be read at log_outcome time.
// Only ids, timestamps, model selections and token counters are read, never prompts or messages.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DelegateTarget, RouterConfig } from "./types.ts";

/** A delegation starts right after approval; same window as the delegate guard. */
const MAX_START_DELAY_MS = 30 * 60_000;

export type TokenCaptureStatus =
  | "captured"
  | "no_t3_database"
  | "no_matching_run"
  | "ambiguous_run"
  | "usage_unavailable"
  | "read_error";

export interface TokenCapture {
  status: TokenCaptureStatus;
  /** Uncached input + output of the child thread. */
  actual_tokens?: number;
  /** Usage of the parent thread's finished turns since the decision; absent when it cannot be attributed. */
  orchestrator?: { tokens: number; providerInstanceId: string; model: string; effort?: string };
}

export interface TokenCaptureQuery {
  decision_created_at: string;
  attempt_created_at: string;
  target: DelegateTarget | null;
  /** Creation times of other attempts approved for the same target: a later one may own the run. */
  other_attempts_at: string[];
  now: Date;
}

interface ModelSelection {
  instanceId?: string;
  model?: string;
  options?: Array<{ id: string; value: unknown }>;
}

export function t3StatePath(cfg: Pick<RouterConfig, "catalog_sync">): string {
  const home = cfg.catalog_sync.t3_home ?? process.env.T3CODE_HOME ?? join(homedir(), ".t3");
  return join(home, "userdata", "statev2.sqlite");
}

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);

const optionsKey = (options: unknown): string => {
  const pairs = Array.isArray(options)
    ? options.map((o: { id: string; value: unknown }) => [o.id, o.value])
    : Object.entries(options ?? {});
  return JSON.stringify(pairs.sort((x, y) => String(x[0]).localeCompare(String(y[0]))));
};

function sameTarget(sel: ModelSelection | undefined, target: DelegateTarget): boolean {
  return (
    sel?.instanceId === target.providerInstanceId &&
    sel.model === target.model &&
    optionsKey(sel.options) === optionsKey(target.options)
  );
}

/**
 * Uncached input + output of one provider turn, or null if the provider did not report complete usage.
 * `inputTokens` includes cache reads, which repeat the whole context on every request (5-30x the new tokens) and
 * cost a fraction of the input price. `est_tokens` and the price formula have no cache discount, so reads are left out.
 */
export function turnTokens(payload: { turnTokenUsage?: Record<string, unknown> }): number | null {
  const u = payload.turnTokenUsage;
  if (!u || u.usageStatus !== "complete") return null;
  const input = num(u.inputTokens);
  const output = num(u.outputTokens);
  if (input === null || output === null) return null;
  return Math.max(0, input - (num(u.cachedInputTokens) ?? 0)) + output;
}

/** Sum over turns; null when there are none or any of them lacks usage (a partial sum would look like a real one). */
function sumTurns(rows: Array<{ payload_json: string }>): number | null {
  let sum = 0;
  for (const r of rows) {
    const t = turnTokens(JSON.parse(r.payload_json));
    if (t === null) return null;
    sum += t;
  }
  return sum > 0 ? sum : null;
}

export function captureTokens(dbPath: string, q: TokenCaptureQuery): TokenCapture {
  if (!q.target) return { status: "no_matching_run" };
  if (!existsSync(dbPath)) return { status: "no_t3_database" };
  const target = q.target;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const now = q.now.toISOString();
    const latestStart = new Date(Date.parse(q.attempt_created_at) + MAX_START_DELAY_MS).toISOString();
    const runs = db
      .prepare(
        `SELECT thread_id, child_thread_id, started_at, json_extract(payload_json, '$.modelSelection') AS selection
         FROM orchestration_v2_projection_subagents
         WHERE origin = 'app_owned' AND child_thread_id IS NOT NULL AND started_at >= ? AND started_at <= ?`,
      )
      .all(q.attempt_created_at, latestStart < now ? latestStart : now) as Array<{
      thread_id: string;
      child_thread_id: string;
      started_at: string;
      selection: string | null;
    }>;
    const matches = runs.filter((r) => r.selection && sameTarget(JSON.parse(r.selection), target));
    if (!matches.length) return { status: "no_matching_run" };
    const run = matches[0];
    if (matches.length > 1 || q.other_attempts_at.some((t) => t >= q.attempt_created_at && t <= run.started_at))
      return { status: "ambiguous_run" };

    const childTurns = db
      .prepare(
        "SELECT payload_json FROM orchestration_v2_projection_provider_turns WHERE thread_id = ? AND started_at <= ?",
      )
      .all(run.child_thread_id, now) as Array<{ payload_json: string }>;
    const actual = sumTurns(childTurns);
    const orchestrator = readOrchestrator(db, run.thread_id, run.child_thread_id, q.decision_created_at, now);
    return {
      status: actual === null ? "usage_unavailable" : "captured",
      ...(actual === null ? {} : { actual_tokens: actual }),
      ...(orchestrator ? { orchestrator } : {}),
    };
  } catch {
    // Locked database or a changed T3 Code schema: token capture must never fail log_outcome.
    return { status: "read_error" };
  } finally {
    db?.close();
  }
}

/**
 * The turn that calls log_outcome is still running and has no usage yet, so this is a lower bound. A turn is counted
 * by its completion time, which keeps consecutive decisions in one thread from counting it twice.
 */
function readOrchestrator(
  db: DatabaseSync,
  parent: string,
  child: string,
  since: string,
  now: string,
): TokenCapture["orchestrator"] {
  // Another delegation from the same thread in this window: the turns cannot be split between the two.
  const others = db
    .prepare(
      `SELECT COUNT(*) AS n FROM orchestration_v2_projection_subagents
       WHERE origin = 'app_owned' AND thread_id = ? AND child_thread_id <> ? AND started_at >= ? AND started_at <= ?`,
    )
    .get(parent, child, since, now) as { n: number };
  if (others.n > 0) return undefined;
  const turns = db
    .prepare(
      `SELECT payload_json FROM orchestration_v2_projection_provider_turns
       WHERE thread_id = ? AND completed_at >= ? AND completed_at <= ?`,
    )
    .all(parent, since, now) as Array<{ payload_json: string }>;
  const tokens = sumTurns(turns);
  const selections = db
    .prepare(
      `SELECT DISTINCT json_extract(payload_json, '$.modelSelection') AS selection
       FROM orchestration_v2_projection_runs
       WHERE thread_id = ? AND requested_at <= ? AND (completed_at IS NULL OR completed_at >= ?)`,
    )
    .all(parent, now, since) as Array<{ selection: string | null }>;
  // The thread switched model or effort meanwhile: one attempt row cannot price both.
  if (tokens === null || selections.length !== 1 || !selections[0].selection) return undefined;
  const sel = JSON.parse(selections[0].selection) as ModelSelection;
  if (!sel.instanceId || !sel.model) return undefined;
  const effort = sel.options?.find((o) => ["effort", "reasoningEffort", "thought_level"].includes(o.id))?.value;
  return {
    tokens,
    providerInstanceId: sel.instanceId,
    model: sel.model,
    ...(typeof effort === "string" ? { effort } : {}),
  };
}
