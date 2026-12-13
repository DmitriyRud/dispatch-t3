// Antigravity limits from the local Antigravity 2.0 hub (`agy --hub`): daemon files in ~/.gemini/antigravity/daemon,
// GetUserStatus on the loopback HTTP port with the CSRF token. The answer below follows the real one (2026-11-19)
// with account fields replaced by placeholders: they must never be read or stored.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { readCatalog } from "../src/catalog.ts";
import { buildConfig, validateConfig } from "../src/config.ts";
import { Store } from "../src/store.ts";
import type { RouterConfig } from "../src/types.ts";
import { AGY_STATUS_PATH, hubWindows, parseHubQuotas, readHubFiles, syncPools, type UsageDeps } from "../src/usage.ts";

const CONFIG = join(import.meta.dirname, "fixtures", "config");
const RAW = parse(readFileSync(join(CONFIG, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(CONFIG, "benchmarks.yaml"), "utf8"));
const NOW = new Date("2026-11-19T22:10:00Z");

const GEMINI_5H = { remainingFraction: 0.9, resetTime: "2026-11-20T02:12:51Z" };
const ARGON_WEEK = { remainingFraction: 0.4, resetTime: "2026-11-26T22:10:15Z" };
const PARTNER_5H = { resetTime: "2026-11-20T03:10:15Z" }; // exhausted: protobuf drops remainingFraction 0
const STATUS = {
  userStatus: {
    name: "PLACEHOLDER",
    email: "placeholder@example.invalid",
    userTier: { id: "g1-pro-tier", name: "Google AI Pro" },
    cascadeModelConfigData: {
      clientModelConfigs: [
        ...[
          "Gemini 4 Neon (High)",
          "Gemini 4 Neon (XHigh)",
          "Gemini 4 Hydrogen (Low)",
          "Gemini 3.8 Flash (Medium)",
          "Orchestrator (Neon)",
        ].map((label) => ({ label, quotaInfo: GEMINI_5H })),
        ...["Gemini 4 Argon (High)", "Gemini 4 Argon (Low)", "Orchestrator (Argon)"].map((label) => ({
          label,
          quotaInfo: ARGON_WEEK,
        })),
        ...["Claude Opus 5.5 (Low)", "Claude Sonnet 5.5 (High)", "GPT-OSS 120B (Medium)"].map((label) => ({
          label,
          quotaInfo: PARTNER_5H,
        })),
        { label: "Gemini 4 Carbon", quotaInfo: {} },
      ],
    },
  },
};

let cfg: RouterConfig;
before(async () => {
  cfg = buildConfig(structuredClone(RAW), BENCH, readCatalog(null), new Date());
});

interface Call {
  url: string;
  csrf?: string;
  method?: string;
}

/** A home with hub files `{port: csrf}`; ports in `alive` answer with `answer`, the others refuse the connection. */
function setup(hubs: Record<number, string>, alive: number[], answer: unknown = STATUS) {
  const home = mkdtempSync(join(tmpdir(), "dispatch-agy-"));
  const daemon = join(home, ".gemini", "antigravity", "daemon");
  mkdirSync(daemon, { recursive: true });
  let t = Date.parse("2026-11-19T21:00:00Z") / 1000;
  for (const [port, csrf] of Object.entries(hubs)) {
    const file = join(daemon, `hub_${port}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        pid: 1,
        httpsPort: Number(port) + 10,
        httpPort: Number(port),
        lsVersion: "2.33.0",
        csrfToken: csrf,
      }),
    );
    utimesSync(file, t, t); // later entries are newer
    t += 60;
  }
  const calls: Call[] = [];
  const deps: UsageDeps = {
    fetch: (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      calls.push({ url, csrf: headers["X-Codeium-Csrf-Token"], method: init.method });
      const port = Number(new URL(url).port);
      if (!alive.includes(port))
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      return new Response(JSON.stringify(answer), { status: 200 });
    }) as unknown as typeof fetch,
    home,
    platform: "darwin",
    env: {},
    readKeychain: async () => undefined,
    now: () => NOW,
    timeoutMs: 1000,
  };
  return { home, daemon, deps, calls, store: new Store(join(home, "state")) };
}

const antigravityPools = ["google-ai-pro", "google-ai-pro-argon", "google-ai-pro-partner"];

describe("Antigravity hub limits", () => {
  it("normalises quotaInfo: {} skipped, missing fraction = exhausted, past reset = full", () => {
    const q = parseHubQuotas(
      {
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [
              { label: "A", quotaInfo: { remainingFraction: 0.85, resetTime: "2026-11-20T00:00:00Z" } },
              { label: "B", quotaInfo: { resetTime: "2026-11-20T00:00:00Z" } },
              { label: "C", quotaInfo: { remainingFraction: 0.1, resetTime: "2026-11-19T20:00:00Z" } },
              { label: "D", quotaInfo: {} },
              { quotaInfo: { remainingFraction: 1 } },
            ],
          },
        },
      },
      NOW,
    );
    assert.deepEqual(q, [
      { label: "A", remaining: 0.85, resets_at: "2026-11-20T00:00:00.000Z" },
      { label: "B", remaining: 0, resets_at: "2026-11-20T00:00:00.000Z" },
      { label: "C", remaining: 1 },
    ]);
    assert.throws(() => parseHubQuotas({ userStatus: {} }, NOW), /clientModelConfigs/);
  });

  it("each pool takes its bucket by model label; models of one bucket collapse into one window", () => {
    const q = parseHubQuotas(STATUS, NOW);
    const gemini = hubWindows(q, cfg.pools["google-ai-pro"].usage_models!);
    assert.equal(gemini.length, 1);
    assert.equal(gemini[0].name, "antigravity: Gemini 4 Neon (High) +4");
    assert.ok(Math.abs(gemini[0].used - 0.1) < 1e-9);
    assert.deepEqual(
      hubWindows(q, cfg.pools["google-ai-pro-argon"].usage_models!).map((w) => [w.name, w.resets_at]),
      [["antigravity: Gemini 4 Argon (High) +2", "2026-11-26T22:10:15.000Z"]],
    );
    assert.deepEqual(
      hubWindows(q, cfg.pools["google-ai-pro-partner"].usage_models!).map((w) => w.used),
      [1],
    );
  });

  it("syncs all Antigravity pools from the newest live hub over loopback HTTP with its CSRF token", async () => {
    const { deps, calls, store } = setup({ 52406: "old-token", 52583: "new-token" }, [52583]);
    const res = await syncPools(cfg, store, { force: true, deps, pools: antigravityPools });
    assert.deepEqual(
      res.map((r) => [r.pool, r.status]),
      antigravityPools.map((p) => [p, "updated"]),
    );
    const pools = store.readState().pools;
    assert.ok(Math.abs(pools["google-ai-pro"].remaining! - 0.9) < 1e-9);
    assert.equal(pools["google-ai-pro"].source, "antigravity-hub");
    assert.equal(pools["google-ai-pro-argon"].resets_at, "2026-11-26T22:10:15.000Z");
    assert.equal(pools["google-ai-pro-partner"].remaining, 0);
    assert.equal(pools["google-ai-pro-partner"].rate_limited_until, "2026-11-20T03:10:15.000Z");
    assert.ok(
      calls.every(
        (c) => c.url === `http://127.0.0.1:52583${AGY_STATUS_PATH}` && c.csrf === "new-token" && c.method === "POST",
      ),
    );
    // Account fields are not kept anywhere in the state.
    assert.ok(!JSON.stringify(store.readState()).includes("placeholder@example.invalid"));
  });

  it("a stale daemon file of a closed hub is skipped for an older live one", async () => {
    const { deps, calls, store } = setup({ 52406: "live", 52583: "dead" }, [52406]);
    const [r] = await syncPools(cfg, store, { force: true, deps, pools: ["google-ai-pro"] });
    assert.equal(r.status, "updated");
    assert.deepEqual(
      calls.map((c) => c.csrf),
      ["dead", "live"],
    );
  });

  it("Antigravity not running is 'unavailable', not an error; an HTTP failure is an error", async () => {
    const none = setup({}, []);
    const [u] = await syncPools(cfg, none.store, { force: true, deps: none.deps, pools: ["google-ai-pro"] });
    assert.ok(u.error?.includes("antigravity_hub: no Antigravity hub found"), u.error);
    const { deps, store } = setup({ 52583: "x" }, [52583]);
    const bad = { ...deps, fetch: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch };
    const [e] = await syncPools(cfg, store, { force: true, deps: bad, pools: ["google-ai-pro"] });
    assert.equal(e.status, "error");
    assert.match(e.error!, /HTTP 401 from the Antigravity hub on port 52583/);
  });

  it("without a running hub the T3 Code snapshot is the fallback; with neither the errors are readable", async () => {
    const { deps, store } = setup({ 52583: "dead" }, []);
    const [r] = await syncPools(cfg, store, {
      force: true,
      deps: { ...deps, env: { T3CODE_HOME: join(deps.home, "no-t3") } },
      pools: ["google-ai-pro"],
    });
    assert.equal(r.status, "error");
    assert.match(r.error!, /antigravity_hub: no running Antigravity hub answered \(port 52583: ECONNREFUSED\)/);
    assert.match(r.error!, /t3_snapshot: /);
    // The token is never part of an error.
    assert.ok(!r.error!.includes("dead"));
  });

  it("readHubFiles ignores foreign and broken files and sorts by mtime", () => {
    const { daemon } = setup({ 1000: "a", 2000: "b" }, []);
    writeFileSync(join(daemon, "hub_3000.json"), "{broken");
    writeFileSync(join(daemon, "notes.json"), JSON.stringify({ csrfToken: "x", httpPort: 1 }));
    assert.deepEqual(
      readHubFiles(daemon).map((h) => h.port),
      [2000, 1000],
    );
    assert.deepEqual(readHubFiles(join(daemon, "missing")), []);
  });

  it("usage_source antigravity_hub needs usage_models", () => {
    const raw = structuredClone(RAW);
    delete raw.pools["google-ai-pro-argon"].usage_models;
    const errors = validateConfig(buildConfig(raw, BENCH, readCatalog(null)));
    assert.ok(
      errors.some((e) => /pools\.google-ai-pro-argon: usage_source antigravity_hub needs usage_models/.test(e)),
      errors.join("\n"),
    );
  });
});
