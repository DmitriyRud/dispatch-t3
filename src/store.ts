import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { OUTCOME_SCORE, type DetailedOutcomeRow, type FailureRowForCleanup } from "./learning.ts";
import { statsKey } from "./router.ts";
import type {
  ActionClass,
  Candidate,
  DataVersion,
  DelegateTarget,
  Effort,
  Outcome,
  PoolStatus,
  Recommendation,
  RouterConfig,
  ShadowInfo,
} from "./types.ts";
import { remainingFromWindows } from "./usage.ts";

export { OUTCOME_SCORE };

// node:sqlite is still flagged experimental in Node 22 and prints a warning on load; the server
// talks MCP over stdout, so the warning is harmless, but it is noise in logs and tests. Silence only that one.
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const msg = typeof warning === "string" ? warning : warning?.message;
  if (typeof msg === "string" && msg.includes("SQLite")) return;
  return (emitWarning as (...a: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;
const { DatabaseSync } = await import("node:sqlite");
process.emitWarning = emitWarning;

/** One usage window of a subscription (e.g. 5h or weekly); `used` is a share 0..1. */
export interface UsageWindow {
  name: string;
  used: number;
  resets_at?: string;
}

/** Persisted per-pool quota state. All fields are optional: unknown means "assume full". */
export interface PoolState {
  /** Last remaining share (0..1) reported by the user or read from the provider. */
  remaining?: number;
  /** Per-window usage from an automatic source; takes precedence over `remaining`. */
  windows?: UsageWindow[];
  /** manual | claude-api | codex-api | codex-sessions | t3-snapshot | antigravity-hub */
  source?: string;
  sync_attempt_at?: string;
  sync_error?: string;
  reported_at?: string;
  resets_at?: string;
  rate_limited_until?: string;
  /** API-equivalent USD spent through the router since the last report. */
  spent_usd?: number;
}

export interface StateFile {
  pools: Record<string, PoolState>;
}

export const CHOICES = ["first", "alternative", "custom", "declined"] as const;
export type Choice = (typeof CHOICES)[number];

export const ROLES = ["orchestrator", "executor"] as const;
export type Role = (typeof ROLES)[number];

export interface DecisionRecord {
  decision_id: string;
  created_at: string;
  task: Recommendation["task"];
  profile: string;
  threshold: number;
  candidates: Candidate[];
  excluded: Recommendation["excluded"];
  warnings: string[];
  benchmarks_as_of: string;
  /** Rankings computed in shadow mode (own history, expected cost) and whether they would change the choice. */
  shadow?: ShadowInfo;
  /** D7: data behind the choice (config, benchmarks, catalog); absent for decisions made before schema v3. */
  data_version?: DataVersion;
}

export interface ApprovalRecord {
  decision_id: string;
  approved_at: string;
  choice: Choice;
  rank: number | null;
  model_key: string | null;
  providerInstanceId: string | null;
  model: string | null;
  effort: Effort | null;
  target: DelegateTarget | null;
  same_as_current: boolean;
  /** Action classes explicitly allowed by this approval (empty by default). */
  allowed_actions?: ActionClass[];
}

export interface AttemptRecord {
  attempt_id: string;
  decision_id: string;
  attempt_no: number;
  role: Role;
  created_at: string;
  model_key: string;
  family: string;
  pool: string;
  providerInstanceId: string;
  model: string;
  effort: Effort;
  task_type: string;
  risk: string;
  target: DelegateTarget | null;
  /** Null while the attempt is approved but not finished yet. */
  outcome: Outcome | null;
  finished_at: string | null;
  api_usd: number | null;
  actual_tokens: number | null;
  /**
   * Observed drop of the pool's remaining share between the snapshots taken when the attempt was planned and
   * when it was logged (null unless the quota was re-read in between). Includes any other use of the same
   * subscription in that time, so it is shown next to the API-equivalent estimate, not instead of it.
   */
  quota_delta: number | null;
  /** Remaining share as last reported by sync_quota / update_quota (without local spend) at plan and log time. */
  quota_before: number | null;
  quota_before_at: string | null;
  quota_after: number | null;
  quota_after_at: string | null;
  note: string | null;
}

/** Cost of a whole task (decision): all executor attempts plus the orchestrator thread. */
export interface TaskCost {
  decision_id: string;
  created_at: string;
  task_type: string | null;
  size: string | null;
  risk: string | null;
  choice: Choice | null;
  attempts: number;
  escalations: number;
  /** Outcome of the latest finished executor attempt. */
  final_outcome: Outcome | null;
  /** The latest outcome is success or corrected. */
  accepted: boolean;
  first_attempt_success: boolean;
  executor_usd: number;
  orchestrator_usd: number;
  total_usd: number;
  /** pool -> summed observed drop of remaining share; only attempts with both snapshots. */
  quota_observed: Record<string, number>;
}

/** Attempt fields set when it is planned; the rest are filled by `finishAttempt`. */
export type PlannedAttempt = Pick<
  AttemptRecord,
  "model_key" | "family" | "pool" | "providerInstanceId" | "model" | "effort" | "task_type" | "risk" | "target"
>;

export interface EvalDecisionRow {
  decision_id: string;
  created_at: string;
  task: Recommendation["task"];
  profile: string;
  threshold: number;
  candidates: Candidate[];
  excluded: Recommendation["excluded"];
  approval_choice: Choice | null;
  approval_model_key: string | null;
  approval_effort: Effort | null;
}

export interface EvalAttemptRow {
  attempt_id: string;
  decision_id: string;
  attempt_no: number;
  created_at: string;
  finished_at: string | null;
  model_key: string;
  family: string;
  pool: string;
  providerInstanceId: string;
  model: string;
  effort: Effort;
  task_type: string;
  risk: string;
  outcome: Outcome;
  api_usd: number | null;
  note: string | null;
}

export const attemptId = (decisionId: string, n: number) => `${decisionId}#${n}`;

const SCHEMA_VERSION = 5;
const ATTEMPTS_TABLE_SQL = `CREATE TABLE attempts (
  attempt_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES decisions(decision_id),
  attempt_no INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'executor' CHECK (role IN ('orchestrator', 'executor')),
  created_at TEXT NOT NULL,
  model_key TEXT NOT NULL, family TEXT NOT NULL, pool TEXT NOT NULL,
  providerInstanceId TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
  task_type TEXT NOT NULL, risk TEXT NOT NULL,
  target TEXT,
  outcome TEXT CHECK (outcome IN ('success', 'corrected', 'failure', 'escalated', 'blocked')),
  finished_at TEXT,
  api_usd REAL, actual_tokens INTEGER, quota_delta REAL, note TEXT,
  quota_before REAL, quota_before_at TEXT, quota_after REAL, quota_after_at TEXT,
  UNIQUE (decision_id, attempt_no)
)`;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pools (key TEXT PRIMARY KEY, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  task_type TEXT, size TEXT, risk TEXT, profile TEXT, threshold REAL,
  task TEXT NOT NULL,
  candidates TEXT NOT NULL,
  excluded TEXT NOT NULL DEFAULT '[]',
  warnings TEXT NOT NULL DEFAULT '[]',
  benchmarks_as_of TEXT,
  shadow TEXT,
  data_version TEXT
);
CREATE TABLE IF NOT EXISTS approvals (
  decision_id TEXT PRIMARY KEY REFERENCES decisions(decision_id),
  approved_at TEXT NOT NULL,
  choice TEXT NOT NULL CHECK (choice IN ('first', 'alternative', 'custom', 'declined')),
  rank INTEGER, model_key TEXT, providerInstanceId TEXT, model TEXT, effort TEXT,
  target TEXT,
  same_as_current INTEGER NOT NULL DEFAULT 0,
  allowed_actions TEXT NOT NULL DEFAULT '[]'
);
${ATTEMPTS_TABLE_SQL.replace("CREATE TABLE attempts", "CREATE TABLE IF NOT EXISTS attempts")};
`;

/** Columns added after schema v1; ALTER TABLE adds them to databases created by older versions. */
const ADDED_COLUMNS: Array<[table: string, column: string, type: string]> = [
  ["attempts", "quota_before", "REAL"],
  ["attempts", "quota_before_at", "TEXT"],
  ["attempts", "quota_after", "REAL"],
  ["attempts", "quota_after_at", "TEXT"],
  // v3 (D7): data version behind the decision
  ["decisions", "data_version", "TEXT"],
  // v5: approved side-effect action classes for the current step (PreToolUse action guard)
  ["approvals", "allowed_actions", "TEXT NOT NULL DEFAULT '[]'"],
];

/** The orchestrator thread's own usage is stored as attempt 0 of the decision. */
export const ORCHESTRATOR_ATTEMPT = 0;

type Row = Record<string, any>;
const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
const parse = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};

/**
 * Persistent state: quota pools plus the decision / approval / attempt journal, in one SQLite file
 * (`dispatch.db` in the state dir). All multi-row writes run in `BEGIN IMMEDIATE` transactions, so several
 * MCP server processes sharing the same state dir cannot double-count spend.
 */
export class Store {
  readonly dir: string;
  readonly dbPath: string;
  readonly db: DatabaseSyncType;

  constructor(dir: string) {
    this.dir = dir;
    this.dbPath = join(dir, "dispatch.db");
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath, { timeout: 5000 });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.tx(() => {
      this.db.exec(SCHEMA);
      const v = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as Row | undefined;
      if (!v) migrateLegacyFiles(this);
      for (const [table, column, type] of ADDED_COLUMNS) {
        const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
        if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
      // v4: allow outcome = 'blocked' in existing databases whose CHECK constraint predates it.
      const attemptsSql = (
        this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'attempts'").get() as
          | Row
          | undefined
      )?.sql;
      if (typeof attemptsSql === "string" && !attemptsSql.includes("'blocked'")) {
        const cols = (this.db.prepare("PRAGMA table_info(attempts)").all() as Row[])
          .map((c) => String(c.name))
          .join(", ");
        this.db.exec(
          `ALTER TABLE attempts RENAME TO attempts_v3_migrating; ${ATTEMPTS_TABLE_SQL}; INSERT INTO attempts (${cols}) SELECT ${cols} FROM attempts_v3_migrating; DROP TABLE attempts_v3_migrating;`,
        );
      }
      this.db
        .prepare(
          "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(String(SCHEMA_VERSION));
    });
  }

  close(): void {
    this.db.close();
  }

  /** Runs `fn` in a write transaction (BEGIN IMMEDIATE takes the write lock up front). Re-entrant. */
  tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ---- quota pools -------------------------------------------------------------------------------

  readState(): StateFile {
    const pools: Record<string, PoolState> = {};
    for (const r of this.db.prepare("SELECT key, state FROM pools").all() as Row[]) pools[r.key] = parse(r.state, {});
    return { pools };
  }

  private readPool(key: string): PoolState {
    const r = this.db.prepare("SELECT state FROM pools WHERE key = ?").get(key) as Row | undefined;
    return parse(r?.state, {});
  }

  private writePool(key: string, state: PoolState): void {
    this.db
      .prepare("INSERT INTO pools (key, state) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state")
      .run(key, JSON.stringify(state));
  }

  updatePool(key: string, patch: Partial<PoolState>): PoolState {
    return this.tx(() => {
      const next: PoolState = { ...this.readPool(key), ...patch };
      // JSON drops undefined fields, so `{ field: undefined }` in a patch clears it.
      this.writePool(key, next);
      return parse(JSON.stringify(next), {});
    });
  }

  addSpend(key: string, usd: number): void {
    this.tx(() => {
      const p = this.readPool(key);
      p.spent_usd = (p.spent_usd ?? 0) + Math.max(0, usd);
      this.writePool(key, p);
    });
  }

  // ---- decisions ---------------------------------------------------------------------------------

  recordDecision(
    rec: Recommendation,
    cfg: Pick<RouterConfig, "benchmarks_as_of"> & Partial<Pick<RouterConfig, "data_version">>,
    createdAt: Date,
  ): void {
    this.db
      .prepare(
        `INSERT INTO decisions (decision_id, created_at, task_type, size, risk, profile, threshold, task, candidates, excluded, warnings, benchmarks_as_of, shadow, data_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.decision_id,
        createdAt.toISOString(),
        rec.task.task_type,
        rec.task.size,
        rec.task.risk,
        rec.profile,
        rec.threshold,
        JSON.stringify(rec.task),
        JSON.stringify(rec.candidates),
        JSON.stringify(rec.excluded),
        JSON.stringify(rec.warnings),
        cfg.benchmarks_as_of,
        json(rec.shadow),
        json(cfg.data_version),
      );
  }

  getDecision(id: string): DecisionRecord | undefined {
    const r = this.db.prepare("SELECT * FROM decisions WHERE decision_id = ?").get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      decision_id: r.decision_id,
      created_at: r.created_at,
      task: parse(r.task, {} as DecisionRecord["task"]),
      profile: r.profile,
      threshold: r.threshold,
      candidates: parse(r.candidates, []),
      excluded: parse(r.excluded, []),
      warnings: parse(r.warnings, []),
      benchmarks_as_of: r.benchmarks_as_of ?? "",
      shadow: parse(r.shadow, undefined),
      data_version: parse(r.data_version, undefined),
    };
  }

  // ---- approvals ---------------------------------------------------------------------------------

  getApproval(decisionId: string): ApprovalRecord | undefined {
    const r = this.db.prepare("SELECT * FROM approvals WHERE decision_id = ?").get(decisionId) as Row | undefined;
    if (!r) return undefined;
    return {
      ...(r as ApprovalRecord),
      target: parse(r.target, null),
      same_as_current: !!r.same_as_current,
      allowed_actions: parse<ActionClass[]>(r.allowed_actions, []),
    };
  }

  /** Inserts or replaces the approval of a decision. */
  saveApproval(a: ApprovalRecord): void {
    const actions = Array.isArray(a.allowed_actions) ? a.allowed_actions : [];
    this.db
      .prepare(
        `INSERT INTO approvals (decision_id, approved_at, choice, rank, model_key, providerInstanceId, model, effort, target, same_as_current, allowed_actions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(decision_id) DO UPDATE SET approved_at = excluded.approved_at, choice = excluded.choice, rank = excluded.rank,
           model_key = excluded.model_key, providerInstanceId = excluded.providerInstanceId, model = excluded.model,
           effort = excluded.effort, target = excluded.target, same_as_current = excluded.same_as_current,
           allowed_actions = excluded.allowed_actions`,
      )
      .run(
        a.decision_id,
        a.approved_at,
        a.choice,
        a.rank,
        a.model_key,
        a.providerInstanceId,
        a.model,
        a.effort,
        json(a.target),
        a.same_as_current ? 1 : 0,
        JSON.stringify(actions),
      );
  }

  /** Updates only the allowed_actions of an existing approval (used when an escalation grants/restricts step actions). */
  updateAllowedActions(decisionId: string, actions: ActionClass[]): void {
    this.db
      .prepare("UPDATE approvals SET allowed_actions = ? WHERE decision_id = ?")
      .run(JSON.stringify(actions), decisionId);
  }

  // ---- attempts ----------------------------------------------------------------------------------

  private toAttempt(r: Row): AttemptRecord {
    return { ...(r as AttemptRecord), target: parse(r.target, null) };
  }

  /** Executor attempts (1, 2, …) of one decision, or of all decisions. The orchestrator row is not included. */
  attempts(decisionId?: string): AttemptRecord[] {
    const rows = decisionId
      ? (this.db
          .prepare("SELECT * FROM attempts WHERE decision_id = ? AND role = 'executor' ORDER BY attempt_no")
          .all(decisionId) as Row[])
      : (this.db
          .prepare("SELECT * FROM attempts WHERE role = 'executor' ORDER BY created_at, attempt_no")
          .all() as Row[]);
    return rows.map((r) => this.toAttempt(r));
  }

  getAttempt(decisionId: string, n: number): AttemptRecord | undefined {
    const r = this.db.prepare("SELECT * FROM attempts WHERE decision_id = ? AND attempt_no = ?").get(decisionId, n) as
      | Row
      | undefined;
    return r ? this.toAttempt(r) : undefined;
  }

  /** Creation times of other executor attempts approved for the same instance, model and effort since `a` was approved. */
  otherAttemptTimes(a: AttemptRecord): string[] {
    return (
      this.db
        .prepare(
          `SELECT created_at FROM attempts WHERE role = 'executor' AND attempt_id <> ? AND created_at >= ?
             AND providerInstanceId = ? AND model = ? AND effort = ?`,
        )
        .all(a.attempt_id, a.created_at, a.providerInstanceId, a.model, a.effort) as Array<{ created_at: string }>
    ).map((r) => r.created_at);
  }

  /** Last reported remaining share of a pool (no local spend applied), used for before/after snapshots. */
  private observedQuota(pool: string, now: Date) {
    return observedRemaining(this.readPool(pool), now);
  }

  /** Creates attempt `n`, or re-plans it while it has no outcome yet. Snapshots the pool's quota. Returns the stored row. */
  planAttempt(decisionId: string, n: number, a: PlannedAttempt, now: Date, role: Role = "executor"): AttemptRecord {
    return this.tx(() => {
      const existing = this.getAttempt(decisionId, n);
      if (existing?.outcome || existing?.finished_at)
        throw new Error(`attempt ${n} of ${decisionId} is already finished`);
      const q = this.observedQuota(a.pool, now);
      this.db
        .prepare(
          `INSERT INTO attempts (attempt_id, decision_id, attempt_no, role, created_at, model_key, family, pool, providerInstanceId, model, effort, task_type, risk, target,
             quota_before, quota_before_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(attempt_id) DO UPDATE SET created_at = excluded.created_at, role = excluded.role, model_key = excluded.model_key,
             family = excluded.family, pool = excluded.pool, providerInstanceId = excluded.providerInstanceId, model = excluded.model,
             effort = excluded.effort, target = excluded.target, quota_before = excluded.quota_before, quota_before_at = excluded.quota_before_at`,
        )
        .run(
          attemptId(decisionId, n),
          decisionId,
          n,
          role,
          now.toISOString(),
          a.model_key,
          a.family,
          a.pool,
          a.providerInstanceId,
          a.model,
          a.effort,
          a.task_type,
          a.risk,
          json(a.target),
          q?.remaining ?? null,
          q?.at ?? null,
        );
      return this.getAttempt(decisionId, n)!;
    });
  }

  /**
   * Records the orchestrator thread's own usage for a decision (attempt 0, role `orchestrator`) and charges
   * its pool, atomically. Idempotent like `finishAttempt`: a second call returns the stored row.
   */
  recordOrchestrator(
    decisionId: string,
    a: PlannedAttempt,
    r: { api_usd: number; actual_tokens: number },
    now: Date,
  ): { attempt: AttemptRecord; duplicate: boolean } {
    return this.tx(() => {
      const existing = this.getAttempt(decisionId, ORCHESTRATOR_ATTEMPT);
      if (existing) return { attempt: existing, duplicate: true };
      const usd = Math.max(0, r.api_usd);
      this.db
        .prepare(
          `INSERT INTO attempts (attempt_id, decision_id, attempt_no, role, created_at, model_key, family, pool, providerInstanceId, model, effort, task_type, risk, target,
             finished_at, api_usd, actual_tokens)
           VALUES (?, ?, ?, 'orchestrator', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          attemptId(decisionId, ORCHESTRATOR_ATTEMPT),
          decisionId,
          ORCHESTRATOR_ATTEMPT,
          now.toISOString(),
          a.model_key,
          a.family,
          a.pool,
          a.providerInstanceId,
          a.model,
          a.effort,
          a.task_type,
          a.risk,
          json(a.target),
          now.toISOString(),
          usd,
          r.actual_tokens,
        );
      this.addSpend(a.pool, usd);
      return { attempt: this.getAttempt(decisionId, ORCHESTRATOR_ATTEMPT)!, duplicate: false };
    });
  }

  /** Removes attempts of a decision that were planned but never finished. */
  deletePlannedAttempts(decisionId: string): void {
    this.db
      .prepare("DELETE FROM attempts WHERE decision_id = ? AND role = 'executor' AND outcome IS NULL")
      .run(decisionId);
  }

  /**
   * Records the outcome of a planned attempt and charges its pool, atomically. Idempotent: if the attempt
   * already has an outcome, nothing is written and the stored row is returned with `duplicate: true`.
   */
  finishAttempt(
    decisionId: string,
    n: number,
    r: { outcome: Outcome; api_usd: number; actual_tokens?: number; note?: string },
    now: Date,
  ): { attempt: AttemptRecord; duplicate: boolean } {
    return this.tx(() => {
      const a = this.getAttempt(decisionId, n);
      if (!a) throw new Error(`attempt ${n} of ${decisionId} not found`);
      if (a.outcome) return { attempt: a, duplicate: true };
      const usd = Math.max(0, r.api_usd);
      const q = this.observedQuota(a.pool, now);
      this.db
        .prepare(
          `UPDATE attempts SET outcome = ?, finished_at = ?, api_usd = ?, actual_tokens = ?, note = ?,
             quota_after = ?, quota_after_at = ?, quota_delta = ? WHERE attempt_id = ?`,
        )
        .run(
          r.outcome,
          now.toISOString(),
          usd,
          r.actual_tokens ?? null,
          r.note ?? null,
          q?.remaining ?? null,
          q?.at ?? null,
          quotaDelta(a, q),
          a.attempt_id,
        );
      this.addSpend(a.pool, usd);
      return { attempt: this.getAttempt(decisionId, n)!, duplicate: false };
    });
  }

  // ---- stats -------------------------------------------------------------------------------------

  /** Finished executor attempts, as input for `buildStats`. */
  outcomeRows(): StatsRow[] {
    return this.db
      .prepare(
        "SELECT providerInstanceId, model, effort, task_type, risk, outcome FROM attempts WHERE role = 'executor' AND outcome IS NOT NULL",
      )
      .all() as StatsRow[];
  }

  /** Finished executor attempts with timestamps, as input for `buildBayesianStats`. */
  outcomeRowsDetailed(): DetailedOutcomeRow[] {
    return this.db
      .prepare(
        `SELECT providerInstanceId, model, effort, task_type, risk, outcome, created_at, finished_at
         FROM attempts WHERE role = 'executor' AND outcome IS NOT NULL
         ORDER BY COALESCE(finished_at, created_at), attempt_no`,
      )
      .all() as DetailedOutcomeRow[];
  }

  /** Executor attempts currently logged with `outcome = 'failure'`, for Phase 8 technical-failure cleanup. */
  failureAttempts(): FailureRowForCleanup[] {
    return this.db
      .prepare(
        `SELECT attempt_id, decision_id, created_at, model_key, effort, task_type, risk, note
         FROM attempts WHERE role = 'executor' AND outcome = 'failure'
         ORDER BY created_at, attempt_no`,
      )
      .all() as unknown as FailureRowForCleanup[];
  }

  /** Atomically reclassifies the given `failure` executor attempts to `blocked` (preserves cost and notes). */
  reclassifyFailuresToBlocked(attemptIds: string[]): number {
    if (!attemptIds.length) return 0;
    return this.tx(() => {
      const stmt = this.db.prepare(
        "UPDATE attempts SET outcome = 'blocked' WHERE attempt_id = ? AND role = 'executor' AND outcome = 'failure'",
      );
      let updated = 0;
      for (const id of attemptIds) {
        const res = stmt.run(id);
        updated += Number(res.changes ?? 0);
      }
      return updated;
    });
  }

  /** Full chronological decision/approval/attempt dataset for walk-forward Phase 8 historical eval. */
  evalDataset(): { decisions: EvalDecisionRow[]; attempts: EvalAttemptRow[] } {
    const dRows = this.db
      .prepare(
        `SELECT d.decision_id, d.created_at, d.task, d.profile, d.threshold, d.candidates, d.excluded,
                a.choice AS approval_choice, a.model_key AS approval_model_key, a.effort AS approval_effort
         FROM decisions d
         LEFT JOIN approvals a ON a.decision_id = d.decision_id
         ORDER BY d.created_at`,
      )
      .all() as Row[];
    const decisions: EvalDecisionRow[] = dRows.map((r) => ({
      decision_id: r.decision_id,
      created_at: r.created_at,
      task: parse(r.task, {} as Recommendation["task"]),
      profile: r.profile ?? "balanced",
      threshold: typeof r.threshold === "number" ? r.threshold : 0.8,
      candidates: parse(r.candidates, []),
      excluded: parse(r.excluded, []),
      approval_choice: (r.approval_choice ?? null) as Choice | null,
      approval_model_key: r.approval_model_key ?? null,
      approval_effort: (r.approval_effort ?? null) as Effort | null,
    }));
    const attempts = this.db
      .prepare(
        `SELECT attempt_id, decision_id, attempt_no, created_at, finished_at,
                model_key, family, pool, providerInstanceId, model, effort, task_type, risk, outcome, api_usd, note
         FROM attempts
         WHERE role = 'executor' AND outcome IS NOT NULL
         ORDER BY COALESCE(finished_at, created_at), attempt_no`,
      )
      .all() as unknown as EvalAttemptRow[];
    return { decisions, attempts };
  }

  /** Finished attempts with cost/quota/token fields, joined with decision size for Phase 6 forecasts and calibration. */
  forecastAttempts(): Array<{
    pool: string;
    created_at: string;
    finished_at: string | null;
    api_usd: number | null;
    quota_delta: number | null;
    actual_tokens: number | null;
    effort: string;
    size: string | null;
  }> {
    return this.db
      .prepare(
        `SELECT a.pool, a.created_at, a.finished_at, a.api_usd, a.quota_delta, a.actual_tokens, a.effort, d.size
         FROM attempts a LEFT JOIN decisions d ON d.decision_id = a.decision_id
         WHERE a.role = 'executor' AND a.outcome IS NOT NULL`,
      )
      .all() as any[];
  }

  summary() {
    const one = (sql: string) => (this.db.prepare(sql).get() as Row).n as number;
    const choices: Record<Choice, number> = { first: 0, alternative: 0, custom: 0, declined: 0 };
    for (const r of this.db.prepare("SELECT choice, COUNT(*) AS n FROM approvals GROUP BY choice").all() as Row[])
      choices[r.choice as Choice] = r.n;
    const outcomes: Record<string, number> = {};
    for (const r of this.db
      .prepare(
        "SELECT outcome, COUNT(*) AS n FROM attempts WHERE role = 'executor' AND outcome IS NOT NULL GROUP BY outcome",
      )
      .all() as Row[])
      outcomes[r.outcome] = r.n;
    return {
      decisions: one("SELECT COUNT(*) AS n FROM decisions"),
      approvals: choices,
      attempts: one("SELECT COUNT(*) AS n FROM attempts WHERE role = 'executor'"),
      attempts_unfinished: one("SELECT COUNT(*) AS n FROM attempts WHERE role = 'executor' AND outcome IS NULL"),
      escalated_decisions: one("SELECT COUNT(DISTINCT decision_id) AS n FROM attempts WHERE attempt_no > 1"),
      outcomes,
      /** All roles: executor attempts and orchestrator usage. */
      api_usd_total:
        Math.round(
          ((this.db.prepare("SELECT COALESCE(SUM(api_usd), 0) AS n FROM attempts").get() as Row).n as number) * 100,
        ) / 100,
    };
  }

  /** D7: data versions seen in the journal, oldest first, with the parts that changed against the previous one. */
  dataVersions(): Array<DataVersion & { decisions: number; first_at: string; last_at: string; changed: string[] }> {
    const out: Array<DataVersion & { decisions: number; first_at: string; last_at: string; changed: string[] }> = [];
    let prev: DataVersion | undefined;
    for (const r of this.db
      .prepare("SELECT created_at, data_version FROM decisions WHERE data_version IS NOT NULL ORDER BY created_at")
      .all() as Row[]) {
      const dv = parse<DataVersion | null>(r.data_version, null);
      if (!dv?.id) continue;
      const last = out[out.length - 1];
      if (last && last.id === dv.id) {
        last.decisions += 1;
        last.last_at = r.created_at;
        continue;
      }
      out.push({
        ...dv,
        decisions: 1,
        first_at: r.created_at,
        last_at: r.created_at,
        changed: prev ? changedParts(prev, dv) : [],
      });
      prev = dv;
    }
    return out;
  }

  /**
   * D7: for pilot analysis — consecutive decisions for the same task class (type, size, risk, needs, profile) whose
   * first candidate differs, and whether the data changed in between. `data_changed` points at new data;
   * `same_data` means the change came from elsewhere: quota, availability, own history — or the router itself.
   */
  recommendationChanges(limit = 50) {
    type Top = { decision_id: string; at: string; first: string | null; data_version?: DataVersion };
    const last = new Map<string, Top>();
    const out: Array<{
      task_class: string;
      from: Top;
      to: Top;
      cause: "data_changed" | "same_data" | "unknown";
      changed: string[];
    }> = [];
    for (const r of this.db
      .prepare(
        "SELECT decision_id, created_at, task, profile, candidates, data_version FROM decisions ORDER BY created_at",
      )
      .all() as Row[]) {
      const t = parse<Partial<Recommendation["task"]>>(r.task, {});
      const cls = [t.task_type, t.size, t.risk, [...(t.needs ?? [])].sort().join("+") || "-", r.profile].join("/");
      const c = parse<Candidate[]>(r.candidates, [])[0];
      const cur: Top = {
        decision_id: r.decision_id,
        at: r.created_at,
        first: c ? `${c.model_key}@${c.effort}` : null,
        data_version: parse(r.data_version, undefined),
      };
      const prev = last.get(cls);
      last.set(cls, cur);
      if (!prev || prev.first === cur.first) continue;
      const a = prev.data_version;
      const b = cur.data_version;
      const cause = !a || !b ? "unknown" : a.id === b.id ? "same_data" : "data_changed";
      out.push({ task_class: cls, from: prev, to: cur, cause, changed: a && b ? changedParts(a, b) : [] });
    }
    return out.reverse().slice(0, limit);
  }

  /** Shadow rankings stored with decisions: how often each variant would have changed the first candidate. */
  shadowSummary() {
    const out: Record<
      string,
      {
        compared: number;
        changed: number;
        with_learned_cells: number;
        examples: Array<{ decision_id: string; real: unknown; shadow: unknown }>;
      }
    > = {};
    for (const r of this.db
      .prepare(
        "SELECT decision_id, candidates, shadow FROM decisions WHERE shadow IS NOT NULL ORDER BY created_at DESC",
      )
      .all() as Row[]) {
      const shadow = parse<ShadowInfo | null>(r.shadow, null);
      if (!shadow) continue;
      const realTop = parse<Candidate[]>(r.candidates, [])[0];
      for (const [name, v] of Object.entries(shadow.variants)) {
        if (!v) continue;
        const acc = (out[name] ??= { compared: 0, changed: 0, with_learned_cells: 0, examples: [] });
        acc.compared += 1;
        if (v.learned_cells) acc.with_learned_cells += 1;
        if (v.changed) {
          acc.changed += 1;
          if (acc.examples.length < 5)
            acc.examples.push({
              decision_id: r.decision_id,
              real: realTop ? { model_key: realTop.model_key, effort: realTop.effort } : null,
              shadow: v.top,
            });
        }
      }
    }
    return out;
  }

  /** Cost of each task: executor attempts (incl. escalations) plus orchestrator usage, API-equivalent and observed quota separately. */
  taskCosts(decisionId?: string): TaskCost[] {
    const decisions = (
      decisionId
        ? this.db
            .prepare(
              "SELECT d.*, a.choice FROM decisions d LEFT JOIN approvals a USING (decision_id) WHERE d.decision_id = ?",
            )
            .all(decisionId)
        : this.db
            .prepare(
              "SELECT d.*, a.choice FROM decisions d LEFT JOIN approvals a USING (decision_id) ORDER BY d.created_at",
            )
            .all()
    ) as Row[];
    const rows = (
      decisionId
        ? this.db.prepare("SELECT * FROM attempts WHERE decision_id = ? ORDER BY attempt_no").all(decisionId)
        : this.db.prepare("SELECT * FROM attempts ORDER BY decision_id, attempt_no").all()
    ) as Row[];
    const byDecision = new Map<string, Row[]>();
    for (const r of rows) byDecision.set(r.decision_id, [...(byDecision.get(r.decision_id) ?? []), r]);
    return decisions.map((d) => {
      const all = byDecision.get(d.decision_id) ?? [];
      const exec = all.filter((a) => a.role === "executor");
      const finished = exec.filter((a) => a.outcome);
      const final = (finished.at(-1)?.outcome ?? null) as Outcome | null;
      const sum = (xs: Row[]) => xs.reduce((s, a) => s + (a.api_usd ?? 0), 0);
      const quota: Record<string, number> = {};
      for (const a of exec) if (typeof a.quota_delta === "number") quota[a.pool] = (quota[a.pool] ?? 0) + a.quota_delta;
      const executorUsd = sum(exec);
      const orchestratorUsd = sum(all.filter((a) => a.role === "orchestrator"));
      return {
        decision_id: d.decision_id,
        created_at: d.created_at,
        task_type: d.task_type ?? null,
        size: d.size ?? null,
        risk: d.risk ?? null,
        choice: (d.choice ?? null) as Choice | null,
        attempts: exec.length,
        escalations: Math.max(0, exec.length - 1),
        final_outcome: final,
        accepted: final === "success" || final === "corrected",
        first_attempt_success: exec.find((a) => a.attempt_no === 1)?.outcome === "success",
        executor_usd: executorUsd,
        orchestrator_usd: orchestratorUsd,
        total_usd: executorUsd + orchestratorUsd,
        quota_observed: quota,
      };
    });
  }
}

/** Groups task costs by risk × size for the pilot report. Money is rounded only here. */
export function aggregateTaskCosts(costs: TaskCost[]) {
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const groups: Record<
    string,
    {
      tasks: number;
      accepted: number;
      first_attempt_success: number;
      escalations: number;
      executor_usd: number;
      orchestrator_usd: number;
      total_usd: number;
      usd_per_accepted: number | null;
      quota_observed: Record<string, number>;
    }
  > = {};
  for (const c of costs.filter((x) => x.attempts > 0)) {
    const g = (groups[`${c.risk ?? "?"}|${c.size ?? "?"}`] ??= {
      tasks: 0,
      accepted: 0,
      first_attempt_success: 0,
      escalations: 0,
      executor_usd: 0,
      orchestrator_usd: 0,
      total_usd: 0,
      usd_per_accepted: null,
      quota_observed: {},
    });
    g.tasks += 1;
    if (c.accepted) g.accepted += 1;
    if (c.first_attempt_success) g.first_attempt_success += 1;
    g.escalations += c.escalations;
    g.executor_usd += c.executor_usd;
    g.orchestrator_usd += c.orchestrator_usd;
    g.total_usd += c.total_usd;
    for (const [pool, d] of Object.entries(c.quota_observed))
      g.quota_observed[pool] = (g.quota_observed[pool] ?? 0) + d;
  }
  for (const g of Object.values(groups)) {
    g.usd_per_accepted = g.accepted ? r2(g.total_usd / g.accepted) : null;
    g.executor_usd = r2(g.executor_usd);
    g.orchestrator_usd = r2(g.orchestrator_usd);
    g.total_usd = r2(g.total_usd);
    for (const k of Object.keys(g.quota_observed)) g.quota_observed[k] = Math.round(g.quota_observed[k] * 1000) / 1000;
  }
  return groups;
}

/** Remaining share as last reported (windows or manual value), without local spend; undefined if unknown or reset. */
export function observedRemaining(s: PoolState, now: Date): { remaining: number; at: string } | undefined {
  if (!s.reported_at) return undefined;
  if (s.windows?.length) {
    const r = remainingFromWindows(s.windows, now);
    return r ? { remaining: r.remaining, at: s.reported_at } : undefined;
  }
  if (typeof s.remaining !== "number") return undefined;
  if (s.resets_at && new Date(s.resets_at) <= now) return undefined;
  return { remaining: s.remaining, at: s.reported_at };
}

/**
 * Observed drop of remaining share for an attempt: only when the quota was re-read after the attempt was
 * planned. A negative drop means a window reset in between and is not a usable measurement.
 */
export function quotaDelta(
  a: Pick<AttemptRecord, "quota_before" | "quota_before_at">,
  after: { remaining: number; at: string } | undefined,
): number | null {
  if (a.quota_before === null || !a.quota_before_at || !after) return null;
  if (!(Date.parse(after.at) > Date.parse(a.quota_before_at))) return null;
  const d = a.quota_before - after.remaining;
  return d < 0 ? null : Math.round(d * 10_000) / 10_000;
}

// ---- migration of the pre-SQLite state.json / log.jsonl ----------------------------------------------

interface LegacyEntry {
  ts?: string;
  kind?: string;
  decision_id?: string;
  [k: string]: unknown;
}

/** Imports `state.json` and `log.jsonl` (if present) into a fresh database and renames them to `*.migrated`. */
function migrateLegacyFiles(store: Store): void {
  const statePath = join(store.dir, "state.json");
  const logPath = join(store.dir, "log.jsonl");
  const renames: string[] = [];

  if (existsSync(statePath)) {
    const pools = parse<{ pools?: Record<string, PoolState> }>(readFileSync(statePath, "utf8"), {}).pools ?? {};
    for (const [key, state] of Object.entries(pools)) store.updatePool(key, state);
    renames.push(statePath);
  }

  if (existsSync(logPath)) {
    const entries: LegacyEntry[] = [];
    for (const line of readFileSync(logPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const e = parse<LegacyEntry | null>(line, null);
      if (e?.decision_id) entries.push(e);
    }
    const db = store.db;
    const insDecision = db.prepare(
      `INSERT OR IGNORE INTO decisions (decision_id, created_at, task_type, size, risk, task, candidates, warnings)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of entries.filter((x) => x.kind === "decision")) {
      const task = (e.task ?? {}) as Row;
      insDecision.run(
        e.decision_id!,
        e.ts || new Date(0).toISOString(),
        task.task_type ?? null,
        task.size ?? null,
        task.risk ?? null,
        JSON.stringify(task),
        JSON.stringify(e.candidates ?? []),
        JSON.stringify(e.warnings ?? []),
      );
    }
    const counter = new Map<string, number>();
    for (const e of entries.filter((x) => x.kind === "outcome")) {
      const id = e.decision_id!;
      const ts = e.ts || new Date(0).toISOString();
      // Outcomes whose decision line was lost still get a stub decision so the attempt is kept.
      insDecision.run(
        id,
        ts,
        typeof e.task_type === "string" ? e.task_type : null,
        null,
        null,
        JSON.stringify({ task_type: e.task_type }),
        "[]",
        "[]",
      );
      const decision = store.getDecision(id)!;
      const cand = decision.candidates.find((c) => c.model_key === e.model_key);
      const n = (counter.get(id) ?? 0) + 1;
      counter.set(id, n);
      if (n === 1 && !store.getApproval(id)) {
        const choice: Choice = e.user_override || !cand ? "custom" : cand.rank === 1 ? "first" : "alternative";
        store.saveApproval({
          decision_id: id,
          approved_at: ts,
          choice,
          rank: choice === "custom" ? null : (cand?.rank ?? null),
          model_key: (e.model_key as string) ?? null,
          providerInstanceId: cand?.target.providerInstanceId ?? null,
          model: cand?.target.model ?? null,
          effort: ((e.effort as Effort) ?? cand?.effort ?? null) as Effort | null,
          target: cand?.target ?? null,
          same_as_current: !!cand?.same_as_current,
        });
      }
      db.prepare(
        `INSERT INTO attempts (attempt_id, decision_id, attempt_no, role, created_at, model_key, family, pool, providerInstanceId, model, effort,
           task_type, risk, target, outcome, finished_at, api_usd, actual_tokens, note)
         VALUES (?, ?, ?, 'executor', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        attemptId(id, n),
        id,
        n,
        ts,
        String(e.model_key ?? "unknown"),
        String(e.family ?? "unknown"),
        cand?.pool.key ?? "unknown",
        cand?.target.providerInstanceId ?? "unknown",
        cand?.target.model ?? "unknown",
        String(e.effort ?? cand?.effort ?? "unknown"),
        String(e.task_type ?? decision.task.task_type ?? "unknown"),
        decision.task.risk ?? "unknown",
        json(cand?.target),
        (e.outcome as string) ?? null,
        ts,
        typeof e.est_api_usd === "number" ? e.est_api_usd : null,
        typeof e.actual_tokens === "number" ? e.actual_tokens : null,
        (e.note as string) ?? null,
      );
    }
    renames.push(logPath);
  }

  // Spend from state.json is already part of the migrated pool state; renaming happens last so a failed
  // migration (rolled back by the caller's transaction) leaves the legacy files in place.
  for (const p of renames) renameSync(p, p + ".migrated");
}

// ---- pure helpers ----------------------------------------------------------------------------------

/** Effective pool status at `now`: applies resets, rate limits and locally tracked spend. */
export function poolStatuses(cfg: RouterConfig, state: StateFile, now: Date): Record<string, PoolStatus> {
  const out: Record<string, PoolStatus> = {};
  for (const pool of Object.values(cfg.pools)) {
    const s = state.pools[pool.key] ?? {};
    // With per-window data the tightest window that has not reset yet decides; otherwise the single reported value.
    const fromWindows = s.windows?.length ? remainingFromWindows(s.windows, now) : undefined;
    const resetsAt = s.windows?.length ? fromWindows?.resets_at : s.resets_at;
    const resetPassed = s.windows?.length ? !fromWindows : s.resets_at ? new Date(s.resets_at) <= now : false;
    const known = (fromWindows !== undefined || typeof s.remaining === "number") && !resetPassed;
    // Unknown pools get a neutral assumption so they don't win just for being unreported.
    let remaining = known ? (fromWindows?.remaining ?? (s.remaining as number)) : cfg.policy.unknown_quota_assumption;
    if (known) remaining -= (s.spent_usd ?? 0) / Math.max(pool.window_budget_usd, 0.01);
    remaining = Math.min(1, Math.max(0, remaining));
    const rateLimited = !!s.rate_limited_until && new Date(s.rate_limited_until) > now;
    out[pool.key] = {
      key: pool.key,
      label: pool.label,
      remaining,
      known,
      rate_limited: rateLimited,
      rate_limited_until: rateLimited ? s.rate_limited_until : undefined,
      resets_at: resetPassed ? undefined : resetsAt,
      source: known ? (s.source ?? "manual") : undefined,
      reported_at: known ? s.reported_at : undefined,
      sync_error: s.sync_error,
    };
  }
  return out;
}

export interface StatsCell {
  n: number;
  score: number;
}

export interface StatsRow {
  providerInstanceId?: string;
  model?: string;
  effort?: string;
  task_type?: string;
  risk?: string;
  outcome?: string | null;
}

/**
 * Success statistics per cell `statsKey(instance, model, effort, task_type, risk)` from finished executor
 * attempts. Cells are this narrow so that outcomes at one effort or via one provider do not move another.
 */
export function buildStats(rows: StatsRow[]): Record<string, StatsCell> {
  const acc: Record<string, { n: number; sum: number }> = {};
  for (const e of rows) {
    const outcome = e.outcome as Outcome | undefined;
    const score = outcome ? OUTCOME_SCORE[outcome] : undefined;
    if (!e.providerInstanceId || !e.model || !e.effort || !e.task_type || !e.risk || score === undefined) continue;
    const k = statsKey(e.providerInstanceId, e.model, e.effort, e.task_type, e.risk);
    acc[k] ??= { n: 0, sum: 0 };
    acc[k].n += 1;
    acc[k].sum += score;
  }
  const out: Record<string, StatsCell> = {};
  for (const [k, v] of Object.entries(acc)) out[k] = { n: v.n, score: v.sum / v.n };
  return out;
}

/** Parts of the data version that differ: config, benchmarks, catalog. */
export function changedParts(a: DataVersion, b: DataVersion): string[] {
  return (["config", "benchmarks", "catalog"] as const).filter((k) => a[k] !== b[k]);
}
