// D5: background catalog refresh.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import {
  maybeRefreshCatalog,
  readRefreshState,
  refreshDue,
  refreshStatus,
  refreshStatePath,
  runRefresh,
} from "../src/autorefresh.ts";
import { readCatalog } from "../src/catalog.ts";
import { buildConfig } from "../src/config.ts";
import { LITELLM_URL, OPENROUTER_URL, type RefreshDeps } from "../src/refresh.ts";
import type { RouterConfig } from "../src/types.ts";

const CONFIG = join(import.meta.dirname, "fixtures", "config");
const RAW = parse(readFileSync(join(CONFIG, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(CONFIG, "benchmarks.yaml"), "utf8"));

let cfg: RouterConfig;
before(async () => {
  cfg = buildConfig(structuredClone(RAW), BENCH, readCatalog(null), new Date());
});

const T0 = new Date("2026-11-20T08:00:00Z");
const hours = (h: number) => new Date(T0.getTime() + h * 3_600_000);
const iso = (d: Date) => d.toISOString();

const or = (id: string, inUsd: number, outUsd: number) => ({
  id,
  pricing: { prompt: String(inUsd / 1e6), completion: String(outUsd / 1e6) },
});

/** Network: prices ok or every request failing. No ~/.t3 and no ~/.codex in this home, so those sources fail. */
function deps(now: () => Date, network: "ok" | "down"): RefreshDeps & { home: string } {
  const home = mkdtempSync(join(tmpdir(), "dispatch-autorefresh-"));
  return {
    home,
    env: {},
    now,
    fetch: (async (url: string) => {
      if (network === "down") throw new Error("network down");
      if (url === OPENROUTER_URL) return new Response(JSON.stringify({ data: [or("openai/gpt-6.2-sol", 2, 10)] }));
      if (url === LITELLM_URL)
        return new Response(
          JSON.stringify({ "gpt-6.2-sol": { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, mode: "chat" } }),
        );
      return new Response("", { status: 404 });
    }) as typeof fetch,
  };
}

describe("D5: when a refresh is due", () => {
  it("follows the interval after a run that refreshed something", () => {
    assert.equal(refreshDue(cfg, {}, T0).status, "due");
    const done = { attempt_at: iso(T0), finished_at: iso(T0), ok_at: iso(T0), status: "partial" as const };
    assert.deepEqual(refreshDue(cfg, done, hours(23)), { status: "fresh", next_at: iso(hours(24)) });
    assert.equal(refreshDue(cfg, done, hours(24)).status, "due");
  });

  it("backs off after a run where every source failed", () => {
    const failed = { attempt_at: iso(T0), finished_at: iso(T0), status: "error" as const };
    assert.deepEqual(refreshDue(cfg, failed, hours(5)), { status: "backoff", next_at: iso(hours(6)) });
    assert.equal(refreshDue(cfg, failed, hours(6)).status, "due");
  });

  it("does not start a second run while one is going; a run that never finished expires", () => {
    const running = {
      attempt_at: iso(T0),
      finished_at: iso(hours(-30)),
      ok_at: iso(hours(-30)),
      status: "ok" as const,
    };
    assert.equal(refreshDue(cfg, running, hours(0.1)).status, "running");
    assert.equal(refreshDue(cfg, running, hours(1)).status, "due");
  });

  it("is off when catalog_refresh.enabled is false", () => {
    assert.equal(
      refreshDue({ catalog_refresh: { ...cfg.catalog_refresh, enabled: false } }, {}, T0).status,
      "disabled",
    );
  });
});

describe("D5: background run", () => {
  it("starts once, records the outcome next to the catalog, and is fresh afterwards", async () => {
    let now = T0;
    const d = deps(() => now, "ok");
    const path = join(d.home, "state", "catalog.json");
    const first = maybeRefreshCatalog(cfg, path, d);
    assert.equal(first.status, "started");
    // The calling tool does not wait: a second call while the run is in flight does not start another one.
    assert.equal(maybeRefreshCatalog(cfg, path, d).status, "running");
    await first.done;
    assert.ok(existsSync(path));
    const st = readRefreshState(path);
    assert.equal(refreshStatePath(path), join(d.home, "state", "catalog.refresh.json"));
    // Prices ok; T3 Code snapshots and the Codex cache are absent in this home → partial, still a refresh.
    assert.equal(st.status, "partial");
    assert.equal(st.ok_at, iso(T0));
    assert.equal(st.trigger, "auto");
    assert.ok(st.errors?.some((e) => /^t3-snapshot: /.test(e)));
    now = hours(2);
    assert.equal(maybeRefreshCatalog(cfg, path, d).status, "fresh");
    assert.deepEqual(refreshStatus(cfg, path, now).warnings, []);
  });

  it("every source failing is an error with backoff, and after stale_after_days a warning", async () => {
    let now = T0;
    const d = deps(() => now, "down");
    const path = join(d.home, "catalog.json");
    await maybeRefreshCatalog(cfg, path, d).done;
    const st = readRefreshState(path);
    assert.equal(st.status, "error");
    assert.equal(st.ok_at, undefined);
    now = hours(1);
    assert.equal(maybeRefreshCatalog(cfg, path, d).status, "backoff");
    assert.deepEqual(refreshStatus(cfg, path, now).warnings, []);
    now = hours(24 * 8);
    // A later run is due, but until one refreshes something the warning stays.
    assert.match(
      refreshStatus(cfg, path, now).warnings[0],
      /not been refreshed for more than 7 days; last errors: .*network down/,
    );
  });

  it("a run that throws is recorded as an error and does not break the caller", async () => {
    const d = deps(() => T0, "ok");
    const path = join(d.home, "catalog.json");
    mkdirSync(path); // the catalog path is a directory: writing it fails
    await assert.rejects(runRefresh(cfg, path, "manual", d));
    assert.equal(readRefreshState(path).status, "error");
    assert.equal(readRefreshState(path).trigger, "manual");
    const r = maybeRefreshCatalog(cfg, path, { ...d, now: () => hours(7) });
    assert.equal(r.status, "started");
    await r.done; // logs the failure, never rejects
  });
});
