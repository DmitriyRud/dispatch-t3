#!/usr/bin/env node
// Optional Claude Code `UserPromptSubmit` hook.
// Text printed to stdout (exit code 0) is added to the model's context, so the agent is reminded
// to route new tasks even if it would otherwise skip the AGENTS.md / CLAUDE.md instruction.
// T3 Code's Claude provider runs project hooks (.claude/settings.json / settings.local.json); verified 2026-11-19.
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  let prompt = "";
  try {
    prompt = String(JSON.parse(raw).prompt ?? "");
  } catch {
    process.exit(0);
  }
  const p = prompt.trim().toLowerCase();
  const isShortReply = p.length < 25 || /^(ок|ok|да|yes|нет|no|\d+|продолж|continue|go)\b/.test(p);
  if (isShortReply) process.exit(0);
  process.stdout.write(
    "[dispatch] If this message starts a NEW task, call recommend_executor first, " +
      "show card_markdown and wait for approval. Skip for follow-ups or if the user named a model.\n",
  );
  process.exit(0);
});
