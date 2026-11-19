import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Outcome, PoolStatus, RouterConfig } from "./types.ts";
import { remainingFromWindows } from "./usage.ts";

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

export interface LogEntry {
  ts: string;
  kind: "decision" | "outcome";
  decision_id: string;
  [k: string]: unknown;
}

export const OUTCOME_SCORE: Record<Outcome, number> = {
  success: 1,
  corrected: 0.6,
  escalated: 0.2,
  failure: 0,
};

export class Store {
  readonly dir: string;
  readonly statePath: string;
  readonly logPath: string;

  constructor(dir: string) {
    this.dir = dir;
    this.statePath = join(dir, "state.json");
    this.logPath = join(dir, "log.jsonl");
    mkdirSync(dir, { recursive: true });
  }

  readState(): StateFile {
    if (!existsSync(this.statePath)) return { pools: {} };
    try {
      const s = JSON.parse(readFileSync(this.statePath, "utf8"));
      return { pools: s.pools ?? {} };
    } catch {
      return { pools: {} };
    }
  }

  writeState(state: StateFile): void {
    const tmp = this.statePath + ".tmp";
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.statePath);
  }

  updatePool(key: string, patch: Partial<PoolState>): PoolState {
    const state = this.readState();
    const next = { ...(state.pools[key] ?? {}), ...patch };
    state.pools[key] = next;
    this.writeState(state);
    return next;
  }

  addSpend(key: string, usd: number): void {
    const state = this.readState();
    const p = state.pools[key] ?? {};
    p.spent_usd = (p.spent_usd ?? 0) + Math.max(0, usd);
    state.pools[key] = p;
    this.writeState(state);
  }

  append(entry: LogEntry): void {
    appendFileSync(this.logPath, JSON.stringify(entry) + "\n");
  }

  readLog(): LogEntry[] {
    if (!existsSync(this.logPath)) return [];
    const out: LogEntry[] = [];
    for (const line of readFileSync(this.logPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* skip corrupted line */
      }
    }
    return out;
  }

  findDecision(id: string): LogEntry | undefined {
    return this.readLog().find((e) => e.kind === "decision" && e.decision_id === id);
  }
}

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

/** Success statistics per `${family}|${task_type}` built from outcome log entries. */
export function buildStats(log: LogEntry[]): Record<string, StatsCell> {
  const acc: Record<string, { n: number; sum: number }> = {};
  for (const e of log) {
    if (e.kind !== "outcome") continue;
    const family = e.family as string | undefined;
    const taskType = e.task_type as string | undefined;
    const outcome = e.outcome as Outcome | undefined;
    if (!family || !taskType || !outcome || !(outcome in OUTCOME_SCORE)) continue;
    const k = `${family}|${taskType}`;
    acc[k] ??= { n: 0, sum: 0 };
    acc[k].n += 1;
    acc[k].sum += OUTCOME_SCORE[outcome];
  }
  const out: Record<string, StatsCell> = {};
  for (const [k, v] of Object.entries(acc)) out[k] = { n: v.n, score: v.sum / v.n };
  return out;
}
