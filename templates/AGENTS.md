<!-- Paste into AGENTS.md (Codex, Antigravity) and/or CLAUDE.md (Claude Code) of your project. -->

## Executor routing (Dispatch for T3 Code)

At the start of every NEW task — before reading code or editing files:

1. Classify the task: `task_type`, `size`, `risk`, `needs` (do not explore the repo for this).
2. If available, call `orchestrator_capabilities` and pass runnable models as `available` (`[]` if none can run a child task).
3. Call `recommend_executor` (MCP server `dispatch`), passing `current` = this thread's provider instance, model and effort.
4. Show `card_markdown` verbatim and WAIT for my answer ("ок"/"ok" = option 1, an option number, my own model + effort, or a refusal).
5. Call `approve_executor` with my answer (`rank`, or `model_key` + `effort`, or `declined: true`).
6. If it returns `same_as_current: true`, work here; otherwise call `delegate_task` with the returned `target` exactly as returned (always including `options`).
7. Never switch to a stronger model or higher effort without my approval; to escalate, call `approve_executor` again with my new choice.
8. After each attempt, call `log_outcome` once (repeating is safe); if you delegated and know this thread's token usage, pass it as `orchestrator_tokens`. On usage-limit errors call `mark_rate_limited`.

Skip routing for follow-ups, clarifications and when I name the model myself.
