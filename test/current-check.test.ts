// `current` is the caller's claim about its own thread: it is checked against thread_state (t3_thread_read) and
// never trusted blindly. Frozen fixtures only; no live T3 Code, no live config.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { approve } from "../src/approval.ts";
import { ROOT, buildConfig } from "../src/config.ts";
import { recommend, routeTask, verifyCurrent } from "../src/router.ts";
import { Store, poolStatuses } from "../src/store.ts";
import type { LanguageSetting, RouterConfig, TaskInput } from "../src/types.ts";

const now = new Date("2026-11-19T12:00:00Z");
const FIXTURES = join(ROOT, "test", "fixtures", "config");
const CYRILLIC = /[а-яА-ЯёЁ]/;
const bugfix: TaskInput = { task_summary: "fix", task_type: "bugfix", size: "small", risk: "normal" };
let cfg: RouterConfig;

before(() => {
  const raw = parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8"));
  const bench = parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8"));
  cfg = buildConfig(raw, bench, undefined, now);
});

const route = (task: TaskInput, language: LanguageSetting = "en") => {
  const c = { ...cfg, language };
  return recommend(c, task, { now, pools: poolStatuses(c, { pools: {} }, now), stats: {}, decisionId: "t" });
};

function topCurrent() {
  const top = route(bugfix).candidates[0];
  const current = { providerInstanceId: top.target.providerInstanceId, model: top.target.model, effort: top.effort };
  return { top, current };
}

describe("current verification", () => {
  it("verifyCurrent: verified, mismatch, unverified, absent", () => {
    const c = { providerInstanceId: "a", model: "m", effort: "high" as const };
    assert.equal(verifyCurrent(undefined, c), null);
    assert.equal(verifyCurrent(c, c)?.status, "verified");
    assert.equal(verifyCurrent(c, undefined)?.status, "unverified");
    assert.equal(verifyCurrent(c, { model: "m" })?.status, "unverified", "thread data is partial");
    const bad = verifyCurrent(c, { ...c, model: "n", effort: "low" });
    assert.equal(bad?.status, "mismatch");
    assert.deepEqual(bad?.mismatches.map((m: { field: string }) => m.field), ["model", "effort"]);
  });

  it("match: same_as_current kept, no warning", () => {
    const { top, current } = topCurrent();
    const rec = route({ ...bugfix, current, thread_state: current });
    assert.equal(rec.task.current_check?.status, "verified");
    assert.equal(rec.candidates.find((c) => c.model_key === top.model_key && c.effort === top.effort)!.same_as_current, true);
    assert.doesNotMatch(rec.card_markdown, /not verified|does not match/);
  });

  it("mismatch: same_as_current disabled, warning names the difference (en and ru)", () => {
    const { current } = topCurrent();
    const actual = { ...current, model: "some-other-model", effort: current.effort === "low" ? ("max" as const) : ("low" as const) };
    const en = route({ ...bugfix, current, thread_state: actual });
    assert.equal(en.task.current_check?.status, "mismatch");
    assert.ok(en.candidates.every((c) => !c.same_as_current));
    assert.match(en.card_markdown, /does not match the thread data/);
    assert.match(en.card_markdown, /some-other-model/);
    assert.doesNotMatch(en.card_markdown, CYRILLIC);
    const ru = route({ ...bugfix, current, thread_state: actual }, "ru");
    assert.match(ru.card_markdown, /не совпадает с данными треда/);
  });

  it("thread data unavailable: only a warning, same_as_current kept", () => {
    const { top, current } = topCurrent();
    const en = route({ ...bugfix, current });
    assert.equal(en.task.current_check?.status, "unverified");
    assert.equal(en.candidates.find((c) => c.model_key === top.model_key && c.effort === top.effort)!.same_as_current, true);
    assert.match(en.card_markdown, /`current` not verified/);
    assert.match(route({ ...bugfix, current }, "ru").card_markdown, /не проверен/);
  });

  it("no current: no check, no warning", () => {
    const rec = route(bugfix);
    assert.equal(rec.task.current_check, undefined);
    assert.doesNotMatch(rec.card_markdown, /not verified/);
  });

  it("approval: mismatch never returns same_as_current, even for a custom choice; unverified approval warns", () => {
    const { top, current } = topCurrent();
    const en = { ...cfg, language: "en" as const };
    const mk = (task: TaskInput, id: string) => {
      const store = new Store(mkdtempSync(join(tmpdir(), "dispatch-current-")));
      const rec = routeTask(cfg, task, { now, pools: poolStatuses(cfg, store.readState(), now), stats: {}, decisionId: id });
      store.recordDecision(rec, cfg, now);
      return { store, decision: store.getDecision(id)! };
    };
    const bad = mk({ ...bugfix, current, thread_state: { ...current, model: "other" } }, "d1");
    const a = approve(en, bad.store, bad.decision, { decision_id: "d1", model_key: top.model_key, effort: top.effort }, now);
    assert.ok(!("error" in a));
    assert.equal(a.same_as_current, false);
    assert.ok(a.warnings.some((w) => /does not match/.test(w)));

    const unver = mk({ ...bugfix, current }, "d2");
    const b = approve(en, unver.store, unver.decision, { decision_id: "d2", rank: 1 }, now);
    assert.ok(!("error" in b));
    assert.equal(b.same_as_current, top.rank === 1);
    if (b.same_as_current) assert.ok(b.warnings.some((w) => /not verified/.test(w)));

    const ok = mk({ ...bugfix, current, thread_state: current }, "d3");
    const c = approve(en, ok.store, ok.decision, { decision_id: "d3", rank: 1 }, now);
    assert.ok(!("error" in c) && c.same_as_current && c.warnings.length === 0);
  });
});
