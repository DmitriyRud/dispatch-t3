// Reads subscription usage straight from the local Claude Code and Codex CLI logins.
// Credentials are only READ (never refreshed or written) and are only sent to their own provider.
// Both endpoints are internal (they back Claude's /usage and Codex's /status) and may change without notice.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RouterConfig, UsageSource } from "./types.ts";
import type { PoolState, Store, UsageWindow } from "./store.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

export interface UsageSnapshot {
  windows: UsageWindow[];
  /** When the numbers were observed (now for API calls, event time for Codex session logs). */
  observed_at: string;
  source: "claude-api" | "codex-api" | "codex-sessions";
}

export interface UsageDeps {
  fetch: typeof fetch;
  home: string;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  /** Returns the keychain item's secret, or undefined if there is none. */
  readKeychain(service: string): Promise<string | undefined>;
  now(): Date;
  timeoutMs: number;
}

export function defaultDeps(timeoutMs: number): UsageDeps {
  return {
    fetch: globalThis.fetch,
    home: homedir(),
    platform: process.platform,
    env: process.env,
    readKeychain: (service) =>
      new Promise((resolve) => {
        execFile("/usr/bin/security", ["find-generic-password", "-s", service, "-w"], { timeout: timeoutMs }, (err, stdout) =>
          resolve(err ? undefined : String(stdout).trim() || undefined),
        );
      }),
    now: () => new Date(),
    timeoutMs,
  };
}

const pct = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v / 100)) : undefined);
const epochIso = (sec: unknown): string | undefined => (typeof sec === "number" && Number.isFinite(sec) ? new Date(sec * 1000).toISOString() : undefined);
const isoOrUndef = (v: unknown): string | undefined => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined);

async function getJson(deps: UsageDeps, url: string, headers: Record<string, string>): Promise<any> {
  const res = await deps.fetch(url, { headers: { ...headers, "User-Agent": "dispatch-t3" }, signal: AbortSignal.timeout(deps.timeoutMs) });
  // Never include the response body or headers in the error: keep tokens and account data out of logs.
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ---------- Claude Code ----------

async function readClaudeToken(deps: UsageDeps): Promise<string> {
  let raw: string | undefined;
  if (deps.platform === "darwin") raw = await deps.readKeychain(CLAUDE_KEYCHAIN_SERVICE);
  const file = join(deps.env.CLAUDE_CONFIG_DIR ?? join(deps.home, ".claude"), ".credentials.json");
  if (!raw && existsSync(file)) raw = readFileSync(file, "utf8");
  if (!raw) throw new Error("Claude Code credentials not found (keychain 'Claude Code-credentials' or ~/.claude/.credentials.json); log in to Claude Code");
  let oauth: any;
  try {
    oauth = JSON.parse(raw).claudeAiOauth;
  } catch {
    throw new Error("Claude Code credentials are not valid JSON");
  }
  if (!oauth?.accessToken) throw new Error("Claude Code credentials have no OAuth access token (API-key login has no subscription limits)");
  if (typeof oauth.expiresAt === "number" && oauth.expiresAt <= deps.now().getTime())
    throw new Error("Claude Code access token expired; open Claude Code once to refresh it");
  return oauth.accessToken;
}

/** Pool-wide windows only: model-specific weekly caps (seven_day_opus, …) would wrongly penalise other models. */
export function parseClaudeUsage(body: any): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const [key, name] of [["five_hour", "5h"], ["seven_day", "weekly"]] as const) {
    const w = body?.[key];
    const used = pct(w?.utilization);
    if (used === undefined) continue;
    out.push({ name, used, resets_at: isoOrUndef(w.resets_at) });
  }
  return out;
}

export async function fetchClaudeUsage(deps: UsageDeps): Promise<UsageSnapshot> {
  const token = await readClaudeToken(deps);
  const body = await getJson(deps, CLAUDE_USAGE_URL, { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" });
  const windows = parseClaudeUsage(body);
  if (!windows.length) throw new Error("Claude usage response has no five_hour/seven_day windows");
  return { windows, observed_at: deps.now().toISOString(), source: "claude-api" };
}

// ---------- Codex CLI ----------

const codexHome = (deps: UsageDeps) => deps.env.CODEX_HOME ?? join(deps.home, ".codex");
const windowName = (seconds: number | undefined, fallback: string) =>
  seconds === undefined ? fallback : seconds <= 6 * 3600 ? `${Math.round(seconds / 3600)}h` : seconds >= 6 * 86400 ? "weekly" : `${Math.round(seconds / 3600)}h`;

export function parseCodexUsage(body: any): UsageWindow[] {
  const rl = body?.rate_limit;
  const out: UsageWindow[] = [];
  for (const [key, fallback] of [["primary_window", "5h"], ["secondary_window", "weekly"]] as const) {
    const w = rl?.[key];
    const used = pct(w?.used_percent);
    if (used === undefined) continue;
    out.push({ name: windowName(w.limit_window_seconds, fallback), used, resets_at: epochIso(w.reset_at) });
  }
  // The server may say "blocked" before used_percent reaches 100.
  if (rl?.limit_reached === true || rl?.allowed === false) for (const w of out) if (w.used >= 0.99) w.used = 1;
  return out;
}

export async function fetchCodexApi(deps: UsageDeps): Promise<UsageSnapshot> {
  const file = join(codexHome(deps), "auth.json");
  if (!existsSync(file)) throw new Error("~/.codex/auth.json not found; log in to Codex CLI");
  let tokens: any;
  try {
    tokens = JSON.parse(readFileSync(file, "utf8")).tokens;
  } catch {
    throw new Error("~/.codex/auth.json is not valid JSON");
  }
  if (!tokens?.access_token || !tokens?.account_id) throw new Error("~/.codex/auth.json has no ChatGPT login (tokens.access_token/account_id)");
  const body = await getJson(deps, CODEX_USAGE_URL, { Authorization: `Bearer ${tokens.access_token}`, "ChatGPT-Account-Id": tokens.account_id });
  const windows = parseCodexUsage(body);
  if (!windows.length) throw new Error("Codex usage response has no rate_limit windows");
  return { windows, observed_at: deps.now().toISOString(), source: "codex-api" };
}

/** Parses one `rate_limits` payload of a Codex `token_count` event. */
export function parseCodexRateLimits(rl: any, eventTime: string): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const [key, fallback] of [["primary", "5h"], ["secondary", "weekly"]] as const) {
    const w = rl?.[key];
    const used = pct(w?.used_percent);
    if (used === undefined) continue;
    const resets =
      epochIso(w.resets_at) ??
      (typeof w.resets_in_seconds === "number" ? new Date(Date.parse(eventTime) + w.resets_in_seconds * 1000).toISOString() : undefined);
    out.push({ name: windowName(typeof w.window_minutes === "number" ? w.window_minutes * 60 : undefined, fallback), used, resets_at: resets });
  }
  return out;
}

/** Latest rate-limit snapshot recorded in Codex session logs (~/.codex/sessions/YYYY/MM/DD/*.jsonl). */
export function readCodexSessions(deps: UsageDeps, maxFiles = 10): UsageSnapshot {
  const root = join(codexHome(deps), "sessions");
  if (!existsSync(root)) throw new Error("~/.codex/sessions not found");
  const files: Array<{ path: string; mtime: number }> = [];
  const desc = (dir: string) => readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse();
  // Walk newest days first and stop once enough files are collected.
  outer: for (const y of desc(root))
    for (const m of desc(join(root, y)))
      for (const d of desc(join(root, y, m))) {
        const dir = join(root, y, m, d);
        for (const n of readdirSync(dir)) if (n.endsWith(".jsonl")) files.push({ path: join(dir, n), mtime: statSync(join(dir, n)).mtimeMs });
        if (files.length >= maxFiles) break outer;
      }
  files.sort((a, b) => b.mtime - a.mtime);
  let best: UsageSnapshot | undefined;
  for (const f of files.slice(0, maxFiles)) {
    const lines = readFileSync(f.path, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      try {
        const ev = JSON.parse(lines[i]);
        const ts = isoOrUndef(ev.timestamp);
        const rl = ev.payload?.rate_limits;
        if (!ts || !rl) continue;
        const windows = parseCodexRateLimits(rl, ts);
        if (windows.length && (!best || ts > best.observed_at)) best = { windows, observed_at: ts, source: "codex-sessions" };
        break; // the last event in a file is that file's newest
      } catch {
        /* skip a malformed line */
      }
    }
  }
  if (!best) throw new Error("no rate_limits events in recent Codex session logs");
  return best;
}

export async function fetchCodexUsage(deps: UsageDeps): Promise<UsageSnapshot> {
  try {
    return await fetchCodexApi(deps);
  } catch (apiErr) {
    try {
      return readCodexSessions(deps);
    } catch (logErr) {
      throw new Error(`${(apiErr as Error).message}; fallback: ${(logErr as Error).message}`);
    }
  }
}

// ---------- Pool sync ----------

export function fetchUsage(source: UsageSource, deps: UsageDeps): Promise<UsageSnapshot> {
  if (source === "claude_code") return fetchClaudeUsage(deps);
  if (source === "codex") return fetchCodexUsage(deps);
  return Promise.reject(new Error(`unknown usage_source '${source}'`));
}

/** Remaining share of a pool = 1 − usage of its tightest window that has not reset yet. */
export function remainingFromWindows(windows: UsageWindow[], now: Date): { remaining: number; resets_at?: string } | undefined {
  const active = windows.filter((w) => !w.resets_at || new Date(w.resets_at) > now);
  if (!active.length) return undefined;
  const binding = active.reduce((a, b) => (b.used > a.used ? b : a));
  return { remaining: 1 - binding.used, resets_at: binding.resets_at };
}

export interface SyncResult {
  pool: string;
  source: UsageSource;
  status: "updated" | "fresh" | "skipped_recent_failure" | "stale_ignored" | "error";
  error?: string;
  state?: PoolState;
}

/** State patch for a successful snapshot. Exhausted pools are also marked rate-limited until the tight window resets. */
export function snapshotPatch(snap: UsageSnapshot, now: Date): Partial<PoolState> {
  const r = remainingFromWindows(snap.windows, now);
  const patch: Partial<PoolState> = {
    remaining: r?.remaining,
    resets_at: r?.resets_at,
    reported_at: snap.observed_at,
    windows: snap.windows,
    source: snap.source,
    spent_usd: 0,
    sync_attempt_at: now.toISOString(),
    sync_error: undefined,
  };
  if (r && r.remaining <= 0 && r.resets_at) patch.rate_limited_until = r.resets_at;
  return patch;
}

/**
 * Refreshes pools that have a `usage_source`. Without `force`, a pool is only re-read when its last attempt
 * (successful or not) is older than `quota_sync.max_age_minutes`, so a broken source is not hit on every call.
 */
export async function syncPools(cfg: RouterConfig, store: Store, opts: { force?: boolean; deps?: UsageDeps; pools?: string[] } = {}): Promise<SyncResult[]> {
  const deps = opts.deps ?? defaultDeps(cfg.quota_sync.timeout_ms);
  if (!cfg.quota_sync.enabled && !opts.force) return [];
  const now = deps.now();
  const maxAgeMs = cfg.quota_sync.max_age_minutes * 60_000;
  const state = store.readState();
  const jobs = Object.values(cfg.pools)
    .filter((p) => p.usage_source && p.usage_source !== "none" && (!opts.pools || opts.pools.includes(p.key)))
    .map(async (p): Promise<SyncResult> => {
      const source = p.usage_source as UsageSource;
      const s = state.pools[p.key] ?? {};
      const lastAttempt = s.sync_attempt_at ? now.getTime() - Date.parse(s.sync_attempt_at) : Infinity;
      if (!opts.force && lastAttempt < maxAgeMs) return { pool: p.key, source, status: s.sync_error ? "skipped_recent_failure" : "fresh", error: s.sync_error };
      try {
        const snap = await fetchUsage(source, deps);
        // A session-log snapshot older than what we already have (e.g. a manual update_quota) must not overwrite it.
        if (s.reported_at && snap.observed_at < s.reported_at) {
          return { pool: p.key, source, status: "stale_ignored", state: store.updatePool(p.key, { sync_attempt_at: now.toISOString(), sync_error: undefined }) };
        }
        return { pool: p.key, source, status: "updated", state: store.updatePool(p.key, snapshotPatch(snap, now)) };
      } catch (e) {
        const error = (e as Error).message;
        store.updatePool(p.key, { sync_attempt_at: now.toISOString(), sync_error: error });
        return { pool: p.key, source, status: "error", error };
      }
    });
  return Promise.all(jobs);
}
