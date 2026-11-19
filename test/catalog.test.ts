import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { CATALOG_SCHEMA, emptyCatalog, readCatalog, setCatalogField, writeCatalog, type Catalog } from "../src/catalog.ts";
import { ROOT, buildConfig, validateConfig } from "../src/config.ts";

const now = new Date("2026-11-19T12:00:00Z");
const yaml = () => parse(readFileSync(join(ROOT, "config", "router.yaml"), "utf8"));
const bench = parse(readFileSync(join(ROOT, "config", "benchmarks.yaml"), "utf8"));
const loaded = (catalog: Catalog, errors: string[] = []) => ({ path: "/x/catalog.json", catalog, errors });
const build = (raw: any, catalog: Catalog) => buildConfig(raw, bench, loaded(catalog), now);
const model = (cfg: ReturnType<typeof build>, key: string) => cfg.models.find((m) => m.key === key)!;
const tmp = () => mkdtempSync(join(tmpdir(), "dispatch-catalog-"));

describe("Д1: catalog overlay", () => {
  it("a missing file is an empty catalog without errors", () => {
    const r = readCatalog(join(tmp(), "catalog.json"));
    assert.deepEqual(r.catalog.models, {});
    assert.deepEqual(r.errors, []);
  });

  it("write → read round-trip, updated_at follows the latest entry", () => {
    const path = join(tmp(), "sub", "catalog.json");
    const c = emptyCatalog();
    setCatalogField(c, "gpt-6.2-sol", "price.input", { value: 2, source: "openrouter", date: "2026-11-18" });
    setCatalogField(c, "gpt-6.2-sol", "price.output", { value: 10, source: "openrouter", date: "2026-11-19" });
    writeCatalog(path, c);
    const r = readCatalog(path);
    assert.deepEqual(r.errors, []);
    assert.equal(r.catalog.updated_at, "2026-11-19");
    assert.equal(r.catalog.models["gpt-6.2-sol"]["price.output"]?.value, 10);
  });

  it("broken JSON, wrong schema and bad entries are reported, the rest still applies", () => {
    const dir = tmp();
    writeFileSync(join(dir, "bad.json"), "{ nope");
    assert.match(readCatalog(join(dir, "bad.json")).errors[0], /not valid JSON/);
    writeFileSync(join(dir, "old.json"), JSON.stringify({ schema: 99, models: {} }));
    assert.match(readCatalog(join(dir, "old.json")).errors[0], /schema 99/);
    writeFileSync(
      join(dir, "mixed.json"),
      JSON.stringify({
        schema: CATALOG_SCHEMA,
        models: {
          "gpt-6.2-sol": {
            "price.input": { value: -1, source: "x", date: "2026-11-19" },
            "price.output": { value: 10, source: "x", date: "2026-11-19" },
            context: { value: 1, source: "x", date: "2026-11-19" },
          },
        },
      }),
    );
    const r = readCatalog(join(dir, "mixed.json"));
    assert.equal(r.errors.length, 2);
    assert.ok(r.errors.some((e) => /price\.input/.test(e)));
    assert.ok(r.errors.some((e) => /unknown field 'context'/.test(e)));
    assert.equal(r.catalog.models["gpt-6.2-sol"]["price.output"]?.value, 10);
  });

  it("a manual YAML value wins; the catalog value stays visible as shadowed", () => {
    const c = emptyCatalog();
    setCatalogField(c, "gemini-3.8-flash", "price.input", { value: 0.825, source: "openrouter", date: "2026-11-19" });
    const cfg = build(yaml(), c);
    const m = model(cfg, "gemini-3.8-flash");
    assert.equal(m.price.input, 0.75);
    assert.equal(m.origin?.["price.input"].source, "yaml");
    assert.deepEqual(m.origin?.["price.input"].shadowed, { value: 0.825, source: "catalog:openrouter", date: "2026-11-19" });
    assert.equal(m.origin?.["price.output"].source, "yaml");
    assert.equal(m.origin?.["price.output"].shadowed, undefined);
  });

  it("fields left out of YAML come from the catalog, with source and date", () => {
    const raw = yaml();
    delete raw.models["gpt-6.2-sol"].price;
    delete raw.models["gpt-6.2-sol"].efforts;
    delete raw.models["gpt-6.2-sol"].label;
    const c = emptyCatalog();
    setCatalogField(c, "gpt-6.2-sol", "price.input", { value: 2.5, source: "litellm", date: "2026-11-19" });
    setCatalogField(c, "gpt-6.2-sol", "price.output", { value: 12, source: "litellm", date: "2026-11-19" });
    setCatalogField(c, "gpt-6.2-sol", "efforts", { value: ["low", "medium", "high", "ultra"], source: "codex-models-cache", date: "2026-11-19" });
    setCatalogField(c, "gpt-6.2-sol", "label", { value: "GPT-6.2 Sol", source: "codex-models-cache", date: "2026-11-19" });
    const cfg = build(raw, c);
    assert.deepEqual(validateConfig(cfg), []);
    const m = model(cfg, "gpt-6.2-sol");
    assert.deepEqual(m.price, { input: 2.5, output: 12 });
    assert.deepEqual(m.efforts, ["low", "medium", "high"]);
    assert.equal(m.label, "GPT-6.2 Sol");
    assert.equal(m.origin?.["price.input"].source, "catalog:litellm");
    assert.equal(m.origin?.efforts.source, "catalog:codex-models-cache");
    assert.match(m.origin?.efforts.note ?? "", /ultra/);
    // Other models are untouched and remain manual.
    assert.equal(model(cfg, "gpt-6.2-astra").origin?.["price.input"].source, "yaml");
  });

  it("a provider-specific entry wins over the plain model id", () => {
    const raw = yaml();
    delete raw.models["ag-claude-sonnet-5-5"].efforts;
    delete raw.models["claude-sonnet-5-5"].efforts;
    const c = emptyCatalog();
    setCatalogField(c, "claude-sonnet-5-5", "efforts", { value: ["low", "medium", "high", "xhigh", "max"], source: "a", date: "2026-11-19" });
    setCatalogField(c, "antigravity/claude-sonnet-5-5", "efforts", { value: ["low", "high"], source: "b", date: "2026-11-19" });
    const cfg = build(raw, c);
    assert.deepEqual(model(cfg, "claude-sonnet-5-5").efforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(model(cfg, "ag-claude-sonnet-5-5").efforts, ["low", "high"]);
  });

  it("efforts the provider cannot pass on are dropped instead of breaking the config", () => {
    const raw = yaml();
    delete raw.models["gemini-3.8-flash"].efforts;
    const c = emptyCatalog();
    // Antigravity has no effort_values.max
    setCatalogField(c, "gemini-3.8-flash", "efforts", { value: ["low", "max"], source: "s", date: "2026-11-19" });
    const cfg = build(raw, c);
    assert.deepEqual(model(cfg, "gemini-3.8-flash").efforts, ["low"]);
    assert.deepEqual(validateConfig(cfg), []);
  });

  it("an expired promo price is not applied and is reported", () => {
    const raw = yaml();
    delete raw.models["gemini-4-argon"].price;
    const c = emptyCatalog();
    setCatalogField(c, "gemini-4-argon", "price.input", { value: 2, source: "openrouter", date: "2026-11-01", expires: "2026-11-18" });
    setCatalogField(c, "gemini-4-argon", "price.output", { value: 20, source: "openrouter", date: "2026-11-01" });
    const cfg = build(raw, c);
    assert.ok(cfg.catalog.warnings.some((w) => /gemini-4-argon\.price\.input .*expired on 2026-11-18/.test(w)));
    assert.equal(model(cfg, "gemini-4-argon").origin?.["price.input"].source, "default");
    assert.ok(validateConfig(cfg).some((e) => /gemini-4-argon: price\.input\/output required/.test(e)));
  });

  it("a promo price still in force applies and keeps its end date", () => {
    const raw = yaml();
    delete raw.models["gemini-4-argon"].price;
    const c = emptyCatalog();
    setCatalogField(c, "gemini-4-argon", "price.input", { value: 2, source: "openrouter", date: "2026-11-19", expires: "2026-11-30" });
    setCatalogField(c, "gemini-4-argon", "price.output", { value: 10, source: "openrouter", date: "2026-11-19", expires: "2026-11-30" });
    const cfg = build(raw, c);
    const m = model(cfg, "gemini-4-argon");
    assert.equal(m.price.input, 2);
    assert.equal(m.origin?.["price.input"].expires, "2026-11-30");
  });

  it("without YAML and catalog a missing price is a validation error", () => {
    const raw = yaml();
    delete raw.models["gpt-6.2-sol"].price;
    assert.ok(validateConfig(build(raw, emptyCatalog())).some((e) => /gpt-6\.2-sol: price/.test(e)));
  });
});
