import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { removeTmpDir } from "./helpers/tmp.ts";
import { approve } from "../src/approval.ts";
import { ROOT, buildConfig } from "../src/config.ts";
import { evaluateDelegateGuard, type ApprovedAttemptRow } from "../src/guard.ts";
import { recommend } from "../src/router.ts";
import { Store, poolStatuses } from "../src/store.ts";

const HOOK_PATH = resolve(import.meta.dirname, "..", "hooks", "pre-delegate-guard.mjs");
const FIXTURES = join(ROOT, "test", "fixtures", "config");
const now = new Date("2026-12-09T14:00:00Z");

const sampleApproved: ApprovedAttemptRow = {
  attempt_id: "d1#1",
  decision_id: "d1",
  created_at: "2026-12-09T13:55:00Z",
  providerInstanceId: "antigravity",
  model: "gemini-4-neon",
  effort: "medium",
  target: JSON.stringify({
    providerInstanceId: "antigravity",
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "medium" }],
  }),
};

function runGuardHook(payload: unknown, env: Record<string, string | undefined>): string {
  return execFileSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("Phase 7 (Path A): evaluateDelegateGuard", () => {
  it("allows exact match in both array and object options formats", () => {
    const okArray = evaluateDelegateGuard(
      {
        task: "[dispatch:delegated] Build the chart",
        target: {
          providerInstanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "medium" }],
        },
      },
      [sampleApproved],
      { now },
    );
    assert.equal(okArray.allowed, true);
    assert.equal(okArray.matched_attempt_id, "d1#1");
    assert.equal(okArray.missing_delegated_prefix, false);

    const okObj = evaluateDelegateGuard(
      {
        task: "Build the chart without prefix",
        target: {
          providerInstanceId: "antigravity",
          model: "gemini-4-neon",
          options: { thought_level: "medium" },
        },
      },
      [sampleApproved],
      { now },
    );
    assert.equal(okObj.allowed, true);
    assert.equal(okObj.missing_delegated_prefix, true);
  });

  it("blocks silent effort escalation, model switch, missing target, and expired approvals", () => {
    const escalated = evaluateDelegateGuard(
      {
        task: "[dispatch:delegated] Build the chart",
        target: {
          providerInstanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "xhigh" }],
        },
      },
      [sampleApproved],
      { now },
    );
    assert.equal(escalated.allowed, false);
    assert.match(escalated.reason, /does not match/);

    const wrongModel = evaluateDelegateGuard(
      {
        task: "[dispatch:delegated] Build the chart",
        target: {
          providerInstanceId: "claudeAgent",
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "max" }],
        },
      },
      [sampleApproved],
      { now },
    );
    assert.equal(wrongModel.allowed, false);

    const noTarget = evaluateDelegateGuard({ task: "do work" }, [sampleApproved], { now });
    assert.equal(noTarget.allowed, false);
    assert.match(noTarget.reason, /explicit target/);

    const expired = evaluateDelegateGuard(
      {
        task: "[dispatch:delegated] Build the chart",
        target: {
          providerInstanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "medium" }],
        },
      },
      [{ ...sampleApproved, created_at: "2026-12-09T12:00:00Z" }],
      { now, maxAgeMinutes: 30 },
    );
    assert.equal(expired.allowed, false);
    assert.match(expired.reason, /no recent approved/);
  });
});

describe("Phase 7 (Path A): pre-delegate-guard.mjs hook integration", () => {
  it("enforces approved targets from dispatch.db, warns in warn mode, and blocks after finishAttempt", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-guard-"));
    let store: Store | undefined;
    try {
      const cfg = buildConfig(
        parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8")),
        parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8")),
        undefined,
        new Date(),
      );
      store = new Store(dir);
      const liveNow = new Date();
      const rec = recommend(
        cfg,
        { task_summary: "Fix bug", task_type: "bugfix", size: "small", risk: "normal" },
        { now: liveNow, pools: poolStatuses(cfg, { pools: {} }, liveNow), stats: {}, decisionId: "d-guard" },
      );
      store.recordDecision(rec, cfg, liveNow);

      const top = rec.candidates[0];
      // Before approval -> denied in enforce mode
      const before = runGuardHook(
        {
          tool_name: "mcp__t3-code__delegate_task",
          tool_input: { task: "[dispatch:delegated] Fix bug", target: top.target },
        },
        { DISPATCH_STATE_DIR: dir, DISPATCH_GUARD_MODE: "enforce" },
      );
      const beforeJson = JSON.parse(before);
      assert.equal(beforeJson.hookSpecificOutput.permissionDecision, "deny");

      // Warn mode -> allows with additionalContext warning
      const warned = runGuardHook(
        {
          tool_name: "mcp__t3-code__delegate_task",
          tool_input: { task: "[dispatch:delegated] Fix bug", target: top.target },
        },
        { DISPATCH_STATE_DIR: dir, DISPATCH_GUARD_MODE: "warn" },
      );
      const warnJson = JSON.parse(warned);
      assert.equal(warnJson.hookSpecificOutput.permissionDecision, undefined);
      assert.match(warnJson.hookSpecificOutput.additionalContext, /dispatch guard warning/);

      // Approve rank 1 -> exact target allowed with empty output
      const ap = approve(cfg, store, store.getDecision("d-guard")!, { decision_id: "d-guard", rank: 1 }, liveNow);
      assert.ok(!("error" in ap));

      const allowed = runGuardHook(
        {
          tool_name: "mcp__t3-code__delegate_task",
          tool_input: { task: "[dispatch:delegated] Fix bug", target: top.target },
        },
        { DISPATCH_STATE_DIR: dir, DISPATCH_GUARD_MODE: "enforce" },
      );
      assert.equal(allowed.trim(), "");

      // Finish the attempt -> reusing the old approval is now blocked
      store.finishAttempt("d-guard", 1, { outcome: "success", api_usd: 0.1 }, liveNow);
      const reused = runGuardHook(
        {
          tool_name: "mcp__t3-code__delegate_task",
          tool_input: { task: "[dispatch:delegated] Another task", target: top.target },
        },
        { DISPATCH_STATE_DIR: dir, DISPATCH_GUARD_MODE: "enforce" },
      );
      assert.equal(JSON.parse(reused).hookSpecificOutput.permissionDecision, "deny");

      // Off mode -> always empty
      const off = runGuardHook(
        {
          tool_name: "mcp__t3-code__delegate_task",
          tool_input: { task: "Anything", target: top.target },
        },
        { DISPATCH_STATE_DIR: dir, DISPATCH_GUARD_MODE: "off" },
      );
      assert.equal(off, "");
    } finally {
      store?.close();
      removeTmpDir(dir);
    }
  });
});
