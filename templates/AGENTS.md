<!-- Paste into AGENTS.md (Codex, Antigravity) and/or CLAUDE.md (Claude Code) of your project. -->

## Executor routing (Dispatch for T3 Code)

At the start of every NEW task — before reading code or editing files:

1. Classify the task: `task_type`, `size`, `risk`, `needs` (do not explore the repo for this).
2. If available, call `orchestrator_capabilities` and pass runnable models as `available`.
3. Call `recommend_executor` (MCP server `dispatch`), passing `current` = this thread's provider instance and model.
4. Show `card_markdown` verbatim and WAIT for my answer ("ок"/"ok", an alternative number, or my own choice).
5. On approval: if `same_as_current` is true, work here; otherwise call `delegate_task` with the candidate's `target` exactly as returned (always including `options`).
6. Never switch to a stronger model or higher effort without my approval.
7. After the task, call `log_outcome`. On usage-limit errors call `mark_rate_limited`.

Skip routing for follow-ups, clarifications and when I name the model myself.
