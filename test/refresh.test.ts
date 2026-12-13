import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { readCatalog } from "../src/catalog.ts";
import { buildConfig } from "../src/config.ts";
import {
  LITELLM_URL,
  OPENROUTER_URL,
  parseCodexModelsCache,
  parseLiteLLM,
  parseOpenRouter,
  refreshCatalog,
  sourceIds,
  type RefreshDeps,
} from "../src/refresh.ts";
import type { RouterConfig } from "../src/types.ts";

const CONFIG = join(import.meta.dirname, "fixtures", "config");
const RAW = parse(readFileSync(join(CONFIG, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(CONFIG, "benchmarks.yaml"), "utf8"));

let cfg: RouterConfig;
before(async () => {
  cfg = buildConfig(structuredClone(RAW), BENCH, readCatalog(null), new Date());
});

const now = new Date("2026-11-19T12:00:00Z");
const or = (id: string, inUsd: number, outUsd: number) => ({
  id,
  pricing: { prompt: String(inUsd / 1e6), completion: String(outUsd / 1e6) },
});
const ll = (inUsd: number, outUsd: number, extra = {}) => ({
  input_cost_per_token: inUsd / 1e6,
  output_cost_per_token: outUsd / 1e6,
  mode: "chat",
  ...extra,
});

const OPENROUTER = {
  data: [
    or("openai/gpt-6.2-sol", 2, 10),
    or("openai/gpt-6.2-sol:batch", 1, 5),
    or("openai/gpt-6.2-sol-pro", 2, 10),
    or("anthropic/claude-sonnet-5.5", 2, 10),
    or("google/gemini-3.8-flash", 0.825, 4.125),
    or("google/gemini-4-argon", 2, 10),
  ],
};
const LITELLM = {
  sample_spec: ll(0, 0),
  "gpt-6.2-sol": ll(2, 10),
  "claude-sonnet-5-5": ll(2.2, 11),
  "gemini/gemini-3.8-flash": ll(0.75, 3.75),
  "gemini/gemini-4-argon": ll(2, 10),
  "text-embedding-x": ll(0.1, 0, { mode: "embedding" }),
};
const CODEX_CACHE = {
  fetched_at: "2026-11-18T09:00:00Z",
  models: [
    {
      slug: "gpt-6.2-sol",
      display_name: "GPT-6.2-Sol",
      visibility: "list",
      supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map((effort) => ({ effort })),
    },
    { slug: "gpt-reserve", visibility: "hide", supported_reasoning_levels: [{ effort: "low" }] },
  ],
};

function deps(home: string, responses: Record<string, unknown | Error>): RefreshDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    home,
    env: {},
    now: () => now,
    fetch: (async (url: string) => {
      calls.push(url);
      const r = responses[url];
      if (r instanceof Error) throw r;
      if (r === undefined) return new Response("", { status: 404 });
      return new Response(JSON.stringify(r), { status: 200 });
    }) as typeof fetch,
  };
}

function home(withCodex = true): string {
  const h = mkdtempSync(join(tmpdir(), "dispatch-refresh-"));
  if (withCodex) {
    mkdirSync(join(h, ".codex"));
    writeFileSync(join(h, ".codex", "models_cache.json"), JSON.stringify(CODEX_CACHE));
  }
  return h;
}

describe("D2: price sources", () => {
  it("maps config ids to OpenRouter and LiteLLM ids; source_ids overrides", () => {
    assert.deepEqual(sourceIds({ model: "claude-opus-5-5" }), {
      openrouter: "anthropic/claude-opus-5.5",
      litellm: "claude-opus-5-5",
    });
    assert.deepEqual(sourceIds({ model: "gpt-6.2-sol" }), { openrouter: "openai/gpt-6.2-sol", litellm: "gpt-6.2-sol" });
    assert.deepEqual(sourceIds({ model: "gemini-4-argon" }), {
      openrouter: "google/gemini-4-argon",
      litellm: "gemini/gemini-4-argon",
    });
    assert.deepEqual(sourceIds({ model: "x-1" }), { openrouter: null, litellm: null });
    assert.deepEqual(
      sourceIds({ model: "gpt-6.2-sol", source_ids: { openrouter: null, litellm: "azure/gpt-6.2-sol" } }),
      { openrouter: null, litellm: "azure/gpt-6.2-sol" },
    );
  });

  it("parses $/token into $/1M and skips :batch, -pro and non-chat entries", () => {
    const o = parseOpenRouter(OPENROUTER);
    assert.deepEqual(o.get("google/gemini-3.8-flash"), { input: 0.825, output: 4.125 });
    assert.ok(!o.has("openai/gpt-6.2-sol:batch") && !o.has("openai/gpt-6.2-sol-pro"));
    const l = parseLiteLLM(LITELLM);
    assert.deepEqual(l.get("gpt-6.2-sol"), { input: 2, output: 10 });
    assert.ok(!l.has("sample_spec") && !l.has("text-embedding-x"));
  });

  it("writes prices with source and date; LiteLLM has priority, disagreements are reported", async () => {
    const h = home();
    const path = join(h, "state", "catalog.json");
    const d = deps(h, { [OPENROUTER_URL]: OPENROUTER, [LITELLM_URL]: LITELLM });
    const report = await refreshCatalog(cfg, path, d);
    assert.deepEqual(report.sources.map((s) => `${s.source}:${s.status}`).sort(), [
      "codex-models-cache:ok",
      "litellm:ok",
      "openrouter:ok",
      "t3-snapshot:error",
    ]);
    const cat = readCatalog(path).catalog;
    assert.deepEqual(cat.models["gpt-6.2-sol"]["price.input"], {
      value: 2,
      source: "litellm",
      date: "2026-11-19",
      note: "openrouter: 2",
    });
    assert.equal(cat.models["gemini-3.8-flash"]["price.input"]?.value, 0.75);
    // 2.2 vs 2 is exactly 10 %: not a disagreement
    assert.equal(cat.models["claude-sonnet-5-5"]["price.input"]?.value, 2.2);
    assert.deepEqual(report.disagreements, []);
    // Models no source lists are reported as missing and get no entry.
    assert.ok(report.missing.some((m) => m.model === "claude-opus-5-5" && m.source === "litellm"));
    assert.equal(cat.models["claude-opus-5-5"], undefined);
  });

  it("a promo price matching `promo` is stored with its end date and does not replace the YAML price", async () => {
    const h = home();
    const path = join(h, "catalog.json");
    await refreshCatalog(cfg, path, deps(h, { [OPENROUTER_URL]: OPENROUTER, [LITELLM_URL]: LITELLM }));
    const entry = readCatalog(path).catalog.models["gemini-4-argon"]["price.input"];
    assert.equal(entry?.expires, "2026-11-30");
    assert.match(entry?.note ?? "", /promo price until 2026-11-30/);

    const raw = (await import("yaml")).parse(
      readFileSync(join(import.meta.dirname, "fixtures", "config", "router.yaml"), "utf8"),
    );
    const bench = (await import("yaml")).parse(
      readFileSync(join(import.meta.dirname, "fixtures", "config", "benchmarks.yaml"), "utf8"),
    );
    const during = buildConfig(raw, bench, readCatalog(path), now);
    assert.equal(during.models.find((m) => m.key === "gemini-4-argon")!.price.input, 4);
    // Only price warnings matter here; the small Codex cache fixture makes other Codex models "no longer listed" (D4).
    assert.deepEqual(
      during.catalog.warnings.filter((w) => !/no longer listed/.test(w)),
      [],
    );
    // After the promo ends the entry is expired: still not applied, and now it is a warning.
    const afterEnd = buildConfig(raw, bench, readCatalog(path), new Date("2026-12-02T00:00:00Z"));
    assert.equal(afterEnd.models.find((m) => m.key === "gemini-4-argon")!.price.input, 4);
    assert.ok(afterEnd.catalog.warnings.some((w) => /gemini-4-argon\.price\.input .*expired on 2026-11-30/.test(w)));
  });

  it("the same price after the promo end date is stored without expiry and is warned about as a >10 % change", async () => {
    const h = home();
    const path = join(h, "catalog.json");
    const later = new Date("2026-12-02T00:00:00Z");
    await refreshCatalog(cfg, path, {
      ...deps(h, { [OPENROUTER_URL]: OPENROUTER, [LITELLM_URL]: LITELLM }),
      now: () => later,
    });
    assert.equal(readCatalog(path).catalog.models["gemini-4-argon"]["price.input"]?.expires, undefined);
    const raw = (await import("yaml")).parse(
      readFileSync(join(import.meta.dirname, "fixtures", "config", "router.yaml"), "utf8"),
    );
    const bench = (await import("yaml")).parse(
      readFileSync(join(import.meta.dirname, "fixtures", "config", "benchmarks.yaml"), "utf8"),
    );
    const c = buildConfig(raw, bench, readCatalog(path), later);
    assert.equal(c.models.find((m) => m.key === "gemini-4-argon")!.price.input, 4);
    assert.ok(c.catalog.warnings.some((w) => /gemini-4-argon: price\.input 2 from litellm differs .* by 50%/.test(w)));
  });

  it("reports source disagreements above max_price_change", async () => {
    const h = home();
    const report = await refreshCatalog(
      cfg,
      join(h, "catalog.json"),
      deps(h, { [OPENROUTER_URL]: OPENROUTER, [LITELLM_URL]: { ...LITELLM, "gpt-6.2-sol": ll(3, 10) } }),
    );
    assert.deepEqual(report.disagreements, [
      { model: "gpt-6.2-sol", field: "price.input", values: { litellm: 3, openrouter: 2 } },
    ]);
  });

  it("a failing source does not fail the refresh and keeps its old entries", async () => {
    const h = home();
    const path = join(h, "catalog.json");
    await refreshCatalog(cfg, path, deps(h, { [OPENROUTER_URL]: OPENROUTER, [LITELLM_URL]: LITELLM }));
    const report = await refreshCatalog(
      cfg,
      path,
      deps(h, { [OPENROUTER_URL]: new Error("network down"), [LITELLM_URL]: { nothing: 1 } }),
    );
    assert.deepEqual(
      report.sources
        .filter((s) => s.status === "error" && s.source !== "t3-snapshot")
        .map((s) => s.source)
        .sort(),
      ["litellm", "openrouter"],
    );
    assert.equal(readCatalog(path).catalog.models["gpt-6.2-sol"]["price.input"]?.value, 2);
    assert.equal(report.changed.filter((c) => c.field.startsWith("price")).length, 0);
  });
});

describe("D3: Codex models cache", () => {
  it("parses listed models and their reasoning levels", () => {
    const { date, models } = parseCodexModelsCache(CODEX_CACHE);
    assert.equal(date, "2026-11-18T09:00:00Z");
    assert.deepEqual(models[0], {
      slug: "gpt-6.2-sol",
      label: "GPT-6.2-Sol",
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      hidden: false,
    });
    assert.equal(models[1].hidden, true);
  });

  it("stores efforts per Codex instance with the cache date; hidden models are skipped", async () => {
    const h = home();
    const path = join(h, "catalog.json");
    await refreshCatalog(cfg, path, deps(h, { [OPENROUTER_URL]: OPENROUTER, [LITELLM_URL]: LITELLM }));
    const cat = readCatalog(path).catalog;
    assert.deepEqual(cat.models["codex/gpt-6.2-sol"].efforts, {
      value: ["low", "medium", "high", "xhigh", "max", "ultra"],
      source: "codex-models-cache",
      date: "2026-11-18",
    });
    assert.equal(cat.models["codex/gpt-reserve"], undefined);
  });

  it("a missing cache is a source error, prices are still refreshed", async () => {
    const h = home(false);
    const path = join(h, "catalog.json");
    const report = await refreshCatalog(cfg, path, deps(h, { [OPENROUTER_URL]: OPENROUTER, [LITELLM_URL]: LITELLM }));
    assert.match(report.sources.find((s) => s.source === "codex-models-cache")!.error ?? "", /not found/);
    assert.equal(readCatalog(path).catalog.models["gpt-6.2-sol"]["price.input"]?.value, 2);
  });
});
