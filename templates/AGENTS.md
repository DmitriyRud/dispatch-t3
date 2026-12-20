<!-- Paste into AGENTS.md (Codex, Antigravity) and/or CLAUDE.md (Claude Code) of your project. -->

## Executor routing (Dispatch for T3 Code)

At the start of every NEW task (coding, UI/design, architecture, planning, research, docs, review, or choosing a model) — before reading code, editing files, or recommending a model yourself:

1. Classify the task: `task_type`, `size`, `risk`, `needs` (do not explore the repo for this).
2. Call `orchestrator_capabilities` (in Claude Code: `mcp__t3-code__orchestrator_capabilities`, load via `ToolSearch` if deferred — T3 tools may load late) and pass runnable models as `available` (`[]` if none can run a child task; omit only if the tool is absent).
3. Call `recommend_executor` (MCP server `dispatch`), passing `current` = this thread's provider instance, model and effort, `thread_state` = what `t3_thread_read` returned for this thread (omit it if the tool is unavailable), and `language` matching the language of the user's latest message (`"ru"` for Russian, `"en"` otherwise).
4. Show `card_markdown` **VERBATIM**: no paraphrasing, shortening, reformatting, translating, and no added lines (no intro text before the card, no own "Decision: <id>" line). Ask me only through the card's own text; then WAIT for my answer ("ок"/"ok" = option 1, an option number, my own model + effort, or a refusal).
5. Call `approve_executor` with my answer (`rank`, or `model_key` + `effort`, or `declined: true`).
6. If it returns `same_as_current: true`, work here; otherwise call `delegate_task` (`mcp__t3-code__delegate_task` — retry `ToolSearch` even if `orchestrator_capabilities` was missing on step 2, since T3 tools may load late) with the returned `target` exactly as returned (always including `options`) and **prefix the `task` text with `[dispatch:delegated]`** so the child skips routing.
7. Never switch to a stronger model or higher effort without my approval; to escalate, call `approve_executor` again with my new choice.
8. **REQUIRED before your final reply:** after each attempt finishes (including when a delegated child task wakes you up with its result), call `log_outcome(decision_id, outcome)` once **before** answering me (repeating is safe; use `blocked` instead of `failure` for external blockers like missing env/access/backend data); if you delegated and know this thread's token usage, pass `orchestrator_tokens`. On usage-limit errors call `mark_rate_limited`.

A follow-up only clarifies or supplements the currently approved step without adding any action. Starting a process or server, performing a browser or visual check, publishing, pushing, or deploying is a separate step. Route that step before acting unless the current approval explicitly covers it. Apply the same rule to any change outside the approved card, even in the same thread or when you propose the step yourself. Exception: starting local services or dev servers for manual verification in the current thread needs no recommend_executor or delegate_task.

A standalone approval, answer, or "continue" applies only to the pending choice or approved step. If I explicitly name both a model and effort for this step, call recommend_executor with user_named first, without an approval card or approve_executor, then call delegate_task with the returned target. The delegated child / subagent exception still applies (e.g. prompt starts with `[dispatch:delegated]`).
