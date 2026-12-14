import { reviewDiscovery } from "./questions.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import {
  EFFORTS,
  EXPECTED_COST_MODES,
  LANGUAGES,
  LEARNING_MODES,
  NEEDS,
  PINNABLE_FIELDS,
  PRICE_SOURCES,
  PROFILES,
  RISKS,
  SIZES,
  TASK_TYPES,
  USAGE_SOURCES,
  type BenchmarkDef,
  type DataVersion,
  type Effort,
  type ModelConfig,
  type PoolConfig,
  type ProviderConfig,
  type RouterConfig,
  type ScoreEntry,
} from "./types.ts";
import { applyCatalog, applyInstances, readCatalog, type CatalogField, type LoadedCatalog } from "./catalog.ts";
import { applyBenchmarks } from "./benchcache.ts";
import { registerModels } from "./runtime.ts";
import { modelChanges } from "./changes.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Reads DISPATCH_<name>, falling back to the legacy ROUTER_<name> (pre-rename t3-executor-router). */
const env = (name: string) => process.env[`DISPATCH_${name}`] ?? process.env[`ROUTER_${name}`];

/** Default state dir; keeps using the pre-rename directory if only that one exists, so history is not lost. */
function defaultStateDir(): string {
  const current = join(homedir(), ".dispatch-t3");
  const legacy = join(homedir(), ".t3-executor-router");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export function resolvePaths() {
  const stateDir = env("STATE_DIR") ?? defaultStateDir();
  return {
    config: env("CONFIG") ?? join(ROOT, "config", "router.yaml"),
    benchmarks: env("BENCHMARKS") ?? join(ROOT, "config", "benchmarks.yaml"),
    stateDir,
    /** Catalog overlay with automatically collected model data (see src/catalog.ts). */
    catalog: env("CATALOG") ?? join(stateDir, "catalog.json"),
  };
}

export async function parseFile(path: string): Promise<any> {
  const text = readFileSync(path, "utf8");
  if (path.endsWith(".json")) return JSON.parse(text);
  const { parse } = await import("yaml");
  return parse(text);
}

export interface LoadOptions {
  /** Catalog file to overlay; null = no catalog (tests). Default: resolvePaths().catalog. */
  catalog?: string | null;
  now?: Date;
}

export async function loadConfig(opts: LoadOptions = {}): Promise<RouterConfig> {
  const p = resolvePaths();
  const [raw, bench] = await Promise.all([parseFile(p.config), parseFile(p.benchmarks)]);
  const cfg = buildConfig(
    raw,
    bench,
    readCatalog(opts.catalog === undefined ? p.catalog : opts.catalog),
    opts.now ?? new Date(),
  );
  const errors = validateConfig(cfg);
  if (errors.length) throw new Error("Invalid router config:\n- " + errors.join("\n- "));
  return cfg;
}

/** JSON with sorted keys, so equal data hashes equally whatever the key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .filter((k) => (v as any)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}
const shortHash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/**
 * D7: data version of a config. The catalog part covers only what can change a choice (model values, instances);
 * listings, first-seen dates and updated_at do not, so a refresh that finds nothing new keeps the version.
 */
export function dataVersion(raw: unknown, bench: unknown, catalog: LoadedCatalog["catalog"]): DataVersion {
  const config = shortHash(canonical(raw));
  const benchmarks = shortHash(canonical(bench));
  const cat = shortHash(
    canonical({
      models: catalog.models,
      answers: catalog.answers,
      quotes: catalog.quotes,
      instances: catalog.instances ?? {},
    }),
  );
  return {
    id: shortHash(`${config}:${benchmarks}:${cat}`),
    config,
    benchmarks,
    benchmarks_as_of: String((bench as any)?.as_of ?? ""),
    catalog: cat,
    ...(catalog.updated_at ? { catalog_updated_at: catalog.updated_at } : {}),
  };
}

/** Turns parsed YAML/JSON objects into a typed RouterConfig (keys copied into entries), then applies the catalog overlay. */
export function buildConfig(
  raw: any,
  bench: any,
  catalog: LoadedCatalog = readCatalog(null),
  now = new Date(),
): RouterConfig {
  const providers: Record<string, ProviderConfig> = {};
  for (const [key, p] of Object.entries<any>(raw.providers ?? {})) {
    providers[key] = {
      key,
      label: p.label ?? key,
      providerInstanceId: p.providerInstanceId,
      driver_kind: p.driver_kind ?? key,
      effort_option_id: p.effort_option_id,
      effort_values: p.effort_values ?? {},
      can_orchestrate: p.can_orchestrate !== false,
      ...(p.availability_fallback === true ? { availability_fallback: true } : {}),
    };
  }
  const pools: Record<string, PoolConfig> = {};
  for (const [key, p] of Object.entries<any>(raw.pools ?? {})) {
    pools[key] = {
      key,
      label: p.label ?? key,
      windows: p.windows ?? "",
      reserve: p.reserve ?? 0,
      window_budget_usd: p.window_budget_usd ?? 10,
      usage_source: (Array.isArray(p.usage_source) ? p.usage_source[0] : p.usage_source) ?? "none",
      usage_sources: Array.isArray(p.usage_source) ? p.usage_source : [p.usage_source ?? "none"],
      ...(p.usage_instance ? { usage_instance: String(p.usage_instance) } : {}),
      ...(p.usage_windows
        ? { usage_windows: (Array.isArray(p.usage_windows) ? p.usage_windows : [p.usage_windows]).map(String) }
        : {}),
      ...(p.usage_models
        ? { usage_models: (Array.isArray(p.usage_models) ? p.usage_models : [p.usage_models]).map(String) }
        : {}),
    };
  }
  // Fields set by hand in YAML; they win over the catalog.
  const yamlHas = new Map<string, Set<CatalogField>>();
  for (const [key, m] of Object.entries<any>(raw.models ?? {})) {
    const has = new Set<CatalogField>();
    if (typeof m?.price?.input === "number") has.add("price.input");
    if (typeof m?.price?.output === "number") has.add("price.output");
    if (Array.isArray(m?.efforts)) has.add("efforts");
    if (typeof m?.label === "string") has.add("label");
    yamlHas.set(key, has);
  }
  const models: ModelConfig[] = Object.entries<any>(raw.models ?? {}).map(([key, m]) => ({
    key,
    provider: m.provider,
    model: m.model,
    label: m.label ?? m.model,
    family: m.family ?? m.model,
    pool: m.pool,
    enabled: m.enabled !== false,
    prior: m.prior,
    efforts: m.efforts ?? [],
    price: { input: m.price?.input ?? NaN, output: m.price?.output ?? NaN },
    capabilities: m.capabilities ?? [],
    effort_curve: m.effort_curve,
    fallback_only: m.fallback_only === true,
    notes: m.notes,
    pinned: Array.isArray(m.pinned) ? m.pinned : m.pinned ? [m.pinned] : [],
    promo: m.promo
      ? { price: { input: m.promo.price?.input, output: m.promo.price?.output }, until: String(m.promo.until ?? "") }
      : undefined,
    source_ids: m.source_ids,
  }));
  const benchmarks: Record<string, BenchmarkDef> = {};
  for (const [key, b] of Object.entries<any>(bench?.benchmarks ?? {})) {
    benchmarks[key] = {
      key,
      sync: b.sync,
      label: b.label ?? key,
      scale: b.scale ?? "percent",
      reference: b.reference,
      url: b.url ?? "",
      as_of: String(b.as_of ?? bench.as_of ?? ""),
      note: b.note,
    };
  }
  const scores: Record<string, Record<string, ScoreEntry>> = {};
  for (const [family, entries] of Object.entries<any>(bench?.scores ?? {})) {
    scores[family] = {};
    for (const [bkey, e] of Object.entries<any>(entries ?? {})) {
      scores[family][bkey] = { value: e.value, kind: e.kind ?? "vendor", date: String(e.date ?? ""), note: e.note };
    }
  }
  const benchmark_sources = applyBenchmarks(catalog.path, benchmarks, scores);
  const maxChange = raw.catalog_sync?.max_price_change ?? 0.1;
  const useSnapshots = raw.catalog_sync?.t3_snapshots !== false;
  const catalogWarnings = [
    ...catalog.errors,
    ...(catalog.catalog.inventory?.warnings ?? []),
    ...(useSnapshots || catalog.catalog.inventory
      ? applyInstances(
          providers,
          pools,
          models,
          yamlHas,
          catalog.catalog,
          raw.catalog_sync?.auto_instances !== false,
          raw.catalog_sync?.ignore_models ?? [],
        )
      : []),
  ];
  const ignoreModels: string[] = raw.catalog_sync?.ignore_models ?? [];
  const provisional = raw.catalog_sync?.provisional_prior ?? 0.8;
  const discovery =
    (useSnapshots || catalog.catalog.inventory) && raw.catalog_sync?.auto_instances !== false
      ? registerModels(providers, pools, models, catalog.catalog, ignoreModels, provisional, now, yamlHas)
      : [];
  catalogWarnings.push(...applyCatalog(models, yamlHas, providers, catalog.catalog, now, maxChange));
  for (const m of models)
    if (catalog.catalog.inventory?.disabled.includes(providers[m.provider]?.providerInstanceId)) m.enabled = false;
  for (const [key, list] of Object.entries(catalog.catalog.listings ?? {}))
    if (key.startsWith("unresolved/"))
      catalogWarnings.push("Missing driverKind for " + key.slice(11) + "/" + list.models.join(", "));
  const questions =
    raw.catalog_sync?.auto_instances === false
      ? []
      : reviewDiscovery(
          catalog.catalog,
          discovery,
          models,
          raw.catalog_sync?.price_sources ?? ["litellm", "openrouter"],
          maxChange,
        );
  const newModelDays: number = raw.catalog_sync?.new_model_days ?? 14;
  const changes = modelChanges(providers, models, catalog.catalog, now, { ignore: ignoreModels, newModelDays });
  if (discovery.length) changes.changes.drafts = discovery.map((d) => d.draft);
  catalogWarnings.push(...changes.warnings);
  return {
    language: raw.language ?? "en",
    profile: raw.profile ?? "balanced",
    options_format: raw.options_format ?? "array",
    data_stale_after_days: raw.data_stale_after_days ?? 90,
    quota_sync: {
      enabled: raw.quota_sync?.enabled ?? true,
      max_age_minutes: raw.quota_sync?.max_age_minutes ?? 5,
      timeout_ms: raw.quota_sync?.timeout_ms ?? 4000,
      quota_source_divergence_pp: raw.quota_sync?.quota_source_divergence_pp ?? 10,
      ...(raw.quota_sync?.antigravity_daemon_dir
        ? { antigravity_daemon_dir: String(raw.quota_sync.antigravity_daemon_dir) }
        : {}),
    },
    catalog_refresh: {
      enabled: raw.catalog_refresh?.enabled ?? true,
      interval_hours: raw.catalog_refresh?.interval_hours ?? 24,
      retry_after_error_hours: raw.catalog_refresh?.retry_after_error_hours ?? 6,
      stale_after_days: raw.catalog_refresh?.stale_after_days ?? 7,
    },
    catalog_sync: {
      provisional_prior: provisional,
      timeout_ms: raw.catalog_sync?.timeout_ms ?? 15000,
      price_sources: raw.catalog_sync?.price_sources ?? ["litellm", "openrouter"],
      codex_models_cache: raw.catalog_sync?.codex_models_cache,
      max_price_change: raw.catalog_sync?.max_price_change ?? 0.1,
      t3_snapshots: useSnapshots,
      t3_home: raw.catalog_sync?.t3_home,
      t3_snapshot_max_age_days: raw.catalog_sync?.t3_snapshot_max_age_days ?? 7,
      auto_instances: raw.catalog_sync?.auto_instances !== false,
      ignore_models: ignoreModels,
      new_model_days: newModelDays,
    },
    profiles: raw.profiles,
    thresholds: raw.thresholds,
    size_threshold_shift: raw.size_threshold_shift ?? { small: 0, medium: 0, large: 0 },
    task_threshold_shift: raw.task_threshold_shift ?? {},
    est_tokens: raw.est_tokens,
    effort_token_multiplier: raw.effort_token_multiplier,
    input_share: raw.input_share ?? 0.85,
    default_effort_curve: raw.default_effort_curve,
    policy: {
      max_effort: raw.policy?.max_effort ?? "max",
      high_risk_min_prior: raw.policy?.high_risk_min_prior ?? 0,
      imputed_penalty: raw.policy?.imputed_penalty ?? 0.95,
      headroom_scale: raw.policy?.headroom_scale ?? 0.1,
      uncertainty_penalty: raw.policy?.uncertainty_penalty ?? 0.15,
      cost_log_span: raw.policy?.cost_log_span ?? 100,
      weak_prior_below: raw.policy?.weak_prior_below ?? 0.8,
      weak_max_effort: raw.policy?.weak_max_effort ?? "high",
      unknown_quota_assumption: raw.policy?.unknown_quota_assumption ?? 0.6,
      source_weight: raw.policy?.source_weight ?? { independent: 1, vendor: 0.6, derived: 0.4 },
      learning_prior_weight: raw.policy?.learning_prior_weight ?? 10,
      min_outcomes_for_learning: raw.policy?.min_outcomes_for_learning ?? 5,
      quota_margin: {
        auto: raw.policy?.quota_margin?.auto ?? 0.01,
        manual: raw.policy?.quota_margin?.manual ?? 0.03,
        per_hour: raw.policy?.quota_margin?.per_hour ?? 0.005,
        max: raw.policy?.quota_margin?.max ?? 0.1,
      },
    },
    learning: {
      mode: raw.learning?.mode ?? "shadow",
      expected_cost: raw.learning?.expected_cost ?? "shadow",
      bayesian: {
        prior_at_threshold: raw.learning?.bayesian?.prior_at_threshold ?? 0.85,
        prior_slope: raw.learning?.bayesian?.prior_slope ?? 8.0,
        sibling_weight: raw.learning?.bayesian?.sibling_weight ?? 0.35,
        sibling_max_n: raw.learning?.bayesian?.sibling_max_n ?? 5,
        fit_adjustment_scale: raw.learning?.bayesian?.fit_adjustment_scale ?? 0.75,
        decay_half_life_days: raw.learning?.bayesian?.decay_half_life_days ?? 60,
      },
      activation: {
        min_finished_attempts: raw.learning?.activation?.min_finished_attempts ?? 100,
        min_learned_cells: raw.learning?.activation?.min_learned_cells ?? 5,
        max_agreement_drop: raw.learning?.activation?.max_agreement_drop ?? 0.02,
        max_harmful_shift_rate: raw.learning?.activation?.max_harmful_shift_rate ?? 0.25,
        max_cost_ratio: raw.learning?.activation?.max_cost_ratio ?? 1.1,
        require_clean_failures: raw.learning?.activation?.require_clean_failures !== false,
      },
    },
    quota_forecast: {
      lookback_hours: raw.quota_forecast?.lookback_hours ?? 4,
      min_span_hours: raw.quota_forecast?.min_span_hours ?? 0.5,
      burn_pressure_multiplier: raw.quota_forecast?.burn_pressure_multiplier ?? 1.5,
      reserve_release_hours: raw.quota_forecast?.reserve_release_hours ?? 0.5,
      auto_budget: raw.quota_forecast?.auto_budget !== false,
      min_budget_samples: raw.quota_forecast?.min_budget_samples ?? 5,
      budget_prior_weight: raw.quota_forecast?.budget_prior_weight ?? 5,
    },
    task_benchmarks: raw.task_benchmarks,
    providers,
    pools,
    models,
    benchmarks,
    scores,
    benchmarks_as_of: String(bench?.as_of ?? ""),
    data_version: dataVersion(
      raw,
      Object.keys(benchmark_sources).length ? { ...bench, scores } : bench,
      catalog.catalog,
    ),
    catalog: {
      path: catalog.path,
      updated_at: catalog.catalog.updated_at,
      models: Object.keys(catalog.catalog.models).length,
      instances: Object.entries(catalog.catalog.instances ?? {}).map(([id, i]) => {
        const p = Object.values(providers).find((x) => x.providerInstanceId === id);
        return {
          id,
          driver: i.driver,
          status: i.status,
          source: i.source,
          models: i.models,
          selection: i.selection,
          checked_at: i.date,
          provider: p?.key ?? null,
          auto: !!p?.auto_instance,
        };
      }),
      benchmark_sources,
      inventory: catalog.catalog.inventory,
      discovery,
      questions,
      model_changes: changes.changes,
      warnings: catalogWarnings,
    },
  };
}

export function validateConfig(cfg: RouterConfig): string[] {
  const errors: string[] = [];
  const isEffort = (e: unknown): e is Effort => (EFFORTS as readonly unknown[]).includes(e);
  if (!(LANGUAGES as readonly string[]).includes(cfg.language))
    errors.push(`language must be ${LANGUAGES.join(" | ")}`);
  if (!(PROFILES as readonly string[]).includes(cfg.profile)) errors.push(`unknown profile ${cfg.profile}`);
  for (const p of PROFILES) if (!cfg.profiles?.[p]) errors.push(`profiles.${p} is missing`);
  for (const r of RISKS) if (typeof cfg.thresholds?.[r] !== "number") errors.push(`thresholds.${r} is missing`);
  for (const s of SIZES) if (typeof cfg.est_tokens?.[s] !== "number") errors.push(`est_tokens.${s} is missing`);
  for (const e of EFFORTS) {
    if (typeof cfg.effort_token_multiplier?.[e] !== "number") errors.push(`effort_token_multiplier.${e} is missing`);
    if (typeof cfg.default_effort_curve?.[e] !== "number") errors.push(`default_effort_curve.${e} is missing`);
  }
  if (!isEffort(cfg.policy.max_effort)) errors.push(`policy.max_effort is invalid`);
  if (!isEffort(cfg.policy.weak_max_effort)) errors.push(`policy.weak_max_effort is invalid`);
  for (const t of TASK_TYPES) {
    const w = cfg.task_benchmarks?.[t];
    if (!w || !Object.keys(w).length) {
      errors.push(`task_benchmarks.${t} is missing`);
      continue;
    }
    for (const b of Object.keys(w))
      if (!cfg.benchmarks[b]) errors.push(`task_benchmarks.${t} references unknown benchmark '${b}'`);
  }
  for (const [k, v] of Object.entries(cfg.policy.quota_margin))
    if (!(typeof v === "number" && v >= 0 && v <= 1)) errors.push(`policy.quota_margin.${k} must be within 0..1`);
  if (!(LEARNING_MODES as readonly string[]).includes(cfg.learning.mode))
    errors.push(`learning.mode must be ${LEARNING_MODES.join(" | ")}`);
  if (!(EXPECTED_COST_MODES as readonly string[]).includes(cfg.learning.expected_cost))
    errors.push(`learning.expected_cost must be ${EXPECTED_COST_MODES.join(" | ")}`);
  if (cfg.learning.bayesian) {
    const b = cfg.learning.bayesian;
    if (!(b.prior_at_threshold > 0 && b.prior_at_threshold < 1))
      errors.push(`learning.bayesian.prior_at_threshold must be in (0, 1)`);
    if (!(b.prior_slope >= 0)) errors.push(`learning.bayesian.prior_slope must be >= 0`);
    if (!(b.sibling_weight >= 0 && b.sibling_weight <= 1))
      errors.push(`learning.bayesian.sibling_weight must be within 0..1`);
    if (!(b.sibling_max_n >= 0)) errors.push(`learning.bayesian.sibling_max_n must be >= 0`);
    if (!(b.fit_adjustment_scale >= 0 && b.fit_adjustment_scale <= 2))
      errors.push(`learning.bayesian.fit_adjustment_scale must be within 0..2`);
    if (!(b.decay_half_life_days >= 0)) errors.push(`learning.bayesian.decay_half_life_days must be >= 0`);
  }
  if (cfg.learning.activation) {
    const a = cfg.learning.activation;
    if (!(a.min_finished_attempts >= 0)) errors.push(`learning.activation.min_finished_attempts must be >= 0`);
    if (!(a.min_learned_cells >= 0)) errors.push(`learning.activation.min_learned_cells must be >= 0`);
    if (!(a.max_agreement_drop >= 0 && a.max_agreement_drop <= 1))
      errors.push(`learning.activation.max_agreement_drop must be within 0..1`);
    if (!(a.max_harmful_shift_rate >= 0 && a.max_harmful_shift_rate <= 1))
      errors.push(`learning.activation.max_harmful_shift_rate must be within 0..1`);
    if (!(a.max_cost_ratio >= 0.5)) errors.push(`learning.activation.max_cost_ratio must be >= 0.5`);
  }
  if (!(cfg.quota_sync.max_age_minutes >= 0)) errors.push(`quota_sync.max_age_minutes must be >= 0`);
  if (!(cfg.quota_sync.timeout_ms > 0)) errors.push(`quota_sync.timeout_ms must be > 0`);
  if (!(cfg.catalog_sync.provisional_prior >= 0 && cfg.catalog_sync.provisional_prior <= 1))
    errors.push("catalog_sync.provisional_prior must be within 0..1");
  if (!(cfg.catalog_sync.timeout_ms > 0)) errors.push(`catalog_sync.timeout_ms must be > 0`);
  if (!(cfg.catalog_sync.max_price_change >= 0)) errors.push(`catalog_sync.max_price_change must be >= 0`);
  for (const k of ["interval_hours", "retry_after_error_hours", "stale_after_days"] as const)
    if (!(cfg.catalog_refresh[k] > 0)) errors.push(`catalog_refresh.${k} must be > 0`);
  if (!(cfg.catalog_sync.new_model_days >= 0)) errors.push(`catalog_sync.new_model_days must be >= 0`);
  if (
    !Array.isArray(cfg.catalog_sync.ignore_models) ||
    cfg.catalog_sync.ignore_models.some((p) => typeof p !== "string")
  )
    errors.push(`catalog_sync.ignore_models must be a list of glob patterns`);
  if (!(cfg.catalog_sync.t3_snapshot_max_age_days > 0))
    errors.push(`catalog_sync.t3_snapshot_max_age_days must be > 0`);
  if (
    !Array.isArray(cfg.catalog_sync.price_sources) ||
    cfg.catalog_sync.price_sources.some((s) => !(PRICE_SOURCES as readonly string[]).includes(s))
  )
    errors.push(`catalog_sync.price_sources must be a list of ${PRICE_SOURCES.join(" | ")}`);
  for (const p of Object.values(cfg.pools)) {
    if (!p.usage_sources.length || p.usage_sources.some((s) => !(USAGE_SOURCES as readonly string[]).includes(s)))
      errors.push(`pools.${p.key}.usage_source must be one of ${USAGE_SOURCES.join(" | ")} (or a list of them)`);
    else if (p.usage_sources.includes("none") && p.usage_sources.length > 1)
      errors.push(`pools.${p.key}.usage_source: 'none' cannot be combined with other sources`);
    if (p.usage_sources.includes("t3_snapshot") && !p.usage_instance) {
      const instances = poolInstances(cfg, p.key);
      if (instances.length !== 1)
        errors.push(
          `pools.${p.key}: usage_source t3_snapshot needs usage_instance (the pool's models run on ${instances.length ? instances.join(", ") : "no instance"})`,
        );
    }
    if (p.usage_sources.includes("antigravity_hub") && !p.usage_models?.some((m) => !m.startsWith("!")))
      errors.push(
        `pools.${p.key}: usage_source antigravity_hub needs usage_models (model label patterns of the pool's quota bucket)`,
      );
  }
  for (const p of Object.values(cfg.providers)) {
    if (!p.providerInstanceId) errors.push(`providers.${p.key}.providerInstanceId is missing`);
    if (!p.effort_option_id && !p.auto_instance) errors.push(`providers.${p.key}.effort_option_id is missing`);
  }
  const keys = new Set<string>();
  for (const m of cfg.models) {
    if (keys.has(m.key)) errors.push(`duplicate model key ${m.key}`);
    keys.add(m.key);
    const p = cfg.providers[m.provider];
    if (!p) errors.push(`models.${m.key}: unknown provider '${m.provider}'`);
    if (!cfg.pools[m.pool]) errors.push(`models.${m.key}: unknown pool '${m.pool}'`);
    if (!(m.prior >= 0 && m.prior <= 1)) errors.push(`models.${m.key}: prior must be within 0..1`);
    if (!m.efforts.length) errors.push(`models.${m.key}: efforts list is empty (set it in YAML or in the catalog)`);
    for (const e of m.efforts) {
      if (!isEffort(e)) errors.push(`models.${m.key}: unknown effort '${e}'`);
      else if (p && !p.effort_values[e]) errors.push(`models.${m.key}: provider '${p.key}' has no effort_values.${e}`);
    }
    if (!m.price || !Number.isFinite(m.price.input) || !Number.isFinite(m.price.output))
      errors.push(`models.${m.key}: price.input/output required (in YAML or in the catalog)`);
    for (const c of m.capabilities)
      if (!(NEEDS as readonly string[]).includes(c)) errors.push(`models.${m.key}: unknown capability '${c}'`);
    for (const f of m.pinned)
      if (!(PINNABLE_FIELDS as readonly string[]).includes(f))
        errors.push(`models.${m.key}: pinned must list ${PINNABLE_FIELDS.join(" | ")}, got '${f}'`);
    if (
      m.promo &&
      (!Number.isFinite(m.promo.price.input) ||
        !Number.isFinite(m.promo.price.output) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(m.promo.until))
    )
      errors.push(`models.${m.key}: promo needs price.input, price.output and until (YYYY-MM-DD)`);
  }
  for (const [family, entries] of Object.entries(cfg.scores)) {
    for (const b of Object.keys(entries))
      if (!cfg.benchmarks[b]) errors.push(`scores.${family}: unknown benchmark '${b}'`);
  }
  return errors;
}

/** Provider instances the pool's models run on (for usage_source t3_snapshot). */
export function poolInstances(cfg: Pick<RouterConfig, "models" | "providers">, pool: string): string[] {
  const ids = cfg.models
    .filter((m) => m.pool === pool)
    .map((m) => cfg.providers[m.provider]?.providerInstanceId)
    .filter((x): x is string => !!x);
  return [...new Set(ids)];
}
