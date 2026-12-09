# Roadmap

The end goal is guaranteed routing inside T3 Code (see the full list of requirements below).

The current working plan with task status is in [roadmap.md](../roadmap.md) (in English; the session log is kept in Russian as history).

## v0.1 — advisor (this release)
- [x] MCP server: `recommend_executor`, `log_outcome`, `update_quota`, `mark_rate_limited`, `router_status`, `get_stats`
- [x] Minimal sufficient effort, cost profiles, a quota reserve for critical tasks
- [x] Effort options for each provider (`reasoningEffort` / `effort` / `thought_level`)
- [x] Skill, `AGENTS.md` templates, `.mcp.json`, Codex `config.toml`, Antigravity `mcp_config.json`
- [x] Optional `UserPromptSubmit` hook for Claude Code

## v0.2 — data
- [ ] A script that updates `benchmarks.yaml` from public leaderboards (with a diff and manual confirmation)
- [ ] Reading the quota remainder from providers where possible (Codex `/status`, Claude usage, Antigravity quota)
- [ ] Token-spend forecast from your own history instead of `est_tokens`

## v0.3 — decision quality
- [ ] A lightweight local task classifier (rules + embeddings), so the orchestrator's tokens are not spent
- [ ] An escalation ladder: the same provider with higher effort → the next candidate → the strongest model
- [ ] Your own eval set of tasks from your repository to calibrate new models

## v1.0 — enforced routing in T3 Code
- [ ] A virtual "Auto" provider and a server-side hook on `delegate_task` (a PR to pingdotgg/t3code or a fork)
- [ ] An approval card in the T3 Code UI, auto-approval rules
- [ ] Context transfer when switching providers mid-task
