// Materialise only targets backed by model-specific execution evidence. Keep incomplete
// discoveries separate from ModelConfig so they can never reach approval or cost estimation.
import { stringify } from "yaml";
import type { Catalog, CatalogField } from "./catalog.ts";
import { matchesWindowPatterns } from "./t3snapshot.ts";
import { EFFORTS, type ModelConfig, type PoolConfig, type ProviderConfig, type Need } from "./types.ts";

export interface DiscoveryEntry {
  instance: string;
  model: string;
  family: string;
  provider: string;
  pool: string;
  source: string;
  capabilities: Need[];
  aliases: string[];
  first_seen?: string;
  last_seen: string;
  price_date?: string;
  missing: string[];
  draft: string;
}

export function registerModels(
  providers: Record<string, ProviderConfig>,
  pools: Record<string, PoolConfig>,
  models: ModelConfig[],
  catalog: Catalog,
  ignore: string[],
  prior: number,
  now: Date,
  yamlHas: Map<string, Set<CatalogField>>,
): DiscoveryEntry[] {
  const entries: DiscoveryEntry[] = [];
  const seeds = models.filter((m) => !m.auto_instance);
  for (const [instance, seen] of Object.entries(catalog.instances ?? {})) {
    const p = Object.values(providers).find((v) => v.providerInstanceId === instance);
    if (!p || seen.driver !== p.driver_kind || seen.status !== "ready") continue;
    const template = Object.values(providers).find((v) => !v.auto_instance && v.driver_kind === seen.driver);
    const templatePools = new Set(
      seeds.filter((m) => m.provider === (p.auto_instance ? template?.key : p.key)).map((m) => m.pool),
    );
    const shared =
      template &&
      seen.group_key &&
      catalog.instances?.[template.providerInstanceId]?.status === "ready" &&
      seen.group_key === catalog.instances?.[template.providerInstanceId]?.group_key;
    const base = templatePools.size === 1 ? [...templatePools][0] : undefined;
    const group = seen.group_key && !template ? seen.group_key.slice(7) : undefined;
    const pool = base
      ? !p.auto_instance || shared
        ? base
        : `${base}@${instance}`
      : group
        ? `t3-group:${seen.driver}:${group}`
        : `t3@${instance}`;
    for (const slug of new Set(seen.models)) {
      if (
        models.some((m) => m.provider === p.key && m.model === slug) ||
        (ignore.length && matchesWindowPatterns(slug, ignore))
      )
        continue;
      const id = `${instance}/${slug}`;
      const local = catalog.models[id];
      const meta = seen.selection?.[slug];
      const option =
        meta?.option ??
        (!seen.selection && seen.effort_option_ids.length === 1 ? seen.effort_option_ids[0] : undefined);
      const slugs = local?.effort_slugs?.value as Record<string, string> | undefined;
      const efforts = EFFORTS.filter(
        (e) =>
          p.effort_values[e] &&
          (local?.efforts?.value as string[] | undefined)?.includes(e) &&
          (!slugs || slugs[e] === `${slug}-${e}`),
      );
      const priceIn = local?.["price.input"] ?? catalog.models[slug]?.["price.input"];
      const priceOut = local?.["price.output"] ?? catalog.models[slug]?.["price.output"];
      const known = seeds.find((m) => m.model === slug && m.enabled);
      const family = known?.family ?? slug;
      const capabilities = meta?.capabilities ?? [];
      const missing: string[] = [];
      if (!option && !slugs) missing.push("effort_option_id or effort_slugs");
      if (!efforts.length) missing.push("supported efforts");
      if (slugs && (local?.efforts?.value as string[] | undefined)?.some((e) => slugs[e] !== slug + "-" + e))
        missing.push("consistent effort slugs");
      const seeded = known && known.price.input > 0 && known.price.output > 0;
      const price = seeded ? { ...known.price } : { input: Number(priceIn?.value), output: Number(priceOut?.value) };
      if (
        !seeded &&
        (![priceIn, priceOut].every((v) => v && (!v.expires || v.expires >= now.toISOString().slice(0, 10))) ||
          !(price.input > 0 && price.output > 0) ||
          priceIn?.source !== priceOut?.source)
      )
        missing.push("USD price per million input/output tokens");
      const key = `${slug}@${instance}`;
      if (models.some((m) => m.key === key)) missing.push("unique model key");
      const poolConfig: PoolConfig = pools[pool] ?? {
        key: pool,
        label: p.label,
        windows: "",
        reserve: base ? (pools[base]?.reserve ?? 0) : 0,
        window_budget_usd: base ? (pools[base]?.window_budget_usd ?? 10) : 10,
        usage_source: "t3_snapshot",
        usage_sources: ["t3_snapshot"],
        usage_instance: instance,
      };
      const label = (local?.label?.value as string | undefined) ?? slug;
      const fields = {
        provider: p.key,
        model: slug,
        label,
        family,
        pool,
        prior: known?.prior ?? prior,
        efforts,
        capabilities,
      };
      const draft = stringify({
        providers: {
          [p.key]: {
            label: p.label,
            providerInstanceId: instance,
            driver_kind: p.driver_kind,
            effort_option_id: option || p.effort_option_id || "TODO",
            effort_values: p.effort_values,
            can_orchestrate: p.can_orchestrate,
          },
        },
        pools: {
          [pool]: {
            label: poolConfig.label,
            reserve: poolConfig.reserve,
            window_budget_usd: poolConfig.window_budget_usd,
            usage_source: poolConfig.usage_sources,
            usage_instance: poolConfig.usage_instance,
            usage_windows: poolConfig.usage_windows,
          },
        },
        models: { [key]: { ...fields, enabled: false, price: price.input > 0 && price.output > 0 ? price : "TODO" } },
      });
      entries.push({
        instance,
        model: slug,
        family,
        provider: p.key,
        pool,
        source: meta?.source ?? seen.source,
        capabilities,
        aliases: meta?.aliases ?? [],
        first_seen: catalog.first_seen?.[id]?.at,
        last_seen: seen.date,
        price_date: priceIn?.date,
        missing,
        draft,
      });
      if (missing.length) continue;
      pools[pool] = poolConfig;
      if (seeded) yamlHas.set(key, new Set(["price.input", "price.output"]));
      models.push({
        ...fields,
        key,
        enabled: true,
        price,
        effort_option_id: option,
        auto_instance: instance,
        provisional: !known,
        pinned: seeded && known.pinned.includes("price") ? ["price"] : [],
        fallback_only: false,
      });
    }
  }
  return entries;
}
