// Catalog overlay: objective model data (prices, effort levels, labels) collected automatically from
// external sources and stored in <stateDir>/catalog.json, separately from the hand-edited YAML.
// Every field carries its own value, source and date. YAML values are seeds that the catalog may replace
// (prices only within catalog_sync.max_price_change); fields listed in a model's `pinned` are manual and
// always win. The router never rewrites YAML itself. See applyCatalog() and src/refresh.ts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { effortMismatches, matchesWindowPatterns } from "./t3snapshot.ts";
import {
  EFFORTS,
  NEEDS,
  type Effort,
  type FieldOrigin,
  type ModelConfig,
  type PoolConfig,
  type ProviderConfig,
} from "./types.ts";

export const CATALOG_SCHEMA = 1;

/** Model fields the catalog may supply. */
export const CATALOG_FIELDS = ["price.input", "price.output", "efforts", "label", "effort_slugs"] as const;
export type CatalogField = (typeof CATALOG_FIELDS)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}/, "expected an ISO date");
const entry = <T extends z.ZodType>(value: T) =>
  z.object({
    value,
    /** Where the value came from, e.g. "openrouter", "litellm", "codex-models-cache". */
    source: z.string().min(1),
    /** When the value was read from the source. */
    date: isoDate,
    /** Value stops applying after this date (promotional prices). */
    expires: isoDate.optional(),
    note: z.string().optional(),
  });

const fieldSchemas = {
  "price.input": entry(z.number().nonnegative()),
  "price.output": entry(z.number().nonnegative()),
  efforts: entry(z.array(z.string()).min(1)),
  label: entry(z.string().min(1)),
  /** Effort chosen by model slug (Antigravity `gemini-3.8-flash-high`): canonical effort → slug. */
  effort_slugs: entry(z.record(z.string(), z.string().min(1))),
} satisfies Record<CatalogField, z.ZodType>;

export interface CatalogEntry<T = unknown> {
  value: T;
  source: string;
  date: string;
  expires?: string;
  note?: string;
}
export type CatalogModel = Partial<Record<CatalogField, CatalogEntry>>;

export const identifier = z
  .string()
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9._:-]{0,159}$/)
  .refine((v) => !(v in Object.prototype));
export const modelId = z
  .string()
  .max(240)
  .refine((v) => v.split("/").every((part) => identifier.safeParse(part).success));
export const groupHash = (value: string) =>
  /^sha256:[a-f0-9]{64}$/.test(value) ? value : "sha256:" + createHash("sha256").update(value).digest("hex");
const selectionSchema = z.object({
  option: identifier.optional(),
  source: z.enum(["available", "t3-snapshot", "codex-models-cache"]).optional(),
  capabilities: z.array(z.enum(NEEDS)),
  aliases: z.array(modelId).optional(),
});

/** A T3 Code provider instance as its snapshot (~/.t3/caches/<instanceId>.json) last showed it. */
export interface CatalogInstance {
  driver: string;
  selection?: Record<string, z.infer<typeof selectionSchema>>;
  label?: string;
  status: string;
  /** Continuation group: instances with the same key share an account home and therefore a quota pool. */
  group_key?: string;
  /** Model slugs the snapshot lists (slug-per-effort variants folded into their base slug). */
  models: string[];
  /** Effort option ids the models use and their raw values (prompt keywords excluded). */
  effort_option_ids: string[];
  effort_values: string[];
  source: string;
  /** checkedAt of the snapshot. */
  date: string;
}

const instanceSchema = z.object({
  driver: identifier,
  selection: z.record(modelId, selectionSchema).optional(),
  label: z.string().optional(),
  status: z.string(),
  group_key: z.string().min(1).transform(groupHash).optional(),
  models: z.array(modelId),
  effort_option_ids: z.array(identifier),
  effort_values: z.array(z.string()),
  source: z.string().min(1),
  date: isoDate,
});

/** A model list read from a source (D4): Codex models cache per instance, OpenRouter. */
export interface CatalogListing {
  date: string;
  models: string[];
}

/**
 * When a model id was first seen in a model list (D4). Key `<instanceId>/<slug>` (T3 Code snapshot, Codex cache)
 * or `openrouter/<id>`. `baseline` = it was already there the first time its source was read, so it is not "new".
 */
export interface FirstSeen {
  at: string;
  baseline?: boolean;
}

const listingSchema = z.object({ date: isoDate, models: z.array(z.string()) });
const firstSeenSchema = z.object({ at: isoDate, baseline: z.boolean().optional() });

export const runnableSchema = z.object({
  providerInstanceId: identifier,
  model: modelId,
  driverKind: identifier.optional(),
  canRunChildTask: z.boolean().optional(),
  effortOptionId: identifier.optional(),
  efforts: z.array(z.enum(EFFORTS)).optional(),
  capabilities: z.array(z.enum(NEEDS)).optional(),
});
const quoteSchema = z.object({ input: z.number().positive(), output: z.number().positive(), date: isoDate });
const pricesSchema = z.record(
  modelId,
  z.object({
    litellm: quoteSchema.optional(),
    openrouter: quoteSchema.optional(),
  }),
);
export const choiceSchema = z.enum(["litellm", "openrouter", "wait", "exclude"]);
const answersSchema = z.record(z.string().regex(/^[a-f0-9]{24}$/), choiceSchema);
const inventorySchema = z.object({
  version: z.literal(1),
  fingerprint: z.string(),
  checked_at: isoDate,
  expires_at: z.number().optional(),
  local: z.record(identifier, z.array(modelId)).optional(),
  runnable: z.array(runnableSchema).optional(),
  disabled: z.array(identifier),
  removed: z.array(z.object({ instance: identifier, model: modelId, last_seen: isoDate })).optional(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
});
export interface Catalog {
  quotes?: z.infer<typeof pricesSchema>;
  answers?: z.infer<typeof answersSchema>;
  inventory?: z.infer<typeof inventorySchema>;
  schema: number;
  updated_at?: string;
  /** Model lists of sources other than the snapshots: `codex-models-cache/<instanceId>`, `openrouter`. */
  listings?: Record<string, CatalogListing>;
  first_seen?: Record<string, FirstSeen>;
  /** T3 Code provider instances from snapshots (D8), keyed by instanceId. */
  instances?: Record<string, CatalogInstance>;
  /**
   * Keyed by model id as providers report it (`gpt-6.2-sol`), or by `providerInstanceId/model`
   * (`antigravity/claude-sonnet-5-5`) for provider-specific values such as effort levels.
   * The provider-specific entry wins over the plain one, field by field.
   */
  models: Record<string, CatalogModel>;
}

export interface LoadedCatalog {
  path: string | null;
  catalog: Catalog;
  /** Problems found while reading; affected entries are skipped, the rest still applies. */
  errors: string[];
}

export const emptyCatalog = (): Catalog => ({ schema: CATALOG_SCHEMA, models: {} });

/** Reads and validates the catalog. A missing file is an empty catalog; broken entries are dropped with an error. */
export function readCatalog(path: string | null): LoadedCatalog {
  const result: LoadedCatalog = { path, catalog: emptyCatalog(), errors: [] };
  if (!path || !existsSync(path)) return result;
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    result.errors.push(`catalog ${path} is not valid JSON, ignored`);
    return result;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    result.errors.push(`catalog ${path} must be a JSON object, ignored`);
    return result;
  }
  if (raw.schema !== CATALOG_SCHEMA) {
    result.errors.push(`catalog ${path} has schema ${JSON.stringify(raw.schema)}, expected ${CATALOG_SCHEMA}; ignored`);
    return result;
  }
  const prices = pricesSchema.safeParse(raw.quotes);
  if (prices.success) result.catalog.quotes = prices.data;
  const answers = answersSchema.safeParse(raw.answers);
  if (answers.success) result.catalog.answers = answers.data;
  const inv = inventorySchema.safeParse(raw.inventory);
  if (inv.success) result.catalog.inventory = inv.data;
  if (typeof raw.updated_at === "string") result.catalog.updated_at = raw.updated_at;
  for (const [key, schema] of [
    ["listings", listingSchema],
    ["first_seen", firstSeenSchema],
  ] as const) {
    if (raw[key] === undefined) continue;
    const out: Record<string, any> = {};
    for (const [id, v] of Object.entries<any>(raw[key] && typeof raw[key] === "object" ? raw[key] : {})) {
      const parsed = schema.safeParse(v);
      if (parsed.success) out[id] = parsed.data;
      else
        result.errors.push(
          `catalog ${key}.${id}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "value"} ${i.message}`).join("; ")}`,
        );
    }
    (result.catalog as any)[key] = out;
  }
  if (raw.instances !== undefined) {
    const instances: Record<string, CatalogInstance> = {};
    for (const [id, v] of Object.entries<any>(
      raw.instances && typeof raw.instances === "object" ? raw.instances : {},
    )) {
      const parsed = instanceSchema.safeParse(v);
      if (!identifier.safeParse(id).success) continue;
      if (parsed.success) instances[id] = { ...parsed.data, label: id };
      else
        result.errors.push(
          `catalog instances.${id}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "value"} ${i.message}`).join("; ")}`,
        );
    }
    result.catalog.instances = instances;
  }
  for (const [id, fields] of Object.entries<any>(raw.models ?? {})) {
    if (!fields || typeof fields !== "object") {
      result.errors.push(`catalog models.${id} must be an object`);
      continue;
    }
    if (id in Object.prototype) continue;
    const model: CatalogModel = {};
    for (const [field, value] of Object.entries<any>(fields)) {
      const schema = Object.hasOwn(fieldSchemas, field) && fieldSchemas[field as CatalogField];
      if (!schema) {
        result.errors.push(`catalog models.${id}: unknown field '${field}'`);
        continue;
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) {
        result.errors.push(
          `catalog models.${id}.${field}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "value"} ${i.message}`).join("; ")}`,
        );
        continue;
      }
      model[field as CatalogField] = parsed.data as CatalogEntry;
    }
    result.catalog.models[id] = model;
  }
  return result;
}

/** Atomically writes the catalog (temp file + rename), so readers never see a half-written file. */
export function writeCatalog(path: string, catalog: Catalog): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(catalog, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** Sets one field of one catalog entry (in memory); `updated_at` follows the entry date. */
export function setCatalogField(catalog: Catalog, id: string, field: CatalogField, value: CatalogEntry): Catalog {
  (catalog.models[id] ??= {})[field] = value;
  if (!catalog.updated_at || value.date > catalog.updated_at) catalog.updated_at = value.date;
  return catalog;
}

const isExpired = (e: CatalogEntry, now: Date) =>
  !!e.expires && e.expires.slice(0, 10) < now.toISOString().slice(0, 10);

/** Catalog entry for a model field: provider-specific key first, then the plain model id. */
function lookup(
  catalog: Catalog,
  providerInstanceId: string | undefined,
  model: string,
  field: CatalogField,
): CatalogEntry | undefined {
  const keys = providerInstanceId ? [`${providerInstanceId}/${model}`, model] : [model];
  for (const k of keys) {
    const e = catalog.models[k]?.[field];
    if (e) return e;
  }
  return undefined;
}

const originOf = (e: CatalogEntry, extra: Partial<FieldOrigin> = {}): FieldOrigin => ({
  source: `catalog:${e.source}`,
  date: e.date,
  ...(e.expires ? { expires: e.expires } : {}),
  ...extra,
});

const pinKey = (field: CatalogField) =>
  (field.startsWith("price.")
    ? "price"
    : field === "effort_slugs"
      ? "efforts"
      : field) as ModelConfig["pinned"][number];
const priceSide = (field: CatalogField) => (field === "price.input" ? "input" : "output");
const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;

/**
 * Applies the catalog to the models and records where every overlay field came from (`m.origin`).
 * - A field listed in the model's `pinned` keeps its YAML value; the catalog value is only shown in `shadowed`.
 * - Other YAML values are seeds: the catalog replaces them, except a price that changes by more than
 *   `maxPriceChange` (shown in a warning instead) or a temporary price with `expires` (never replaces a seed).
 * - Fields missing in YAML are filled from the catalog.
 * Expired entries are never applied. Mutates `models`; returns warnings.
 */
export function applyCatalog(
  models: ModelConfig[],
  yamlHas: Map<string, Set<CatalogField>>,
  providers: Record<string, ProviderConfig>,
  catalog: Catalog,
  now: Date,
  maxPriceChange = 0.1,
): string[] {
  const warnings: string[] = [];
  for (const m of models) {
    const inYaml = yamlHas.get(m.key) ?? new Set<CatalogField>();
    const provider = providers[m.provider];
    const instance = provider?.providerInstanceId;
    const origin: Partial<Record<CatalogField, FieldOrigin>> = {};
    for (const field of CATALOG_FIELDS) {
      const e = lookup(catalog, instance, m.model, field);
      if (field === "effort_slugs") {
        // No YAML seed; shown in the origin only when the catalog has it.
        if (!e || isExpired(e, now)) continue;
        if (m.pinned.includes("efforts")) {
          origin[field] = { source: "default", pinned: true, shadowed: { value: e.value, ...originOf(e) } };
          continue;
        }
        const slugs = Object.fromEntries(
          Object.entries(e.value as Record<string, string>).filter(([k]) => m.efforts.includes(k as Effort)),
        );
        if (Object.keys(slugs).length) {
          m.effort_slugs = slugs;
          origin[field] = originOf(e);
        }
        continue;
      }
      const seed = inYaml.has(field);
      const base: FieldOrigin = seed ? { source: "yaml" } : { source: "default" };
      if (!e) {
        origin[field] = base;
        continue;
      }
      if (isExpired(e, now)) {
        warnings.push(`catalog ${m.model}.${field} (${e.source}) expired on ${e.expires}; not applied`);
        origin[field] = { ...base, note: `catalog value from ${e.source} expired on ${e.expires}` };
        continue;
      }
      const shadowed = { value: e.value, ...originOf(e) };
      if (seed && m.pinned.includes(pinKey(field))) {
        origin[field] = { source: "yaml", pinned: true, shadowed };
        continue;
      }
      if (field === "efforts") {
        const values = e.value as string[];
        // Only levels the router knows and the provider can pass on (effort_values); a catalog must not break the config.
        const ok = (v: string): v is Effort =>
          (EFFORTS as readonly string[]).includes(v) && !!provider?.effort_values[v as Effort];
        const known = values.filter(ok);
        const dropped = values.filter((v) => !ok(v));
        if (!known.length) {
          warnings.push(
            `catalog ${m.model}.efforts (${e.source}) has no effort levels the router and provider know: ${values.join(", ")}`,
          );
          origin[field] = { ...base, shadowed, note: "no usable effort levels in the catalog" };
          continue;
        }
        const before = m.efforts;
        m.efforts = known;
        origin[field] = originOf(e, {
          ...(seed && before.join() !== known.join() ? { seed: before } : {}),
          ...(dropped.length
            ? { note: `levels unknown to the router or provider ignored: ${dropped.join(", ")}` }
            : {}),
        });
      } else if (field === "label") {
        const before = m.label;
        m.label = e.value as string;
        origin[field] = originOf(e, seed && before !== m.label ? { seed: before } : {});
      } else {
        const side = priceSide(field);
        const next = e.value as number;
        const current = m.price[side];
        if (seed) {
          const change = current > 0 ? Math.abs(next - current) / current : next === current ? 0 : Infinity;
          if (e.expires) {
            // A temporary (promo) price never replaces the regular one silently.
            origin[field] = { source: "yaml", shadowed, note: `temporary price until ${e.expires}, not applied` };
            continue;
          }
          if (change > maxPriceChange + 1e-9) {
            // Disabled models do not affect choices: the difference is only visible in router_status.
            if (m.enabled)
              warnings.push(
                `${m.key}: ${field} ${next} from ${e.source} differs from config/router.yaml (${current}) by ${pct(change)}, ` +
                  `more than ${pct(maxPriceChange)}; not applied. Check the price and update the YAML (or pin it).`,
              );
            origin[field] = {
              source: "yaml",
              shadowed,
              note: `differs by ${pct(change)}, above catalog_sync.max_price_change`,
            };
            continue;
          }
        }
        m.price = { ...m.price, [side]: next };
        origin[field] = originOf(e, seed && next !== current ? { seed: current } : {});
      }
    }
    m.origin = origin;
  }
  return warnings;
}

/**
 * D8: provider instances from T3 Code snapshots.
 * - For every configured provider whose instance has a snapshot, checks `effort_option_id` / `effort_values` against it.
 * - With `autoInstances`, an instance that is in the snapshots but not in YAML (a second account, `claude-work`) is added
 *   as a copy of the YAML provider with the same driver, together with the models of that provider the snapshot lists.
 *   Same continuation group as the YAML instance (same account home) → same pool; otherwise a pool of its own
 *   (`<pool>@<instanceId>`, no automatic usage source: the local Claude Code / Codex login belongs to the default account).
 * Runs before applyCatalog, so the added models get catalog values (prices, `<instanceId>/<slug>` efforts) too.
 * Mutates providers, pools, models and yamlHas; returns warnings.
 */
export function applyInstances(
  providers: Record<string, ProviderConfig>,
  pools: Record<string, PoolConfig>,
  models: ModelConfig[],
  yamlHas: Map<string, Set<CatalogField>>,
  catalog: Catalog,
  autoInstances = true,
  ignore: string[] = [],
): string[] {
  const warnings: string[] = [];
  const instances = catalog.instances ?? {};
  const yamlProviders = Object.values(providers);
  for (const p of yamlProviders) {
    const seen = instances[p.providerInstanceId];
    if (!seen || seen.status !== "ready") continue;
    if (seen.driver !== p.driver_kind)
      warnings.push(
        `providers.${p.key}: driver_kind is '${p.driver_kind}', T3 Code snapshot '${p.providerInstanceId}' has driver '${seen.driver}'`,
      );
    else warnings.push(...effortMismatches(p.providerInstanceId, seen, p));
  }
  if (!autoInstances) return warnings;
  const configured = new Set(yamlProviders.map((p) => p.providerInstanceId));
  for (const [id, seen] of Object.entries(instances)) {
    if (configured.has(id) || seen.status !== "ready") continue;
    const template = yamlProviders.find((p) => p.driver_kind === seen.driver);

    let key = id;
    while (Object.hasOwn(providers, key)) key = "t3:" + key;
    if (!template) {
      const observed = EFFORTS.filter(
        (e) =>
          seen.effort_values.includes(e) ||
          seen.models.some(
            (slug) =>
              !!(catalog.models[`${id}/${slug}`]?.effort_slugs?.value as Record<string, string> | undefined)?.[e],
          ),
      );
      providers[key] = {
        key,
        label: id,
        driver_kind: seen.driver,
        providerInstanceId: id,
        auto_instance: true,
        can_orchestrate: false,
        effort_option_id: seen.effort_option_ids.length === 1 ? seen.effort_option_ids[0] : "",
        effort_values: Object.fromEntries(observed.map((e) => [e, e])),
      };
      continue;
    }
    const provider: ProviderConfig = {
      ...template,
      key,
      label: seen.label ?? id,
      providerInstanceId: id,
      effort_values: { ...template.effort_values },
      auto_instance: true,
    };
    providers[key] = provider;
    warnings.push(...effortMismatches(id, seen, provider));
    const main = instances[template.providerInstanceId];
    const shared =
      !!seen.group_key && main?.status === "ready" && main.driver === seen.driver && seen.group_key === main.group_key;
    for (const m of models.filter((x) => x.provider === template.key && seen.models.includes(x.model))) {
      if (ignore.length && matchesWindowPatterns(m.model, ignore)) continue;
      let pool = m.pool;
      if (!shared && pools[m.pool]) {
        pool = `${m.pool}@${id}`;
        // The local Claude Code / Codex login belongs to the default account: read this one from its own snapshot.
        pools[pool] ??= {
          ...pools[m.pool],
          key: pool,
          label: `${pools[m.pool].label} (${provider.label})`,
          usage_source: "t3_snapshot",
          usage_sources: ["t3_snapshot"],
          usage_instance: id,
        };
      }
      const mkey = `${m.key}@${id}`;
      if (models.some((other) => other.key === mkey)) continue;
      models.push({
        ...m,
        effort_option_id: seen.selection?.[m.model]?.option,
        key: mkey,
        provider: key,
        pool,
        efforts: [...m.efforts],
        price: { ...m.price },
        auto_instance: id,
      });
      yamlHas.set(mkey, new Set(yamlHas.get(m.key)));
    }
  }
  return warnings;
}
