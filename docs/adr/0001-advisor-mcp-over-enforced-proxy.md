# ADR-0001: Advisory MCP Server with Client-Side Hooks Instead of an Enforced Inference Proxy

- **Status:** Accepted *(Retrospective ADR)*
- **Date:** 2026-12-12 *(documents architecture implemented across Phases 0–7)*

## Context

T3 Code orchestrates coding agents across multiple provider harnesses (Claude Code, Codex CLI, Antigravity), each authenticated with the user's own subscription and provider-specific options (`effort`, `reasoningEffort`, `thought_level`). Dispatch needs to recommend the right executor and reasoning effort before a task runs, ask the user to approve the choice, and record execution outcomes.

## Problem

How should Dispatch integrate with T3 Code and multiple provider harnesses without breaking subscription workflows, requiring an invasive fork from day one, or introducing a single point of failure in the inference path?

## Alternatives Considered

1. **Local HTTP inference proxy (MITM / gateway):**
   - Intercepts LLM API calls and rewrites target models transparently.
   - *Rejected:* T3 Code harnesses use native CLI/SDK transports and subscription OAuth logins rather than a uniform API-key endpoint. Proxying subscription traffic risks breaking provider harnesses and creating Terms of Service compliance ambiguity.
2. **Forking T3 Code immediately (server-side enforcement first):**
   - Adds a virtual `"Auto"` provider and native approval UI directly inside `pingdotgg/t3code`.
   - *Deferred:* High maintenance burden tracking upstream T3 Code releases before validating whether the routing model and approval UX actually work in practice.
3. **Stdio MCP advisory server + optional client-side Claude Code hooks (Path A):**
   - Expose routing, approval, quota, and outcome tools over standard MCP stdio (`src/index.ts`), and add read-only Claude Code hooks (`hooks/user-prompt-submit.mjs`, `hooks/pre-delegate-guard.mjs`, `hooks/pre-tool-action-guard.mjs`) backed by `dispatch.db`.

## Decision

Implement Dispatch as a **local advisory MCP server** (`src/index.ts`) paired with **optional client-side Claude Code hooks** (`src/guard.ts`, `src/action-guard.ts`, `hooks/*.mjs`), while documenting server-side T3 Code integration separately as Path B ([../T3_INTEGRATION_DESIGN.md](../T3_INTEGRATION_DESIGN.md)).

## Rationale

- **Zero inference-path coupling:** Dispatch never proxies prompts or model responses; T3 Code and official harnesses execute tasks natively under the user's own sessions.
- **Human-in-the-loop transparency:** Every recommendation is rendered as an explicit approval card (`renderCard` in `src/card.ts`) before `approve_executor` issues a `target` for `delegate_task`.
- **Incremental enforcement:** `hooks/pre-delegate-guard.mjs` (`evaluateDelegateGuard` in `src/guard.ts`) and `hooks/pre-tool-action-guard.mjs` (`evaluateActionGuard` in `src/action-guard.ts`) close the main compliance gaps in Claude Code sessions (unapproved delegation, hidden escalation, unplanned side-effect commands) without forking T3 Code.

## Trade-offs

- **Advisory boundary:** Calling `recommend_executor` still depends on agent instructions (`templates/AGENTS.md`, `skills/dispatch/SKILL.md`) and model adherence outside Claude Code hooks.
- **Harness asymmetry:** `PreToolUse` and `UserPromptSubmit` hooks run only in Claude Code threads, not in Codex or Antigravity threads.
- **Fail-open hooks:** Hooks intentionally allow tool calls on runtime/Node/DB errors (`hooks/lib/node-version.mjs`) to avoid locking the user out of interactive sessions (documented in [../../SECURITY.md](../../SECURITY.md)).

## Consequences

- Dispatch stays portable across T3 Code updates with 3 runtime dependencies (`@modelcontextprotocol/sdk`, `yaml`, `zod`).
- Additional safeguards had to be added at the MCP boundary: `verifyCurrent` / `trustedCurrent` in `src/router.ts` to reject unverified `current` thread claims, and `[dispatch:delegated]` detection in `hooks/user-prompt-submit.mjs` and `src/guard.ts` to stop child threads from re-routing.
- Full cross-provider enforcement remains a planned Path B milestone ([../T3_INTEGRATION_DESIGN.md](../T3_INTEGRATION_DESIGN.md)).
