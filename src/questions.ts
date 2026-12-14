import { createHash } from "node:crypto";
import { readCatalog, writeCatalog, type Catalog } from "./catalog.ts";
import { locked, stamp } from "./state.ts";
import type { ModelConfig, PriceSource, RouterConfig } from "./types.ts";
import type { DiscoveryEntry } from "./runtime.ts";

type Choice = NonNullable<Catalog["answers"]>[string];
export interface DiscoveryQuestion {
  id: string;
  target: string;
  reason: "driver" | "effort" | "price" | "conflict" | "change";
  options: Choice[];
  prices?: Partial<Record<PriceSource, { input: number; output: number }>>;
}

const key = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);

// Evaluate against the latest evidence on every load. No edits to the seed or raw source observations.
export function reviewDiscovery(
  catalog: Catalog,
  entries: DiscoveryEntry[],
  models: ModelConfig[],
  sources: PriceSource[],
  limit: number,
) {
  const questions = new Map<string, DiscoveryQuestion>();
  const answers = catalog.answers ?? {};
  function missing(target: string, reason: "driver" | "effort" | "price") {
    const id = key(target, reason);
    if (!answers[id]) questions.set(id, { id, target, reason, options: ["wait", "exclude"] });
  }
  for (const [k, list] of Object.entries(catalog.listings ?? {}))
    if (k.startsWith("unresolved/")) for (const slug of list.models) missing(k.slice(11) + "/" + slug, "driver");
  for (const d of entries) {
    const target = d.instance + "/" + d.model;
    const m = models.find((x) => x.auto_instance === d.instance && x.model === d.model);
    const hold = (reason: string) => {
      if (m) models.splice(models.indexOf(m), 1);
      d.missing.push(reason);
    };
    if (
      answers[key(d.model, "excluded")] === "exclude" ||
      ["driver", "effort", "price"].some((reason) => answers[key(target, reason)] === "exclude")
    ) {
      hold("excluded by user");
      continue;
    }
    if (d.missing.some((s) => s.includes("effort"))) {
      missing(target, "effort");
      continue;
    }
    const quotes = catalog.quotes?.[d.model];
    if (!quotes) continue; // Give automatic enrichment the first chance.
    if (!m) {
      if (d.missing.some((s) => s.includes("price"))) missing(target, "price");
      continue;
    }
    if (!m.provisional) continue;
    const options = [...new Set(sources)].filter((s) => quotes[s]);
    const first = quotes[options[0]];
    if (!first) {
      hold("USD price per million input/output tokens");
      missing(target, "price");
      continue;
    }
    const differs = (a: number, b: number) => Math.abs(a - b) > limit * Math.min(a, b) + 1e-9;
    const conflict = options.some(
      (s) => differs(first.input, quotes[s]!.input) || differs(first.output, quotes[s]!.output),
    );
    const changed = differs(first.input, m.price.input) || differs(first.output, m.price.output);
    if (!conflict && !changed) continue;
    const prices = Object.fromEntries(options.map((s) => [s, { input: quotes[s]!.input, output: quotes[s]!.output }]));
    const reason = conflict ? "conflict" : "change";
    const id = key(d.model, reason, prices);
    const choice = answers[id];
    if (!choice) questions.set(id, { id, target: d.model, reason, prices, options: [...options, "exclude"] });
    if (choice === "exclude" || (choice !== "litellm" && choice !== "openrouter")) {
      if (conflict || choice === "exclude")
        hold(choice === "exclude" ? "excluded by user" : "conflicting public prices");
      continue;
    }
    const quote = quotes[choice];
    if (!quote) continue;
    m.price = { input: quote.input, output: quote.output };
    d.price_date = quote.date;
    for (const field of ["price.input", "price.output"] as const)
      (m.origin ??= {})[field] = { source: "catalog:" + choice, date: quote.date };
  }
  return [...questions.values()];
}

export async function answerDiscovery(path: string, load: () => Promise<RouterConfig>, id: string, choice: Choice) {
  const version = stamp(path);
  const cfg = await load();
  const q = cfg.catalog.questions.find((x) => x.id === id);
  if (!q?.options.includes(choice)) throw new Error("Unknown discovery question or invalid choice");
  return locked(path, () => {
    if (stamp(path) !== version) throw new Error("Catalog changed. Recheck router_status.catalog.questions.");
    const { catalog, errors } = readCatalog(path);
    if (errors.length) throw new Error("Cannot save a choice to an invalid catalog");
    (catalog.answers ??= {})[id] = choice;
    if (choice === "exclude" && q.prices) catalog.answers[key(q.target, "excluded")] = "exclude";
    writeCatalog(path, catalog);
    return { id, choice };
  });
}
