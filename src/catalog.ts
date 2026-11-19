// Catalog overlay: objective model data (prices, effort levels, labels) collected automatically from
// external sources and stored in <stateDir>/catalog.json, separately from the hand-edited YAML.
// Every field carries its own value, source and date. When the config is loaded, a value set in YAML
// (manual) always wins over the catalog; the catalog only fills fields that YAML leaves out.
// The router never rewrites YAML itself.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { EFFORTS, type Effort, type FieldOrigin, type ModelConfig, type ProviderConfig } from "./types.ts";

export const CATALOG_SCHEMA = 1;

/** Model fields the catalog may supply. */
export const CATALOG_FIELDS = ["price.input", "price.output", "efforts", "label"] as const;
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
} satisfies Record<CatalogField, z.ZodType>;

export interface CatalogEntry<T = unknown> {
  value: T;
  source: string;
  date: string;
  expires?: string;
  note?: string;
}
export type CatalogModel = Partial<Record<CatalogField, CatalogEntry>>;

export interface Catalog {
  schema: number;
  updated_at?: string;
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
    result.errors.push(`catalog ${path} is not valid JSON, ignored: ${(e as Error).message}`);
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
  if (typeof raw.updated_at === "string") result.catalog.updated_at = raw.updated_at;
  for (const [id, fields] of Object.entries<any>(raw.models ?? {})) {
    if (!fields || typeof fields !== "object") {
      result.errors.push(`catalog models.${id} must be an object`);
      continue;
    }
    const model: CatalogModel = {};
    for (const [field, value] of Object.entries<any>(fields)) {
      const schema = fieldSchemas[field as CatalogField];
      if (!schema) {
        result.errors.push(`catalog models.${id}: unknown field '${field}'`);
        continue;
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) {
        result.errors.push(`catalog models.${id}.${field}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "value"} ${i.message}`).join("; ")}`);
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
  writeFileSync(tmp, JSON.stringify(catalog, null, 2) + "\n");
  renameSync(tmp, path);
}

/** Sets one field of one catalog entry (in memory); `updated_at` follows the entry date. */
export function setCatalogField(catalog: Catalog, id: string, field: CatalogField, value: CatalogEntry): Catalog {
  (catalog.models[id] ??= {})[field] = value;
  if (!catalog.updated_at || value.date > catalog.updated_at) catalog.updated_at = value.date;
  return catalog;
}

const isExpired = (e: CatalogEntry, now: Date) => !!e.expires && e.expires.slice(0, 10) < now.toISOString().slice(0, 10);

/** Catalog entry for a model field: provider-specific key first, then the plain model id. */
function lookup(catalog: Catalog, providerInstanceId: string | undefined, model: string, field: CatalogField): CatalogEntry | undefined {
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

/**
 * Fills model fields that YAML leaves out from the catalog and records where every overlay field came from.
 * `yamlHas` tells which fields were set in YAML (manual values win). Mutates `models`; returns warnings.
 */
export function applyCatalog(
  models: ModelConfig[],
  yamlHas: Map<string, Set<CatalogField>>,
  providers: Record<string, ProviderConfig>,
  catalog: Catalog,
  now: Date,
): string[] {
  const warnings: string[] = [];
  for (const m of models) {
    const manual = yamlHas.get(m.key) ?? new Set<CatalogField>();
    const provider = providers[m.provider];
    const instance = provider?.providerInstanceId;
    const origin: Partial<Record<CatalogField, FieldOrigin>> = {};
    for (const field of CATALOG_FIELDS) {
      const e = lookup(catalog, instance, m.model, field);
      const usable = e && !isExpired(e, now) ? e : undefined;
      if (manual.has(field)) {
        // YAML wins; keep the catalog value visible so differences can be spotted.
        origin[field] = { source: "yaml", ...(usable ? { shadowed: { value: usable.value, ...originOf(usable) } } : {}) };
        continue;
      }
      if (!e) {
        origin[field] = { source: "default" };
        continue;
      }
      if (!usable) {
        warnings.push(`catalog ${m.model}.${field} (${e.source}) expired on ${e.expires}; not applied`);
        origin[field] = { source: "default", note: `catalog value from ${e.source} expired on ${e.expires}` };
        continue;
      }
      if (field === "efforts") {
        const values = usable.value as string[];
        // Only levels the router knows and the provider can pass on (effort_values); a catalog must not break the config.
        const ok = (v: string): v is Effort => (EFFORTS as readonly string[]).includes(v) && !!provider?.effort_values[v as Effort];
        const known = values.filter(ok);
        const dropped = values.filter((v) => !ok(v));
        if (!known.length) {
          warnings.push(`catalog ${m.model}.efforts (${e.source}) has no effort levels the router and provider know: ${values.join(", ")}`);
          origin[field] = { source: "default", note: `catalog efforts from ${e.source} unusable: ${values.join(", ")}` };
          continue;
        }
        m.efforts = known;
        origin[field] = originOf(usable, dropped.length ? { note: `levels unknown to the router or provider ignored: ${dropped.join(", ")}` } : {});
      } else if (field === "label") {
        m.label = usable.value as string;
        origin[field] = originOf(usable);
      } else {
        const side = field === "price.input" ? "input" : "output";
        m.price = { ...(m.price ?? { input: NaN, output: NaN }), [side]: usable.value as number };
        origin[field] = originOf(usable);
      }
    }
    m.origin = origin;
  }
  return warnings;
}
