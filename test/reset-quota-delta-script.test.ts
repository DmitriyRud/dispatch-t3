import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { approve } from "../src/approval.ts";
import { ROOT, buildConfig } from "../src/config.ts";
import { recommend } from "../src/router.ts";
import { Store, poolStatuses } from "../src/store.ts";
import type { TaskInput } from "../src/types.ts";
import { removeTmpDir } from "./helpers/tmp.ts";

const FIXTURES = join(ROOT, "test", "fixtures", "config");
const read = (f: string) => parse(readFileSync(join(FIXTURES, f), "utf8"));
const start = Date.parse("2026-11-20T10:00:00Z");
const task: TaskInput = { task_summary: "t", task_type: "bugfix", size: "small", risk: "normal" };

describe("reset-quota-delta script", () => {
  it("clears only quota_delta of the named closed attempts, and only with --apply", (t) => {
    const cfg = buildConfig(read("router.yaml"), read("benchmarks.yaml"), undefined, new Date(start));
    const dir = mkdtempSync(join(tmpdir(), "dispatch-reset-delta-"));
    t.after(() => removeTmpDir(dir));
    const store = new Store(dir);
    // d0 and d1 are closed, d2 stays open.
    for (let i = 0; i < 3; i++) {
      const now = new Date(start + i * 60_000);
      const id = `d${i}`;
      const rec = recommend(cfg, task, {
        now,
        pools: poolStatuses(cfg, store.readState(), now),
        stats: {},
        decisionId: id,
      });
      store.recordDecision(rec, cfg, now);
      const r = approve(cfg, store, store.getDecision(id)!, { decision_id: id, rank: 1 }, now);
      assert.ok(!("error" in r), JSON.stringify(r));
      if (i === 2) continue;
      store.finishAttempt(id, 1, { outcome: "success", api_usd: 2, note: "n" }, new Date(+now + 30_000));
      store.db.prepare("UPDATE attempts SET quota_delta = 0.5 WHERE decision_id = ?").run(id);
    }
    const snapshot = () => ({ attempts: store.attempts(), state: store.readState() });
    const initial = snapshot();

    const run = (...args: string[]) =>
      spawnSync(process.execPath, [join(ROOT, "scripts", "reset-quota-delta.ts"), "--state-dir", dir, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          DISPATCH_STATE_DIR: dir,
          DISPATCH_CONFIG: join(FIXTURES, "router.yaml"),
          DISPATCH_BENCHMARKS: join(FIXTURES, "benchmarks.yaml"),
        },
      });

    const dry = run("--attempt", "d0");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /d0#1 .* api_usd=2 quota_delta=0\.5 -> null/);
    assert.match(dry.stdout, /observed 4 -> 4, samples 2 -> 1/);
    assert.match(dry.stdout, /dry-run/);
    assert.deepEqual(snapshot(), initial);

    assert.equal(run("--attempt", "d0", "--apply", "--dry-run").status, 0);
    // One bad id rejects the whole request.
    assert.match(run("--attempt", "d0", "--attempt", "d2", "--apply").stderr, /not closed: d2#1/);
    assert.match(run("--attempt", "d0", "--attempt", "nope", "--apply").stderr, /not found: nope/);
    assert.equal(run("--apply").status, 2);
    assert.deepEqual(snapshot(), initial);

    const applied = run("--attempt", "d0#1", "--apply");
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /updated 1 attempt/);
    assert.deepEqual(snapshot(), {
      ...initial,
      attempts: initial.attempts.map((a) => (a.attempt_id === "d0#1" ? { ...a, quota_delta: null } : a)),
    });
    store.close();
  });
});
