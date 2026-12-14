import { readFileSync } from "node:fs";
import { stamp } from "./state.ts";
// D8: T3 Code provider snapshots (~/.t3/caches/<instanceId>.json) as the main source of models and effort levels.
// T3 Code writes one snapshot per provider instance: status, checkedAt, models with their option descriptors
// (the effort option and its values) and usage limits. The format is internal to T3 Code and carries no
// compatibility guarantee, so parseT3Snapshot() checks the shape and rejects what it does not understand.
import { NEEDS, type Need, EFFORTS, type Effort, type ProviderConfig } from "./types.ts";

export interface T3SnapshotOption {
  id: string;
  type: string;
  values: string[];
  default?: string;
  /** Values T3 Code injects into the prompt instead of passing to the provider (Claude `ultrathink`). */
  promptInjected: string[];
  /** T3 Code's semantic role of the option; `reasoning` marks the effort control whatever its id. */
  role?: string;
}

export interface T3SnapshotModel {
  slug: string;
  name?: string;
  isCustom: boolean;
  capabilities: Need[];
  aliases: string[];
  options: T3SnapshotOption[];
}

export interface T3Snapshot {
  instanceId: string;
  driver: string;
  displayName?: string;
  status: string;
  enabled: boolean;
  checkedAt: string;
  /** Instances with the same continuation group share one account home, hence one quota. */
  groupKey?: string;
  models: T3SnapshotModel[];
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Validates and normalises one snapshot file; throws with a readable reason when the shape is not understood. */
export function parseT3Snapshot(body: any): T3Snapshot {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not a JSON object");
  const instanceId = str(body.instanceId);
  const driver = str(body.driver);
  if (!instanceId || !driver) throw new Error("no instanceId/driver (not a provider snapshot or unknown format)");
  const checkedAt = str(body.checkedAt);
  if (!checkedAt || Number.isNaN(Date.parse(checkedAt))) throw new Error("checkedAt is missing or not a date");
  if (!Array.isArray(body.models)) throw new Error("models is not a list");
  const models: T3SnapshotModel[] = [];
  for (const m of body.models) {
    const slug = str(m?.slug);
    if (!slug) continue;
    const options: T3SnapshotOption[] = [];
    for (const o of Array.isArray(m?.capabilities?.optionDescriptors) ? m.capabilities.optionDescriptors : []) {
      const id = str(o?.id);
      if (!id) continue;
      const choices = Array.isArray(o.options) ? o.options : [];
      options.push({
        id,
        type: str(o.type) ?? "unknown",
        values: choices.map((c: any) => str(c?.id)).filter((v: unknown): v is string => !!v),
        default: str(choices.find((c: any) => c?.isDefault)?.id),
        promptInjected: (Array.isArray(o.promptInjectedValues) ? o.promptInjectedValues : []).filter(
          (v: unknown): v is string => typeof v === "string",
        ),
        ...(str(o.role) ? { role: str(o.role) } : {}),
      });
    }
    models.push({
      slug,
      name: m.isCustom || !/^[\p{L}\d ._()\-+]{1,100}$/u.test(m.name ?? "") ? undefined : str(m.name),
      isCustom: m.isCustom === true,
      options,
      capabilities: NEEDS.filter((n) => m.capabilities?.[n] === true),
      aliases: Array.isArray(m.aliases) ? m.aliases.filter((a: unknown) => typeof a === "string") : [],
    });
  }
  return {
    instanceId,
    driver,
    displayName: str(body.displayName),
    status: str(body.status) ?? "unknown",
    enabled: body.enabled !== false,
    checkedAt,
    groupKey: str(body.continuation?.groupKey),
    models,
  };
}

/** Option ids that look like an effort control, in case a provider renames it (Antigravity `thought_level`). */
const EFFORT_LIKE = /effort|reasoning|thinking|thought/i;
/** An effort control: marked `role: reasoning` by T3 Code, or named like one. */
const isEffortLike = (o: T3SnapshotOption): boolean => o.role === "reasoning" || EFFORT_LIKE.test(o.id);

export interface MappedEfforts {
  efforts: Effort[];
  /** Provider values that are not effort levels the router can pass (prompt keywords, unknown values). */
  refused: Array<{ value: string; reason: string }>;
}

/** Provider option value → canonical effort: reverse of `effort_values`, else the value itself if it is canonical. */
export function mapEffortValues(
  values: string[],
  promptInjected: string[],
  provider: Pick<ProviderConfig, "effort_values">,
): MappedEfforts {
  const reverse = new Map<string, Effort>();
  for (const [canon, v] of Object.entries(provider.effort_values)) if (v) reverse.set(v, canon as Effort);
  const efforts: Effort[] = [];
  const refused: MappedEfforts["refused"] = [];
  for (const v of values) {
    if (promptInjected.includes(v)) {
      refused.push({ value: v, reason: "prompt keyword injected by T3 Code, not an effort level" });
      continue;
    }
    const canon = reverse.get(v) ?? ((EFFORTS as readonly string[]).includes(v) ? (v as Effort) : undefined);
    if (!canon) refused.push({ value: v, reason: "unknown effort value" });
    else if (!efforts.includes(canon)) efforts.push(canon);
  }
  efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  return { efforts, refused };
}

const SUFFIX = /^(.+)-(minimal|low|medium|high|xhigh|max)$/;

export interface SnapshotModelInfo {
  slug: string;
  label?: string;
  efforts: Effort[];
  /** Effort is chosen by model slug (Antigravity `gemini-3.8-flash-high`): effort → slug. */
  effortSlugs?: Partial<Record<Effort, string>>;
  /** Id of the option that carries effort for this model, if any. */
  effortOptionId?: string;
  refused: MappedEfforts["refused"];
}

export interface SnapshotAnalysis {
  models: SnapshotModelInfo[];
  /** Raw values of the effort option across models (prompt keywords excluded). */
  effortValues: string[];
  /** Effort option ids used by the models, most common first. */
  effortOptionIds: string[];
}

/**
 * Reads models and effort levels from a snapshot using the provider config of the same driver:
 * - the effort option is `effort_option_id`, or else an effort-like select option (reported as a mismatch);
 * - `<base>-<level>` slugs without an effort option become efforts of `<base>` with a slug per level.
 */
export function analyseSnapshot(
  snap: T3Snapshot,
  provider: Pick<ProviderConfig, "effort_option_id" | "effort_values">,
): SnapshotAnalysis {
  const models: SnapshotModelInfo[] = [];
  const optionIds = new Map<string, number>();
  const rawValues = new Set<string>();
  const bySuffix = new Map<string, Array<{ level: string; slug: string; name?: string }>>();
  for (const m of snap.models) {
    const selects = m.options.filter((o) => o.type === "select");
    const opt =
      selects.find((o) => o.id === provider.effort_option_id) ??
      selects.find((o) => o.role === "reasoning") ??
      selects.find((o) => EFFORT_LIKE.test(o.id));
    if (opt) {
      optionIds.set(opt.id, (optionIds.get(opt.id) ?? 0) + 1);
      for (const v of opt.values) if (!opt.promptInjected.includes(v)) rawValues.add(v);
      const { efforts, refused } = mapEffortValues(opt.values, opt.promptInjected, provider);
      models.push({ slug: m.slug, label: m.name, efforts, effortOptionId: opt.id, refused });
      continue;
    }
    const suffix = SUFFIX.exec(m.slug);
    if (suffix && !m.options.some(isEffortLike)) {
      bySuffix.set(suffix[1], [...(bySuffix.get(suffix[1]) ?? []), { level: suffix[2], slug: m.slug, name: m.name }]);
      continue;
    }
    models.push({ slug: m.slug, label: m.name, efforts: [], refused: [] });
  }
  // Slug-suffix families: a single suffixed slug is just a model name, not an effort family.
  for (const [base, variants] of bySuffix) {
    if (variants.length < 2) {
      for (const v of variants) models.push({ slug: v.slug, label: v.name, efforts: [], refused: [] });
      continue;
    }
    const { efforts, refused } = mapEffortValues(
      variants.map((v) => v.level),
      [],
      provider,
    );
    const effortSlugs: Partial<Record<Effort, string>> = {};
    for (const v of variants) {
      const canon = mapEffortValues([v.level], [], provider).efforts[0];
      if (canon) effortSlugs[canon] = v.slug;
    }
    const plain = models.find((x) => x.slug === base);
    const label = plain?.label ?? variants[0].name?.replace(/\s*\([^)]*\)\s*$/, "");
    if (plain) Object.assign(plain, { efforts, effortSlugs, refused });
    else models.push({ slug: base, label, efforts, effortSlugs, refused });
  }

  const effortOptionIds = [...optionIds.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  return { models, effortValues: [...rawValues], effortOptionIds };
}

/**
 * Differences between what a snapshot offers and the provider's `effort_option_id` / `effort_values`.
 * Runs at config load against the catalog copy of the snapshot, so a YAML edit is checked immediately.
 */
export function effortMismatches(
  instanceId: string,
  seen: { effort_option_ids: string[]; effort_values: string[] },
  provider: Pick<ProviderConfig, "key" | "effort_option_id" | "effort_values">,
): string[] {
  const out: string[] = [];
  if (!seen.effort_option_ids.length) return out;
  const where = `providers.${provider.key}`;
  if (!seen.effort_option_ids.includes(provider.effort_option_id))
    out.push(
      `${where}.effort_option_id is '${provider.effort_option_id}', T3 Code snapshot '${instanceId}' uses '${seen.effort_option_ids.join("', '")}'`,
    );
  const offered = new Set(seen.effort_values);
  const configured = Object.entries(provider.effort_values).filter(([, v]) => !!v) as Array<[Effort, string]>;
  const missing = configured.filter(([, v]) => !offered.has(v)).map(([e, v]) => `${e}: ${v}`);
  if (missing.length)
    out.push(`${where}.effort_values not offered by T3 Code snapshot '${instanceId}': ${missing.join(", ")}`);
  const known = new Set(configured.map(([, v]) => v));
  const extra = seen.effort_values.filter((v) => !known.has(v));
  if (extra.length)
    out.push(
      `T3 Code snapshot '${instanceId}' offers effort values missing in ${where}.effort_values: ${extra.join(", ")}`,
    );
  return out;
}

/** Glob (`*` only) with `!` for exclusion; a window passes if it matches an include (or there are none) and no exclude. */
export function matchesWindowPatterns(id: string, patterns: string[]): boolean {
  const re = (p: string) => new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
  const include = patterns.filter((p) => !p.startsWith("!"));
  const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  return (!include.length || include.some((p) => re(p).test(id))) && !exclude.some((p) => re(p).test(id));
}

const parsed = new Map<string, { stamp: string; value: T3Snapshot }>();
export function snapshotFile(path: string) {
  const key = stamp(path);
  const old = parsed.get(path);
  if (old && old.stamp === key) return old.value;
  const value = parseT3Snapshot(JSON.parse(readFileSync(path, "utf8")));
  if (parsed.size >= 128) parsed.clear();
  parsed.set(path, { stamp: key, value });
  return value;
}
