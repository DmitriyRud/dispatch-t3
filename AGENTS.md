# Agent Instructions for Dispatch for T3 Code

Project: **Dispatch for T3 Code** (`dispatch-t3`), an MCP server (`dispatch`) that recommends the provider, model, and minimal reasoning effort for tasks in T3 Code.

This file is for agents **developing Dispatch itself**. The instruction template for users installing Dispatch into their own projects lives separately in [templates/AGENTS.md](templates/AGENTS.md); do not confuse the two.

## Getting Oriented

1. Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/ROADMAP.md](docs/ROADMAP.md) to understand the current architecture and scope. Historical session notes are archived in [docs/archive/roadmap.md](docs/archive/roadmap.md).
2. Inspect `git status` and `git log --oneline -10` before making changes.

## Repository Conventions

- **Language.** Write code, comments, MCP tool descriptions, `skills/dispatch/SKILL.md`, `templates/AGENTS.md`, `README.md`, `CHANGELOG.md`, and `docs/*` in English. `README.ru.md` is the Russian translation of `README.md` — keep both in sync whenever the README changes.
- **Bilingual card strings.** Every user-visible approval card or warning string in `src/card.ts`, `src/router.ts`, and `src/availability.ts` must provide both `en` and `ru` variants (`test/card.test.ts` checks both).
- **Erasable TypeScript only.** Node.js runs `.ts` files directly via native type stripping (no build step). Do not use `enum`, `namespace`, or constructor parameter properties.
- **Test isolation.** Tests must not depend on the live `config/*.yaml` where `npm run update-data` mutates values; use `test/fixtures/config` and temporary state directories (`DISPATCH_STATE_DIR`) instead.
- **Config mutation safety.** `scripts/update-data.ts` rewrites `config/*.yaml` unless `--dry-run` is passed. Always use `--dry-run` for experiments.

## Security & Privacy

- **No personal data or credentials.** Never store, log, or embed personal emails, account names, or tokens (Keychain secrets, `auth.json`, Antigravity hub CSRF tokens, OAuth tokens) in fixtures, tests, logs, or error messages.
- **Git & external actions.** Do not commit, push, publish, open external PRs/issues, or post comments in third-party repositories without explicit user approval.

## Environment & Verification

- **Node.js ≥ 22.18** is required (see `.nvmrc`).
- **Full verification:** `npm run check` (typecheck, config validation, and the full test suite).
- **Reproducible demo:** `npm run demo`.

## Dispatch Workflow Constraints

- **Git operations without executor routing.** Commits, pushes, and branch merges run in the current session without calling `recommend_executor` or `delegate_task`.
- **Close delegated attempts.** After receiving a `delegate_task` result, close the attempt via `log_outcome` before replying to the user; an unclosed attempt can affect guard checks on subsequent steps.

## Delegation Brief Checklist

Include the following in every `delegate_task` prompt:

- **Done criteria:** what concrete outcome marks the task complete.
- **Verification method:** exact command(s) or checks to run before finishing.
- **Scope boundaries:** which files may be edited and what actions are forbidden.
- **Blocker behavior:** stop and report the exact blocker instead of bypassing constraints.
