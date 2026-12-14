import { answerDiscovery } from "../src/questions.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { it } from "node:test";
import { sample, scenario } from "./helpers/discovery.ts";
import { maybeRefreshCatalog, runRefresh, refreshStatePath } from "../src/autorefresh.ts";
import { benchmarkPath } from "../src/benchcache.ts";
import { readCatalog } from "../src/catalog.ts";
import { reconcileLocal, LITELLM_URL, OPENROUTER_URL } from "../src/refresh.ts";
import { llmStatsUrl, TBENCH_URL } from "../src/benchdata.ts";

it("initializes once, reuses family results, caches misses and separates daily prices", async () => {
  const t = scenario();
  const sync = (models: ReturnType<typeof sample>[]) => reconcileLocal(t.load(), t.path, models, t.deps);
  const run = async () => {
    await maybeRefreshCatalog(t.load(), t.path, t.deps).done;
    return t.calls.splice(0);
  };
  sync([sample()]);
  assert.equal((await run()).length, 5);
  const c = t.load();
  assert.equal(c.scores.sample.swe_bench_pro.value, 78);
  assert.equal(c.scores.sample.webdev_arena.value, 1610);
  assert.equal(c.scores.sample.terminal_bench_4.value, 51);
  assert.equal(c.models.filter((m) => m.model === "sample").length, 1);
  assert.equal(sync([sample()]).changed, false);
  assert.deepEqual(await run(), []);
  sync([sample(), sample("sample", "unit2")]);
  assert.deepEqual(await run(), []);
  sync([sample("sample-2"), sample("sample-3")]);
  assert.deepEqual((await run()).sort(), [LITELLM_URL, OPENROUTER_URL].sort());
  assert.equal(t.load().scores["sample-2"].swe_bench_pro.value, 78);
  assert.equal(t.load().catalog.benchmark_sources!.swe_bench_pro.matches["sample-3"], null);
  sync([]);
  sync([sample()]);
  assert.deepEqual(await run(), []);
  t.advance(25);
  assert.deepEqual((await run()).sort(), [LITELLM_URL, OPENROUTER_URL].sort());
  t.bench.scores.sample = { swe_bench_pro: { value: 80, kind: "independent", date: "2026-11-30" } };
  assert.equal(t.load().scores.sample.swe_bench_pro.value, 80);
  assert.ok(t.calls.every((url) => !url.includes("sample") && !url.includes("unit")));
});

it("keeps manual benchmarks opt-in and preserves compatible scores on version changes and bad data", async () => {
  const t = scenario();
  t.raw.catalog_refresh.enabled = false;
  reconcileLocal(t.load(), t.path, [sample()], t.deps);
  assert.equal(maybeRefreshCatalog(t.load(), t.path, t.deps).status, "disabled");
  await runRefresh(t.load(), t.path, "manual", t.deps);
  assert.equal(t.calls.splice(0).length, 2);
  await runRefresh(t.load(), t.path, "manual", t.deps, true);
  assert.equal(t.calls.splice(0).length, 5);
  t.settings.title = "Terminal-Bench 5";
  t.settings.score = 1.2;
  await runRefresh(t.load(), t.path, "manual", t.deps, true);
  const c = t.load();
  assert.equal(c.catalog.benchmark_sources!.terminal_bench_4.review?.observed, "Terminal-Bench 5");
  assert.ok(c.catalog.benchmark_sources!.swe_bench_pro.review);
  assert.equal(c.scores.sample.swe_bench_pro.value, 78);
  t.bench.benchmarks.terminal_bench_4.sync.board = "Terminal-Bench 5";
  assert.equal(t.load().scores.sample.terminal_bench_4, undefined);
});

it("backs off per source, honors Retry-After, sanitizes errors and retries only incomplete boards", async () => {
  const t = scenario();
  reconcileLocal(t.load(), t.path, [sample()], t.deps);
  const base = t.deps.fetch;
  const swe = llmStatsUrl("swe-bench-pro");
  t.deps.fetch = async (url, opts) => {
    if (url === swe) return new Response(null, { status: 429, headers: { "Retry-After": "43200" } });
    if (url === TBENCH_URL) throw new DOMException("sensitive content", "TimeoutError");
    if (String(url).includes("huggingface")) return new Response("sensitive content");
    return base(url, opts);
  };
  await maybeRefreshCatalog(t.load(), t.path, t.deps).done;
  const st = t.load().catalog.benchmark_sources!;
  assert.match(st.swe_bench_pro.error!, /429/);
  assert.equal(st.terminal_bench_4.error, "timeout");
  assert.equal(st.webdev_arena.error, "invalid source data");
  for (const p of [benchmarkPath(t.path), refreshStatePath(t.path)])
    assert.doesNotMatch(readFileSync(p, "utf8"), /sensitive/);
  t.calls.length = 0;
  t.deps.fetch = base;
  t.advance(7);
  await maybeRefreshCatalog(t.load(), t.path, t.deps).done;
  assert.ok(t.calls.includes(TBENCH_URL));
  assert.ok(!t.calls.includes(swe));
  t.calls.length = 0;
  t.advance(6);
  await maybeRefreshCatalog(t.load(), t.path, t.deps).done;
  assert.deepEqual(t.calls, [swe]);
});

it("recovers abandoned refreshes and merges concurrent local changes after network I/O", async () => {
  const t = scenario();
  writeFileSync(refreshStatePath(t.path), JSON.stringify({ attempt_at: "2026-11-30T23:48:00Z" }));
  writeFileSync(t.path, "{");
  reconcileLocal(t.load(), t.path, [sample()], t.deps);
  const running = maybeRefreshCatalog(t.load(), t.path, t.deps);
  assert.equal(running.status, "started");
  await assert.rejects(runRefresh(t.load(), t.path, "manual", t.deps, true), /claimed/);
  reconcileLocal(t.load(), t.path, [sample("sample-2")], t.deps);
  await running.done;
  assert.deepEqual(readCatalog(t.path).catalog.instances?.unit.models, ["sample-2"]);
  assert.equal(t.calls.length, 5);
});

it("serializes two independent processes claiming the first enrichment", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { ROOT } = await import("../src/config.ts");
  const t = scenario();
  reconcileLocal(t.load(), t.path, [sample()], t.deps);
  const script = `
    import {scenario} from "./test/helpers/discovery.ts";
    import {maybeRefreshCatalog} from "./src/autorefresh.ts";
    const t=scenario();
    await maybeRefreshCatalog(t.load(),process.argv[1],t.deps).done;
    console.log(t.calls.length);
  `;
  const worker = () =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, t.path], { cwd: ROOT });
  const results = await Promise.all([worker(), worker()]);
  assert.deepEqual(results.map((r) => Number(r.stdout)).sort(), [0, 5]);
});

it("upgrades schema 1 offline, preserving prices and unrelated state, and applies exclusions", async () => {
  const { join } = await import("node:path");
  const t = scenario();
  const old = {
    schema: 1,
    models: {
      sample: {
        "price.input": { value: 2, source: "litellm", date: "2026-11-25" },
        "price.output": { value: 5, source: "litellm", date: "2026-11-25" },
      },
    },
  };
  writeFileSync(t.path, JSON.stringify(old));
  const db = join(t.home, "dispatch.db");
  writeFileSync(db, "unrelated state");
  t.raw.catalog_refresh.enabled = false;
  const list = [sample(), sample("sample-image"), sample("sample-2", "codex")];
  reconcileLocal(t.load(), t.path, list, t.deps);
  const c = t.load();
  assert.equal(c.models.find((m) => m.model === "sample")?.price.output, 5);
  assert.ok(!c.catalog.discovery.some((d) => d.model === "sample-image"));
  assert.equal(readFileSync(db, "utf8"), "unrelated state");
  t.raw.catalog_sync.auto_instances = false;
  assert.ok(!t.load().providers.unit);
  assert.equal(t.calls.length, 0);
});

it("uses fresh exact vendor matches only and holds large changes for review", async () => {
  const t = scenario();
  const list = [sample()];
  reconcileLocal(t.load(), t.path, list, t.deps);
  t.raw.catalog_sync.price_sources = ["litellm"];
  const cost = (n: number) => ({ input_cost_per_token: n / 1e6, output_cost_per_token: 3e-6 });
  t.deps.fetch = async () => Response.json({ "one/sample": cost(1), "two/sample": cost(2), "sample-preview": cost(1) });
  await runRefresh(t.load(), t.path, "manual", t.deps);
  assert.ok(!t.load().models.some((m) => m.model === "sample"));
  t.deps.fetch = async () => Response.json({ "one/sample": cost(1) });
  await runRefresh(t.load(), t.path, "manual", t.deps);
  assert.equal(t.load().models.find((m) => m.model === "sample")?.price.input, 1);
  t.deps.fetch = async () => Response.json({ "one/sample": cost(2) });
  const report = await runRefresh(t.load(), t.path, "manual", t.deps);
  assert.ok(report.warnings.some((w) => w.includes("max_price_change")));
  assert.equal(t.load().models.find((m) => m.model === "sample")?.price.input, 1);
});

it("queues newly supplied families during startup and makes no synchronous HTTP requests", async () => {
  const t = scenario();
  reconcileLocal(t.load(), t.path, undefined, t.deps);
  const first = maybeRefreshCatalog(t.load(), t.path, t.deps);
  assert.equal(t.calls.length, 0);
  reconcileLocal(t.load(), t.path, [sample()], t.deps);
  const queued = maybeRefreshCatalog(t.load(), t.path, t.deps);
  assert.equal(queued.status, "running");
  await first.done;
  const c = t.load();
  assert.ok(c.models.some((m) => m.model === "sample"));
  assert.equal(c.scores.sample.swe_bench_pro.value, 78);
  assert.equal(t.calls.filter((url) => url === TBENCH_URL).length, 1);
});

it("retains validated evidence on a conditional HTTP 304", async () => {
  const t = scenario();
  reconcileLocal(t.load(), t.path, [sample()], t.deps);
  await runRefresh(t.load(), t.path, "manual", t.deps, true);
  let conditional = 0;
  const original = t.deps.fetch;
  t.deps.fetch = async (url, options) => {
    if (new Headers(options?.headers).get("If-None-Match") === "test-v1") {
      conditional++;
      return new Response(null, { status: 304 });
    }
    return original(url, options);
  };
  await runRefresh(t.load(), t.path, "manual", t.deps, true);
  assert.equal(conditional, 2);
  assert.equal(t.load().scores.sample.swe_bench_pro.value, 78);
});

it("holds conflicting prices, saves an explicit answer and reuses it across refreshes", async () => {
  const t = scenario();
  const original = t.deps.fetch;
  let completion = "0.000006";
  t.deps.fetch = async (url, opts) =>
    url === OPENROUTER_URL
      ? Response.json({ data: [{ id: "vendor/sample", pricing: { prompt: "0.000002", completion } }] })
      : original(url, opts);
  reconcileLocal(t.load(), t.path, [sample(), sample("sample-2")], t.deps);
  assert.deepEqual(t.load().catalog.questions, []);
  await maybeRefreshCatalog(t.load(), t.path, t.deps).done;
  const c = t.load();
  const [q] = c.catalog.questions;
  assert.equal(q.reason, "conflict");
  assert.deepEqual(q.options, ["litellm", "openrouter", "exclude"]);
  assert.ok(!c.models.some((m) => m.model === "sample"));
  assert.ok(c.models.some((m) => m.model === "sample-2" && m.enabled));
  const load = async () => t.load();
  await assert.rejects(answerDiscovery(t.path, load, q.id, "wait"));
  await answerDiscovery(t.path, load, q.id, "openrouter");
  t.advance(25);
  await maybeRefreshCatalog(t.load(), t.path, t.deps).done;
  const next = t.load();
  assert.deepEqual(next.catalog.questions, []);
  const m = next.models.find((m) => m.model === "sample")!;
  assert.deepEqual(m.price, { input: 2, output: 6 });
  assert.equal(m.origin?.["price.input"]?.source, "catalog:openrouter");
  assert.equal(t.calls.filter((url) => url === TBENCH_URL).length, 1);
  completion = "0.000008";
  t.advance(25);
  await maybeRefreshCatalog(t.load(), t.path, t.deps).done;
  const revised = t.load().catalog.questions[0];
  assert.notEqual(revised.id, q.id);
  await assert.rejects(answerDiscovery(t.path, load, q.id, "litellm"));
  await answerDiscovery(t.path, load, revised.id, "exclude");
  t.deps.fetch = original;
  await runRefresh(t.load(), t.path, "manual", t.deps);
  assert.ok(!t.load().models.some((m) => m.model === "sample"));
});

it("keeps an exclusion after missing effort arrives while wait enables automatic registration", async () => {
  const t = scenario();
  const models = [sample(), sample("sample-2")];
  reconcileLocal(
    t.load(),
    t.path,
    models.map(({ model, driverKind, providerInstanceId }) => ({ model, driverKind, providerInstanceId })),
    t.deps,
  );
  const load = async () => t.load();
  const [a, b] = t.load().catalog.questions;
  assert.equal(a.reason, "effort");
  await answerDiscovery(t.path, load, a.id, "exclude");
  await answerDiscovery(t.path, load, b.id, "wait");
  reconcileLocal(t.load(), t.path, models, t.deps);
  await maybeRefreshCatalog(t.load(), t.path, t.deps).done;
  const c = t.load();
  assert.ok(!c.models.some((m) => m.model === "sample"));
  assert.ok(c.models.some((m) => m.model === "sample-2" && m.enabled));
  assert.deepEqual(c.catalog.questions, []);
});
