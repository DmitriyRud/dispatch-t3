// D4: models that appeared in or disappeared from the sources, compared with config/router.yaml.
// New models are only shown (with a YAML draft), never added to the choice: prior, capabilities and the pool
// are judgements the user makes. Sources: T3 Code snapshots (D8), the Codex models cache, OpenRouter, and the
// `available` list of orchestrator_capabilities passed to recommend_executor.
import type { Catalog } from "./catalog.ts";
import { fromOpenRouterId } from "./refresh.ts";
import { matchesWindowPatterns } from "./t3snapshot.ts";
import { EFFORTS, type AvailableModel, type ModelConfig, type ProviderConfig } from "./types.ts";

export interface NewModel {
  /** `<instanceId>/<slug>` or `openrouter/<id>`. */
  id: string;
  /** t3-snapshot | codex-models-cache | openrouter */
  source: string;
  instance?: string;
  provider?: string;
  model: string;
  label?: string;
  first_seen: string;
  /** Already listed the first time the source was read. */
  baseline: boolean;
  /** First seen within catalog_sync.new_model_days (and not baseline): shown in recommendation warnings. */
  recent: boolean;
  /** Entry to paste under `models:` in config/router.yaml; values marked TODO need a decision. */
  draft: string;
}

export interface MissingModel {
  model_key: string;
  instance: string;
  model: string;
  enabled: boolean;
  /** Model lists of this instance that no longer contain the model. */
  checked: string[];
}

export interface ModelChanges {
  new: NewModel[];
  missing: MissingModel[];
}

export interface ChangeOptions {
  ignore: string[];
  newModelDays: number;
}

const VENDOR_DRIVER = { anthropic: "claudeAgent", openai: "codex", google: "antigravity" } as const;

const ignored = (model: string, patterns: string[]) =>
  patterns.length > 0 &&
  matchesWindowPatterns(
    model,
    patterns.filter((p) => !p.startsWith("!")),
  );

/** Most common pool among the provider's models: a starting point for the draft. */
function poolOf(models: ModelConfig[], provider: string): string | undefined {
  const count = new Map<string, number>();
  for (const m of models) if (m.provider === provider) count.set(m.pool, (count.get(m.pool) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

const yamlValue = (v: string) => (/^[\w.\-/ ]+$/.test(v) && !/^\d/.test(v) ? v : JSON.stringify(v));

export function yamlDraft(d: {
  key: string;
  provider?: string;
  model: string;
  label?: string;
  pool?: string;
  efforts?: string[];
  price?: { input?: number; output?: number };
  note?: string;
}): string {
  const price =
    d.price?.input !== undefined && d.price?.output !== undefined
      ? `{ input: ${d.price.input}, output: ${d.price.output} }`
      : "{ input: 0, output: 0 }   # TODO: price per 1M tokens";
  const lines = [
    `${yamlValue(d.key)}:`,
    `  provider: ${d.provider ?? "TODO"}`,
    `  model: ${yamlValue(d.model)}${d.note ? `   # ${d.note}` : ""}`,
    `  label: ${yamlValue(d.label ?? d.model)}`,
    `  family: ${yamlValue(d.model)}`,
    `  pool: ${d.pool ?? "TODO"}`,
    `  enabled: false                 # enable after checking the values below`,
    `  prior: 0.80                    # TODO: subjective tier 0..1`,
    `  efforts: [${(d.efforts?.length ? d.efforts : ["low", "medium", "high"]).join(", ")}]${d.efforts?.length ? "" : "   # TODO"}`,
    `  price: ${price}`,
    `  capabilities: []               # TODO: vision, long_context, terminal`,
  ];
  return lines.join("\n");
}

/**
 * Compares the model lists in the catalog with the configured models.
 * - New: listed by a source, not in the config, not matched by catalog_sync.ignore_models. Auto instances are skipped
 *   (their models are copies of the YAML provider). OpenRouter models already listed by a snapshot are not repeated.
 * - Missing: configured for an instance whose model list (fresh snapshot or Codex cache) does not contain it.
 */
export function modelChanges(
  providers: Record<string, ProviderConfig>,
  models: ModelConfig[],
  catalog: Catalog,
  now: Date,
  opts: ChangeOptions,
): { changes: ModelChanges; warnings: string[] } {
  const yamlProviders = Object.values(providers).filter((p) => !p.auto_instance);
  const byInstance = new Map(yamlProviders.map((p) => [p.providerInstanceId, p]));
  const yamlModels = models.filter((m) => !m.auto_instance);
  // Ids a configured model answers to on an instance (base slug and effort slugs).
  const configured = new Set<string>();
  const configuredAnywhere = new Set<string>();
  for (const m of yamlModels) {
    const inst = providers[m.provider]?.providerInstanceId;
    for (const id of [m.model, ...Object.values(m.effort_slugs ?? {})]) {
      configured.add(`${inst}/${id}`);
      configuredAnywhere.add(id);
    }
  }
  const seen = catalog.first_seen ?? {};
  const recentAfter = now.getTime() - opts.newModelDays * 86_400_000;
  const meta = (id: string) => {
    const s = seen[id];
    const baseline = s ? !!s.baseline : false;
    const at = s?.at ?? now.toISOString();
    return { first_seen: at, baseline, recent: !baseline && Date.parse(at) >= recentAfter };
  };
  const out: NewModel[] = [];
  const listedBySnapshot = new Set<string>();

  const add = (inst: string, slug: string, source: string) => {
    const p = byInstance.get(inst);
    if (!p || configured.has(`${inst}/${slug}`) || ignored(slug, opts.ignore)) return;
    if (out.some((x) => x.instance === inst && x.model === slug)) return;
    const entry = catalog.models[`${inst}/${slug}`] ?? {};
    const plain = catalog.models[slug] ?? {};
    const efforts = ((entry.efforts?.value as string[] | undefined) ?? []).filter(
      (e) => (EFFORTS as readonly string[]).includes(e) && p.effort_values[e as keyof typeof p.effort_values],
    );
    const key = configuredAnywhere.has(slug) ? `${p.key}-${slug}` : slug;
    out.push({
      id: `${inst}/${slug}`,
      source,
      instance: inst,
      provider: p.key,
      model: slug,
      label: entry.label?.value as string | undefined,
      ...meta(`${inst}/${slug}`),
      draft: yamlDraft({
        key,
        provider: p.key,
        model: slug,
        label: entry.label?.value as string | undefined,
        pool: poolOf(yamlModels, p.key),
        efforts,
        price: {
          input: plain["price.input"]?.value as number | undefined,
          output: plain["price.output"]?.value as number | undefined,
        },
      }),
    });
  };

  for (const [inst, i] of Object.entries(catalog.instances ?? {})) {
    if (i.status === "disabled") continue;
    for (const slug of i.models) {
      listedBySnapshot.add(slug);
      add(inst, slug, "t3-snapshot");
    }
  }
  for (const [name, l] of Object.entries(catalog.listings ?? {})) {
    if (!name.startsWith("codex-models-cache/")) continue;
    const inst = name.slice("codex-models-cache/".length);
    for (const slug of l.models) add(inst, slug, "codex-models-cache");
  }
  for (const id of catalog.listings?.openrouter?.models ?? []) {
    const conv = fromOpenRouterId(id);
    if (
      !conv ||
      configuredAnywhere.has(conv.model) ||
      listedBySnapshot.has(conv.model) ||
      ignored(conv.model, opts.ignore)
    )
      continue;
    const m = meta(`openrouter/${id}`);
    // Old OpenRouter models are no news: only those that appeared after the baseline are listed.
    if (m.baseline) continue;
    const p = yamlProviders.find((x) => x.driver_kind === VENDOR_DRIVER[conv.vendor]);
    const plain = catalog.models[conv.model] ?? {};
    out.push({
      id: `openrouter/${id}`,
      source: "openrouter",
      provider: p?.key,
      model: conv.model,
      ...m,
      draft: yamlDraft({
        key: conv.model,
        provider: p?.key,
        model: conv.model,
        pool: p ? poolOf(yamlModels, p.key) : undefined,
        price: {
          input: plain["price.input"]?.value as number | undefined,
          output: plain["price.output"]?.value as number | undefined,
        },
        note: `from OpenRouter ${id}; check the id in orchestrator_capabilities`,
      }),
    });
  }

  // ---- missing ----
  const missing: MissingModel[] = [];
  for (const m of yamlModels) {
    const inst = providers[m.provider]?.providerInstanceId;
    if (!inst) continue;
    const lists: Array<[string, string[]]> = [];
    const snap = catalog.instances?.[inst];
    if (snap && snap.status !== "disabled") lists.push([`t3-snapshot:${inst}`, snap.models]);
    const cache = catalog.listings?.[`codex-models-cache/${inst}`];
    if (cache) lists.push([`codex-models-cache:${inst}`, cache.models]);
    if (!lists.length) continue;
    const ids = [m.model, ...Object.values(m.effort_slugs ?? {})];
    if (lists.some(([, l]) => ids.some((id) => l.includes(id)))) continue;
    missing.push({
      model_key: m.key,
      instance: inst,
      model: m.model,
      enabled: m.enabled,
      checked: lists.map(([n]) => n),
    });
  }

  const warnings: string[] = [];
  const recent = out.filter((x) => x.recent);
  if (recent.length)
    warnings.push(
      `New models not in config/router.yaml: ${recent.map((x) => (x.instance ? `${x.model} (${x.instance})` : `${x.model} (OpenRouter)`)).join(", ")}. ` +
        "router_status.catalog.model_changes has a YAML draft for each; they are not recommended until added.",
    );
  for (const x of missing.filter((x) => x.enabled))
    warnings.push(
      `${x.model_key}: model '${x.model}' is no longer listed by ${x.checked.join(", ")}; T3 Code may be unable to run it`,
    );
  return { changes: { new: out, missing }, warnings };
}

/**
 * Runnable models from orchestrator_capabilities that neither the config nor any catalog model list knows.
 * Only instances of configured providers: drivers the router does not use (cursor, …) are not its business.
 */
export function unknownAvailable(
  available: AvailableModel[] | undefined,
  providers: Record<string, ProviderConfig>,
  models: ModelConfig[],
  catalog: Pick<Catalog, "instances" | "listings">,
  ignore: string[] = [],
): string[] {
  if (!available?.length) return [];
  const known = new Set<string>();
  for (const m of models) {
    const inst = providers[m.provider]?.providerInstanceId;
    for (const id of [m.model, ...Object.values(m.effort_slugs ?? {})]) known.add(`${inst}/${id}`);
  }
  for (const [inst, i] of Object.entries(catalog.instances ?? {})) for (const s of i.models) known.add(`${inst}/${s}`);
  for (const [name, l] of Object.entries(catalog.listings ?? {}))
    if (name.startsWith("codex-models-cache/"))
      for (const s of l.models) known.add(`${name.slice("codex-models-cache/".length)}/${s}`);
  const instances = new Set(Object.values(providers).map((p) => p.providerInstanceId));
  return [
    ...new Set(
      available
        .filter(
          (a) =>
            instances.has(a.providerInstanceId) &&
            !known.has(`${a.providerInstanceId}/${a.model}`) &&
            !ignored(a.model, ignore),
        )
        .map((a) => `${a.providerInstanceId}/${a.model}`),
    ),
  ];
}
