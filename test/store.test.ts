import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { approve, planEscalation } from "../src/approval.ts";
import { readCatalog } from "../src/catalog.ts";
import { buildConfig } from "../src/config.ts";
import { DatabaseSync } from "node:sqlite";
import { recommend, routeTask, statsKey } from "../src/router.ts";
import { Store, aggregateTaskCosts, buildStats, poolStatuses, quotaDelta } from "../src/store.ts";
import type { RouterConfig, TaskInput } from "../src/types.ts";

const CONFIG = join(import.meta.dirname, "fixtures", "config");
const RAW = parse(readFileSync(join(CONFIG, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(CONFIG, "benchmarks.yaml"), "utf8"));

let cfg: RouterConfig;
before(async () => {
  cfg = buildConfig(structuredClone(RAW), BENCH, readCatalog(null), new Date());
});

const tmp = () => mkdtempSync(join(tmpdir(), "dispatch-store-"));
const now = new Date("2026-11-19T12:00:00Z");
const bugfix: TaskInput = { task_summary: "fix", task_type: "bugfix", size: "small", risk: "normal" };

function decide(store: Store, task: TaskInput = bugfix, id = "d1") {
  const rec = routeTask(cfg, task, {
    now,
    pools: poolStatuses(cfg, store.readState(), now),
    stats: {},
    decisionId: id,
  });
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
    assert.equal(
      poolStatuses(cfg, store.readState(), new Date(now.getTime() + 120_000))["chatgpt-plus"].rate_limited,
      false,
    );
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
    assert.deepEqual(
      store.attempts("d1").map((a) => a.outcome),
      ["escalated", "success"],
    );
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
    const top = d.candidates[0];
    const key = statsKey(top.target.providerInstanceId, top.target.model, top.effort, "bugfix", "normal");
    assert.deepEqual(buildStats(store.outcomeRows()), { [key]: { n: 1, score: 0.6 } });
  });

  it("stores the shadow rankings with the decision", () => {
    const store = new Store(tmp());
    const d = decide(store);
    assert.equal(d.shadow?.learning_mode, cfg.learning.mode);
    assert.ok(d.shadow?.variants.learning);
    assert.equal(d.shadow?.variants.learning?.changed, false, "no history yet, nothing to change");
    assert.deepEqual(store.shadowSummary().learning, { compared: 1, changed: 0, with_learned_cells: 0, examples: [] });
  });
});

describe("store: cost of the whole task (U4)", () => {
  const sonnet = () => cfg.models.find((m) => m.key === "claude-sonnet-5-5")!;
  const orch = () => {
    const m = sonnet();
    return {
      model_key: m.key,
      family: m.family,
      pool: m.pool,
      providerInstanceId: "claudeAgent",
      model: m.model,
      effort: "medium" as const,
      task_type: "bugfix",
      risk: "normal",
      target: null,
    };
  };

  it("sums executor attempts, escalations and orchestrator usage per decision", () => {
    const store = new Store(tmp());
    const d = decide(store);
    approve(cfg, store, d, { decision_id: "d1", rank: 1 }, now);
    store.finishAttempt("d1", 1, { outcome: "escalated", api_usd: 0.1 }, now);
    planEscalation(cfg, store, d, { decision_id: "d1", rank: 2 }, now);
    store.finishAttempt("d1", 2, { outcome: "success", api_usd: 0.25 }, now);
    const o1 = store.recordOrchestrator("d1", orch(), { api_usd: 0.05, actual_tokens: 10_000 }, now);
    const o2 = store.recordOrchestrator("d1", orch(), { api_usd: 0.05, actual_tokens: 10_000 }, now);
    assert.equal(o1.duplicate, false);
    assert.equal(o2.duplicate, true);
    assert.equal(o1.attempt.role, "orchestrator");

    // The orchestrator row is not an executor attempt.
    assert.deepEqual(
      store.attempts("d1").map((a) => a.attempt_no),
      [1, 2],
    );
    assert.equal(store.summary().attempts, 2);

    const [c] = store.taskCosts("d1");
    assert.equal(c.attempts, 2);
    assert.equal(c.escalations, 1);
    assert.equal(c.final_outcome, "success");
    assert.equal(c.accepted, true);
    assert.equal(c.first_attempt_success, false);
    assert.ok(Math.abs(c.executor_usd - 0.35) < 1e-9);
    assert.ok(Math.abs(c.orchestrator_usd - 0.05) < 1e-9);
    assert.ok(Math.abs(c.total_usd - 0.4) < 1e-9);
    assert.equal(store.summary().api_usd_total, 0.4);

    const g = aggregateTaskCosts(store.taskCosts())["normal|small"];
    assert.deepEqual(
      { tasks: g.tasks, accepted: g.accepted, escalations: g.escalations, total: g.total_usd, per: g.usd_per_accepted },
      { tasks: 1, accepted: 1, escalations: 1, total: 0.4, per: 0.4 },
    );
  });

  it("declining keeps the orchestrator row", () => {
    const store = new Store(tmp());
    decide(store);
    store.recordOrchestrator("d1", orch(), { api_usd: 0.01, actual_tokens: 1000 }, now);
    approve(cfg, store, store.getDecision("d1")!, { decision_id: "d1", declined: true }, now);
    assert.ok(store.getAttempt("d1", 0));
  });

  it("measures the observed quota change only when the quota was re-read in between", () => {
    const store = new Store(tmp());
    const d = decide(store);
    const pool = d.candidates[0].pool.key;
    store.updatePool(pool, { remaining: 0.8, reported_at: now.toISOString(), source: "manual" });
    approve(cfg, store, d, { decision_id: "d1", rank: 1 }, now);
    assert.equal(store.attempts("d1")[0].quota_before, 0.8);
    const later = new Date(now.getTime() + 600_000);
    store.updatePool(pool, { remaining: 0.72, reported_at: later.toISOString(), source: "manual" });
    const { attempt } = store.finishAttempt("d1", 1, { outcome: "success", api_usd: 0.1 }, later);
    assert.equal(attempt.quota_after, 0.72);
    assert.equal(attempt.quota_delta, 0.08);
    assert.deepEqual(store.taskCosts("d1")[0].quota_observed, { [pool]: 0.08 });

    // No new reading → no measurement; a reset in between → no measurement.
    const before = { quota_before: 0.8, quota_before_at: now.toISOString() };
    assert.equal(quotaDelta(before, { remaining: 0.7, at: now.toISOString() }), null);
    assert.equal(quotaDelta(before, { remaining: 0.95, at: later.toISOString() }), null);
    assert.equal(
      quotaDelta({ quota_before: null, quota_before_at: null }, { remaining: 0.7, at: later.toISOString() }),
      null,
    );
  });
});

describe("store: schema upgrade", () => {
  it("adds the new attempt columns to a v1 database", () => {
    const dir = tmp();
    const db = new DatabaseSync(join(dir, "dispatch.db"));
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '1');
      CREATE TABLE attempts (
        attempt_id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, attempt_no INTEGER NOT NULL,
        role TEXT NOT NULL DEFAULT 'executor', created_at TEXT NOT NULL,
        model_key TEXT NOT NULL, family TEXT NOT NULL, pool TEXT NOT NULL,
        providerInstanceId TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
        task_type TEXT NOT NULL, risk TEXT NOT NULL, target TEXT, outcome TEXT, finished_at TEXT,
        api_usd REAL, actual_tokens INTEGER, quota_delta REAL, note TEXT, UNIQUE (decision_id, attempt_no)
      );`);
    db.close();
    const store = new Store(dir);
    const cols = (store.db.prepare("PRAGMA table_info(attempts)").all() as Array<{ name: string }>).map((c) => c.name);
    for (const c of ["quota_before", "quota_before_at", "quota_after", "quota_after_at"])
      assert.ok(cols.includes(c), c);
    assert.equal(
      (store.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value,
      "5",
    );
    const d = decide(store);
    assert.ok(!("error" in approve(cfg, store, d, { decision_id: "d1", rank: 1 }, now)));
  });

  it("v4: migrates v3 attempts CHECK constraint to allow 'blocked' and excludes blocked from buildStats", async () => {
    const dir = tmp();
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(dir, "dispatch.db"));
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '3');
      CREATE TABLE pools (key TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE decisions (
        decision_id TEXT PRIMARY KEY, created_at TEXT NOT NULL,
        task_type TEXT, size TEXT, risk TEXT, profile TEXT, threshold REAL,
        task TEXT NOT NULL, candidates TEXT NOT NULL,
        excluded TEXT NOT NULL DEFAULT '[]', warnings TEXT NOT NULL DEFAULT '[]',
        benchmarks_as_of TEXT, shadow TEXT, data_version TEXT
      );
      INSERT INTO decisions (decision_id, created_at, task, candidates) VALUES ('d0', '2026-12-01T10:00:00Z', '{}', '[]');
      CREATE TABLE approvals (
        decision_id TEXT PRIMARY KEY REFERENCES decisions(decision_id),
        approved_at TEXT NOT NULL,
        choice TEXT NOT NULL CHECK (choice IN ('first', 'alternative', 'custom', 'declined')),
        rank INTEGER, model_key TEXT, providerInstanceId TEXT, model TEXT, effort TEXT,
        target TEXT, same_as_current INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE attempts (
        attempt_id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, attempt_no INTEGER NOT NULL,
        role TEXT NOT NULL DEFAULT 'executor', created_at TEXT NOT NULL,
        model_key TEXT NOT NULL, family TEXT NOT NULL, pool TEXT NOT NULL,
        providerInstanceId TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
        task_type TEXT NOT NULL, risk TEXT NOT NULL, target TEXT,
        outcome TEXT CHECK (outcome IN ('success', 'corrected', 'failure', 'escalated')),
        finished_at TEXT, api_usd REAL, actual_tokens INTEGER, quota_delta REAL, note TEXT,
        quota_before REAL, quota_before_at TEXT, quota_after REAL, quota_after_at TEXT,
        UNIQUE (decision_id, attempt_no)
      );
      INSERT INTO attempts (attempt_id, decision_id, attempt_no, created_at, model_key, family, pool, providerInstanceId, model, effort, task_type, risk, outcome, api_usd)
      VALUES ('d0#1', 'd0', 1, '2026-12-01T10:00:00Z', 'claude-opus-5-5', 'claude-opus-5-5', 'claude-pro', 'claudeAgent', 'claude-opus-5-5', 'low', 'bugfix', 'normal', 'success', 0.2);
    `);
    db.close();

    const store = new Store(dir);
    assert.equal(store.attempts("d0").length, 1);
    const d = decide(store);
    const ap = approve(cfg, store, d, { decision_id: "d1", rank: 1 }, now);
    assert.ok(!("error" in ap));
    const fin = store.finishAttempt(
      "d1",
      1,
      { outcome: "blocked", api_usd: 0.35, note: "missing staging access" },
      now,
    );
    assert.equal(fin.attempt.outcome, "blocked");
    assert.equal(store.summary().outcomes.blocked, 1);
    assert.equal(store.summary().api_usd_total, 0.55);

    const stats = buildStats(store.outcomeRows());
    const cell = stats["claudeAgent|claude-opus-5-5|low|bugfix|normal"];
    assert.equal(cell.n, 1, "blocked attempt must not increment quality cell count");
    assert.equal(cell.score, 1, "blocked attempt must not lower model quality score");
  });
});

describe("store: migration", () => {
  it("imports state.json and log.jsonl and renames them", () => {
    const dir = tmp();
    const decision = recommend(cfg, bugfix, {
      now,
      pools: poolStatuses(cfg, { pools: {} }, now),
      stats: {},
      decisionId: "old",
    });
    const alt = decision.candidates[1];
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ pools: { "claude-pro": { remaining: 0.4, spent_usd: 1.5 } } }),
    );
    writeFileSync(
      join(dir, "log.jsonl"),
      [
        {
          ts: "2026-11-18T10:00:00Z",
          kind: "decision",
          decision_id: "old",
          task: bugfix,
          candidates: decision.candidates,
          warnings: [],
        },
        {
          ts: "2026-11-18T10:05:00Z",
          kind: "outcome",
          decision_id: "old",
          model_key: alt.model_key,
          family: alt.family,
          task_type: "bugfix",
          effort: alt.effort,
          outcome: "escalated",
          user_override: false,
          est_api_usd: 0.2,
        },
        {
          ts: "2026-11-18T10:09:00Z",
          kind: "outcome",
          decision_id: "old",
          model_key: alt.model_key,
          family: alt.family,
          task_type: "bugfix",
          effort: alt.effort,
          outcome: "success",
          user_override: false,
          est_api_usd: 0.3,
        },
        {
          ts: "2026-11-18T11:00:00Z",
          kind: "outcome",
          decision_id: "orphan",
          model_key: "x",
          family: "f",
          task_type: "docs",
          outcome: "failure",
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\nnot json\n",
    );
    const store = new Store(dir);
    assert.equal(store.readState().pools["claude-pro"].spent_usd, 1.5);
    assert.equal(store.getDecision("old")?.candidates.length, decision.candidates.length);
    assert.equal(store.getApproval("old")?.choice, "alternative");
    assert.deepEqual(
      store.attempts("old").map((a) => [a.attempt_no, a.outcome]),
      [
        [1, "escalated"],
        [2, "success"],
      ],
    );
    assert.equal(store.attempts("orphan").length, 1);
    assert.equal(store.getApproval("orphan")?.choice, "custom");
    assert.ok(existsSync(join(dir, "state.json.migrated")) && existsSync(join(dir, "log.jsonl.migrated")));
    assert.ok(!existsSync(join(dir, "log.jsonl")));
    // Re-opening does not import again.
    new Store(dir);
    assert.equal(new Store(dir).attempts().length, 3);
  });
});
