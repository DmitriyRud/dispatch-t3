#!/usr/bin/env node
// Phase 7 (Path A): Claude Code `PreToolUse` hook enforcing Dispatch approval before `delegate_task`.
// Requires Node >= 22.18 (uses built-in node:sqlite to read <stateDir>/dispatch.db read-only).
// Modes via DISPATCH_GUARD_MODE:
//   - enforce (default): blocks unapproved or mismatched delegate_task calls
//   - warn: allows the call but injects a warning into model context
//   - off: disables the guard completely
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkHookNode } from "./lib/node-version.mjs";

checkHookNode();
const mode = (process.env.DISPATCH_GUARD_MODE ?? "enforce").toLowerCase();
if (mode === "off") process.exit(0);

function resolveStateDir() {
  const fromEnv = process.env.DISPATCH_STATE_DIR ?? process.env.ROUTER_STATE_DIR;
  if (fromEnv) return fromEnv;
  const current = join(homedir(), ".dispatch-t3");
  const legacy = join(homedir(), ".t3-executor-router");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", async () => {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const toolName = String(payload?.tool_name ?? "");
  if (!toolName.endsWith("delegate_task")) process.exit(0);

  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const { evaluateDelegateGuard, readPendingApprovedAttempts } = await import(
      pathToFileURL(join(root, "src", "guard.ts")).href
    );
    const maxAgeMinutes = Number(process.env.DISPATCH_GUARD_MAX_AGE_MINUTES ?? "30");
    const pending = await readPendingApprovedAttempts(resolveStateDir());
    const decision = evaluateDelegateGuard(payload?.tool_input ?? {}, pending, {
      maxAgeMinutes: Number.isFinite(maxAgeMinutes) && maxAgeMinutes > 0 ? maxAgeMinutes : 30,
    });

    if (!decision.allowed) {
      if (mode === "warn") {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              additionalContext: `[dispatch guard warning] ${decision.reason}`,
            },
          }) + "\n",
        );
      } else {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: decision.reason,
            },
          }) + "\n",
        );
      }
      process.exit(0);
    }

    if (decision.missing_delegated_prefix) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext:
              "[dispatch guard] Reminder: prefix delegated task prompts with '[dispatch:delegated]' so the child thread skips Dispatch routing.",
          },
        }) + "\n",
      );
    }
  } catch {
    console.error("Dispatch hook: delegate guard could not complete its check. Allowing the tool call.");
  }
  process.exit(0);
});
