import { createHash } from "node:crypto";
import { stamp, locked } from "./state.ts";
import { publicGet, sourceError, SourceError } from "./publicdata.ts";
import { runnableSchema } from "./catalog.ts";
import type { AvailableModel } from "./types.ts";
// Catalog refresh: reads objective model data from external sources and writes it into the catalog overlay.
//   D2 — API prices: LiteLLM (model_prices_and_context_window.json) and OpenRouter (/api/v1/models), no key needed.
//   D3 — Codex models and effort levels: Codex CLI's local models cache (~/.codex/models_cache.json), fallback after D8.
//   D8 — models, labels and effort levels of every T3 Code provider instance: ~/.t3/caches/<instanceId>.json.
//   D4 — model lists (snapshots, Codex cache, OpenRouter) with the date each model was first seen; prices of models
//        the snapshots list but the config does not, so a YAML draft can carry them.
// A failing source never fails the whole refresh: its error is reported and its old catalog entries stay.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  groupHash,
  identifier,
  modelId,
  readCatalog,
  setCatalogField,
  writeCatalog,
  type Catalog,
  type CatalogEntry,
  type CatalogField,
  type CatalogListing,
} from "./catalog.ts";
import { matchesWindowPatterns, analyseSnapshot, snapshotFile, type T3Snapshot } from "./t3snapshot.ts";
import type { ModelConfig, PriceSource, RouterConfig } from "./types.ts";

export const OPENROUTER_URL = "https://openrouter.ai/api/v1/models";
export const LITELLM_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** USD per 1M tokens. */
export interface Price {
  input: number;
  output: number;
}

export interface RefreshDeps {
  fetch: typeof fetch;
  home: string;
  env: Record<string, string | undefined>;
  now(): Date;
}

export const defaultRefreshDeps = (): RefreshDeps => ({
  fetch: globalThis.fetch,
  home: homedir(),
  env: process.env,
  now: () => new Date(),
});

export interface PriceState {
  retry_at?: number;
  error?: string;
  ok_at?: string;
  etag?: string;
  models?: string[];
}
export type Prices = Partial<Record<PriceSource, PriceState>>;
export interface RefreshReport {
  catalog: string;
  updated_at: string;
  /** Entries whose value changed (or appeared). */
  changed: Array<{ id: string; field: string; from?: unknown; to: unknown; source: string }>;
  /** Per source: ok with the number of entries read, or the error. */
  sources: Array<{ source: string; status: "ok" | "error"; entries?: number; error?: string }>;
  /** Configured models a price source does not list. */
  missing: Array<{ model: string; source: PriceSource }>;
  /** Price sources disagree by more than catalog_sync.max_price_change; the higher-priority one was stored. */
  disagreements: Array<{
    model: string;
    field: "price.input" | "price.output";
    values: Partial<Record<PriceSource, number>>;
  }>;
  /** Snapshots not applied (disabled, stale) and effort values that could not be mapped. */
  warnings: string[];
}

/** Rounds $/1M to 6 decimals so per-token floats (8.25e-7 × 1e6) do not leave noise. */
const perMillion = (perToken: unknown): number | undefined => {
  const n = typeof perToken === "string" && perToken.trim() ? Number(perToken) : perToken;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n * 1e12) / 1e6 : undefined;
};

/**
 * Model ids in the price sources. Defaults by vendor prefix, overridable per model via `source_ids`:
 *   claude-opus-5-5 → OpenRouter anthropic/claude-opus-5.5, LiteLLM claude-opus-5-5
 *   gpt-6.2-sol     → OpenRouter openai/gpt-6.2-sol,        LiteLLM gpt-6.2-sol
 *   gemini-4-argon  → OpenRouter google/gemini-4-argon,     LiteLLM gemini/gemini-4-argon
 */
export function sourceIds(m: Pick<ModelConfig, "model" | "source_ids">): Record<PriceSource, string | null> {
  const id = m.model;
  let def: Record<PriceSource, string | null> = { openrouter: null, litellm: null };
  if (/^claude-/.test(id)) def = { openrouter: `anthropic/${id.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`, litellm: id };
  else if (/^gpt-/.test(id)) def = { openrouter: `openai/${id}`, litellm: id };
  else if (/^gemini-/.test(id)) def = { openrouter: `google/${id}`, litellm: `gemini/${id}` };
  return {
    openrouter: m.source_ids?.openrouter !== undefined ? m.source_ids.openrouter : def.openrouter,
    litellm: m.source_ids?.litellm !== undefined ? m.source_ids.litellm : def.litellm,
  };
}

/** OpenRouter /api/v1/models → id → price. Batch (`:batch`) and `-pro` variants are skipped: they are priced differently. */
export function parseOpenRouter(body: any): Map<string, Price> {
  const out = new Map<string, Price>();
  for (const m of Array.isArray(body?.data) ? body.data : []) {
    const id = String(m?.id ?? "");
    if (!id || id.includes(":") || /-pro$/.test(id)) continue;
    const input = perMillion(m?.pricing?.prompt);
    const output = perMillion(m?.pricing?.completion);
    if (input !== undefined && output !== undefined) out.set(id, { input, output });
  }
  return out;
}

/** LiteLLM price map → key → price (chat models only). */
export function parseLiteLLM(body: any): Map<string, Price> {
  const out = new Map<string, Price>();
  for (const [key, v] of Object.entries<any>(body ?? {})) {
    if (key === "sample_spec" || !v || typeof v !== "object" || (v.mode && v.mode !== "chat")) continue;
    const input = perMillion(v.input_cost_per_token);
    const output = perMillion(v.output_cost_per_token);
    if (input !== undefined && output !== undefined) out.set(key, { input, output });
  }
  return out;
}

export interface CodexModel {
  slug: string;
  label?: string;
  efforts: string[];
  hidden: boolean;
}

/** Codex CLI models cache → listed models with their reasoning levels; `date` is when Codex fetched the list. */
export function parseCodexModelsCache(body: any): { date?: string; models: CodexModel[] } {
  const models: CodexModel[] = [];
  for (const m of Array.isArray(body?.models) ? body.models : []) {
    if (!modelId.safeParse(m?.slug).success) continue;
    const efforts = (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
      .map((l: any) => (typeof l === "string" ? l : l?.effort))
      .filter((e: unknown): e is string => identifier.safeParse(e).success);
    models.push({ slug: m.slug, label: m.display_name, efforts, hidden: m.visibility === "hide" });
  }
  const date = typeof body?.fetched_at === "string" ? body.fetched_at : undefined;
  return { date, models };
}

/** T3 Code base dir: catalog_sync.t3_home, else $T3CODE_HOME, else ~/.t3. */
export const t3HomePath = (cfg: RouterConfig, deps: Pick<RefreshDeps, "home" | "env">) =>
  cfg.catalog_sync.t3_home?.replace(/^~(?=\/|$)/, deps.home) ?? deps.env.T3CODE_HOME ?? join(deps.home, ".t3");

export const codexModelsCachePath = (cfg: RouterConfig, deps: Pick<RefreshDeps, "home" | "env">) =>
  cfg.catalog_sync.codex_models_cache?.replace(/^~(?=\/|$)/, deps.home) ??
  join(deps.env.CODEX_HOME ?? join(deps.home, ".codex"), "models_cache.json");

const day = (d: Date) => d.toISOString().slice(0, 10);
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-9, 0.01 * Math.max(a, b));
const differs = (a: number, b: number, share: number) => Math.abs(a - b) > share * Math.min(a, b) + 1e-9;

function newReport(path: string, now: Date): RefreshReport {
  return {
    catalog: path,
    updated_at: now.toISOString(),
    changed: [],
    sources: [],
    missing: [],
    disagreements: [],
    warnings: [],
  };
}
function setter(catalog: Catalog, report: RefreshReport) {
  return (id: string, field: CatalogField, entry: CatalogEntry) => {
    const old = catalog.models[id]?.[field];
    if (!old || JSON.stringify(old.value) !== JSON.stringify(entry.value) || old.expires !== entry.expires)
      report.changed.push({ id, field, from: old?.value, to: entry.value, source: entry.source });
    setCatalogField(catalog, id, field, entry);
  };
}

function normalize(input: AvailableModel[]) {
  const unique = new Map<string, AvailableModel>();
  for (const a of input) {
    const parsed = runnableSchema.safeParse(a);
    if (!parsed.success || a.canRunChildTask === false || (a.availability && a.availability !== "verified")) continue;
    const item = parsed.data;
    if (item.efforts) item.efforts = [...new Set(item.efforts)].sort();
    if (item.capabilities) item.capabilities = [...new Set(item.capabilities)].sort();
    unique.set(JSON.stringify(item), item);
  }
  return [...unique.keys()].sort().map((k) => unique.get(k)!);
}

function reportMissingDriver(catalog: Catalog, id: string, slug: string, now: Date) {
  const entry = ((catalog.listings ??= {})["unresolved/" + id] ??= { date: now.toISOString(), models: [] });
  if (!entry.models.includes(slug)) entry.models.push(slug);
}

function addOffered(
  cfg: RouterConfig,
  catalog: Catalog,
  available: AvailableModel[],
  blocked: Set<string>,
  now: Date,
  set: ReturnType<typeof setter>,
) {
  const instances = (catalog.instances ??= {});
  for (const a of available) {
    const id = a.providerInstanceId;
    if (blocked.has(id)) continue;
    const existing = instances[id];
    const configured = Object.values(cfg.providers).find((p) => !p.auto_instance && p.providerInstanceId === id);
    const driver = a.driverKind ?? configured?.driver_kind ?? existing?.driver;
    if (!driver) {
      reportMissingDriver(catalog, id, a.model, now);
      continue;
    }
    if (configured && configured.driver_kind !== driver) {
      blocked.add(id);
      continue;
    }
    if (existing && existing.driver !== driver) {
      // A changed driver invalidates the old instance's selection metadata.
      for (const slug of existing.models) {
        const fields = catalog.models[id + "/" + slug];
        if (fields) {
          delete fields.efforts;
          delete fields.effort_slugs;
        }
      }
      delete instances[id];
    }
    const seen = (instances[id] ??= {
      driver,
      label: id,
      status: "ready",
      models: [],
      selection: {},
      effort_option_ids: [],
      effort_values: [],
      source: "available",
      date: now.toISOString(),
    });
    seen.status = "ready";
    const key = id + "/" + a.model;
    if (
      seen.models.some((m) => Object.values(catalog.models[id + "/" + m]?.effort_slugs?.value ?? {}).includes(a.model))
    )
      continue;
    if (!seen.models.includes(a.model)) seen.models.push(a.model);
    const selection = (seen.selection ??= {});
    const meta = (selection[a.model] ??= { capabilities: [], source: "available" });
    if (a.efforts?.length || a.capabilities) meta.source = "available";
    if (a.capabilities) meta.capabilities = a.capabilities;
    const adapter = Object.values(cfg.providers).find((p) => !p.auto_instance && p.driver_kind === driver);
    const option = a.effortOptionId ?? meta.option ?? adapter?.effort_option_id;
    if (option && a.efforts?.length) {
      meta.option = option;
      seen.effort_option_ids = [...new Set([...seen.effort_option_ids, option])];
      seen.effort_values = [...new Set([...seen.effort_values, ...a.efforts])];
      delete catalog.models[key]?.effort_slugs;
      set(key, "efforts", { value: a.efforts, source: "available", date: day(now) });
    } else if (adapter && catalog.models[key]?.efforts?.source === "codex-models-cache")
      meta.option = adapter.effort_option_id;
  }
}

/** Synchronous local pass. No HTTP, credentials, quota probes or package writes. */
export function reconcileLocal(
  cfg: RouterConfig,
  catalogPath: string,
  input?: AvailableModel[],
  deps: RefreshDeps = defaultRefreshDeps(),
  force = false,
) {
  const now = deps.now();
  const report = newReport(catalogPath, now);
  const root = t3HomePath(cfg, deps);
  const dir = join(root, "caches");
  const settings = join(root, "userdata", "settings.json");
  const metadata: unknown[] = [cfg.data_version.config, stamp(codexModelsCachePath(cfg, deps))];
  if (cfg.catalog_sync.t3_snapshots) {
    metadata.push(stamp(settings), stamp(dir));
    if (existsSync(dir))
      for (const f of readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .sort())
        metadata.push(f, stamp(join(dir, f)));
  }
  return locked(catalogPath, () => {
    const loaded = readCatalog(catalogPath);
    const catalog = loaded.catalog;
    const previous = catalog.inventory;
    const runnable = input === undefined ? previous?.runnable : normalize(input);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([metadata, runnable]))
      .digest("hex");
    if (
      !force &&
      previous?.local &&
      previous.fingerprint === fingerprint &&
      (!previous.expires_at || now.getTime() < previous.expires_at)
    )
      return { changed: false, report };
    const set = setter(catalog, report);
    const disabled = new Set<string>();
    if (cfg.catalog_sync.t3_snapshots && existsSync(settings)) {
      try {
        const raw = JSON.parse(readFileSync(settings, "utf8"));
        for (const [id, p] of Object.entries<any>(raw?.providerInstances ?? {}))
          if (identifier.safeParse(id).success && p?.enabled === false) disabled.add(id);
      } catch {
        report.sources.push({ source: "t3-settings", status: "error", error: "invalid settings" });
      }
    }
    const prior = catalog.instances ?? {};
    catalog.instances = {};
    // Preserve inactive history for diagnostics without offering removed targets.
    for (const [id, seen] of Object.entries(prior)) {
      if (!previous && seen.source !== "t3-snapshot") catalog.instances[id] = seen;
    }
    for (const [id, m] of Object.entries(catalog.models)) {
      if (!Object.keys(m).length) continue;
      for (const key of ["efforts", "effort_slugs", "label"] as const)
        if (["t3-snapshot", "available", "codex-models-cache"].includes(m[key]?.source ?? "")) delete m[key];
      if (!Object.keys(m).length) delete catalog.models[id];
    }
    for (const key of Object.keys(catalog.listings ?? {}))
      if (key.startsWith("codex-models-cache/") || key.startsWith("unresolved/")) delete catalog.listings![key];
    const fromSnapshot = new Set<string>();
    if (cfg.catalog_sync.t3_snapshots) refreshFromSnapshots(cfg, deps, catalog, report, set, fromSnapshot, disabled);
    for (const id of disabled) if (prior[id]) catalog.instances[id] = { ...prior[id], status: "disabled" };
    const today = day(now);
    // ---- D3: Codex models and effort levels (fallback for what the snapshots do not cover) ----
    const codexInstances = Object.values(cfg.providers)
      .filter((p) => !p.auto_instance && p.driver_kind === "codex" && !disabled.has(p.providerInstanceId))
      .map((p) => p.providerInstanceId);
    if (codexInstances.length) {
      const path = codexModelsCachePath(cfg, deps);
      try {
        if (!existsSync(path)) throw new Error(`Codex cache not found; start Codex CLI once to create it`);
        let body: any;
        try {
          body = JSON.parse(readFileSync(path, "utf8"));
        } catch {
          throw new Error(`Codex cache is not valid JSON`);
        }
        const { date, models } = parseCodexModelsCache(body);
        const listed = models.filter((m) => !m.hidden && m.efforts.length);
        if (!listed.length) throw new Error(`Codex cache lists no models`);
        const asOf = date && !Number.isNaN(Date.parse(date)) ? day(new Date(date)) : today;
        if (
          date &&
          (!Number.isFinite(Date.parse(date)) ||
            now.getTime() - Date.parse(date) > cfg.catalog_sync.t3_snapshot_max_age_days * 86400000)
        )
          throw new Error("Codex cache stale or invalid");
        for (const inst of codexInstances)
          (catalog.listings ??= {})[`codex-models-cache/${inst}`] = {
            date: asOf,
            models: listed.map((m) => m.slug),
          } satisfies CatalogListing;
        for (const inst of codexInstances)
          for (const m of listed)
            if (!fromSnapshot.has(`${inst}/${m.slug}`))
              set(`${inst}/${m.slug}`, "efforts", { value: m.efforts, source: "codex-models-cache", date: asOf });
        report.sources.push({ source: "codex-models-cache", status: "ok", entries: listed.length });
      } catch (e) {
        report.sources.push({ source: "codex-models-cache", status: "error", error: (e as Error).message });
      }
    }

    for (const p of Object.values(cfg.providers).filter((p) => !p.auto_instance && p.driver_kind === "codex")) {
      const id = p.providerInstanceId;
      const cache = catalog.listings?.["codex-models-cache/" + id];
      if (
        !cache ||
        disabled.has(id) ||
        catalog.instances[id] ||
        now.getTime() - Date.parse(cache.date) > cfg.catalog_sync.t3_snapshot_max_age_days * 86400000
      )
        continue;
      catalog.instances[id] = {
        driver: p.driver_kind,
        status: "ready",
        date: cache.date,
        source: "codex-models-cache",
        models: cache.models,
        effort_option_ids: [p.effort_option_id],
        effort_values: Object.values(p.effort_values),
        selection: Object.fromEntries(cache.models.map((m) => [m, { option: p.effort_option_id, capabilities: [] }])),
      };
    }
    // Keep local evidence distinct from cached offers, even for the same instance.
    const local = Object.fromEntries(
      Object.entries(catalog.instances)
        .filter(([, i]) => i.status === "ready" && ["t3-snapshot", "codex-models-cache"].includes(i.source))
        .map(([id, i]) => [id, [...i.models]]),
    );
    addOffered(cfg, catalog, runnable ?? [], disabled, now, set);
    for (const [id, seen] of Object.entries(prior)) {
      if (!catalog.instances[id]) catalog.instances[id] = { ...seen, status: "missing" };
    }
    const expiries = Object.values(catalog.instances)
      .filter((i) => i.status === "ready" && i.source !== "available")
      .map((i) => Date.parse(i.date) + cfg.catalog_sync.t3_snapshot_max_age_days * 86400000 + 1);
    const removed = new Map((previous?.removed ?? []).map((r) => [r.instance + "/" + r.model, r]));
    for (const [instance, seen] of Object.entries(prior))
      if (seen.status === "ready")
        for (const model of seen.models) removed.set(instance + "/" + model, { instance, model, last_seen: seen.date });
    for (const [instance, seen] of Object.entries(catalog.instances))
      if (seen.status === "ready") for (const model of seen.models) removed.delete(instance + "/" + model);
    catalog.inventory = {
      removed: [...removed.values()],
      version: 1,
      fingerprint,
      checked_at: now.toISOString(),
      runnable,
      local,
      disabled: [...disabled],
      expires_at: expiries.length ? Math.min(...expiries) : undefined,
      errors: report.sources.filter((s) => s.status === "error").map((s) => s.source + ": " + s.error),
      warnings: report.warnings,
    };
    markFirstSeen(catalog, now);
    if (loaded.errors.length)
      catalog.inventory.warnings.push(...loaded.errors.map((e) => e.replace(catalogPath, "catalog")));
    if (!catalog.updated_at || previous) catalog.updated_at = now.toISOString();
    writeCatalog(catalogPath, catalog);
    return { changed: true, report };
  });
}

/** Reads every source, merges the results into the catalog file and returns what changed. */
export async function refreshCatalog(
  cfg: RouterConfig,
  catalogPath: string,
  deps: RefreshDeps = defaultRefreshDeps(),
  prices: Prices = {},
  mode: "daily" | "incremental" | "manual" = "daily",
): Promise<RefreshReport> {
  const now = deps.now();
  const today = day(now);
  const { report } = reconcileLocal(cfg, catalogPath, undefined, deps, true);
  const localSources = report.sources.splice(0);
  // ---- D2: API prices ----
  const fetched: Partial<Record<PriceSource, Map<string, Price>>> = {};
  const urls: Record<PriceSource, [string, (b: any) => Map<string, Price>]> = {
    litellm: [LITELLM_URL, parseLiteLLM],
    openrouter: [OPENROUTER_URL, parseOpenRouter],
  };
  const requested = [
    ...new Set([...cfg.models.map((m) => m.model), ...cfg.catalog.discovery.map((m) => m.model)]),
  ].sort();
  await Promise.all(
    [...new Set(cfg.catalog_sync.price_sources)].map(async (src) => {
      const state = (prices[src] ??= {});
      const extra = requested.some((m) => !state.models?.includes(m));
      if (state.retry_at && state.retry_at > now.getTime() && (mode !== "manual" || state.error === "HTTP 429")) return;
      if (mode === "incremental" && !extra && !state.error) return;
      try {
        const [url, parse] = urls[src];
        const res = await publicGet(url, deps.fetch, now, cfg.catalog_sync.timeout_ms, extra ? undefined : state.etag);
        if (res.status !== 304) {
          const map = parse(await res.json());
          if (!map.size) throw new SourceError("no prices in the response");
          fetched[src] = map;
          state.etag = res.headers.get("etag") ?? undefined;
        }
        state.models = [...new Set([...(state.models ?? []), ...requested])];
        state.ok_at = now.toISOString();
        delete state.error;
        delete state.retry_at;
        report.sources.push({ source: src, status: "ok", entries: fetched[src]?.size ?? 0 });
      } catch (e) {
        state.error = sourceError(e);
        state.retry_at = Math.max(
          now.getTime() + cfg.catalog_refresh.retry_after_error_hours * 3600000,
          e instanceof SourceError ? (e.retryAt ?? 0) : 0,
        );
        report.sources.push({ source: src, status: "error", error: state.error });
      }
    }),
  );
  report.sources.unshift(...localSources.filter((s) => s.source !== "codex-models-cache"));
  report.sources.push(...localSources.filter((s) => s.source === "codex-models-cache"));
  return locked(catalogPath, () => {
    const catalog = readCatalog(catalogPath).catalog;
    const set = setter(catalog, report);
    // One entry per model id: several config models (Claude via Claude Code and via Antigravity) share a price.
    const byModel = new Map<string, ModelConfig[]>();
    for (const m of cfg.models) byModel.set(m.model, [...(byModel.get(m.model) ?? []), m]);
    // D4: models a T3 Code instance lists but the config does not; priced for the YAML draft, never reported as missing.
    const extras = new Set<string>();
    for (const [id, inst] of Object.entries(catalog.instances ?? {}))
      if (inst.status === "ready" && cfg.catalog_sync.auto_instances)
        for (const slug of inst.models)
          if (
            !byModel.has(slug) &&
            !(cfg.catalog_sync.ignore_models.length && matchesWindowPatterns(slug, cfg.catalog_sync.ignore_models))
          )
            extras.add(slug);
    for (const [model, ms] of [...byModel, ...[...extras].map((x) => [x, [{ model: x } as ModelConfig]] as const)]) {
      const extra = extras.has(model);
      const runtimeOnly = !ms.some((m) => m.provider && !m.auto_instance);
      const ids = sourceIds(ms[0]);
      const found: Partial<Record<PriceSource, Price>> = {};
      for (const src of cfg.catalog_sync.price_sources) {
        const map = fetched[src];
        const id = ids[src];
        if (!map || ms[0].source_ids?.[src] === null) continue;
        const p = id ? map.get(id) : uniquePrice(map, model);
        if (p && (!runtimeOnly || (p.input > 0 && p.output > 0))) found[src] = p;
        else if (!extra) report.missing.push({ model, source: src });
      }
      // Retain independent observations across HTTP 304s and partial source failures.
      if (runtimeOnly && Object.keys(fetched).length) {
        const quotes = ((catalog.quotes ??= {})[model] ??= {});
        for (const src of cfg.catalog_sync.price_sources) {
          const price = found[src];
          if (price) quotes[src] = { ...price, date: today };
          else if (fetched[src]) delete quotes[src];
        }
      }
      // Priority: the first source in catalog_sync.price_sources that lists the model.
      const winner = cfg.catalog_sync.price_sources.find(
        (s) => found[s] || (!fetched[s] && catalog.models[model]?.["price.input"]?.source === s && prices[s]?.ok_at),
      );
      if (!winner || !found[winner]) continue;
      const price = found[winner]!;
      const old = catalog.models[model];
      if (
        runtimeOnly &&
        old &&
        ["input", "output"].some((side) => {
          const prior = old[side === "input" ? "price.input" : "price.output"];
          return (
            prior &&
            !prior.expires &&
            typeof prior.value === "number" &&
            prior.value > 0 &&
            Math.abs(price[side as keyof Price] - prior.value) > cfg.catalog_sync.max_price_change * prior.value + 1e-9
          );
        })
      ) {
        report.warnings.push(model + " price change exceeds catalog_sync.max_price_change");
        continue;
      }
      const others = Object.entries(found).filter(([s]) => s !== winner) as Array<[PriceSource, Price]>;
      const promo = ms.find((m) => m.promo && m.promo.until >= today)?.promo;
      const isPromo = !!promo && near(price.input, promo.price.input) && near(price.output, promo.price.output);
      for (const side of ["input", "output"] as const) {
        const field = side === "input" ? "price.input" : "price.output";
        const disagree = others.filter(([, p]) => differs(p[side], price[side], cfg.catalog_sync.max_price_change));
        if (disagree.length && !extra)
          report.disagreements.push({
            model,
            field,
            values: Object.fromEntries([[winner, price[side]], ...disagree.map(([s, p]) => [s, p[side]])]),
          });
        const notes = [
          ...(isPromo ? [`promo price until ${promo!.until}`] : []),
          ...others.map(([s, p]) => `${s}: ${p[side]}`),
        ];
        set(model, field, {
          value: price[side],
          source: winner,
          date: today,
          ...(isPromo ? { expires: promo!.until } : {}),
          ...(notes.length ? { note: notes.join("; ") } : {}),
        });
      }
    }

    // ---- D4: OpenRouter model list (vendors of the configured drivers only) ----
    if (fetched.openrouter) {
      const ids = [...fetched.openrouter.keys()].filter((id) => fromOpenRouterId(id)).sort();
      catalog.listings = { ...catalog.listings, openrouter: { date: today, models: ids } };
    }

    markFirstSeen(catalog, now);
    catalog.updated_at = now.toISOString();
    writeCatalog(catalogPath, catalog);
    return report;
  });
}

/**
 * Reads validated T3 Code snapshots, including previously unknown drivers, and writes
 * `<instanceId>/<slug>` efforts, labels and effort slugs plus the instance entry (driver, group, effort option)
 * into the catalog. Disabled or stale snapshots are not applied, only reported in `report.warnings`.
 */
function refreshFromSnapshots(
  cfg: RouterConfig,
  deps: RefreshDeps,
  catalog: Catalog,
  report: RefreshReport,
  set: (id: string, field: CatalogField, entry: CatalogEntry) => void,
  fromSnapshot: Set<string>,
  disabled: Set<string>,
): void {
  const dir = join(t3HomePath(cfg, deps), "caches");
  if (!existsSync(dir)) {
    report.sources.push({
      source: "t3-snapshot",
      status: "error",
      error: `T3 cache not found; start T3 Code once to create it`,
    });
    return;
  }
  const providers = Object.values(cfg.providers).filter((p) => !p.auto_instance);
  const configured = new Set(providers.map((p) => p.providerInstanceId));

  const now = deps.now();
  const maxAgeMs = cfg.catalog_sync.t3_snapshot_max_age_days * 86_400_000;
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    const path = join(dir, file);
    const name = file.slice(0, -".json".length);
    let snap: T3Snapshot;
    try {
      snap = structuredClone(snapshotFile(path));
    } catch (e) {
      // Never include parser input, filesystem paths or raw exceptions in diagnostics.
      if (configured.has(name) || identifier.safeParse(name).success)
        report.sources.push({
          source: `t3-snapshot:${name}`,
          status: "error",
          error: "invalid snapshot",
        });
      continue;
    }
    if (
      !identifier.safeParse(snap.instanceId).success ||
      !identifier.safeParse(snap.driver).success ||
      snap.instanceId !== name
    )
      continue;
    snap.models = snap.models.filter((m) => modelId.safeParse(m.slug).success);
    for (const m of snap.models) {
      m.options = m.options.filter((o) => identifier.safeParse(o.id).success);
      for (const o of m.options) o.values = o.values.filter((v) => identifier.safeParse(v).success);
    }
    const source = `t3-snapshot:${snap.instanceId}`;

    if (snap.status === "disabled" || !snap.enabled || disabled.has(name)) {
      disabled.add(name);
      report.warnings.push(
        `T3 Code snapshot '${snap.instanceId}' is ${snap.status === "disabled" ? "disabled" : "unavailable"}${snap.enabled ? "" : " (disabled in T3 Code settings)"}; not applied`,
      );

      report.sources.push({ source, status: "ok", entries: 0 });
      continue;
    }
    if (snap.status !== "ready") {
      report.sources.push({ source, status: "error", error: "snapshot not ready" });
      continue;
    }
    const age = now.getTime() - Date.parse(snap.checkedAt);
    if (age < -300000) {
      report.sources.push({ source, status: "error", error: "future snapshot timestamp" });
      continue;
    }
    if (age > maxAgeMs) {
      report.warnings.push(
        `T3 Code snapshot '${snap.instanceId}' was checked ${Math.floor(age / 86_400_000)} days ago (${snap.checkedAt}), ` +
          `older than catalog_sync.t3_snapshot_max_age_days=${cfg.catalog_sync.t3_snapshot_max_age_days}; not applied`,
      );
      report.sources.push({ source, status: "ok", entries: 0 });
      continue;
    }
    // Effort values are mapped with the YAML provider of this instance, or of the same driver for an extra account.
    const own = providers.find((p) => p.providerInstanceId === name);
    if (own && own.driver_kind !== snap.driver) {
      report.sources.push({ source, status: "error", error: "driver mismatch" });
      disabled.add(name);
      continue;
    }
    const provider = own ??
      providers.find((p) => p.driver_kind === snap.driver) ?? { effort_option_id: "", effort_values: {} };
    const a = analyseSnapshot(snap, provider);
    const date = snap.checkedAt.slice(0, 10);
    const unknown = new Set<string>();
    for (const m of a.models) {
      const id = `${snap.instanceId}/${m.slug}`;
      if (catalog.models[id]) {
        delete catalog.models[id].effort_slugs;
        if (!m.efforts.length) delete catalog.models[id].efforts;
      }
      if (m.label) set(id, "label", { value: m.label, source: "t3-snapshot", date });
      if (m.efforts.length) {
        const note = m.refused.length
          ? `not effort levels: ${m.refused.map((r) => `${r.value} (${r.reason})`).join(", ")}`
          : undefined;
        set(id, "efforts", { value: m.efforts, source: "t3-snapshot", date, ...(note ? { note } : {}) });
        fromSnapshot.add(id);
      }
      if (m.effortSlugs)
        set(id, "effort_slugs", {
          value: m.effortSlugs,
          source: "t3-snapshot",
          date,
          note: "effort is chosen by model slug",
        });
      for (const r of m.refused) if (r.reason === "unknown effort value") unknown.add(r.value);
    }
    if (unknown.size)
      report.warnings.push(
        `T3 Code snapshot '${snap.instanceId}' has effort values the router does not know: ${[...unknown].join(", ")}; ignored`,
      );
    (catalog.instances ??= {})[snap.instanceId] = {
      driver: snap.driver,
      label: snap.instanceId,
      selection: Object.fromEntries(
        a.models.map((m) => {
          const raw = snap.models.find((x) => x.slug === m.slug);
          return [
            m.slug,
            {
              option: m.effortOptionId,
              capabilities: raw?.capabilities ?? [],
              aliases: raw?.aliases.filter((x) => modelId.safeParse(x).success),
            },
          ];
        }),
      ),
      status: snap.status,
      ...(snap.groupKey ? { group_key: groupHash(snap.groupKey) } : {}),
      models: a.models.map((m) => m.slug),
      effort_option_ids: a.effortOptionIds,
      effort_values: a.effortValues,
      source: "t3-snapshot",
      date: snap.checkedAt,
    };
    report.sources.push({ source, status: "ok", entries: a.models.length });
  }
}

/** OpenRouter id → vendor and the id T3 Code providers use (`anthropic/claude-opus-5.5` → `claude-opus-5-5`); undefined for other model families. */
export function fromOpenRouterId(id: string): { vendor: "anthropic" | "openai" | "google"; model: string } | undefined {
  const [vendor, name] = id.split("/", 2);
  if (!name) return undefined;
  if (vendor === "anthropic" && /^claude-/.test(name)) return { vendor, model: name.replace(/\./g, "-") };
  if (vendor === "openai" && /^gpt-/.test(name)) return { vendor, model: name };
  if (vendor === "google" && /^gemini-/.test(name)) return { vendor, model: name };
  return undefined;
}

/** Group of a first_seen key: the instance id, or `openrouter`. */
const seenGroup = (key: string) => key.slice(0, key.indexOf("/"));

/**
 * D4: records when each listed model was first seen. A source read for the first time (no key of its group yet)
 * is a baseline: its models are known, not new, so the first refresh does not flood warnings with old models.
 */
export function markFirstSeen(catalog: Catalog, now: Date): void {
  const keys = new Set<string>();
  for (const [id, inst] of Object.entries(catalog.instances ?? {}))
    for (const slug of inst.models) keys.add(`${id}/${slug}`);
  for (const [name, l] of Object.entries(catalog.listings ?? {})) {
    const prefix = name === "openrouter" ? "openrouter" : name.replace(/^codex-models-cache\//, "");
    for (const m of l.models) keys.add(`${prefix}/${m}`);
  }
  const seen = (catalog.first_seen ??= {});
  const groups = new Set(Object.keys(seen).map(seenGroup));
  const at = now.toISOString();
  for (const key of [...keys].sort())
    if (!seen[key]) seen[key] = groups.has(seenGroup(key)) ? { at } : { at, baseline: true };
}

// Require a single exact vendor-qualified ID or a unique bare slug across all vendors.
// Never strip preview, quantisation, date or generation suffixes.
function uniquePrice(map: Map<string, Price>, model: string) {
  const key = model.toLowerCase();
  const matches = [...map].filter(
    ([k]) => k.toLowerCase() === key || (!model.includes("/") && k.toLowerCase().split("/").at(-1) === key),
  );
  return matches.length === 1 ? matches[0][1] : undefined;
}
