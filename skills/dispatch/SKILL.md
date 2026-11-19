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
3. Call `recommend_executor` with the classification, `available` and `current`
   (provider instance + model of this thread).
4. Show `card_markdown` **verbatim**. **Stop and wait** for the user's answer.
5. After approval:
   - chosen candidate has `same_as_current: true` → do the work in this thread;
   - otherwise → `delegate_task` with that candidate's `target` **exactly as returned**
     (always with `options`; never rely on inherited effort);
   - delegation unavailable → ask the user to switch the thread model/effort manually.
6. When the task ends, call `log_outcome` (decision_id, rank or model_key, outcome).
7. On a usage/rate-limit error call `mark_rate_limited`; if the user tells you
   remaining quota, call `update_quota`. Claude Pro and ChatGPT Plus quotas are read
   automatically from the local CLI logins; `sync_quota` forces a refresh.

## Rules
- Never raise model or effort on your own — propose it and wait for approval.
- Never send the task to a provider that is not in the card without the user's consent.
- Keep this orchestrating thread cheap (fast model, low effort).
