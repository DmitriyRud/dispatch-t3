// D9: usage limits from T3 Code provider snapshots. Claude and Codex windows come from the real snapshots in
// test/fixtures/t3-caches; the Antigravity buckets follow t3code's antigravityUsageLimits.ts (bucket id = window id).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { readCatalog } from "../src/catalog.ts";
import { buildConfig, validateConfig } from "../src/config.ts";
import { refreshCatalog } from "../src/refresh.ts";
import { Store, poolStatuses } from "../src/store.ts";
import type { RouterConfig } from "../src/types.ts";
import { matchesWindowPatterns, parseT3UsageLimits, syncPools, type UsageDeps } from "../src/usage.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "t3-caches");
const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
const CONFIG = join(import.meta.dirname, "fixtures", "config");
const RAW = parse(readFileSync(join(CONFIG, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(CONFIG, "benchmarks.yaml"), "utf8"));

// 20 minutes after the fixture snapshots were checked.
const NOW = new Date("2026-11-19T20:03:00Z");

const ANTIGRAVITY_LIMITS = {
  checkedAt: "2026-11-19T19:58:00.000Z",
  windows: [
    {
      id: "gemini-5h",
      kind: "session",
      label: "Gemini · 5-hour",
      usedPercent: 20,
      windowDurationMins: 300,
      resetsAt: "2026-11-19T23:00:00.000Z",
    },
    {
      id: "gemini-weekly",
      kind: "weekly",
      label: "Gemini · Weekly",
      usedPercent: 35,
      windowDurationMins: 10080,
      resetsAt: "2026-11-24T00:00:00.000Z",
    },
    {
      id: "gemini-argon-weekly",
      kind: "weekly",
      label: "Gemini Argon · Weekly",
      usedPercent: 70,
      windowDurationMins: 10080,
      resetsAt: "2026-11-24T00:00:00.000Z",
    },
    {
      id: "gemini-carbon-weekly",
      kind: "weekly",
      label: "Gemini Carbon · Weekly",
      usedPercent: 100,
      windowDurationMins: 10080,
    },
    {
      id: "3p-weekly",
      kind: "weekly",
      label: "Claude & GPT (shared) · Weekly",
      usedPercent: 50,
      windowDurationMins: 10080,
      resetsAt: "2026-11-24T00:00:00.000Z",
    },
  ],
};
const antigravity = () => ({
  ...fixture("antigravity"),
  enabled: true,
  status: "ready",
  checkedAt: "2026-11-19T19:58:00.000Z",
  usageLimits: ANTIGRAVITY_LIMITS,
});

let cfg: RouterConfig;
before(async () => {
  cfg = buildConfig(structuredClone(RAW), BENCH, readCatalog(null), new Date());
});

function setup(snapshots: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), "dispatch-usage-t3-"));
  const t3 = join(home, "t3");
  mkdirSync(join(t3, "caches"), { recursive: true });
  for (const [name, body] of Object.entries(snapshots))
    writeFileSync(join(t3, "caches", `${name}.json`), JSON.stringify(body));
  const deps: UsageDeps = {
    fetch: (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch,
    home,
    platform: "linux",
    env: { T3CODE_HOME: t3 },
    readKeychain: async () => undefined,
    now: () => NOW,
    timeoutMs: 1000,
  };
  return { home, t3, deps, store: new Store(join(home, "state")) };
}

describe("D9: parsing usage windows of a snapshot", () => {
  it("Claude: pool-wide windows by duration; windows limited to some models are skipped", () => {
    const limits = fixture("claudeAgent").usageLimits;
    limits.windows.push({
      id: "seven_day_fable",
      kind: "weekly",
      label: "Fable",
      usedPercent: 100,
      windowDurationMins: 10080,
      modelIds: ["claude-fable-5-2"],
    });
    assert.deepEqual(parseT3UsageLimits(limits), {
      checkedAt: "2026-11-19T19:43:22.722Z",
      windows: [
        { name: "5h", used: 0.31, resets_at: "2026-11-19T20:29:59.929Z" },
        { name: "weekly", used: 0.04, resets_at: "2026-11-21T17:59:59.929Z" },
      ],
    });
  });

  it("Antigravity: window patterns pick the buckets of one pool; names stay unique", () => {
    const gemini = parseT3UsageLimits(ANTIGRAVITY_LIMITS, ["gemini-*", "!gemini-argon-*", "!gemini-carbon-*"]);
    assert.deepEqual(
      gemini.windows.map((w) => [w.name, w.used]),
      [
        ["5h", 0.2],
        ["weekly", 0.35],
      ],
    );
    assert.deepEqual(
      parseT3UsageLimits(ANTIGRAVITY_LIMITS, ["gemini-argon-*"]).windows.map((w) => w.used),
      [0.7],
    );
    assert.deepEqual(
      parseT3UsageLimits(ANTIGRAVITY_LIMITS, ["3p-*", "claude-*"]).windows.map((w) => w.used),
      [0.5],
    );
    assert.deepEqual(
      parseT3UsageLimits(ANTIGRAVITY_LIMITS, ["*-weekly"]).windows.map((w) => w.name),
      ["weekly", "weekly (gemini-argon-weekly)", "weekly (gemini-carbon-weekly)", "weekly (3p-weekly)"],
    );
  });

  it("glob patterns: `*` only, regex characters are literal, `!` excludes", () => {
    assert.ok(matchesWindowPatterns("gemini-3.8-weekly", ["gemini-3.8-*"]));
    assert.ok(!matchesWindowPatterns("gemini-3x8-weekly", ["gemini-3.8-*"]));
    assert.ok(!matchesWindowPatterns("gemini-argon-5h", ["gemini-*", "!gemini-argon-*"]));
    assert.ok(matchesWindowPatterns("anything", ["!gemini-*"]));
  });

  it("an unavailable probe is reported as such", () => {
    assert.equal(
      parseT3UsageLimits({ checkedAt: "2026-11-19T19:54:21.272Z", windows: [], unavailable: { reason: "unsupported" } })
        .unavailable,
      "unsupported",
    );
  });
});

describe("D9: pool sync from snapshots", () => {
  it("Antigravity pools read their own buckets from the snapshot", async () => {
    const { deps, store } = setup({ antigravity: antigravity() });
    const res = await syncPools(cfg, store, {
      deps,
      pools: ["google-ai-pro", "google-ai-pro-argon", "google-ai-pro-partner"],
    });
    assert.deepEqual(
      res.map((r) => r.status),
      ["updated", "updated", "updated"],
    );
    const st = poolStatuses(cfg, store.readState(), NOW);
    assert.equal(st["google-ai-pro"].source, "t3-snapshot");
    assert.equal(st["google-ai-pro"].reported_at, "2026-11-19T19:58:00.000Z");
    assert.ok(Math.abs(st["google-ai-pro"].remaining - 0.65) < 1e-9);
    assert.ok(Math.abs(st["google-ai-pro-argon"].remaining - 0.3) < 1e-9);
    assert.ok(Math.abs(st["google-ai-pro-partner"].remaining - 0.5) < 1e-9);
  });

  it("Claude: the direct API is tried first; when it fails the snapshot is used", async () => {
    const { deps, store } = setup({ claudeAgent: fixture("claudeAgent") });
    const [r] = await syncPools(cfg, store, { deps, pools: ["claude-pro"] });
    assert.equal(r.status, "updated");
    const st = poolStatuses(cfg, store.readState(), NOW)["claude-pro"];
    assert.equal(st.source, "t3-snapshot");
    assert.ok(Math.abs(st.remaining - 0.69) < 1e-9);
  });

  it("Codex: when no reading is fresh, the freshest one wins (snapshot over an older session log)", async () => {
    const { home, deps, store } = setup({ codex: fixture("codex") });
    const dir = join(home, ".codex", "sessions", "2026", "11", "19");
    mkdirSync(dir, { recursive: true });
    const rl = {
      primary: { used_percent: 1, window_minutes: 300 },
      secondary: { used_percent: 10, window_minutes: 10080, resets_at: Date.parse("2026-11-20T10:55:45Z") / 1000 },
    };
    writeFileSync(
      join(dir, "r.jsonl"),
      JSON.stringify({
        timestamp: "2026-11-19T17:00:00.000Z",
        type: "event_msg",
        payload: { type: "token_count", rate_limits: rl },
      }) + "\n",
    );
    await syncPools(cfg, store, { deps, pools: ["chatgpt-plus"] });
    const st = poolStatuses(cfg, store.readState(), NOW)["chatgpt-plus"];
    assert.equal(st.source, "t3-snapshot");
    assert.ok(Math.abs(st.remaining - 0.05) < 1e-9);
  });

  it("the same snapshot read again does not reset the spend counted after it", async () => {
    const { deps, store } = setup({ antigravity: antigravity() });
    await syncPools(cfg, store, { deps, pools: ["google-ai-pro"] });
    store.updatePool("google-ai-pro", { spent_usd: 1 });
    const [r] = await syncPools(cfg, store, { deps, pools: ["google-ai-pro"], force: true });
    assert.equal(r.status, "stale_ignored");
    assert.equal(store.readState().pools["google-ai-pro"].spent_usd, 1);
  });

  it("a disabled instance, a missing snapshot and a missing bucket are sync errors", async () => {
    const { deps, store } = setup({ antigravity: fixture("antigravity") });
    const [r] = await syncPools(cfg, store, { deps, pools: ["google-ai-pro"] });
    // A disabled instance is "unavailable", not an error: recommend_executor does not warn about it on every call.
    assert.equal(r.status, "unavailable");
    assert.match(r.error ?? "", /'antigravity' is disabled/);
    const other = setup({
      antigravity: {
        ...antigravity(),
        usageLimits: { ...ANTIGRAVITY_LIMITS, windows: [ANTIGRAVITY_LIMITS.windows[0]] },
      },
    });
    const [a] = await syncPools(cfg, other.store, { deps: other.deps, pools: ["google-ai-pro-argon"] });
    assert.equal(a.status, "error");
    assert.match(a.error ?? "", /no pool-wide usage windows matching gemini-argon-\*/);
    const none = setup({});
    const [c] = await syncPools(cfg, none.store, { deps: none.deps, pools: ["claude-pro"] });
    assert.match(c.error ?? "", /claude_code: .*credentials not found.*; t3_snapshot: .*claudeAgent\.json not found/);
  });

  it("an extra account's own pool reads that account's snapshot", async () => {
    const work = {
      ...fixture("claudeAgent"),
      instanceId: "claude-work",
      displayName: "Claude (work)",
      continuation: { groupKey: "claude:home:/home/user/.claude-work" },
    };
    work.usageLimits = {
      ...work.usageLimits,
      windows: work.usageLimits.windows.map((w: any) => ({ ...w, usedPercent: 80 })),
    };
    const { deps, store, t3, home } = setup({ claudeAgent: fixture("claudeAgent"), "claude-work": work });
    const path = join(home, "catalog.json");
    await refreshCatalog(cfg, path, { home, env: { T3CODE_HOME: t3 }, now: () => NOW, fetch: deps.fetch });
    const c = buildConfig(structuredClone(RAW), BENCH, readCatalog(path), NOW);
    const [r] = await syncPools(c, store, { deps, pools: ["claude-pro@claude-work"] });
    assert.equal(r.status, "updated");
    assert.ok(Math.abs(poolStatuses(c, store.readState(), NOW)["claude-pro@claude-work"].remaining - 0.2) < 1e-9);
  });
});

describe("D9: config", () => {
  it("usage_source accepts a list; t3_snapshot needs one instance per pool", () => {
    assert.deepEqual(cfg.pools["claude-pro"].usage_sources, ["claude_code", "t3_snapshot"]);
    assert.equal(cfg.pools["claude-pro"].usage_source, "claude_code");
    const raw = structuredClone(RAW);
    raw.pools["chatgpt-plus"].usage_source = "t3_snapshot";
    raw.models["claude-haiku-5-5"].pool = "chatgpt-plus";
    assert.ok(
      validateConfig(buildConfig(raw, BENCH)).some((e) =>
        /pools\.chatgpt-plus: usage_source t3_snapshot needs usage_instance \(.*codex, claudeAgent\)/.test(e),
      ),
    );
    raw.pools["chatgpt-plus"].usage_instance = "codex";
    assert.deepEqual(validateConfig(buildConfig(raw, BENCH)), []);
    raw.pools["chatgpt-plus"].usage_source = ["none", "codex"];
    assert.ok(validateConfig(buildConfig(raw, BENCH)).some((e) => /'none' cannot be combined/.test(e)));
  });
});
