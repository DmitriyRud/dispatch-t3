#!/usr/bin/env node
// Optional Claude Code `UserPromptSubmit` hook.
// Text printed to stdout (exit code 0) is added to the model's context, so the agent is reminded
// to route new tasks even if it would otherwise skip the AGENTS.md / CLAUDE.md instruction.
// Also appends a privacy-safe counter entry (no prompt text, hashed session/cwd) to
// <stateDir>/prompt-events.jsonl so `get_stats` can report pilot routing coverage.
// Set DISPATCH_HOOK_LOG=0 to disable the counter file.
// T3 Code's Claude provider runs project and user hooks (~/.claude/settings.json, .claude/settings.json); verified 2026-11-19.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkHookNode } from "./lib/node-version.mjs";

checkHookNode();

function resolveStateDir() {
  const fromEnv = process.env.DISPATCH_STATE_DIR ?? process.env.ROUTER_STATE_DIR;
  if (fromEnv) return fromEnv;
  const current = join(homedir(), ".dispatch-t3");
  const legacy = join(homedir(), ".t3-executor-router");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

const shortHash = (value) =>
  typeof value === "string" && value.length > 0
    ? createHash("sha256").update(value).digest("hex").slice(0, 12)
    : undefined;

function logEvent(routable, payload, extra = {}) {
  if (process.env.DISPATCH_HOOK_LOG === "0") return;
  try {
    const dir = resolveStateDir();
    mkdirSync(dir, { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      source: "claude_hook",
      routable,
      ...extra,
    };
    const sessionHash = shortHash(payload.session_id);
    const cwdHash = shortHash(payload.cwd);
    if (sessionHash) entry.session_hash = sessionHash;
    if (cwdHash) entry.cwd_hash = cwdHash;
    appendFileSync(join(dir, "prompt-events.jsonl"), JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // Never block or fail a Claude Code prompt if logging fails.
  }
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  const prompt = String(payload?.prompt ?? "");
  if (/\[dispatch:delegated\]/i.test(prompt)) {
    logEvent(false, payload ?? {}, { delegated: true });
    process.exit(0);
  }
  const p = prompt.trim().toLowerCase();
  const isShortReply = !p || /^(?:ок|ok|да|yes|нет|no|\d+|продолжи|продолжай|продолжить|continue|go)[.!]?$/.test(p);
  logEvent(!isShortReply, payload ?? {});
  if (isShortReply) process.exit(0);
  process.stdout.write(
    "[dispatch] Before starting a NEW step or task (code, UI/design, planning, research, docs, or choosing a model), " +
      "call recommend_executor first (pass language: 'ru' for Russian user messages, 'en' otherwise), show card_markdown and wait for approval. Never recommend a model from memory. " +
      "A follow-up only clarifies or supplements the currently approved step without adding any action. " +
      "Starting a process or server, performing a browser or visual check, publishing, pushing, or deploying is a separate step. " +
      "Route that step before acting unless the current approval explicitly covers it. Apply the same rule to any change outside the approved card, " +
      "even in the same thread or when you propose the step yourself. " +
      "Exception: start local services or dev servers for manual verification in the current thread without recommend_executor or delegate_task. " +
      "If the user explicitly named both a model and effort for this step, call recommend_executor with user_named first, without an approval card or approve_executor, then call delegate_task with the returned target.\n",
  );
  process.exit(0);
});
