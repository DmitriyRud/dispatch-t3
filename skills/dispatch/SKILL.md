---
name: dispatch
description: Use at the START of every new coding task, before reading code or editing files. Calls the Dispatch MCP server (dispatch-t3) to pick provider, model and minimal effort, shows the approval card and waits for the user's "ok". Not for follow-up messages inside an ongoing task.
---

# Dispatch

## When
- The user gives a **new** task (new goal, new bug, new feature).
- NOT for clarifications, "continue", answers to your questions, or approvals.
- Skip routing if the user already named a model/effort explicitly — just follow it.

## Steps
1. **Classify without exploring** (at most one quick file search):
   - `task_type`: bugfix | feature | refactor | tests | ui | devops | review | research | docs | architecture | data_science
   - `size`: small (1–2 files) | medium (up to ~10) | large (more, or unclear scope)
   - `risk`: low | normal | high (security, auth, payments, migrations, prod config, irreversible ops)
   - `needs`: vision (screenshots/images) | long_context (huge files/logs) | terminal
2. If T3 Code tools are available, call `orchestrator_capabilities` and collect runnable
   models (`canRunChildTask: true`) as `available: [{providerInstanceId, model, driverKind}]`.
   Pass `available: []` if it returned nothing runnable; omit `available` only if the tool does not exist.
3. Call `recommend_executor` with the classification, `available` and `current`
   (provider instance, model **and effort** of this thread).
4. Show `card_markdown` **verbatim**. **Stop and wait** for the user's answer.
5. Call `approve_executor` with the `decision_id` and the answer: "ok" → `rank: 1`;
   a number → that `rank` (the card shows real ranks); own choice → `model_key` + `effort`;
   refusal → `declined: true`.
6. Run what `approve_executor` returned:
   - `same_as_current: true` → do the work in this thread;
   - otherwise → `delegate_task` with the returned `target` **exactly as returned**
     (always with `options`; never rely on inherited effort);
   - delegation unavailable → ask the user to switch the thread model/effort manually.
7. When the attempt ends, call `log_outcome` (decision_id, outcome) once. Repeating it is safe.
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
