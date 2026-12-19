import { existsSync } from "node:fs";
import { join } from "node:path";

export type GuardMode = "enforce" | "warn" | "off";

export interface DelegateToolInput {
  task?: string;
  target?: {
    providerInstanceId?: string;
    model?: string;
    options?: Array<{ id?: string; value?: unknown }> | Record<string, unknown>;
  };
}

export interface ApprovedAttemptRow {
  attempt_id: string;
  decision_id: string;
  created_at: string;
  providerInstanceId: string;
  model: string;
  effort: string;
  target: string | null;
  /** True when the planned attempt came from an explicit user-named executor in recommend_executor. */
  user_named?: boolean;
}

export interface GuardDecision {
  allowed: boolean;
  reason: string;
  matched_attempt_id?: string;
  matched_decision_id?: string;
  matched_user_named?: boolean;
  missing_delegated_prefix?: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Normalises delegate_task `target.options` (array or object) into a sorted key->string map. */
export function normaliseOptions(options: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!options) return out;
  if (Array.isArray(options)) {
    for (const item of options) {
      if (isRecord(item) && typeof item.id === "string" && item.value !== undefined) {
        out[item.id] = String(item.value);
      }
    }
    return out;
  }
  if (isRecord(options)) {
    for (const [k, v] of Object.entries(options)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
  }
  return out;
}

function optionsMatch(expected: Record<string, string>, actual: Record<string, string>): boolean {
  for (const [k, v] of Object.entries(expected)) {
    if (actual[k] !== v) return false;
  }
  return true;
}

/**
 * Pure verification of a `delegate_task` tool input against recent unfinished approved attempts
 * from the Dispatch SQLite journal. Blocks unapproved delegation and silent model/effort escalation.
 */
export function evaluateDelegateGuard(
  input: DelegateToolInput,
  pendingAttempts: ApprovedAttemptRow[],
  opts: { now?: Date; maxAgeMinutes?: number } = {},
): GuardDecision {
  const now = opts.now ?? new Date();
  const maxAgeMs = (opts.maxAgeMinutes ?? 30) * 60_000;
  const target = input?.target;

  if (!target?.providerInstanceId || !target?.model) {
    return {
      allowed: false,
      reason:
        "Blocked by Dispatch guard: delegate_task must specify explicit target.providerInstanceId, target.model and target.options returned by approve_executor.",
    };
  }

  const fresh = pendingAttempts.filter((a) => {
    const t = Date.parse(a.created_at);
    return !Number.isNaN(t) && now.getTime() - t <= maxAgeMs;
  });

  if (!fresh.length) {
    return {
      allowed: false,
      reason:
        "Blocked by Dispatch guard: no recent approved executor attempt found in dispatch.db. " +
        "Call recommend_executor (pass user_named when the user explicitly named model and effort), or show card_markdown, wait for user approval, and call approve_executor first.",
    };
  }

  const actualOpts = normaliseOptions(target.options);
  for (const a of fresh) {
    let expectedProvider = a.providerInstanceId;
    let expectedModel = a.model;
    let expectedOpts: Record<string, string> = {};
    if (a.target) {
      try {
        const parsed: unknown = JSON.parse(a.target);
        if (isRecord(parsed)) {
          if (typeof parsed.providerInstanceId === "string") expectedProvider = parsed.providerInstanceId;
          if (typeof parsed.model === "string") expectedModel = parsed.model;
          expectedOpts = normaliseOptions(parsed.options);
        }
      } catch {
        // Fall back to row columns.
      }
    }
    if (
      target.providerInstanceId === expectedProvider &&
      target.model === expectedModel &&
      optionsMatch(expectedOpts, actualOpts)
    ) {
      const missingPrefix = typeof input.task === "string" && !/\[dispatch:delegated\]/i.test(input.task);
      const label = a.user_named ? "user-named executor attempt" : "approved attempt";
      return {
        allowed: true,
        reason: `Matched ${label} ${a.attempt_id} (${expectedProvider} / ${expectedModel} / ${a.effort}).`,
        matched_attempt_id: a.attempt_id,
        matched_decision_id: a.decision_id,
        ...(a.user_named ? { matched_user_named: true } : {}),
        missing_delegated_prefix: missingPrefix,
      };
    }
  }

  const latest = fresh[0];
  return {
    allowed: false,
    reason:
      `Blocked by Dispatch guard: delegate_task target (${target.providerInstanceId} / ${target.model} / ${JSON.stringify(actualOpts)}) ` +
      `does not match any recent approved attempt (latest approved: ${latest.providerInstanceId} / ${latest.model} / effort=${latest.effort}, attempt ${latest.attempt_id}). ` +
      "Never switch model or raise effort without user approval — call approve_executor first (or pass user_named to recommend_executor when the user explicitly named model and effort).",
  };
}

function isUserNamedAttempt(
  taskJson: unknown,
  attemptNo: number,
  modelKey: string,
  model: string,
  effort: string,
): boolean {
  if (attemptNo !== 1 || typeof taskJson !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(taskJson);
    if (!isRecord(parsed) || !isRecord(parsed.user_named)) return false;
    const u = parsed.user_named;
    if (u.effort !== effort) return false;
    if (typeof u.model_key === "string" && u.model_key === modelKey) return true;
    if (typeof u.model === "string" && (u.model === model || u.model === modelKey || model === `${u.model}-${effort}`))
      return true;
    return false;
  } catch {
    return false;
  }
}

/** Reads recent unfinished executor attempts directly from `dispatch.db` (read-only, no writes). */
export async function readPendingApprovedAttempts(stateDir: string): Promise<ApprovedAttemptRow[]> {
  const dbPath = join(stateDir, "dispatch.db");
  if (!existsSync(dbPath)) return [];

  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const msg = typeof warning === "string" ? warning : warning?.message;
    if (typeof msg === "string" && msg.includes("SQLite")) return;
    return (emitWarning as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  const { DatabaseSync } = await import("node:sqlite");
  process.emitWarning = emitWarning;

  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
  try {
    const rows: unknown = db
      .prepare(
        `SELECT a.attempt_id, a.decision_id, a.attempt_no, a.created_at, a.model_key, a.providerInstanceId, a.model, a.effort, a.target, d.task AS decision_task
         FROM attempts a
         LEFT JOIN decisions d ON d.decision_id = a.decision_id
         WHERE a.role = 'executor' AND a.outcome IS NULL
         ORDER BY a.created_at DESC
         LIMIT 20`,
      )
      .all();
    if (!Array.isArray(rows)) return [];
    return rows.filter(isRecord).map((r) => {
      const model = String(r.model);
      const effort = String(r.effort);
      const userNamed = isUserNamedAttempt(
        r.decision_task,
        Number(r.attempt_no),
        String(r.model_key ?? ""),
        model,
        effort,
      );
      return {
        attempt_id: String(r.attempt_id),
        decision_id: String(r.decision_id),
        created_at: String(r.created_at),
        providerInstanceId: String(r.providerInstanceId),
        model,
        effort,
        target: typeof r.target === "string" ? r.target : null,
        ...(userNamed ? { user_named: true } : {}),
      };
    });
  } finally {
    db.close();
  }
}
