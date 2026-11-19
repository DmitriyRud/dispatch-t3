# Changelog

## Unreleased
- Проект переименован в **Dispatch for T3 Code**: пакет `dispatch-t3`, MCP-сервер `dispatch`, скилл `skills/dispatch`.
- Переменные окружения `DISPATCH_CONFIG`, `DISPATCH_BENCHMARKS`, `DISPATCH_STATE_DIR`; старые `ROUTER_*` принимаются.
- Каталог состояния по умолчанию `~/.dispatch-t3`; при наличии только `~/.t3-executor-router` используется он.
- Имена MCP-инструментов (`recommend_executor`, `log_outcome` и др.) не изменились.

## 0.1.0 — 2026-11-19
- Первый релиз: MCP-сервер рекомендаций исполнителя для T3 Code.
- Seed-данные: Codex (ChatGPT Plus), Claude Code (Claude Pro), Antigravity (Google AI Pro) на 2026-11-19.
