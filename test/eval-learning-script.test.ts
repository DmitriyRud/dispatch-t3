import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { approve } from "../src/approval.ts";
import { ROOT, buildConfig } from "../src/config.ts";
import { recommend } from "../src/router.ts";
import { Store, poolStatuses } from "../src/store.ts";
import type { Effort, TaskInput } from "../src/types.ts";

const FIXTURES = join(ROOT, "test", "fixtures", "config");
const read = (f: string) => parse(readFileSync(join(FIXTURES, f), "utf8"));
const start = Date.parse("2026-11-20T10:00:00Z");
const task: TaskInput = { task_summary: "t", task_type: "bugfix", size: "small", risk: "normal" };

describe("eval-learning script", () => {
  it("counts harm before savings and slices by models available now", () => {
    const cfg = buildConfig(read("router.yaml"), read("benchmarks.yaml"), undefined, new Date(start));
    const retired = cfg.models.find((m) => !m.enabled)!.key;
    const dir = mkdtempSync(join(tmpdir(), "dispatch-eval-script-"));
    const store = new Store(dir);
    const add = (i: number, choice: { rank: number } | { model_key: string; effort: Effort }) => {
      const now = new Date(start + i * 60_000);
      const id = `d${i}`;
      const rec = recommend(cfg, task, {
        now,
        pools: poolStatuses(cfg, store.readState(), now),
        stats: {},
        decisionId: id,
      });
      store.recordDecision(rec, cfg, now);
      const r = approve(cfg, store, store.getDecision(id)!, { decision_id: id, ...choice }, now);
      assert.ok(!("error" in r), JSON.stringify(r));
      store.finishAttempt(id, 1, { outcome: "success", api_usd: 0.1 }, new Date(+now + 30_000));
    };
    // Successes of the cheaper rank 2 make the policy prefer it; then the baseline pick succeeds three times.
    for (let i = 0; i < 20; i++) add(i, { rank: 2 });
    for (let i = 20; i < 23; i++) add(i, { rank: 1 });
    add(23, { model_key: retired, effort: "high" });
    store.close();

    const out = execFileSync(
      process.execPath,
      [join(ROOT, "scripts", "eval-learning.ts"), "--json", "--state-dir", dir],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          DISPATCH_STATE_DIR: dir,
          DISPATCH_CONFIG: join(FIXTURES, "router.yaml"),
          DISPATCH_BENCHMARKS: join(FIXTURES, "benchmarks.yaml"),
        },
      },
    );
    const r = JSON.parse(out);
    const replay = r.policies.bayesian_learning;
    assert.equal(replay.harmful, 3, "the replay verdict counts harm before savings");
    assert.equal(replay.harmful_shift_rate, Math.round((3 / replay.shifts) * 10_000) / 10_000);
    const gate = r.readiness.checks.find((c: { name: string }) => c.name === "harmful_shift_rate");
    assert.equal(gate.actual, replay.harmful_shift_rate);
    assert.ok(
      replay.examples.every((e: { verdict: string; user: string; baseline: string; outcome: string }) =>
        e.user === e.baseline && e.outcome === "success" ? e.verdict === "harmful" : true,
      ),
    );
    assert.equal(
      r.by_chosen_model.reduce((n: number, x: { harmful: number }) => n + x.harmful, 0),
      replay.harmful,
    );

    assert.equal(r.dataset.decisions, 24);
    assert.equal(r.available_now.dataset.decisions, 23);
    assert.ok(!r.available_now.models.includes(retired));
    assert.ok(!r.available_now.by_chosen_model.some((x: { model: string }) => x.model === retired));
    assert.equal(r.available_now.policies.bayesian_learning.harmful, 3);
  });
});
