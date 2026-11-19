import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { approve, planEscalation } from "../src/approval.ts";
import { loadConfig } from "../src/config.ts";
import { recommend } from "../src/router.ts";
import { Store, buildStats, poolStatuses } from "../src/store.ts";
import type { RouterConfig, TaskInput } from "../src/types.ts";

let cfg: RouterConfig;
before(async () => {
  cfg = await loadConfig();
});

const tmp = () => mkdtempSync(join(tmpdir(), "dispatch-store-"));
const now = new Date("2026-11-19T12:00:00Z");
const bugfix: TaskInput = { task_summary: "fix", task_type: "bugfix", size: "small", risk: "normal" };

function decide(store: Store, task: TaskInput = bugfix, id = "d1") {
  const rec = recommend(cfg, task, { now, pools: poolStatuses(cfg, store.readState(), now), stats: {}, decisionId: id });
  store.recordDecision(rec, cfg, now);
  return store.getDecision(id)!;
}

describe("store: pools", () => {
  it("persists quota, spend and rate limits", () => {
    const store = new Store(tmp());
    store.updatePool("claude-pro", { remaining: 0.5, reported_at: now.toISOString(), spent_usd: 0 });
    store.addSpend("claude-pro", cfg.pools["claude-pro"].window_budget_usd * 0.1);
    const s = poolStatuses(cfg, store.readState(), now)["claude-pro"];
    assert.equal(s.known, true);
    assert.ok(Math.abs(s.remaining - 0.4) < 1e-9);

    store.updatePool("chatgpt-plus", { rate_limited_until: new Date(now.getTime() + 60_000).toISOString() });
    assert.equal(poolStatuses(cfg, store.readState(), now)["chatgpt-plus"].rate_limited, true);
    assert.equal(poolStatuses(cfg, store.readState(), new Date(now.getTime() + 120_000))["chatgpt-plus"].rate_limited, false);
  });

  it("clears a field patched with undefined", () => {
    const store = new Store(tmp());
    store.updatePool("claude-pro", { sync_error: "boom", remaining: 0.3 });
    assert.deepEqual(store.updatePool("claude-pro", { sync_error: undefined }), { remaining: 0.3 });
  });

  it("treats a pool as full after its reset time", () => {
    const st = { pools: { "claude-pro": { remaining: 0.1, resets_at: new Date(now.getTime() - 1000).toISOString() } } };
    const s = poolStatuses(cfg, st, now)["claude-pro"];
    assert.equal(s.known, false);
    assert.equal(s.remaining, cfg.policy.unknown_quota_assumption);
  });

  it("shares state between two connections to the same directory", () => {
    const dir = tmp();
    const a = new Store(dir);
    const b = new Store(dir);
    a.addSpend("claude-pro", 1);
    b.addSpend("claude-pro", 2);
    assert.equal(a.readState().pools["claude-pro"].spent_usd, 3);
  });
});

describe("store: journal", () => {
  it("records a decision with candidates and benchmark version", () => {
    const store = new Store(tmp());
    const d = decide(store);
    assert.equal(d.task.task_type, "bugfix");
    assert.ok(d.candidates.length > 0);
    assert.equal(d.benchmarks_as_of, cfg.benchmarks_as_of);
  });

  it("logging the same attempt twice charges once", () => {
    const store = new Store(tmp());
    const d = decide(store);
    const ok = approve(cfg, store, d, { decision_id: "d1", rank: 1 }, now);
    assert.ok(!("error" in ok));
    const first = store.finishAttempt("d1", 1, { outcome: "success", api_usd: 0.58 }, now);
    const second = store.finishAttempt("d1", 1, { outcome: "failure", api_usd: 0.58 }, now);
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.attempt.outcome, "success");
    assert.equal(store.attempts("d1").length, 1);
    assert.equal(store.readState().pools[d.candidates[0].pool.key].spent_usd, 0.58);
  });

  it("escalation creates a second attempt for the same decision", () => {
    const store = new Store(tmp());
    const d = decide(store);
    approve(cfg, store, d, { decision_id: "d1", rank: 1 }, now);
    store.finishAttempt("d1", 1, { outcome: "escalated", api_usd: 0.1 }, now);
    const esc = planEscalation(cfg, store, d, { decision_id: "d1", rank: 2 }, now);
    assert.ok(!("error" in esc) && esc.attempt === 2);
    store.finishAttempt("d1", 2, { outcome: "success", api_usd: 0.2 }, now);
    assert.deepEqual(store.attempts("d1").map((a) => a.outcome), ["escalated", "success"]);
    // The original choice stays the user's first answer.
    assert.equal(store.getApproval("d1")?.choice, "first");
  });

  it("classifies choices: alternative by rank, custom by model + effort, declined", () => {
    const store = new Store(tmp());
    const d = decide(store);
    const alt = approve(cfg, store, d, { decision_id: "d1", rank: 2 }, now);
    assert.ok(!("error" in alt) && alt.choice === "alternative" && alt.rank === 2);
    assert.deepEqual(alt.target, d.candidates[1].target);

    const top = d.candidates[0];
    const otherEffort = cfg.models.find((m) => m.key === top.model_key)!.efforts.find((e) => e !== top.effort)!;
    const custom = approve(cfg, store, d, { decision_id: "d1", model_key: top.model_key, effort: otherEffort }, now);
    assert.ok(!("error" in custom) && custom.choice === "custom");
    assert.equal(store.attempts("d1")[0].effort, otherEffort);

    approve(cfg, store, d, { decision_id: "d1", declined: true }, now);
    assert.equal(store.getApproval("d1")?.choice, "declined");
    assert.equal(store.attempts("d1").length, 0);
    assert.deepEqual(store.summary().approvals, { first: 0, alternative: 0, custom: 0, declined: 1 });
  });

  it("rejects a rank that is not in the card and an unsupported effort", () => {
    const store = new Store(tmp());
    const d = decide(store, { ...bugfix, available: [] });
    assert.ok("error" in approve(cfg, store, d, { decision_id: "d1", rank: 1 }, now));
    const argon = cfg.models.find((m) => !m.efforts.includes("max"))!;
    assert.ok("error" in approve(cfg, store, d, { decision_id: "d1", model_key: argon.key, effort: "max" }, now));
  });

  it("builds stats from finished executor attempts only", () => {
    const store = new Store(tmp());
    const d = decide(store);
    approve(cfg, store, d, { decision_id: "d1", rank: 1 }, now);
    assert.deepEqual(buildStats(store.outcomeRows()), {});
    store.finishAttempt("d1", 1, { outcome: "corrected", api_usd: 0 }, now);
    assert.deepEqual(buildStats(store.outcomeRows())[`${d.candidates[0].family}|bugfix`], { n: 1, score: 0.6 });
  });
});

describe("store: migration", () => {
  it("imports state.json and log.jsonl and renames them", () => {
    const dir = tmp();
    const decision = recommend(cfg, bugfix, { now, pools: poolStatuses(cfg, { pools: {} }, now), stats: {}, decisionId: "old" });
    const alt = decision.candidates[1];
    writeFileSync(join(dir, "state.json"), JSON.stringify({ pools: { "claude-pro": { remaining: 0.4, spent_usd: 1.5 } } }));
    writeFileSync(
      join(dir, "log.jsonl"),
      [
        { ts: "2026-11-18T10:00:00Z", kind: "decision", decision_id: "old", task: bugfix, candidates: decision.candidates, warnings: [] },
        { ts: "2026-11-18T10:05:00Z", kind: "outcome", decision_id: "old", model_key: alt.model_key, family: alt.family, task_type: "bugfix", effort: alt.effort, outcome: "escalated", user_override: false, est_api_usd: 0.2 },
        { ts: "2026-11-18T10:09:00Z", kind: "outcome", decision_id: "old", model_key: alt.model_key, family: alt.family, task_type: "bugfix", effort: alt.effort, outcome: "success", user_override: false, est_api_usd: 0.3 },
        { ts: "2026-11-18T11:00:00Z", kind: "outcome", decision_id: "orphan", model_key: "x", family: "f", task_type: "docs", outcome: "failure" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\nnot json\n",
    );
    const store = new Store(dir);
    assert.equal(store.readState().pools["claude-pro"].spent_usd, 1.5);
    assert.equal(store.getDecision("old")?.candidates.length, decision.candidates.length);
    assert.equal(store.getApproval("old")?.choice, "alternative");
    assert.deepEqual(store.attempts("old").map((a) => [a.attempt_no, a.outcome]), [[1, "escalated"], [2, "success"]]);
    assert.equal(store.attempts("orphan").length, 1);
    assert.equal(store.getApproval("orphan")?.choice, "custom");
    assert.ok(existsSync(join(dir, "state.json.migrated")) && existsSync(join(dir, "log.jsonl.migrated")));
    assert.ok(!existsSync(join(dir, "log.jsonl")));
    // Re-opening does not import again.
    new Store(dir);
    assert.equal(new Store(dir).attempts().length, 3);
  });
});
