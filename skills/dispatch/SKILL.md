---
name: dispatch
description: Use at the START of EVERY new task (coding, UI/design, architecture, planning, research, docs, review, or choosing a model), before reading code, editing files, or recommending a model yourself. Calls the Dispatch MCP server (dispatch-t3) to pick provider, model and minimal effort, shows the approval card and waits for the user's "ok". Route each new step outside the approved scope, even in an ongoing task.
---

# Dispatch

## When
- The user gives a **new** task of any kind (code, UI/design, planning, architecture, research, docs, review, or asking which model/executor to use).
- Never recommend a model from memory — always call `recommend_executor` so real benchmarks and live subscription limits are used.
- **NEVER route if you are a delegated child / subagent or if the prompt starts with `[dispatch:delegated]`** — execute the task directly.
- A follow-up only clarifies or supplements the currently approved step without adding any action. Starting a process or server, performing a browser or visual check, publishing, pushing, or deploying is a separate step. Route that step before acting unless the current approval explicitly covers it. Apply the same rule to any change outside the approved card, even in the same thread or when you propose the step yourself. Exception: starting local services or dev servers for manual verification in the current thread needs no recommend_executor or delegate_task.
- A standalone approval, answer, or "continue" applies only to the pending choice or approved step.
- If the user explicitly named both a model and effort for this step, call recommend_executor with user_named first, without an approval card or approve_executor, then call delegate_task with the returned target.

## Steps
1. **Classify without exploring** (at most one quick file search):
   - `task_type`: bugfix | feature | refactor | tests | ui | devops | review | research | docs | architecture | data_science
   - `size`: small (1–2 files) | medium (up to ~10) | large (more, or unclear scope)
   - `risk`: low | normal | high (security, auth, payments, migrations, prod config, irreversible ops)
   - `needs`: vision (screenshots/images) | long_context (huge files/logs) | terminal
2. If T3 Code tools are available, call `orchestrator_capabilities` (in Claude Code: `mcp__t3-code__orchestrator_capabilities`, load via `ToolSearch` if deferred — T3 tools may load late, so try the exact name before treating it as absent) and collect runnable
   models (`canRunChildTask: true`) as `available: [{providerInstanceId, model, driverKind}]`.
   Pass `available: []` if it returned nothing runnable; omit `available` only if the tool does not exist.
3. Call `recommend_executor` with the classification, `available`, `current`
   (provider instance, model **and effort** of this thread), `thread_state` (what `t3_thread_read` returned for this thread; omit it if the tool is unavailable or fails), and `language` matching the language of the user's latest message (`"ru"` for Russian, `"en"` otherwise).
4. Show `card_markdown` **VERBATIM**: no paraphrasing, shortening, reformatting, translating, and no added lines (no intro text before the card, no own "Decision: <id>" line). Ask the user only through the card's own text. **Stop and wait** for the user's answer.
5. Call `approve_executor` with the `decision_id` and the answer: "ok" → `rank: 1`;
   a number → that `rank` (the card shows real ranks); own choice → `model_key` + `effort`;
   refusal → `declined: true`.
6. Run what `approve_executor` returned:
   - `same_as_current: true` → do the work in this thread;
   - otherwise → call `delegate_task` (`mcp__t3-code__delegate_task` — retry `ToolSearch` now even if `orchestrator_capabilities` was not loaded on step 2, since T3 tools may load late) with the returned `target` **exactly as returned**
     (always with `options`; never rely on inherited effort), and **prefix the delegated `task` prompt with `[dispatch:delegated]`** so the child skips routing;
   - delegation unavailable → ask the user to switch the thread model/effort manually.
7. **REQUIRED before your final reply:** when the attempt ends (including as soon as a delegated `delegate_task` finishes and wakes you up), call `log_outcome(decision_id, outcome)` once **before** replying with the final result to the user. Repeating it is safe. Use `blocked` (not `failure`) for external blockers such as missing credentials, env/DB access, backend data, or unavailable tools.
   If you delegated and know how many tokens this orchestrating thread used, add `orchestrator_tokens`.
   To escalate: propose it, wait for approval, log the failed attempt as `escalated`,
   call `approve_executor` again with the new choice, run it, then `log_outcome` again.
8. On a usage/rate-limit error call `mark_rate_limited`; if the user tells you
   remaining quota, call `update_quota`. Claude Pro and ChatGPT Plus quotas are read
   automatically from the local CLI logins, Antigravity quotas from the local Antigravity hub
   while Antigravity or `agy` is running; `sync_quota` forces a refresh.
9. The catalog refreshes itself in the background about once a day. If the user asks to update
   model prices, model lists or effort levels now, call `refresh_catalog`
   and report its `changed` and `warnings`. It never edits the YAML config.
10. If `warnings` mention new models, tell the user once. If they want one, take its `draft` from
    `router_status.catalog.model_changes.new`, fill in the TODO values with them and add it to
    `config/router.yaml` only with their approval. New models are never recommended until added.

## Rules
- Never raise model or effort on your own — propose it and wait for approval.
- Never send the task to a provider that is not in the card without the user's consent.
- Keep this orchestrating thread cheap (fast model, low effort).
