// D5: background catalog refresh, modelled on quota_sync. recommend_executor and router_status start a refresh
// when the catalog is older than catalog_refresh.interval_hours; it runs in the background (the calling tool never
// waits for the network) and its result applies from the next call, since the config is re-read on every call.
// A run where some source failed still counts (its other sources were refreshed; the errors are shown), so a source
// that is permanently absent on this machine (no Codex cache) does not cause extra runs. A run where every source
// failed, or that threw, is retried after retry_after_error_hours instead of interval_hours.
// The attempt is recorded before the run starts, so several MCP processes sharing a state dir do not all refresh at once.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { locked } from "./state.ts";
import { benchmarksDue, enrichBenchmarks } from "./benchcache.ts";
import { defaultRefreshDeps, type Prices, refreshCatalog, type RefreshDeps, type RefreshReport } from "./refresh.ts";
import type { RouterConfig } from "./types.ts";

export interface RefreshState {
  prices?: Prices;
  daily_at?: string;
  source_warnings?: string[];
  disagreements?: RefreshReport["disagreements"];
  /** When the first run started (reference for the stale warning before any run succeeded). */
  since?: string;
  /** When the last run started. */
  attempt_at?: string;
  /** When the last run finished (with or without source errors). */
  finished_at?: string;
  /** When the last run that refreshed at least one source finished. */
  ok_at?: string;
  /** ok | partial (some sources failed) | error (every source failed, or the run threw) */
  status?: "ok" | "partial" | "error";
  /** Source errors or the run error of the last run. */
  errors?: string[];
  /** manual (refresh_catalog, npm run refresh-catalog) | auto */
  trigger?: "manual" | "auto";
}

/** A run that started this long ago without finishing is considered dead (the process exited). */
const RUN_TIMEOUT_MS = 10 * 60_000;

export const refreshStatePath = (catalogPath: string) => catalogPath.replace(/\.json$/, "") + ".refresh.json";

export function readRefreshState(catalogPath: string): RefreshState {
  const path = refreshStatePath(catalogPath);
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeRefreshState(catalogPath: string, state: RefreshState): void {
  const path = refreshStatePath(catalogPath);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

const ms = (iso: string | undefined) => (iso ? Date.parse(iso) : NaN);

export type DueStatus = "disabled" | "running" | "backoff" | "fresh" | "due";

/** Whether a background refresh should start now, and when the next one is due. */
export function refreshDue(
  cfg: Pick<RouterConfig, "catalog_refresh">,
  state: RefreshState,
  now: Date,
): { status: DueStatus; next_at?: string } {
  const r = cfg.catalog_refresh;
  if (!r.enabled) return { status: "disabled" };
  const t = now.getTime();
  const attempt = ms(state.attempt_at);
  const finished = ms(state.finished_at);
  if (!Number.isNaN(attempt) && (Number.isNaN(finished) || finished < attempt) && t - attempt < RUN_TIMEOUT_MS)
    return { status: "running", next_at: new Date(attempt + RUN_TIMEOUT_MS).toISOString() };
  if (state.status === "error" && !Number.isNaN(attempt)) {
    const next = attempt + r.retry_after_error_hours * 3_600_000;
    if (t < next) return { status: "backoff", next_at: new Date(next).toISOString() };
    return { status: "due" };
  }
  const last = ms(state.daily_at ?? state.ok_at);
  if (Number.isNaN(last)) return { status: "due" };
  const next = last + r.interval_hours * 3_600_000;
  return t < next ? { status: "fresh", next_at: new Date(next).toISOString() } : { status: "due" };
}

/**
 * Runs refreshCatalog and records the outcome in the state file next to the catalog.
 * Used by the refresh_catalog tool, `npm run refresh-catalog` and the background refresh.
 */
export async function runRefresh(
  cfg: RouterConfig,
  catalogPath: string,
  trigger: "manual" | "auto",
  deps: RefreshDeps = defaultRefreshDeps(),
  benchmarks = false,
): Promise<RefreshReport> {
  const now = deps.now();
  const started = now.toISOString();
  const claim = locked(catalogPath, () => {
    const prev = readRefreshState(catalogPath);
    const due = refreshDue({ ...cfg, catalog_refresh: { ...cfg.catalog_refresh, enabled: true } }, prev, now);
    if (due.status === "running") return;
    const incremental = trigger === "auto" && due.status === "fresh";
    if (incremental && !needsEnrichment(cfg, catalogPath, prev, now)) return;
    if (!prev.since) prev.since = started;
    writeRefreshState(catalogPath, { ...prev, attempt_at: started, finished_at: undefined, trigger });
    return { prev, incremental };
  });
  if (!claim) throw new Error("refresh already claimed");
  const { prev, incremental } = claim;
  try {
    if (trigger === "auto") await nextTurn();
    const report = await refreshCatalog(
      cfg,
      catalogPath,
      deps,
      (prev.prices ??= {}),
      trigger === "manual" ? "manual" : incremental ? "incremental" : "daily",
    );
    if (trigger === "auto" || benchmarks) await enrichBenchmarks(cfg, catalogPath, deps, report, benchmarks);
    const errors = report.sources.filter((s) => s.status === "error").map((s) => `${s.source}: ${s.error}`);
    const anyOk = report.sources.some((s) => s.status === "ok");
    const finished = deps.now().toISOString();
    writeRefreshState(catalogPath, {
      ...prev,
      attempt_at: started,
      finished_at: finished,
      daily_at: incremental ? (prev.daily_at ?? prev.ok_at) : finished,
      status: !anyOk ? "error" : errors.length ? "partial" : "ok",
      errors,
      source_warnings: report.warnings,
      disagreements: report.disagreements,
      trigger,
      ...(anyOk ? { ok_at: finished } : {}),
    });
    return report;
  } catch (e) {
    writeRefreshState(catalogPath, {
      ...prev,
      attempt_at: started,
      finished_at: deps.now().toISOString(),
      status: "error",
      errors: ["refresh interrupted"],
      trigger,
    });
    throw e;
  }
}

/** In-process guard: one background run at a time per catalog. */
const inFlight = new Map<string, { cfg: RouterConfig; done: Promise<void>; queued?: RouterConfig }>();

export interface AutoRefreshResult {
  status: DueStatus | "started";
  next_at?: string;
  /** Settles when a started run finishes (tests); never rejects. */
  done?: Promise<void>;
}

/**
 * Starts a background refresh if one is due. Never throws and never waits for the network:
 * the run's result shows up on the next call (the config is re-read every call).
 */
export function maybeRefreshCatalog(
  cfg: RouterConfig,
  catalogPath: string,
  deps: RefreshDeps = defaultRefreshDeps(),
): AutoRefreshResult {
  try {
    const running = inFlight.get(catalogPath);
    if (running) {
      if (cfg.catalog.inventory?.fingerprint !== running.cfg.catalog.inventory?.fingerprint) running.queued = cfg;
      return { status: "running", done: running.done };
    }
    const state = readRefreshState(catalogPath);
    const due = refreshDue(cfg, state, deps.now());
    if (due.status !== "due" && !(due.status === "fresh" && needsEnrichment(cfg, catalogPath, state, deps.now())))
      return due;
    const done = runRefresh(cfg, catalogPath, "auto", deps)
      .then(() => undefined)
      .catch(() => console.error("dispatch-t3: background catalog refresh interrupted"))
      .finally(async () => {
        const queued = inFlight.get(catalogPath)?.queued;
        inFlight.delete(catalogPath);
        if (queued) await maybeRefreshCatalog(queued, catalogPath, deps).done;
      });
    inFlight.set(catalogPath, { cfg, done });
    return { status: "started", done };
  } catch (e) {
    console.error("dispatch-t3: background catalog refresh not started");
    return { status: "backoff" };
  }
}

/** Refresh status for router_status, plus a warning when the catalog keeps failing to refresh. */
export function refreshStatus(cfg: RouterConfig, catalogPath: string, now: Date) {
  const state = readRefreshState(catalogPath);
  const due = refreshDue(cfg, state, now);
  const warnings: string[] = [];
  const since = ms(state.ok_at ?? state.since);
  const staleAfter = cfg.catalog_refresh.stale_after_days * 86_400_000;
  if (cfg.catalog_refresh.enabled && !Number.isNaN(since) && now.getTime() - since > staleAfter)
    warnings.push(
      `Catalog has not been refreshed for more than ${cfg.catalog_refresh.stale_after_days} days` +
        (state.errors?.length ? `; last errors: ${state.errors.join("; ")}` : "") +
        ". Run refresh_catalog to see the details.",
    );
  return { enabled: cfg.catalog_refresh.enabled, ...state, next: due, warnings };
}

function needsEnrichment(cfg: RouterConfig, path: string, state: RefreshState, now: Date) {
  return (
    cfg.catalog_sync.price_sources.some((src) => {
      const entry = state.prices?.[src];
      if (!entry) return true;
      if (entry.retry_at) return now.getTime() >= entry.retry_at;
      return cfg.catalog.discovery.some((d) => !entry.models?.includes(d.model));
    }) || benchmarksDue(cfg, path, now)
  );
}
