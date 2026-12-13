// Reads subscription usage straight from the local Claude Code and Codex CLI logins,
// (D9) from the usage windows T3 Code keeps in its provider snapshots (~/.t3/caches/<instanceId>.json),
// and from the local Antigravity 2.0 hub (`agy --hub`), which answers on 127.0.0.1 with a CSRF token from its daemon file.
// Credentials are only READ (never refreshed or written) and are only sent to their own provider.
// Both endpoints are internal (they back Claude's /usage and Codex's /status) and may change without notice.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { poolInstances } from "./config.ts";
import { t3HomePath } from "./refresh.ts";
import { matchesWindowPatterns } from "./t3snapshot.ts";
import type { PoolConfig, RouterConfig, UsageSource } from "./types.ts";
import type { PoolState, Store, UsageWindow } from "./store.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

export interface UsageSnapshot {
  windows: UsageWindow[];
  /** When the numbers were observed (now for API calls, event time for Codex session logs). */
  observed_at: string;
  source: "claude-api" | "codex-api" | "codex-sessions" | "t3-snapshot" | "antigravity-hub";
  /** Set when a direct API reading and the T3 Code snapshot disagree on a window by more than the threshold. */
  divergence?: string;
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
        execFile(
          "/usr/bin/security",
          ["find-generic-password", "-s", service, "-w"],
          { timeout: timeoutMs },
          (err, stdout) => resolve(err ? undefined : String(stdout).trim() || undefined),
        );
      }),
    now: () => new Date(),
    timeoutMs,
  };
}

type JsonObject = Record<string, unknown>;
const isRecord = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const asRecord = (v: unknown): JsonObject | undefined => (isRecord(v) ? v : undefined);
const nonEmptyString = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const finiteNumber = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const errorCauseCode = (e: unknown): string => {
  if (e instanceof Error) {
    const cause = asRecord(e.cause);
    return nonEmptyString(cause?.code) ?? e.name;
  }
  return "Error";
};

const pct = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v / 100)) : undefined;
const epochIso = (sec: unknown): string | undefined =>
  typeof sec === "number" && Number.isFinite(sec) ? new Date(sec * 1000).toISOString() : undefined;
const isoOrUndef = (v: unknown): string | undefined =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined;

async function getJson(deps: UsageDeps, url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await deps.fetch(url, {
    headers: { ...headers, "User-Agent": "dispatch-t3" },
    signal: AbortSignal.timeout(deps.timeoutMs),
  });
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
  if (!raw)
    throw new Error(
      "Claude Code credentials not found (keychain 'Claude Code-credentials' or ~/.claude/.credentials.json); log in to Claude Code",
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Claude Code credentials are not valid JSON");
  }
  const oauth = asRecord(asRecord(parsed)?.claudeAiOauth);
  const accessToken = nonEmptyString(oauth?.accessToken);
  if (!accessToken)
    throw new Error("Claude Code credentials have no OAuth access token (API-key login has no subscription limits)");
  const expiresAt = finiteNumber(oauth?.expiresAt);
  if (expiresAt !== undefined && expiresAt <= deps.now().getTime())
    throw new Error("Claude Code access token expired; open Claude Code once to refresh it");
  return accessToken;
}

/** Pool-wide windows only: model-specific weekly caps (seven_day_opus, …) would wrongly penalise other models. */
export function parseClaudeUsage(body: unknown): UsageWindow[] {
  const root = asRecord(body);
  const out: UsageWindow[] = [];
  for (const [key, name] of [
    ["five_hour", "5h"],
    ["seven_day", "weekly"],
  ] as const) {
    const w = asRecord(root?.[key]);
    const used = pct(w?.utilization);
    if (used === undefined) continue;
    out.push({ name, used, resets_at: isoOrUndef(w?.resets_at) });
  }
  return out;
}

export async function fetchClaudeUsage(deps: UsageDeps): Promise<UsageSnapshot> {
  const token = await readClaudeToken(deps);
  const body = await getJson(deps, CLAUDE_USAGE_URL, {
    Authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
  });
  const windows = parseClaudeUsage(body);
  if (!windows.length) throw new Error("Claude usage response has no five_hour/seven_day windows");
  return { windows, observed_at: deps.now().toISOString(), source: "claude-api" };
}

// ---------- Codex CLI ----------

const codexHome = (deps: UsageDeps) => deps.env.CODEX_HOME ?? join(deps.home, ".codex");
const windowName = (seconds: number | undefined, fallback: string) =>
  seconds === undefined
    ? fallback
    : seconds <= 6 * 3600
      ? `${Math.round(seconds / 3600)}h`
      : seconds >= 6 * 86400
        ? "weekly"
        : `${Math.round(seconds / 3600)}h`;

export function parseCodexUsage(body: unknown): UsageWindow[] {
  const rl = asRecord(asRecord(body)?.rate_limit);
  const out: UsageWindow[] = [];
  for (const [key, fallback] of [
    ["primary_window", "5h"],
    ["secondary_window", "weekly"],
  ] as const) {
    const w = asRecord(rl?.[key]);
    const used = pct(w?.used_percent);
    if (used === undefined) continue;
    out.push({
      name: windowName(finiteNumber(w?.limit_window_seconds), fallback),
      used,
      resets_at: epochIso(w?.reset_at),
    });
  }
  // The server may say "blocked" before used_percent reaches 100.
  if (rl?.limit_reached === true || rl?.allowed === false) for (const w of out) if (w.used >= 0.99) w.used = 1;
  return out;
}

export async function fetchCodexApi(deps: UsageDeps): Promise<UsageSnapshot> {
  const file = join(codexHome(deps), "auth.json");
  if (!existsSync(file)) throw new Error("~/.codex/auth.json not found; log in to Codex CLI");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("~/.codex/auth.json is not valid JSON");
  }
  const tokens = asRecord(asRecord(parsed)?.tokens);
  const accessToken = nonEmptyString(tokens?.access_token);
  const accountId = nonEmptyString(tokens?.account_id);
  if (!accessToken || !accountId)
    throw new Error("~/.codex/auth.json has no ChatGPT login (tokens.access_token/account_id)");
  const body = await getJson(deps, CODEX_USAGE_URL, {
    Authorization: `Bearer ${accessToken}`,
    "ChatGPT-Account-Id": accountId,
  });
  const windows = parseCodexUsage(body);
  if (!windows.length) throw new Error("Codex usage response has no rate_limit windows");
  return { windows, observed_at: deps.now().toISOString(), source: "codex-api" };
}

/** Parses one `rate_limits` payload of a Codex `token_count` event. */
export function parseCodexRateLimits(rl: unknown, eventTime: string): UsageWindow[] {
  const root = asRecord(rl);
  const out: UsageWindow[] = [];
  for (const [key, fallback] of [
    ["primary", "5h"],
    ["secondary", "weekly"],
  ] as const) {
    const w = asRecord(root?.[key]);
    const used = pct(w?.used_percent);
    if (used === undefined) continue;
    const resetsIn = finiteNumber(w?.resets_in_seconds);
    const resets =
      epochIso(w?.resets_at) ??
      (resetsIn !== undefined ? new Date(Date.parse(eventTime) + resetsIn * 1000).toISOString() : undefined);
    const windowMins = finiteNumber(w?.window_minutes);
    out.push({
      name: windowName(windowMins !== undefined ? windowMins * 60 : undefined, fallback),
      used,
      resets_at: resets,
    });
  }
  return out;
}

/** Latest rate-limit snapshot recorded in Codex session logs (~/.codex/sessions/YYYY/MM/DD/*.jsonl). */
export function readCodexSessions(deps: UsageDeps, maxFiles = 10): UsageSnapshot {
  const root = join(codexHome(deps), "sessions");
  if (!existsSync(root)) throw new Error("~/.codex/sessions not found");
  const files: Array<{ path: string; mtime: number }> = [];
  const desc = (dir: string) =>
    readdirSync(dir)
      .filter((n) => /^\d+$/.test(n))
      .sort()
      .reverse();
  // Walk newest days first and stop once enough files are collected.
  outer: for (const y of desc(root))
    for (const m of desc(join(root, y)))
      for (const d of desc(join(root, y, m))) {
        const dir = join(root, y, m, d);
        for (const n of readdirSync(dir))
          if (n.endsWith(".jsonl")) files.push({ path: join(dir, n), mtime: statSync(join(dir, n)).mtimeMs });
        if (files.length >= maxFiles) break outer;
      }
  files.sort((a, b) => b.mtime - a.mtime);
  let best: UsageSnapshot | undefined;
  for (const f of files.slice(0, maxFiles)) {
    const lines = readFileSync(f.path, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      try {
        const ev = asRecord(JSON.parse(lines[i]) as unknown);
        const ts = isoOrUndef(ev?.timestamp);
        const rl = asRecord(ev?.payload)?.rate_limits;
        if (!ts || !rl) continue;
        const windows = parseCodexRateLimits(rl, ts);
        if (windows.length && (!best || ts > best.observed_at))
          best = { windows, observed_at: ts, source: "codex-sessions" };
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

// ---------- T3 Code snapshot ----------

export { matchesWindowPatterns };

/** The source is switched off on purpose (instance disabled in T3 Code): not worth a warning on every call. */
export class SourceUnavailable extends Error {}

const durationName = (mins: number | undefined) =>
  mins === undefined
    ? undefined
    : mins >= 6 * 1440 && mins <= 8 * 1440
      ? "weekly"
      : mins < 1440
        ? `${Math.round(mins / 60)}h`
        : `${Math.round(mins / 1440)}d`;

/**
 * Pool-wide windows of a snapshot's `usageLimits`. Without patterns, windows limited to some models
 * (`modelIds` / `providerIds`, e.g. a Fable-only weekly cap) are skipped: they would wrongly penalise other models.
 * With patterns, only the matching window ids are taken (Antigravity meters Gemini, Argon, Carbon and partner models apart).
 */
export function parseT3UsageLimits(
  limits: unknown,
  patterns?: string[],
): { windows: UsageWindow[]; checkedAt?: string; unavailable?: string } {
  const root = asRecord(limits);
  const checkedAt = isoOrUndef(root?.checkedAt);
  if (root?.unavailable) {
    const unavail = asRecord(root.unavailable);
    return {
      windows: [],
      checkedAt,
      unavailable:
        [nonEmptyString(unavail?.reason), nonEmptyString(unavail?.message)].filter(Boolean).join(": ") || "unavailable",
    };
  }
  const out: UsageWindow[] = [];
  const rawWindows = Array.isArray(root?.windows) ? root.windows : [];
  for (const item of rawWindows) {
    const w = asRecord(item);
    const id = nonEmptyString(w?.id);
    const used = pct(w?.usedPercent);
    if (!id || used === undefined) continue;
    const hasModelScope = Array.isArray(w?.modelIds) && w.modelIds.length > 0;
    const hasProviderScope = Array.isArray(w?.providerIds) && w.providerIds.length > 0;
    if (patterns?.length ? !matchesWindowPatterns(id, patterns) : hasModelScope || hasProviderScope) continue;
    const base = durationName(finiteNumber(w?.windowDurationMins)) ?? (w?.kind === "weekly" ? "weekly" : id);
    // Two windows may share a duration name (Antigravity buckets); keep names unique so the state stays readable.
    const name = out.some((x) => x.name === base) ? `${base} (${id})` : base;
    out.push({ name, used, resets_at: isoOrUndef(w?.resetsAt) });
  }
  return { windows: out, checkedAt };
}

/** Usage windows of one instance from T3 Code's snapshot; observed_at = when T3 Code read them (usageLimits.checkedAt). */
export function readT3SnapshotUsage(cfg: RouterConfig, pool: PoolConfig, deps: UsageDeps): UsageSnapshot {
  const instance = pool.usage_instance ?? poolInstances(cfg, pool.key)[0];
  if (!instance) throw new Error(`pool ${pool.key} has no T3 Code instance; set usage_instance`);
  const path = join(t3HomePath(cfg, deps), "caches", `${instance}.json`);
  if (!existsSync(path))
    throw new Error(`T3 Code snapshot ${path} not found; is the instance '${instance}' enabled in T3 Code?`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`T3 Code snapshot ${path} is not valid JSON`);
  }
  const body = asRecord(parsed);
  if (body?.enabled === false || body?.status === "disabled")
    throw new SourceUnavailable(`T3 Code instance '${instance}' is disabled`);
  if (!body?.usageLimits) throw new Error(`T3 Code snapshot '${instance}' has no usage limits yet`);
  const { windows, checkedAt, unavailable } = parseT3UsageLimits(body.usageLimits, pool.usage_windows);
  if (unavailable) throw new Error(`T3 Code has no usage limits for '${instance}' (${unavailable})`);
  if (!checkedAt) throw new Error(`T3 Code snapshot '${instance}' usageLimits.checkedAt is missing`);
  if (!windows.length)
    throw new Error(
      `T3 Code snapshot '${instance}' has no pool-wide usage windows${pool.usage_windows ? ` matching ${pool.usage_windows.join(", ")}` : ""}`,
    );
  return { windows, observed_at: checkedAt, source: "t3-snapshot" };
}

// ---------- Antigravity hub (agy --hub) ----------

export const AGY_STATUS_PATH = "/exa.language_server_pb.LanguageServerService/GetUserStatus";

/** Daemon directory of Antigravity 2.0: one hub_<port>.json per running `agy --hub` (csrfToken, httpPort, pid). */
export const antigravityDaemonDir = (cfg: Pick<RouterConfig, "quota_sync">, deps: Pick<UsageDeps, "home">) =>
  cfg.quota_sync.antigravity_daemon_dir ?? join(deps.home, ".gemini", "antigravity", "daemon");

interface HubFile {
  file: string;
  mtime: number;
  csrf: string;
  port: number;
}

/** Hub connection files, newest first; unreadable or incomplete files are skipped. */
export function readHubFiles(dir: string): HubFile[] {
  if (!existsSync(dir)) return [];
  const out: HubFile[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^hub_\d+\.json$/.test(name)) continue;
    const file = join(dir, name);
    try {
      const body = asRecord(JSON.parse(readFileSync(file, "utf8")) as unknown);
      const port = Number(body?.httpPort);
      const csrf = nonEmptyString(body?.csrfToken);
      if (csrf && Number.isInteger(port) && port > 0 && port < 65536)
        out.push({ file, mtime: statSync(file).mtimeMs, csrf, port });
    } catch {
      // a half-written or foreign file: try the others
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

export interface HubQuota {
  label: string;
  /** Remaining share 0..1 after normalisation. */
  remaining: number;
  resets_at?: string;
}

/**
 * Per-model quotas from GetUserStatus (`userStatus.cascadeModelConfigData.clientModelConfigs[].quotaInfo`).
 * Only labels and quotas are read; account fields (email, name, picture) are never touched.
 * - `quotaInfo: {}` → the model is not metered: skipped;
 * - `resetTime` without `remainingFraction` → exhausted (protobuf drops 0.0 from JSON);
 * - `resetTime` in the past → the window has reset: full.
 */
export function parseHubQuotas(body: unknown, now: Date): HubQuota[] {
  const userStatus = asRecord(asRecord(body)?.userStatus);
  const cascade = asRecord(userStatus?.cascadeModelConfigData);
  const configs = cascade?.clientModelConfigs;
  if (!Array.isArray(configs)) throw new Error("Antigravity hub answer has no clientModelConfigs (format changed?)");
  const out: HubQuota[] = [];
  for (const item of configs) {
    const c = asRecord(item);
    const label = nonEmptyString(c?.label);
    const q = asRecord(c?.quotaInfo);
    if (!label || !q) continue;
    const resetsAt = isoOrUndef(q.resetTime);
    const fraction = finiteNumber(q.remainingFraction);
    if (fraction === undefined && !resetsAt) continue;
    let remaining = Math.min(1, Math.max(0, fraction ?? 0));
    if (resetsAt && Date.parse(resetsAt) <= now.getTime()) remaining = 1;
    out.push({
      label,
      remaining,
      ...(resetsAt && Date.parse(resetsAt) > now.getTime() ? { resets_at: resetsAt } : {}),
    });
  }
  return out;
}

/** The pool's windows: one per distinct (remaining, reset) among its models, named after the first model of each. */
export function hubWindows(quotas: HubQuota[], patterns: string[]): UsageWindow[] {
  const groups = new Map<string, { label: string; used: number; resets_at?: string; models: number }>();
  for (const q of quotas) {
    if (!matchesWindowPatterns(q.label, patterns)) continue;
    const key = `${q.remaining.toFixed(4)}|${q.resets_at ?? ""}`;
    const g = groups.get(key);
    if (g) g.models++;
    else groups.set(key, { label: q.label, used: 1 - q.remaining, resets_at: q.resets_at, models: 1 });
  }
  return [...groups.values()].map((g) => ({
    name: `antigravity: ${g.label}${g.models > 1 ? ` +${g.models - 1}` : ""}`,
    used: g.used,
    resets_at: g.resets_at,
  }));
}

async function postHubStatus(deps: UsageDeps, hub: HubFile): Promise<unknown> {
  // Plain HTTP on the loopback port: no TLS bypass for the hub's self-signed certificate is needed.
  const res = await deps.fetch(`http://127.0.0.1:${hub.port}${AGY_STATUS_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "X-Codeium-Csrf-Token": hub.csrf },
    body: JSON.stringify({ metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" } }),
    redirect: "error",
    signal: AbortSignal.timeout(deps.timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from the Antigravity hub on port ${hub.port}`);
  return res.json();
}

/** Usage of one pool from the newest running Antigravity hub; stale daemon files of closed hubs are skipped. */
export async function readAntigravityHubUsage(
  cfg: RouterConfig,
  pool: PoolConfig,
  deps: UsageDeps,
): Promise<UsageSnapshot> {
  if (!pool.usage_models?.length) throw new Error(`pool ${pool.key} has no usage_models for antigravity_hub`);
  const dir = antigravityDaemonDir(cfg, deps);
  const hubs = readHubFiles(dir);
  // Antigravity simply not running is a normal state, not a broken source: no warning on every call.
  if (!hubs.length) throw new SourceUnavailable(`no Antigravity hub found in ${dir}; start Antigravity 2.0 or agy`);
  const errors: string[] = [];
  let refused = 0;
  for (const hub of hubs) {
    let body: unknown;
    try {
      body = await postHubStatus(deps, hub);
    } catch (e) {
      const cause = errorCauseCode(e);
      if (cause === "ECONNREFUSED") refused++;
      const msg = errorMessage(e);
      errors.push(/^HTTP /.test(msg) ? msg : `port ${hub.port}: ${cause}`);
      continue;
    }
    const now = deps.now();
    const windows = hubWindows(parseHubQuotas(body, now), pool.usage_models);
    if (!windows.length)
      throw new Error(`Antigravity hub reports no quota for models matching ${pool.usage_models.join(", ")}`);
    return { windows, observed_at: now.toISOString(), source: "antigravity-hub" };
  }
  const message = `no running Antigravity hub answered (${errors.join("; ")})`;
  // Only daemon files of closed hubs left: Antigravity is not running.
  throw refused === hubs.length ? new SourceUnavailable(message) : new Error(message);
}

// ---------- Pool sync ----------

export async function fetchUsage(
  source: UsageSource,
  deps: UsageDeps,
  ctx?: { cfg: RouterConfig; pool: PoolConfig },
): Promise<UsageSnapshot> {
  if (source === "claude_code") return fetchClaudeUsage(deps);
  if (source === "codex") return fetchCodexUsage(deps);
  if (source === "t3_snapshot" && ctx) return readT3SnapshotUsage(ctx.cfg, ctx.pool, deps);
  if (source === "antigravity_hub" && ctx) return readAntigravityHubUsage(ctx.cfg, ctx.pool, deps);
  throw new Error(`unknown usage_source '${source}'`);
}

/**
 * Reads a pool's sources in order. A reading observed within `freshMs` wins at once (direct API calls are "now");
 * otherwise the freshest successful reading is used (Codex session logs vs. a T3 Code snapshot).
 */
export async function fetchPoolUsage(
  cfg: RouterConfig,
  pool: PoolConfig,
  deps: UsageDeps,
  freshMs: number,
): Promise<UsageSnapshot> {
  const errors: string[] = [];
  let unavailable = 0;
  let best: UsageSnapshot | undefined;
  for (const source of pool.usage_sources.filter((s) => s !== "none")) {
    try {
      const snap = await fetchUsage(source, deps, { cfg, pool });
      if (deps.now().getTime() - Date.parse(snap.observed_at) <= freshMs) {
        const divergence = API_SOURCES.has(source) ? snapshotDivergence(cfg, pool, deps, snap) : undefined;
        return divergence ? { ...snap, divergence } : snap;
      }
      if (!best || snap.observed_at > best.observed_at) best = snap;
    } catch (e) {
      errors.push(`${source}: ${(e as Error).message}`);
      if (e instanceof SourceUnavailable) unavailable++;
    }
  }
  if (best) return best;
  const message =
    errors.length > 1 ? errors.join("; ") : (errors[0]?.replace(/^[a-z_0-9]+: /, "") ?? "no usage source");
  throw unavailable && unavailable === errors.length ? new SourceUnavailable(message) : new Error(message);
}

const API_SOURCES = new Set<UsageSource>(["claude_code", "codex"]);

/**
 * Compares windows of the same name in a direct API reading and the pool's T3 Code snapshot. Returns a warning when
 * any differs by more than `quota_sync.quota_source_divergence_pp` percentage points; nothing when there is no snapshot.
 */
export function windowDivergence(api: UsageWindow[], snapshot: UsageWindow[], thresholdPp: number): string[] {
  const out: string[] = [];
  for (const a of api) {
    const b = snapshot.find((w) => w.name === a.name);
    if (!b) continue;
    const diff = Math.abs(a.used - b.used) * 100;
    if (diff > thresholdPp)
      out.push(`${a.name}: API ${Math.round(a.used * 100)}% used vs T3 Code snapshot ${Math.round(b.used * 100)}%`);
  }
  return out;
}

function snapshotDivergence(
  cfg: RouterConfig,
  pool: PoolConfig,
  deps: UsageDeps,
  api: UsageSnapshot,
): string | undefined {
  if (!pool.usage_sources.includes("t3_snapshot")) return undefined;
  let snap: UsageSnapshot;
  try {
    snap = readT3SnapshotUsage(cfg, pool, deps);
  } catch {
    return undefined;
  }
  const diffs = windowDivergence(api.windows, snap.windows, cfg.quota_sync.quota_source_divergence_pp);
  return diffs.length
    ? `Quota sources for ${pool.key} disagree by more than ${cfg.quota_sync.quota_source_divergence_pp} pp (${diffs.join("; ")}); using ${api.source}.`
    : undefined;
}

/** Reset time of a window in ms; a window without one never resets, so it sorts last. */
const resetMs = (w: UsageWindow) => (w.resets_at ? Date.parse(w.resets_at) : Number.POSITIVE_INFINITY);

/**
 * Remaining share of a pool = 1 − usage of its tightest window that has not reset yet. remaining and resets_at
 * always come from that one window (never 5h usage with a weekly reset). On equal usage the window that resets
 * later binds (it keeps the pool limited longer), then the name, so the result does not depend on window order.
 */
export function remainingFromWindows(
  windows: UsageWindow[],
  now: Date,
): { remaining: number; resets_at?: string } | undefined {
  const active = windows.filter((w) => !w.resets_at || new Date(w.resets_at) > now);
  if (!active.length) return undefined;
  const binding = active.reduce((a, b) => {
    if (b.used !== a.used) return b.used > a.used ? b : a;
    if (resetMs(b) !== resetMs(a)) return resetMs(b) > resetMs(a) ? b : a;
    return b.name < a.name ? b : a;
  });
  return { remaining: 1 - binding.used, resets_at: binding.resets_at };
}

export interface SyncResult {
  pool: string;
  source: UsageSource;
  /** unavailable = every source is switched off (e.g. the instance is disabled in T3 Code); not a warning. */
  status: "updated" | "fresh" | "skipped_recent_failure" | "stale_ignored" | "unavailable" | "error";
  error?: string;
  /** API and T3 Code snapshot readings disagree beyond quota_sync.quota_source_divergence_pp. */
  warning?: string;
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
export async function syncPools(
  cfg: RouterConfig,
  store: Store,
  opts: { force?: boolean; deps?: UsageDeps; pools?: string[] } = {},
): Promise<SyncResult[]> {
  const deps = opts.deps ?? defaultDeps(cfg.quota_sync.timeout_ms);
  if (!cfg.quota_sync.enabled && !opts.force) return [];
  const now = deps.now();
  const maxAgeMs = cfg.quota_sync.max_age_minutes * 60_000;
  const state = store.readState();
  const jobs = Object.values(cfg.pools)
    .filter((p) => p.usage_sources.some((s) => s !== "none") && (!opts.pools || opts.pools.includes(p.key)))
    .map(async (p): Promise<SyncResult> => {
      const source = p.usage_source as UsageSource;
      const s = state.pools[p.key] ?? {};
      const lastAttempt = s.sync_attempt_at ? now.getTime() - Date.parse(s.sync_attempt_at) : Infinity;
      if (!opts.force && lastAttempt < maxAgeMs)
        return { pool: p.key, source, status: s.sync_error ? "skipped_recent_failure" : "fresh", error: s.sync_error };
      try {
        const snap = await fetchPoolUsage(cfg, p, deps, maxAgeMs);
        // A reading older than what we already have (e.g. a manual update_quota) must not overwrite it, and the same
        // reading again (a T3 Code snapshot not re-checked since) must not reset the spend counted after it.
        const warning = snap.divergence ? { warning: snap.divergence } : {};
        if (
          s.reported_at &&
          (snap.observed_at < s.reported_at || (snap.observed_at === s.reported_at && snap.source === s.source))
        ) {
          return {
            pool: p.key,
            source,
            status: "stale_ignored",
            ...warning,
            state: store.updatePool(p.key, { sync_attempt_at: now.toISOString(), sync_error: undefined }),
          };
        }
        return {
          pool: p.key,
          source,
          status: "updated",
          ...warning,
          state: store.updatePool(p.key, snapshotPatch(snap, now)),
        };
      } catch (e) {
        const error = (e as Error).message;
        store.updatePool(p.key, { sync_attempt_at: now.toISOString(), sync_error: error });
        return { pool: p.key, source, status: e instanceof SourceUnavailable ? "unavailable" : "error", error };
      }
    });
  return Promise.all(jobs);
}
