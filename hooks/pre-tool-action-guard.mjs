#!/usr/bin/env node
// Claude Code `PreToolUse` hook blocking unplanned side-effect actions (starting servers/processes,
// browser checks, publish, push, deploy) unless the current active approval in dispatch.db allows them.
// Requires Node >= 22.18 (uses built-in node:sqlite to read <stateDir>/dispatch.db read-only).
// Modes via DISPATCH_ACTION_GUARD_MODE:
//   - enforce (default): blocks unapproved actions with permissionDecision: "deny"
//   - warn: allows the call but injects a warning into model context
//   - off: disables the guard completely
// Ambiguous matches (`node app.ts`) and `git push` without an open step never deny; the former only warns.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkHookNode } from "./lib/node-version.mjs";

checkHookNode();
const mode = (process.env.DISPATCH_ACTION_GUARD_MODE ?? "enforce").toLowerCase();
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
    console.error("Dispatch hook: invalid PreToolUse input. Allowing the tool call.");
    process.exit(0);
  }

  const toolName = String(payload?.tool_name ?? "");
  const toolInput = payload?.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  if (!toolName) process.exit(0);

  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const { classifyToolAction, evaluateActionGuard, isAllowedDevCommand, readActiveApprovedActions } = await import(
      pathToFileURL(join(root, "src", "action-guard.ts")).href
    );

    // Fast path: skip opening SQLite when the tool call triggers no guarded action class.
    const detected = classifyToolAction(toolName, toolInput);
    if (!detected.length) process.exit(0);
    if (
      detected.every((hit) => hit.action === "start_process") &&
      isAllowedDevCommand(payload.cwd, toolInput.command, process.env.DISPATCH_ACTION_GUARD_ALLOW)
    )
      process.exit(0);

    const maxAgeRaw =
      process.env.DISPATCH_ACTION_GUARD_MAX_AGE_MINUTES ?? process.env.DISPATCH_GUARD_MAX_AGE_MINUTES ?? "30";
    const maxAgeMinutes = Number(maxAgeRaw);
    const activeSteps = await readActiveApprovedActions(resolveStateDir());
    const decision = evaluateActionGuard(toolName, toolInput, activeSteps, {
      maxAgeMinutes: Number.isFinite(maxAgeMinutes) && maxAgeMinutes > 0 ? maxAgeMinutes : 30,
    });

    if (decision.allowed && decision.warning) {
      // Ambiguous match (e.g. `node app.ts`): never blocked, only a warning in model context (also in enforce mode).
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext: `[dispatch action guard warning] ${decision.warning}`,
          },
        }) + "\n",
      );
    } else if (!decision.allowed) {
      if (mode === "warn") {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              additionalContext: `[dispatch action guard warning] ${decision.reason}`,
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
    }
  } catch {
    console.error("Dispatch hook: action guard could not complete its check. Allowing the tool call.");
  }
  process.exit(0);
});
