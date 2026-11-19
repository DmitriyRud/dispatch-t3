import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { Store, buildStats, poolStatuses } from "../src/store.ts";
import type { RouterConfig } from "../src/types.ts";

let cfg: RouterConfig;
before(async () => {
  cfg = await loadConfig();
});

describe("store", () => {
  it("persists quota, spend and rate limits", () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "t3r-")));
    const now = new Date();
    store.updatePool("claude-pro", { remaining: 0.5, reported_at: now.toISOString(), spent_usd: 0 });
    store.addSpend("claude-pro", cfg.pools["claude-pro"].window_budget_usd * 0.1);
    const s = poolStatuses(cfg, store.readState(), now)["claude-pro"];
    assert.equal(s.known, true);
    assert.ok(Math.abs(s.remaining - 0.4) < 1e-9);

    store.updatePool("chatgpt-plus", { rate_limited_until: new Date(now.getTime() + 60_000).toISOString() });
    assert.equal(poolStatuses(cfg, store.readState(), now)["chatgpt-plus"].rate_limited, true);
    assert.equal(poolStatuses(cfg, store.readState(), new Date(now.getTime() + 120_000))["chatgpt-plus"].rate_limited, false);
  });

  it("treats a pool as full after its reset time", () => {
    const now = new Date();
    const st = { pools: { "claude-pro": { remaining: 0.1, resets_at: new Date(now.getTime() - 1000).toISOString() } } };
    const s = poolStatuses(cfg, st, now)["claude-pro"];
    assert.equal(s.known, false);
    assert.equal(s.remaining, cfg.policy.unknown_quota_assumption);
  });

  it("appends and reads the jsonl log; builds stats", () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "t3r-")));
    store.append({ ts: "", kind: "decision", decision_id: "a", candidates: [] });
    store.append({ ts: "", kind: "outcome", decision_id: "a", family: "f", task_type: "bugfix", outcome: "success" });
    store.append({ ts: "", kind: "outcome", decision_id: "b", family: "f", task_type: "bugfix", outcome: "failure" });
    assert.ok(store.findDecision("a"));
    const stats = buildStats(store.readLog());
    assert.deepEqual(stats["f|bugfix"], { n: 2, score: 0.5 });
  });
});
