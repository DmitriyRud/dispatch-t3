import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { readCatalog } from "../src/catalog.ts";
import { buildConfig } from "../src/config.ts";
import { Store, poolStatuses } from "../src/store.ts";
import type { RouterConfig } from "../src/types.ts";
import {
  CLAUDE_USAGE_URL,
  CODEX_USAGE_URL,
  fetchClaudeUsage,
  fetchCodexUsage,
  parseClaudeUsage,
  parseCodexUsage,
  readCodexSessions,
  syncPools,
  type UsageDeps,
} from "../src/usage.ts";

const NOW = new Date("2026-11-19T15:00:00Z");
const SECRET = "sk-secret-token";

// Shapes captured from the real endpoints on 2026-11-19 (values changed).
const CLAUDE_BODY = {
  five_hour: { utilization: 7.0, resets_at: "2026-11-19T19:00:00.262455+00:00" },
  seven_day: { utilization: 97.0, resets_at: "2026-11-21T18:00:00.262481+00:00" },
  seven_day_opus: { utilization: 100.0, resets_at: "2026-11-21T18:00:00+00:00" },
  seven_day_sonnet: null,
};
const CODEX_BODY = {
  plan_type: "plus",
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_after_seconds: 17477, reset_at: 1795115876 },
    secondary_window: {
      used_percent: 95,
      limit_window_seconds: 604800,
      reset_after_seconds: 73745,
      reset_at: 1795172145,
    },
  },
};

type Call = { url: string; headers: Record<string, string> };
function deps(
  over: Partial<UsageDeps> & { responses?: Record<string, { status: number; body?: unknown }>; keychain?: string } = {},
): UsageDeps & { calls: Call[] } {
  const calls: Call[] = [];
  const responses = over.responses ?? {};
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string> });
    const r = responses[url];
    if (!r) throw new Error("network down");
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  }) as unknown as typeof fetch;
  return {
    fetch: fakeFetch,
    home: over.home ?? mkdtempSync(join(tmpdir(), "dispatch-home-")),
    platform: over.platform ?? "darwin",
    env: over.env ?? {},
    readKeychain: over.readKeychain ?? (async () => over.keychain),
    now: () => NOW,
    timeoutMs: 1000,
    calls,
  };
}
const claudeCreds = (expiresAt = NOW.getTime() + 3600_000) =>
  JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt, subscriptionType: "pro" } });

function writeCodexAuth(home: string) {
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(
    join(home, ".codex", "auth.json"),
    JSON.stringify({ tokens: { access_token: SECRET, account_id: "acc-1" } }),
  );
}
function writeCodexSession(
  home: string,
  day: string,
  name: string,
  events: Array<{ ts: string; primary: number; secondary: number }>,
) {
  const dir = join(home, ".codex", "sessions", ...day.split("/"));
  mkdirSync(dir, { recursive: true });
  const lines = [JSON.stringify({ timestamp: events[0]?.ts ?? NOW.toISOString(), type: "session_meta", payload: {} })];
  for (const e of events)
    lines.push(
      JSON.stringify({
        timestamp: e.ts,
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: e.primary, window_minutes: 300, resets_at: Date.parse(e.ts) / 1000 + 3600 },
            secondary: { used_percent: e.secondary, window_minutes: 10080, resets_at: Date.parse(e.ts) / 1000 + 86400 },
          },
        },
      }),
    );
  writeFileSync(join(dir, name), lines.join("\n") + "\n");
}

const CONFIG = join(import.meta.dirname, "fixtures", "config");
const RAW = parse(readFileSync(join(CONFIG, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(CONFIG, "benchmarks.yaml"), "utf8"));

let cfg: RouterConfig;
before(async () => {
  cfg = buildConfig(structuredClone(RAW), BENCH, readCatalog(null), new Date());
});

describe("usage parsers", () => {
  it("takes only pool-wide Claude windows", () => {
    assert.deepEqual(parseClaudeUsage(CLAUDE_BODY), [
      { name: "5h", used: 0.07, resets_at: "2026-11-19T19:00:00.262Z" },
      { name: "weekly", used: 0.97, resets_at: "2026-11-21T18:00:00.262Z" },
    ]);
  });

  it("parses Codex windows and treats limit_reached as exhausted", () => {
    const w = parseCodexUsage(CODEX_BODY);
    assert.deepEqual(
      w.map((x) => [x.name, x.used]),
      [
        ["5h", 0.1],
        ["weekly", 0.95],
      ],
    );
    assert.equal(w[1].resets_at, new Date(1795172145 * 1000).toISOString());
    const blocked = parseCodexUsage({
      rate_limit: {
        ...CODEX_BODY.rate_limit,
        limit_reached: true,
        secondary_window: { used_percent: 99.5, reset_at: 1795172145 },
      },
    });
    assert.equal(blocked[1].used, 1);
  });
});

describe("Claude Code source", () => {
  it("reads the keychain token and calls the usage endpoint with OAuth headers", async () => {
    const d = deps({ keychain: claudeCreds(), responses: { [CLAUDE_USAGE_URL]: { status: 200, body: CLAUDE_BODY } } });
    const snap = await fetchClaudeUsage(d);
    assert.equal(snap.source, "claude-api");
    assert.equal(d.calls[0].headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(d.calls[0].headers["anthropic-beta"], "oauth-2025-04-20");
  });

  it("falls back to ~/.claude/.credentials.json off macOS", async () => {
    const d = deps({ platform: "linux", responses: { [CLAUDE_USAGE_URL]: { status: 200, body: CLAUDE_BODY } } });
    mkdirSync(join(d.home, ".claude"));
    writeFileSync(join(d.home, ".claude", ".credentials.json"), claudeCreds());
    assert.equal((await fetchClaudeUsage(d)).windows.length, 2);
  });

  it("refuses an expired token without calling the API, and never leaks the token in errors", async () => {
    const expired = deps({ keychain: claudeCreds(NOW.getTime() - 1) });
    await assert.rejects(fetchClaudeUsage(expired), /expired/);
    assert.equal(expired.calls.length, 0);
    const denied = deps({
      keychain: claudeCreds(),
      responses: { [CLAUDE_USAGE_URL]: { status: 401, body: { token: SECRET } } },
    });
    await assert.rejects(
      fetchClaudeUsage(denied),
      (e: Error) => e.message.includes("HTTP 401") && !e.message.includes(SECRET),
    );
  });
});

describe("Codex source", () => {
  it("calls the usage endpoint with the account id", async () => {
    const d = deps({ responses: { [CODEX_USAGE_URL]: { status: 200, body: CODEX_BODY } } });
    writeCodexAuth(d.home);
    const snap = await fetchCodexUsage(d);
    assert.equal(snap.source, "codex-api");
    assert.equal(d.calls[0].headers["ChatGPT-Account-Id"], "acc-1");
  });

  it("falls back to the newest rate_limits event in session logs", async () => {
    const d = deps(); // network down
    writeCodexAuth(d.home);
    writeCodexSession(d.home, "2026/11/18", "rollout-a.jsonl", [
      { ts: "2026-11-18T10:00:00.000Z", primary: 50, secondary: 60 },
    ]);
    writeCodexSession(d.home, "2026/11/19", "rollout-b.jsonl", [
      { ts: "2026-11-19T13:00:00.000Z", primary: 20, secondary: 90 },
      { ts: "2026-11-19T14:00:00.000Z", primary: 30, secondary: 91 },
    ]);
    const snap = await fetchCodexUsage(d);
    assert.equal(snap.source, "codex-sessions");
    assert.equal(snap.observed_at, "2026-11-19T14:00:00.000Z");
    assert.deepEqual(
      snap.windows.map((w) => [w.name, w.used]),
      [
        ["5h", 0.3],
        ["weekly", 0.91],
      ],
    );
  });

  it("reports both failures when neither source works", async () => {
    const d = deps();
    await assert.rejects(fetchCodexUsage(d), /auth\.json not found.*fallback: .*sessions not found/);
    assert.throws(() => readCodexSessions(d));
  });
});

describe("pool sync", () => {
  const ok = () =>
    deps({
      keychain: claudeCreds(),
      responses: {
        [CLAUDE_USAGE_URL]: { status: 200, body: CLAUDE_BODY },
        [CODEX_USAGE_URL]: { status: 200, body: CODEX_BODY },
      },
    });

  it("stores windows; the tightest unreset window decides remaining", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "dispatch-state-")));
    const d = ok();
    writeCodexAuth(d.home);
    const res = await syncPools(cfg, store, { deps: d });
    // Antigravity pools read T3 Code snapshots, which this home does not have.
    assert.deepEqual(res.map((r) => [r.pool, r.status]).sort(), [
      ["chatgpt-plus", "updated"],
      ["claude-pro", "updated"],
      ["google-ai-pro", "error"],
      ["google-ai-pro-argon", "error"],
      ["google-ai-pro-partner", "error"],
    ]);

    const st = poolStatuses(cfg, store.readState(), NOW)["claude-pro"];
    assert.equal(st.known, true);
    assert.equal(st.source, "claude-api");
    assert.ok(Math.abs(st.remaining - 0.03) < 1e-9);
    assert.equal(st.resets_at, "2026-11-21T18:00:00.262Z");

    // After the weekly window resets, the still-running 5h window decides until the next sync.
    const later = new Date("2026-11-19T18:00:00Z");
    store.updatePool("claude-pro", {
      windows: [
        { name: "5h", used: 0.4, resets_at: "2026-11-19T19:00:00Z" },
        { name: "weekly", used: 0.97, resets_at: "2026-11-19T17:00:00Z" },
      ],
    });
    assert.ok(Math.abs(poolStatuses(cfg, store.readState(), later)["claude-pro"].remaining - 0.6) < 1e-9);
    // Once every window has reset, the pool is unknown again.
    assert.equal(poolStatuses(cfg, store.readState(), new Date("2026-11-19T20:00:00Z"))["claude-pro"].known, false);
  });

  it("does not retry a failing source on every call", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "dispatch-state-")));
    const d = deps(); // no credentials anywhere
    const first = await syncPools(cfg, store, { deps: d, pools: ["claude-pro"] });
    assert.equal(first[0].status, "error");
    assert.match(poolStatuses(cfg, store.readState(), NOW)["claude-pro"].sync_error ?? "", /credentials not found/);
    const second = await syncPools(cfg, store, { deps: d, pools: ["claude-pro"] });
    assert.equal(second[0].status, "skipped_recent_failure");
  });

  it("does not overwrite a newer manual report with an older session-log snapshot", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "dispatch-state-")));
    store.updatePool("chatgpt-plus", { remaining: 0.5, reported_at: "2026-11-19T14:30:00.000Z", source: "manual" });
    const d = deps();
    writeCodexSession(d.home, "2026/11/19", "rollout.jsonl", [
      { ts: "2026-11-19T14:00:00.000Z", primary: 10, secondary: 10 },
    ]);
    const [r] = await syncPools(cfg, store, { deps: d, pools: ["chatgpt-plus"] });
    assert.equal(r.status, "stale_ignored");
    assert.equal(poolStatuses(cfg, store.readState(), NOW)["chatgpt-plus"].remaining, 0.5);
  });

  it("marks an exhausted pool as rate-limited until its window resets", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "dispatch-state-")));
    const d = deps({
      keychain: claudeCreds(),
      responses: {
        [CLAUDE_USAGE_URL]: {
          status: 200,
          body: { ...CLAUDE_BODY, seven_day: { utilization: 100, resets_at: "2026-11-21T18:00:00Z" } },
        },
      },
    });
    await syncPools(cfg, store, { deps: d, pools: ["claude-pro"] });
    const st = poolStatuses(cfg, store.readState(), NOW)["claude-pro"];
    assert.equal(st.rate_limited, true);
    assert.equal(st.rate_limited_until, "2026-11-21T18:00:00.000Z");
  });

  it("is a no-op when disabled, unless forced", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "dispatch-state-")));
    const off = { ...cfg, quota_sync: { ...cfg.quota_sync, enabled: false } };
    assert.deepEqual(await syncPools(off, store, { deps: ok() }), []);
    assert.equal(
      (await syncPools(off, store, { deps: ok(), force: true, pools: ["claude-pro"] }))[0].status,
      "updated",
    );
  });
});
