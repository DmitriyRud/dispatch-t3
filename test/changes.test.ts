// D4: new and missing models. Snapshots are the real fixtures in test/fixtures/t3-caches.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { readCatalog, type Catalog } from "../src/catalog.ts";
import { unknownAvailable } from "../src/changes.ts";
import { buildConfig, validateConfig } from "../src/config.ts";
import {
  fromOpenRouterId,
  LITELLM_URL,
  markFirstSeen,
  OPENROUTER_URL,
  refreshCatalog,
  type RefreshDeps,
} from "../src/refresh.ts";
import type { RouterConfig } from "../src/types.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "t3-caches");
const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
const CONFIG = join(import.meta.dirname, "fixtures", "config");
const RAW = parse(readFileSync(join(CONFIG, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(CONFIG, "benchmarks.yaml"), "utf8"));
const raw = () => structuredClone(RAW);

const DAY1 = new Date("2026-11-20T08:00:00Z");
const DAY2 = new Date("2026-11-22T08:00:00Z");

let cfg: RouterConfig;
before(async () => {
  cfg = buildConfig(raw(), BENCH, readCatalog(null), new Date());
});

const or = (id: string, inUsd: number, outUsd: number) => ({
  id,
  pricing: { prompt: String(inUsd / 1e6), completion: String(outUsd / 1e6) },
});
const OPENROUTER = {
  data: [
    or("anthropic/claude-opus-5.5", 4, 20),
    or("google/gemini-3.8-flash", 0.825, 4.125),
    or("openai/gpt-oss-120b", 0.1, 0.5),
  ],
};

function setup() {
  const home = mkdtempSync(join(tmpdir(), "dispatch-changes-"));
  const t3 = join(home, "t3");
  mkdirSync(join(t3, "caches"), { recursive: true });
  const write = (name: string, body: unknown) =>
    writeFileSync(join(t3, "caches", `${name}.json`), JSON.stringify(body));
  let openrouter: unknown = OPENROUTER;
  const deps = (now: Date): RefreshDeps => ({
    home,
    env: { T3CODE_HOME: t3 },
    now: () => now,
    fetch: (async (url: string) =>
      url === OPENROUTER_URL
        ? new Response(JSON.stringify(openrouter))
        : url === LITELLM_URL
          ? new Response("{}")
          : new Response("", { status: 404 })) as typeof fetch,
  });
  const path = join(home, "catalog.json");
  return {
    write,
    setOpenRouter: (body: unknown) => (openrouter = body),
    refresh: (now: Date) => refreshCatalog(cfg, path, deps(now)),
    load: (now: Date, r = raw()) => buildConfig(r, BENCH, readCatalog(path), now),
    path,
  };
}

/** Claude snapshot with one more model, checked at `at`. */
function claudeWith(at: string, extra?: { slug: string; name: string }) {
  const s = fixture("claudeAgent");
  s.checkedAt = at;
  if (extra) s.models.push({ ...s.models[0], slug: extra.slug, name: extra.name, aliases: [] });
  return s;
}

describe("D4: first seen and baseline", () => {
  it("the first read of a source is the baseline; later additions are new", () => {
    const c: Catalog = {
      schema: 1,
      models: {},
      instances: {
        a: {
          driver: "x",
          status: "ready",
          models: ["m1"],
          effort_option_ids: [],
          effort_values: [],
          source: "t",
          date: "2026-11-20",
        },
      },
    };
    markFirstSeen(c, DAY1);
    assert.deepEqual(c.first_seen, { "a/m1": { at: DAY1.toISOString(), baseline: true } });
    c.instances!.a.models.push("m2");
    c.listings = { openrouter: { date: "2026-11-22", models: ["openai/gpt-7"] } };
    markFirstSeen(c, DAY2);
    const seen: Record<string, { at: string; baseline?: boolean }> = c.first_seen!;
    assert.deepEqual(seen["a/m2"], { at: DAY2.toISOString() });
    // OpenRouter is a group of its own: its first read is a baseline too.
    assert.equal(seen["openrouter/openai/gpt-7"].baseline, true);
  });

  it("maps OpenRouter ids to provider ids; other families are skipped", () => {
    assert.deepEqual(fromOpenRouterId("anthropic/claude-opus-5.5"), { vendor: "anthropic", model: "claude-opus-5-5" });
    assert.deepEqual(fromOpenRouterId("google/gemini-4-neon"), { vendor: "google", model: "gemini-4-neon" });
    assert.equal(fromOpenRouterId("openai/gpt-oss-120b")?.model, "gpt-oss-120b");
    assert.equal(fromOpenRouterId("google/gemma-4-31b-it"), undefined);
    assert.equal(fromOpenRouterId("openai/o3"), undefined);
  });
});

describe("D4: new models", () => {
  it("baseline models are listed with drafts but not warned about", async () => {
    const t = setup();
    t.write("claudeAgent", claudeWith("2026-11-20T07:00:00Z"));
    await t.refresh(DAY1);
    const c = t.load(DAY1);
    const opus48 = c.catalog.model_changes.new.find((n) => n.id === "claudeAgent/claude-opus-4-8")!;
    assert.equal(opus48.baseline, true);
    assert.equal(opus48.recent, false);
    assert.equal(opus48.provider, "claude");
    assert.ok(!c.catalog.warnings.some((w) => /New models/.test(w)));
    // Configured models are not "new".
    assert.ok(!c.catalog.model_changes.new.some((n) => n.model === "claude-opus-5-5"));
  });

  it("a model added later is warned about for new_model_days, with a draft that validates after supplying missing prices", async () => {
    const t = setup();
    t.write("claudeAgent", claudeWith("2026-11-20T07:00:00Z"));
    await t.refresh(DAY1);
    t.write("claudeAgent", claudeWith("2026-11-22T07:00:00Z", { slug: "claude-opus-6", name: "Claude Opus 6" }));
    await t.refresh(DAY2);
    const c = t.load(DAY2);
    const n = c.catalog.model_changes.new.find((x) => x.model === "claude-opus-6")!;
    assert.deepEqual(
      [n.source, n.instance, n.provider, n.label, n.baseline, n.recent],
      ["t3-snapshot", "claudeAgent", "claude", "Claude Opus 6", false, true],
    );
    assert.ok(
      c.catalog.warnings.some((w) => /New models not in config\/router\.yaml: claude-opus-6 \(claudeAgent\)/.test(w)),
    );

    const draft = parse(n.draft);
    assert.deepEqual(draft["claude-opus-6"], {
      provider: "claude",
      model: "claude-opus-6",
      label: "Claude Opus 6",
      family: "claude-opus-6",
      pool: "claude-pro",
      enabled: false,
      prior: 0.8,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      price: { input: null, output: null },
      capabilities: [],
    });
    const r = raw();
    r.models["claude-opus-6"] = draft["claude-opus-6"];
    assert.ok(validateConfig(t.load(DAY2, r)).some((e) => e.includes("price.input/output required")));
    r.models["claude-opus-6"].price = { input: 1, output: 2 };
    const pasted = t.load(DAY2, r);
    assert.deepEqual(validateConfig(pasted), []);
    assert.ok(!pasted.catalog.model_changes.new.some((x) => x.model === "claude-opus-6"));

    // After new_model_days it is still listed, but no longer a warning.
    const later = t.load(new Date("2026-12-10T08:00:00Z"));
    assert.equal(later.catalog.model_changes.new.find((x) => x.model === "claude-opus-6")?.recent, false);
    assert.ok(!later.catalog.warnings.some((w) => /New models/.test(w)));
  });

  it("ignore_models silences a model", async () => {
    const t = setup();
    t.write("claudeAgent", claudeWith("2026-11-20T07:00:00Z"));
    await t.refresh(DAY1);
    t.write("claudeAgent", claudeWith("2026-11-22T07:00:00Z", { slug: "claude-opus-6-image", name: "x" }));
    await t.refresh(DAY2);
    assert.ok(!t.load(DAY2).catalog.model_changes.new.some((x) => x.model === "claude-opus-6-image"));
  });

  it("OpenRouter: only models added after the baseline, mapped to a provider, with the source price", async () => {
    const t = setup();
    t.write("claudeAgent", claudeWith("2026-11-20T07:00:00Z"));
    await t.refresh(DAY1);
    t.setOpenRouter({
      data: [...OPENROUTER.data, or("google/gemini-5-neon", 1, 5), or("anthropic/claude-opus-4.8", 5, 25)],
    });
    await t.refresh(DAY2);
    const c = t.load(DAY2);
    const fromOr = c.catalog.model_changes.new.filter((x) => x.source === "openrouter");
    // claude-opus-4-8 is already listed by the Claude snapshot; gpt-oss-120b was in the baseline.
    assert.deepEqual(
      fromOr.map((x) => [x.model, x.provider, x.recent]),
      [["gemini-5-neon", "antigravity", true]],
    );
    assert.match(
      fromOr[0].draft,
      /model: gemini-5-neon {3}# from OpenRouter google\/gemini-5-neon; check the id in orchestrator_capabilities/,
    );
    assert.match(fromOr[0].draft, /pool: google-ai-pro\n/);
  });
});

describe("D4: missing models", () => {
  it("a configured model a fresh model list no longer has is a warning (enabled) or only listed (disabled)", async () => {
    const t = setup();
    const s = claudeWith("2026-11-20T07:00:00Z");
    s.models = s.models.filter((m: any) => m.slug !== "claude-haiku-5-5" && m.slug !== "claude-fable-5-2");
    t.write("claudeAgent", s);
    await t.refresh(DAY1);
    const c = t.load(DAY1);
    assert.deepEqual(
      c.catalog.model_changes.missing.map((m) => [m.model_key, m.enabled, m.checked.join()]),
      [
        ["claude-haiku-5-5", true, "t3-snapshot:claudeAgent"],
        ["claude-fable-5-2", false, "t3-snapshot:claudeAgent"],
      ],
    );
    assert.ok(
      c.catalog.warnings.some((w) =>
        /claude-haiku-5-5: model 'claude-haiku-5-5' is no longer listed by t3-snapshot:claudeAgent/.test(w),
      ),
    );
    assert.ok(!c.catalog.warnings.some((w) => /claude-fable-5-2/.test(w)));
    // Instances without a model list (Antigravity is disabled) are not checked.
    assert.ok(!c.catalog.model_changes.missing.some((m) => m.instance === "antigravity"));
  });
});

describe("D4: orchestrator_capabilities", () => {
  it("runnable models unknown to the config and the catalog are reported", async () => {
    const t = setup();
    t.write("claudeAgent", claudeWith("2026-11-20T07:00:00Z"));
    await t.refresh(DAY1);
    const c = t.load(DAY1);
    const available = [
      { providerInstanceId: "claudeAgent", model: "claude-opus-5-5" },
      { providerInstanceId: "claudeAgent", model: "claude-opus-4-8" },
      { providerInstanceId: "claudeAgent", model: "claude-opus-7" },
      { providerInstanceId: "cursor", model: "composer-2" },
      { providerInstanceId: "claudeAgent", model: "claude-x-image" },
    ];
    assert.deepEqual(
      unknownAvailable(available, c.providers, c.models, readCatalog(t.path).catalog, c.catalog_sync.ignore_models),
      ["claudeAgent/claude-opus-7"],
    );
    assert.deepEqual(unknownAvailable(undefined, c.providers, c.models, readCatalog(t.path).catalog), []);
  });
});
