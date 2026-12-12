import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROMPT_EVENTS_FILE, readPromptCoverage } from "../src/coverage.ts";

const HOOK_PATH = resolve(import.meta.dirname, "..", "hooks", "user-prompt-submit.mjs");

function runHook(payload: unknown, env: Record<string, string | undefined>): string {
  return execFileSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("pilot coverage counter (hook + readPromptCoverage)", () => {
  it("returns zeroes when prompt-events.jsonl does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-cov-"));
    try {
      const cov = readPromptCoverage(dir, 3);
      assert.equal(cov.total_prompts, 0);
      assert.equal(cov.routable_prompts, 0);
      assert.equal(cov.routable_sessions, 0);
      assert.equal(cov.decisions_total, 3);
      assert.equal(cov.decisions_per_routable_prompt, null);
      assert.equal(cov.decisions_per_routable_session, null);
      assert.equal(cov.malformed_lines, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs routable and short prompts without storing prompt text, session_id or cwd", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-cov-"));
    try {
      const secretPrompt = "Refactor the authentication middleware to rotate tokens on every refresh request";
      const secretSession = "session-secret-user-42";
      const secretCwd = "/Users/alice.smith/private-project";

      const out1 = runHook(
        { prompt: secretPrompt, session_id: secretSession, cwd: secretCwd },
        { DISPATCH_STATE_DIR: dir, DISPATCH_HOOK_LOG: undefined },
      );
      assert.match(out1, /\[dispatch\]/);

      const out2 = runHook(
        { prompt: "ок", session_id: secretSession, cwd: secretCwd },
        { DISPATCH_STATE_DIR: dir, DISPATCH_HOOK_LOG: undefined },
      );
      assert.equal(out2, "");

      const out3 = runHook(
        {
          prompt: "Add integration tests covering webhook signature verification for all providers",
          session_id: "session-2",
          cwd: secretCwd,
        },
        { DISPATCH_STATE_DIR: dir, DISPATCH_HOOK_LOG: undefined },
      );
      assert.match(out3, /\[dispatch\]/);

      const raw = readFileSync(join(dir, PROMPT_EVENTS_FILE), "utf8");
      assert.ok(!raw.includes(secretPrompt), "prompt text must never be stored");
      assert.ok(!raw.includes(secretSession), "raw session_id must never be stored");
      assert.ok(!raw.includes(secretCwd), "raw cwd must never be stored");
      assert.ok(!raw.includes("alice.smith"), "username in cwd must never be stored");

      const cov = readPromptCoverage(dir, 2);
      assert.equal(cov.total_prompts, 3);
      assert.equal(cov.routable_prompts, 2);
      assert.equal(cov.skipped_short_prompts, 1);
      assert.equal(cov.routable_sessions, 2);
      assert.equal(cov.decisions_per_routable_prompt, 1);
      assert.equal(cov.decisions_per_routable_session, 1);
      assert.equal(cov.malformed_lines, 0);
      assert.ok(cov.first_event_at);
      assert.ok(cov.last_event_at);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reminds agents to route new actions even in brief requests or after an acknowledgement", () => {
    const env = { DISPATCH_HOOK_LOG: "0" };
    for (const prompt of ["Запусти сервер", "ok, open the browser for a visual check"]) {
      const reminder = runHook({ prompt }, env);
      assert.match(reminder, /call recommend_executor first/);
      assert.match(reminder, /currently approved step without adding any action/);
      assert.match(reminder, /process or server.*browser or visual check.*publishing, pushing, or deploying/);
      assert.match(reminder, /outside the approved card/);
      assert.match(
        reminder,
        /start local services or dev servers for manual verification in the current thread without recommend_executor or delegate_task/,
      );
    }
    for (const prompt of ["2", "Continue.", "Продолжай!"]) {
      assert.equal(runHook({ prompt }, env), "");
    }
  });

  it("respects DISPATCH_HOOK_LOG=0", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-cov-"));
    try {
      const out = runHook(
        { prompt: "Implement caching for the catalog refresh endpoint with TTL invalidation", session_id: "s1" },
        { DISPATCH_STATE_DIR: dir, DISPATCH_HOOK_LOG: "0" },
      );
      assert.match(out, /\[dispatch\]/);
      assert.equal(existsSync(join(dir, PROMPT_EVENTS_FILE)), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips reminder and marks routable: false for [dispatch:delegated] child prompts", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-cov-"));
    try {
      const out = runHook(
        {
          prompt: "[dispatch:delegated] Implement the pagination fix and add unit tests for boundary pages",
          session_id: "child-1",
        },
        { DISPATCH_STATE_DIR: dir, DISPATCH_HOOK_LOG: undefined },
      );
      assert.equal(out, "");
      const cov = readPromptCoverage(dir, 0);
      assert.equal(cov.total_prompts, 1);
      assert.equal(cov.routable_prompts, 0);
      assert.equal(cov.routable_sessions, 0);
      assert.equal(cov.skipped_short_prompts, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips malformed lines gracefully and deduplicates sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-cov-"));
    try {
      const lines = [
        JSON.stringify({
          ts: "2026-11-20T10:00:00.000Z",
          source: "claude_hook",
          routable: true,
          session_hash: "aaaa1111bbbb",
        }),
        "not json at all",
        JSON.stringify({
          ts: "2026-11-20T10:05:00.000Z",
          source: "claude_hook",
          routable: true,
          session_hash: "aaaa1111bbbb",
        }),
        JSON.stringify({
          ts: "2026-11-20T10:06:00.000Z",
          source: "claude_hook",
          routable: false,
          session_hash: "cccc2222dddd",
        }),
        JSON.stringify({ wrong: "shape" }),
      ].join("\n");
      writeFileSync(join(dir, PROMPT_EVENTS_FILE), lines + "\n", "utf8");

      const cov = readPromptCoverage(dir, 1);
      assert.equal(cov.total_prompts, 3);
      assert.equal(cov.routable_prompts, 2);
      assert.equal(cov.skipped_short_prompts, 1);
      assert.equal(cov.routable_sessions, 1);
      assert.equal(cov.decisions_per_routable_prompt, 0.5);
      assert.equal(cov.decisions_per_routable_session, 1);
      assert.equal(cov.malformed_lines, 2);
      assert.equal(cov.first_event_at, "2026-11-20T10:00:00.000Z");
      assert.equal(cov.last_event_at, "2026-11-20T10:06:00.000Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
