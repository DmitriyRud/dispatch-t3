# Changelog

## Unreleased
- Проект переименован в **Dispatch for T3 Code**: пакет `dispatch-t3`, MCP-сервер `dispatch`, скилл `skills/dispatch`.
- Переменные окружения `DISPATCH_CONFIG`, `DISPATCH_BENCHMARKS`, `DISPATCH_STATE_DIR`; старые `ROUTER_*` принимаются.
- Каталог состояния по умолчанию `~/.dispatch-t3`; при наличии только `~/.t3-executor-router` используется он.
- Имена MCP-инструментов (`recommend_executor`, `log_outcome` и др.) не изменились.
- zod обновлён до 4.6 (исправлена уязвимость [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).
- CI проверяет зависимости через `npm audit --audit-level=high`.
- Остаток лимитов Claude Pro и ChatGPT Plus читается автоматически из локальных логинов Claude Code (Keychain или `~/.claude/.credentials.json` → Anthropic usage API) и Codex CLI (`~/.codex/auth.json` → ChatGPT usage API, запасной вариант — `~/.codex/sessions`). Окна 5 часов и неделя хранятся отдельно, остаток считается по самому заполненному. Новый инструмент `sync_quota`, настройки `quota_sync` и `pools.*.usage_source`.

## 0.1.0 — 2026-11-19
- Первый релиз: MCP-сервер рекомендаций исполнителя для T3 Code.
- Seed-данные: Codex (ChatGPT Plus), Claude Code (Claude Pro), Antigravity (Google AI Pro) на 2026-11-19.
