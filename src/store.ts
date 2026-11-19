import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { Candidate, DelegateTarget, Effort, Outcome, PoolStatus, Recommendation, RouterConfig } from "./types.ts";
import { remainingFromWindows } from "./usage.ts";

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
  /** manual | claude-api | codex-api | codex-sessions */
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
  /** Shadow-mode recommendation (filled once shadow learning exists). */
  shadow?: unknown;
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
  /** Observed change of the pool's remaining share (filled once before/after snapshots exist). */
  quota_delta: number | null;
  note: string | null;
}

/** Attempt fields set when it is planned; the rest are filled by `finishAttempt`. */
export type PlannedAttempt = Pick<
  AttemptRecord,
  "model_key" | "family" | "pool" | "providerInstanceId" | "model" | "effort" | "task_type" | "risk" | "target"
>;

export const OUTCOME_SCORE: Record<Outcome, number> = {
  success: 1,
  corrected: 0.6,
  escalated: 0.2,
  failure: 0,
};

export const attemptId = (decisionId: string, n: number) => `${decisionId}#${n}`;

const SCHEMA_VERSION = 1;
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
  shadow TEXT
);
CREATE TABLE IF NOT EXISTS approvals (
  decision_id TEXT PRIMARY KEY REFERENCES decisions(decision_id),
  approved_at TEXT NOT NULL,
  choice TEXT NOT NULL CHECK (choice IN ('first', 'alternative', 'custom', 'declined')),
  rank INTEGER, model_key TEXT, providerInstanceId TEXT, model TEXT, effort TEXT,
  target TEXT,
  same_as_current INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES decisions(decision_id),
  attempt_no INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'executor' CHECK (role IN ('orchestrator', 'executor')),
  created_at TEXT NOT NULL,
  model_key TEXT NOT NULL, family TEXT NOT NULL, pool TEXT NOT NULL,
  providerInstanceId TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
  task_type TEXT NOT NULL, risk TEXT NOT NULL,
  target TEXT,
  outcome TEXT CHECK (outcome IN ('success', 'corrected', 'failure', 'escalated')),
  finished_at TEXT,
  api_usd REAL, actual_tokens INTEGER, quota_delta REAL, note TEXT,
  UNIQUE (decision_id, attempt_no)
);
`;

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
      if (!v) {
        this.db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
        migrateLegacyFiles(this);
      }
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
    this.db.prepare("INSERT INTO pools (key, state) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state").run(key, JSON.stringify(state));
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

  recordDecision(rec: Recommendation, cfg: Pick<RouterConfig, "benchmarks_as_of">, createdAt: Date): void {
    this.db
      .prepare(
        `INSERT INTO decisions (decision_id, created_at, task_type, size, risk, profile, threshold, task, candidates, excluded, warnings, benchmarks_as_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    };
  }

  // ---- approvals ---------------------------------------------------------------------------------

  getApproval(decisionId: string): ApprovalRecord | undefined {
    const r = this.db.prepare("SELECT * FROM approvals WHERE decision_id = ?").get(decisionId) as Row | undefined;
    if (!r) return undefined;
    return { ...(r as ApprovalRecord), target: parse(r.target, null), same_as_current: !!r.same_as_current };
  }

  /** Inserts or replaces the approval of a decision. */
  saveApproval(a: ApprovalRecord): void {
    this.db
      .prepare(
        `INSERT INTO approvals (decision_id, approved_at, choice, rank, model_key, providerInstanceId, model, effort, target, same_as_current)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(decision_id) DO UPDATE SET approved_at = excluded.approved_at, choice = excluded.choice, rank = excluded.rank,
           model_key = excluded.model_key, providerInstanceId = excluded.providerInstanceId, model = excluded.model,
           effort = excluded.effort, target = excluded.target, same_as_current = excluded.same_as_current`,
      )
      .run(a.decision_id, a.approved_at, a.choice, a.rank, a.model_key, a.providerInstanceId, a.model, a.effort, json(a.target), a.same_as_current ? 1 : 0);
  }

  // ---- attempts ----------------------------------------------------------------------------------

  private toAttempt(r: Row): AttemptRecord {
    return { ...(r as AttemptRecord), target: parse(r.target, null) };
  }

  attempts(decisionId?: string): AttemptRecord[] {
    const rows = decisionId
      ? (this.db.prepare("SELECT * FROM attempts WHERE decision_id = ? ORDER BY attempt_no").all(decisionId) as Row[])
      : (this.db.prepare("SELECT * FROM attempts ORDER BY created_at, attempt_no").all() as Row[]);
    return rows.map((r) => this.toAttempt(r));
  }

  getAttempt(decisionId: string, n: number): AttemptRecord | undefined {
    const r = this.db.prepare("SELECT * FROM attempts WHERE decision_id = ? AND attempt_no = ?").get(decisionId, n) as Row | undefined;
    return r ? this.toAttempt(r) : undefined;
  }

  /** Creates attempt `n`, or re-plans it while it has no outcome yet. Returns the stored row. */
  planAttempt(decisionId: string, n: number, a: PlannedAttempt, now: Date, role: Role = "executor"): AttemptRecord {
    return this.tx(() => {
      const existing = this.getAttempt(decisionId, n);
      if (existing?.outcome) throw new Error(`attempt ${n} of ${decisionId} is already finished`);
      this.db
        .prepare(
          `INSERT INTO attempts (attempt_id, decision_id, attempt_no, role, created_at, model_key, family, pool, providerInstanceId, model, effort, task_type, risk, target)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(attempt_id) DO UPDATE SET created_at = excluded.created_at, role = excluded.role, model_key = excluded.model_key,
             family = excluded.family, pool = excluded.pool, providerInstanceId = excluded.providerInstanceId, model = excluded.model,
             effort = excluded.effort, target = excluded.target`,
        )
        .run(attemptId(decisionId, n), decisionId, n, role, now.toISOString(), a.model_key, a.family, a.pool, a.providerInstanceId, a.model, a.effort, a.task_type, a.risk, json(a.target));
      return this.getAttempt(decisionId, n)!;
    });
  }

  /** Removes attempts of a decision that were planned but never finished. */
  deletePlannedAttempts(decisionId: string): void {
    this.db.prepare("DELETE FROM attempts WHERE decision_id = ? AND outcome IS NULL").run(decisionId);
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
      this.db
        .prepare("UPDATE attempts SET outcome = ?, finished_at = ?, api_usd = ?, actual_tokens = ?, note = ? WHERE attempt_id = ?")
        .run(r.outcome, now.toISOString(), usd, r.actual_tokens ?? null, r.note ?? null, a.attempt_id);
      this.addSpend(a.pool, usd);
      return { attempt: this.getAttempt(decisionId, n)!, duplicate: false };
    });
  }

  // ---- stats -------------------------------------------------------------------------------------

  /** Finished executor attempts, as input for `buildStats`. */
  outcomeRows(): StatsRow[] {
    return this.db.prepare("SELECT family, task_type, outcome FROM attempts WHERE role = 'executor' AND outcome IS NOT NULL").all() as StatsRow[];
  }

  summary() {
    const one = (sql: string) => (this.db.prepare(sql).get() as Row).n as number;
    const choices: Record<Choice, number> = { first: 0, alternative: 0, custom: 0, declined: 0 };
    for (const r of this.db.prepare("SELECT choice, COUNT(*) AS n FROM approvals GROUP BY choice").all() as Row[]) choices[r.choice as Choice] = r.n;
    const outcomes: Record<string, number> = {};
    for (const r of this.db.prepare("SELECT outcome, COUNT(*) AS n FROM attempts WHERE outcome IS NOT NULL GROUP BY outcome").all() as Row[]) outcomes[r.outcome] = r.n;
    return {
      decisions: one("SELECT COUNT(*) AS n FROM decisions"),
      approvals: choices,
      attempts: one("SELECT COUNT(*) AS n FROM attempts"),
      attempts_unfinished: one("SELECT COUNT(*) AS n FROM attempts WHERE outcome IS NULL"),
      escalated_decisions: one("SELECT COUNT(DISTINCT decision_id) AS n FROM attempts WHERE attempt_no > 1"),
      outcomes,
      api_usd_total: Math.round(((this.db.prepare("SELECT COALESCE(SUM(api_usd), 0) AS n FROM attempts").get() as Row).n as number) * 100) / 100,
    };
  }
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
      insDecision.run(e.decision_id!, e.ts || new Date(0).toISOString(), task.task_type ?? null, task.size ?? null, task.risk ?? null, JSON.stringify(task), JSON.stringify(e.candidates ?? []), JSON.stringify(e.warnings ?? []));
    }
    const counter = new Map<string, number>();
    for (const e of entries.filter((x) => x.kind === "outcome")) {
      const id = e.decision_id!;
      const ts = e.ts || new Date(0).toISOString();
      // Outcomes whose decision line was lost still get a stub decision so the attempt is kept.
      insDecision.run(id, ts, typeof e.task_type === "string" ? e.task_type : null, null, null, JSON.stringify({ task_type: e.task_type }), "[]", "[]");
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
        attemptId(id, n), id, n, ts,
        String(e.model_key ?? "unknown"), String(e.family ?? "unknown"), cand?.pool.key ?? "unknown",
        cand?.target.providerInstanceId ?? "unknown", cand?.target.model ?? "unknown", String(e.effort ?? cand?.effort ?? "unknown"),
        String(e.task_type ?? decision.task.task_type ?? "unknown"), decision.task.risk ?? "unknown", json(cand?.target),
        (e.outcome as string) ?? null, ts, typeof e.est_api_usd === "number" ? e.est_api_usd : null,
        typeof e.actual_tokens === "number" ? e.actual_tokens : null, (e.note as string) ?? null,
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
  family?: string;
  task_type?: string;
  outcome?: string | null;
}

/** Success statistics per `${family}|${task_type}` built from finished attempts. */
export function buildStats(rows: StatsRow[]): Record<string, StatsCell> {
  const acc: Record<string, { n: number; sum: number }> = {};
  for (const e of rows) {
    const outcome = e.outcome as Outcome | undefined;
    if (!e.family || !e.task_type || !outcome || !(outcome in OUTCOME_SCORE)) continue;
    const k = `${e.family}|${e.task_type}`;
    acc[k] ??= { n: 0, sum: 0 };
    acc[k].n += 1;
    acc[k].sum += OUTCOME_SCORE[outcome];
  }
  const out: Record<string, StatsCell> = {};
  for (const [k, v] of Object.entries(acc)) out[k] = { n: v.n, score: v.sum / v.n };
  return out;
}
