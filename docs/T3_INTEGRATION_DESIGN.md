# Design plan for a server-side Dispatch integration in T3 Code (Phase 7, Path B)

This document describes the architecture of enforced routing **on the T3 Code server and UI side** (`pingdotgg/t3code`) — the next step after the client-side guard via Claude Code's `PreToolUse` hook (`hooks/pre-delegate-guard.mjs`, Path A).

---

## 1. Why Path B is needed if Path A already exists

| Requirement | Path A (`PreToolUse` hook in `dispatch-t3`) | Path B (integration into the T3 Code server) |
|---|---|---|
| Blocking inconsistent `delegate_task` and hidden escalation | Yes (Claude Code only) | Yes (Claude, Codex, Antigravity — all providers) |
| Guaranteed coverage of 100% of new tasks | No (depends on whether the agent calls `recommend_executor` before starting work) | Yes (the virtual "Auto" provider intercepts the thread's first message) |
| 100% `log_outcome` filling and exact `actual_tokens` / `orchestrator_tokens` | Depends on the agent's discipline | Automatic, from run-completion events in the T3 Code server |
| A native approval card in the UI (buttons instead of the text "ok") | No (a Markdown card in the chat) | Yes (`pendingRequest` in the T3 Code UI) |
| Maintenance cost | Zero (independent of T3 Code updates) | Needs a PR to upstream `pingdotgg/t3code` or support for a fork |

---

## 2. Architecture in T3 Code

The integration relies on existing extension points of `pingdotgg/t3code` (analysed at commit `42d23872`):
- the provider registry: `apps/server/src/provider/ProviderInstanceRegistryHydration.ts`, `builtInDrivers.ts`;
- snapshots and limits: `~/.t3/caches/<instanceId>.json` (`usageLimits.windows[]`, `models[]`);
- orchestration: the `orchestrator_capabilities`, `delegate_task`, `task_status` handlers;
- interactive requests to the user: the `pendingRequest` mechanism (approval prompts).

### Component 1. An external routing-policy provider (`routingPolicy`)

So as not to bake Dispatch logic into T3 Code, the T3 Code server talks to any router over standard MCP (the already connected `dispatch` server) or over a short CLI contract:

```jsonc
// ~/.t3/userdata/settings.json
{
  "routingPolicy": {
    "enabled": true,
    "mcpServer": "dispatch",          // the MCP server name from the T3 Code registry
    "mode": "approve",                // "off" | "warn" | "approve" | "auto_low_risk"
    "classifier": {
      "providerInstanceId": "claudeAgent",
      "model": "claude-haiku-5-5",
      "options": [{ "id": "effort", "value": "low" }]
    }
  }
}
```

### Component 2. The virtual "Auto" provider (`driver: "autoRouter"`)

1. A new **Auto (Dispatch)** entry appears in the model dropdown of a new thread.
2. When the first message is sent in such a thread, the T3 Code server:
   - makes a quick hidden classifier call (one short request without reading the repository → `{ task_type, size, risk, needs }`);
   - builds `available` itself, directly from `ProviderInstanceRegistry` (taking `canRunChildTask` into account, with no losses on the LLM side);
   - calls `dispatch.recommend_executor` (via MCP);
   - if `mode === "auto_low_risk"` and `risk === "low"` and candidate #1 is above the threshold, it proceeds straight to launch; otherwise it creates a `pendingRequest` of type `executor_approval`.
3. After approval, the server:
   - calls `dispatch.approve_executor`;
   - binds the thread (or its first run) to the approved `providerInstanceId`, `model` and `options` **natively**, with no extra orchestrator thread and no tokens spent forwarding context.
4. When the run finishes, the server automatically calls `dispatch.log_outcome` with the actual `actual_tokens` (from provider metadata) and the `outcome` (`success` / `blocked` on an environment error / `failure` on a provider error).

### Component 3. Server-side interception of `delegate_task`

For ordinary threads (not "Auto"), when the agent calls `delegate_task`:
1. The `delegate_task` handler in the T3 Code server checks for an active approval of `decision_id` (or that `target` matches the latest approval in `dispatch`).
2. If there is no approval (for example, the agent tries to escalate on its own to `opus@max` or `gpt-6.2-astra@ultra`):
   - in `approve` mode: the server pauses `delegate_task` and shows the user a UI confirmation card;
   - in `warn` mode: it logs the event and lets it through.
3. The child thread gets a system flag `delegated: true` (at the T3 Code metadata level, with no hacks in the prompt text), so re-routing inside a child thread is structurally impossible.

### Component 4. A native UI approval card

It uses the existing `pendingRequest` UI pipeline in the T3 Code web client:
- **Header:** task type, size, risk, the `fit` threshold.
- **Primary button:** `Run: Gemini 4 Neon · medium (Antigravity) · Fit 0.89 · ~$0.43 · 🟢 94% → ~93%`.
- **Alternative buttons:** #2 and #3 on one line, plus a "Custom model + effort" dropdown and a "Cancel" button.
- **Warnings block:** a high `burn rate` (`will_exhaust_before_reset`), stale benchmarks, unknown quota.
- The answer from the UI immediately passes `{ decision_id, rank | model_key + effort | declined }` to the server, with no text "ok" round trip through the LLM.

---

## 3. Fork vs a PR to upstream `pingdotgg/t3code`

| Approach | Pros | Cons |
|---|---|---|
| **A minimal PR upstream:** add only an extensible `PreDelegateHook` / `routingPolicy` (an MCP contract) + `executor_approval` in `pendingRequest` | No fork to maintain; useful to the whole T3 Code ecosystem (not tied to Dispatch) | Depends on review by the `pingdotgg/t3code` maintainers |
| **A personal `t3code` fork** | Full control; "Auto" and the UI can be done in 1–2 weeks | Constant rebase conflicts with a fast-moving upstream (releases come out every week) |

**Recommendation:**
1. At this stage use **Path A** (`hooks/pre-delegate-guard.mjs`) as a working guard with no maintenance cost.
2. If 100% coverage for Codex and a UI card are required, first open a short RFC / issue in `pingdotgg/t3code` proposing a standardised `PreDelegate` / `AutoRouter` MCP interface (the same way the issue `#34327` about Antigravity limits was closed), and consider a separate fork only if upstream declines.
