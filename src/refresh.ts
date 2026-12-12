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
  readCatalog,
  setCatalogField,
  writeCatalog,
  type Catalog,
  type CatalogEntry,
  type CatalogField,
  type CatalogListing,
} from "./catalog.ts";
import { analyseSnapshot, parseT3Snapshot, type T3Snapshot } from "./t3snapshot.ts";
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
  const n = typeof perToken === "string" ? Number(perToken) : perToken;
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
    if (typeof m?.slug !== "string") continue;
    const efforts = (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
      .map((l: any) => (typeof l === "string" ? l : l?.effort))
      .filter((e: unknown): e is string => typeof e === "string");
    models.push({ slug: m.slug, label: m.display_name, efforts, hidden: m.visibility === "hide" });
  }
  const date = typeof body?.fetched_at === "string" ? body.fetched_at : undefined;
  return { date, models };
}

async function getJson(deps: RefreshDeps, url: string, timeoutMs: number): Promise<any> {
  const res = await deps.fetch(url, {
    headers: { "User-Agent": "dispatch-t3" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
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

/** Reads every source, merges the results into the catalog file and returns what changed. */
export async function refreshCatalog(
  cfg: RouterConfig,
  catalogPath: string,
  deps: RefreshDeps = defaultRefreshDeps(),
): Promise<RefreshReport> {
  const now = deps.now();
  const today = day(now);
  const loaded = readCatalog(catalogPath);
  // A broken file is rebuilt from scratch; its content is automatic data only.
  const catalog: Catalog = loaded.catalog;
  const report: RefreshReport = {
    catalog: catalogPath,
    updated_at: now.toISOString(),
    changed: [],
    sources: [],
    missing: [],
    disagreements: [],
    warnings: [],
  };

  const set = (id: string, field: CatalogField, entry: CatalogEntry) => {
    const old = catalog.models[id]?.[field];
    if (!old || JSON.stringify(old.value) !== JSON.stringify(entry.value) || old.expires !== entry.expires)
      report.changed.push({ id, field, from: old?.value, to: entry.value, source: entry.source });
    setCatalogField(catalog, id, field, entry);
  };

  // ---- D8: T3 Code provider snapshots ----
  // Catalog ids written from a fresh snapshot in this run; the Codex models cache does not override them.
  const fromSnapshot = new Set<string>();
  if (cfg.catalog_sync.t3_snapshots) refreshFromSnapshots(cfg, deps, catalog, report, set, fromSnapshot);

  // ---- D2: API prices ----
  const fetched: Partial<Record<PriceSource, Map<string, Price>>> = {};
  const urls: Record<PriceSource, [string, (b: any) => Map<string, Price>]> = {
    litellm: [LITELLM_URL, parseLiteLLM],
    openrouter: [OPENROUTER_URL, parseOpenRouter],
  };
  await Promise.all(
    cfg.catalog_sync.price_sources.map(async (src) => {
      try {
        const [url, parse] = urls[src];
        const map = parse(await getJson(deps, url, cfg.catalog_sync.timeout_ms));
        if (!map.size) throw new Error("no prices in the response");
        fetched[src] = map;
        report.sources.push({ source: src, status: "ok", entries: map.size });
      } catch (e) {
        report.sources.push({ source: src, status: "error", error: (e as Error).message });
      }
    }),
  );

  // One entry per model id: several config models (Claude via Claude Code and via Antigravity) share a price.
  const byModel = new Map<string, ModelConfig[]>();
  for (const m of cfg.models) byModel.set(m.model, [...(byModel.get(m.model) ?? []), m]);
  // D4: models a T3 Code instance lists but the config does not; priced for the YAML draft, never reported as missing.
  const extras = new Set<string>();
  for (const [id, inst] of Object.entries(catalog.instances ?? {}))
    if (
      inst.status !== "disabled" &&
      Object.values(cfg.providers).some((p) => !p.auto_instance && p.providerInstanceId === id)
    )
      for (const slug of inst.models) if (!byModel.has(slug)) extras.add(slug);
  for (const [model, ms] of [...byModel, ...[...extras].map((x) => [x, [{ model: x } as ModelConfig]] as const)]) {
    const extra = extras.has(model);
    const ids = sourceIds(ms[0]);
    const found: Partial<Record<PriceSource, Price>> = {};
    for (const src of cfg.catalog_sync.price_sources) {
      const map = fetched[src];
      const id = ids[src];
      if (!map || !id) continue;
      const p = map.get(id);
      if (p) found[src] = p;
      else if (!extra) report.missing.push({ model, source: src });
    }
    // Priority: the first source in catalog_sync.price_sources that lists the model.
    const winner = cfg.catalog_sync.price_sources.find((s) => found[s]);
    if (!winner) continue;
    const price = found[winner]!;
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

  // ---- D3: Codex models and effort levels (fallback for what the snapshots do not cover) ----
  const codexInstances = Object.values(cfg.providers)
    .filter((p) => p.driver_kind === "codex")
    .map((p) => p.providerInstanceId);
  if (codexInstances.length) {
    const path = codexModelsCachePath(cfg, deps);
    try {
      if (!existsSync(path)) throw new Error(`${path} not found; start Codex CLI once to create it`);
      let body: any;
      try {
        body = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        throw new Error(`${path} is not valid JSON`);
      }
      const { date, models } = parseCodexModelsCache(body);
      const listed = models.filter((m) => !m.hidden && m.efforts.length);
      if (!listed.length) throw new Error(`${path} lists no models`);
      const asOf = date && !Number.isNaN(Date.parse(date)) ? day(new Date(date)) : today;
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

  markFirstSeen(catalog, now);
  catalog.updated_at = now.toISOString();
  writeCatalog(catalogPath, catalog);
  return report;
}

/**
 * Reads every T3 Code snapshot whose driver has a provider in the config and writes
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
): void {
  const dir = join(t3HomePath(cfg, deps), "caches");
  if (!existsSync(dir)) {
    report.sources.push({
      source: "t3-snapshot",
      status: "error",
      error: `${dir} not found; start T3 Code once to create it`,
    });
    return;
  }
  const providers = Object.values(cfg.providers).filter((p) => !p.auto_instance);
  const configured = new Set(providers.map((p) => p.providerInstanceId));
  const drivers = new Set(providers.map((p) => p.driver_kind));
  const now = deps.now();
  const maxAgeMs = cfg.catalog_sync.t3_snapshot_max_age_days * 86_400_000;
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    const path = join(dir, file);
    const name = file.slice(0, -".json".length);
    let snap: T3Snapshot;
    try {
      snap = parseT3Snapshot(JSON.parse(readFileSync(path, "utf8")));
    } catch (e) {
      // Snapshots of providers the router does not use are not its business; ours must be readable.
      if (configured.has(name))
        report.sources.push({
          source: `t3-snapshot:${name}`,
          status: "error",
          error: `${path}: ${(e as Error).message}`,
        });
      continue;
    }
    if (!drivers.has(snap.driver)) continue;
    const source = `t3-snapshot:${snap.instanceId}`;
    const known = catalog.instances?.[snap.instanceId];
    if (snap.status === "disabled" || !snap.enabled) {
      report.warnings.push(
        `T3 Code snapshot '${snap.instanceId}' is ${snap.status}${snap.enabled ? "" : " (disabled in T3 Code settings)"}; not applied`,
      );
      if (known) known.status = "disabled";
      report.sources.push({ source, status: "ok", entries: 0 });
      continue;
    }
    const age = now.getTime() - Date.parse(snap.checkedAt);
    if (age > maxAgeMs) {
      report.warnings.push(
        `T3 Code snapshot '${snap.instanceId}' was checked ${Math.floor(age / 86_400_000)} days ago (${snap.checkedAt}), ` +
          `older than catalog_sync.t3_snapshot_max_age_days=${cfg.catalog_sync.t3_snapshot_max_age_days}; not applied`,
      );
      report.sources.push({ source, status: "ok", entries: 0 });
      continue;
    }
    // Effort values are mapped with the YAML provider of this instance, or of the same driver for an extra account.
    const provider =
      providers.find((p) => p.providerInstanceId === snap.instanceId) ??
      providers.find((p) => p.driver_kind === snap.driver)!;
    const a = analyseSnapshot(snap, provider);
    const date = snap.checkedAt.slice(0, 10);
    const unknown = new Set<string>();
    for (const m of a.models) {
      const id = `${snap.instanceId}/${m.slug}`;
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
      ...(snap.displayName ? { label: snap.displayName } : {}),
      status: snap.status,
      ...(snap.groupKey ? { group_key: snap.groupKey } : {}),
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
