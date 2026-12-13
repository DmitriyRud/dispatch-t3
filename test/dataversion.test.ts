// D7: data version in the decision journal.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { parse } from "yaml";
import { emptyCatalog, readCatalog, setCatalogField } from "../src/catalog.ts";
import { buildConfig, dataVersion } from "../src/config.ts";
import { routeTask } from "../src/router.ts";
import { Store, changedParts, poolStatuses } from "../src/store.ts";
import type { RouterConfig, TaskInput } from "../src/types.ts";

const CONFIG = join(import.meta.dirname, "fixtures", "config");
const RAW = parse(readFileSync(join(CONFIG, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(CONFIG, "benchmarks.yaml"), "utf8"));
const raw = () => structuredClone(RAW);
const now = new Date("2026-11-20T12:00:00Z");
const bugfix: TaskInput = { task_summary: "fix", task_type: "bugfix", size: "small", risk: "normal" };

describe("D7: data version", () => {
  it("is stable for equal data and changes with the part that changed", () => {
    const a = dataVersion(RAW, BENCH, emptyCatalog());
    assert.deepEqual(dataVersion(raw(), structuredClone(BENCH), emptyCatalog()), a);
    assert.match(a.id, /^[0-9a-f]{12}$/);
    assert.equal(a.benchmarks_as_of, String(BENCH.as_of));
    // Key order and YAML formatting do not matter; values do.
    const reordered = Object.fromEntries(Object.entries(raw()).reverse());
    assert.equal(dataVersion(reordered, BENCH, emptyCatalog()).id, a.id);
    const r = raw();
    r.models["gpt-6.2-sol"].prior = 0.91;
    const b = dataVersion(r, BENCH, emptyCatalog());
    assert.notEqual(b.id, a.id);
    assert.deepEqual(changedParts(a, b), ["config"]);
  });

  it("the catalog part ignores refresh bookkeeping but not model values", () => {
    const base = dataVersion(RAW, BENCH, emptyCatalog());
    const cat = emptyCatalog();
    cat.updated_at = "2026-11-20T00:00:00Z";
    cat.first_seen = { "codex/gpt-x": { at: "2026-11-20T00:00:00Z", baseline: true } };
    cat.listings = { openrouter: { date: "2026-11-20", models: ["openai/gpt-x"] } };
    const bookkeeping = dataVersion(RAW, BENCH, cat);
    assert.equal(bookkeeping.catalog, base.catalog);
    assert.equal(bookkeeping.id, base.id);
    assert.equal(bookkeeping.catalog_updated_at, "2026-11-20T00:00:00Z");
    setCatalogField(cat, "gpt-6.2-sol", "price.input", { value: 2.2, source: "litellm", date: "2026-11-20" });
    assert.deepEqual(changedParts(base, dataVersion(RAW, BENCH, cat)), ["catalog"]);
  });

  it("buildConfig carries it; router_status and every decision record it", () => {
    const cfg = buildConfig(raw(), BENCH, readCatalog(null), now);
    assert.deepEqual(cfg.data_version, dataVersion(RAW, BENCH, emptyCatalog()));
    const store = new Store(mkdtempSync(join(tmpdir(), "dispatch-dv-")));
    const rec = routeTask(cfg, bugfix, {
      now,
      pools: poolStatuses(cfg, store.readState(), now),
      stats: {},
      decisionId: "d1",
    });
    store.recordDecision(rec, cfg, now);
    assert.deepEqual(store.getDecision("d1")?.data_version, cfg.data_version);
  });
});

describe("D7: pilot analysis", () => {
  /** Three decisions for the same task class: new data in between, then a change with the same data. */
  function journal() {
    const store = new Store(mkdtempSync(join(tmpdir(), "dispatch-dv-")));
    const decide = (c: RouterConfig, id: string, at: Date) => {
      const rec = routeTask(c, bugfix, {
        now: at,
        pools: poolStatuses(c, store.readState(), at),
        stats: {},
        decisionId: id,
      });
      store.recordDecision(rec, c, at);
      return rec.candidates[0];
    };
    const c1 = buildConfig(raw(), BENCH, readCatalog(null), now);
    const first = decide(c1, "d1", new Date("2026-11-20T10:00:00Z"));
    decide(c1, "d1b", new Date("2026-11-20T10:30:00Z"));
    // New data: the first choice is disabled in YAML.
    const r = raw();
    const firstKey = Object.keys(r.models).find((k) => k === first.model_key)!;
    r.models[firstKey].enabled = false;
    const c2 = buildConfig(r, BENCH, readCatalog(null), now);
    const second = decide(c2, "d2", new Date("2026-11-20T11:00:00Z"));
    // Same data, but the second choice's pool is rate-limited: the choice changes for another reason.
    store.updatePool(c2.models.find((m) => m.key === second.model_key)!.pool, {
      rate_limited_until: "2026-11-21T00:00:00Z",
    });
    decide(c2, "d3", new Date("2026-11-20T12:00:00Z"));
    return { store, c1, c2 };
  }

  it("data versions in order with what changed", () => {
    const { store, c1, c2 } = journal();
    const v = store.dataVersions();
    assert.deepEqual(
      v.map((x) => [x.id, x.decisions, x.changed]),
      [
        [c1.data_version.id, 2, []],
        [c2.data_version.id, 2, ["config"]],
      ],
    );
    assert.equal(v[0].first_at, "2026-11-20T10:00:00.000Z");
    assert.equal(v[0].last_at, "2026-11-20T10:30:00.000Z");
  });

  it("recommendation changes say whether the data changed in between", () => {
    const { store } = journal();
    const ch = store.recommendationChanges();
    assert.deepEqual(
      ch.map((x) => [x.task_class, x.from.decision_id, x.to.decision_id, x.cause, x.changed]),
      [
        ["bugfix/small/normal/-/balanced", "d2", "d3", "same_data", []],
        ["bugfix/small/normal/-/balanced", "d1b", "d2", "data_changed", ["config"]],
      ],
    );
  });

  it("decisions from before schema v3 have no version: cause unknown", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-dv-"));
    const db = new DatabaseSync(join(dir, "dispatch.db"));
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '2');
      CREATE TABLE decisions (decision_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, task_type TEXT, size TEXT, risk TEXT, profile TEXT,
        threshold REAL, task TEXT NOT NULL, candidates TEXT NOT NULL, excluded TEXT NOT NULL DEFAULT '[]', warnings TEXT NOT NULL DEFAULT '[]',
        benchmarks_as_of TEXT, shadow TEXT);
      INSERT INTO decisions (decision_id, created_at, task, profile, candidates) VALUES
        ('old', '2026-11-19T10:00:00Z', '{"task_type":"bugfix","size":"small","risk":"normal"}', 'balanced', '[{"model_key":"gpt-6.2-sol","effort":"low"}]');`);
    db.close();
    const store = new Store(dir);
    const cols = (store.db.prepare("PRAGMA table_info(decisions)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes("data_version"));
    const cfg = buildConfig(raw(), BENCH, readCatalog(null), now);
    const rec = routeTask(cfg, bugfix, {
      now,
      pools: poolStatuses(cfg, store.readState(), now),
      stats: {},
      decisionId: "new",
    });
    rec.candidates[0] = { ...rec.candidates[0], model_key: "claude-sonnet-5-5" };
    store.recordDecision(rec, cfg, now);
    assert.equal(store.getDecision("old")?.data_version, undefined);
    assert.deepEqual(
      store.recommendationChanges().map((x) => x.cause),
      ["unknown"],
    );
    assert.deepEqual(
      store.dataVersions().map((x) => x.decisions),
      [1],
    );
  });
});
