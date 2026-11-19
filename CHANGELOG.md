# Changelog

## Unreleased
- Состояние перенесено в SQLite (`~/.dispatch-t3/dispatch.db`, встроенный `node:sqlite`): журнал решений, одобрений и попыток. Старые `state.json` и `log.jsonl` импортируются автоматически.
- Новый инструмент `approve_executor`: сохраняет выбор пользователя (`first` / `alternative` / `custom` / `declined`) и возвращает `target`; повторный вызов после попытки планирует эскалацию.
- `log_outcome` идемпотентен: повтор для той же попытки не создаёт второй исход и не списывает расход повторно. Параметр `user_override` удалён, отклонение считается по одобрению (`choice ≠ first`).
- Карточка нумерует варианты по фактическому `rank` (рекомендация — 1, альтернативы — 2 и 3).
- `available: []` означает «запускать нечего»: кандидатов нет, карточка объясняет причину и не предлагает «ок». Без `available` кандидаты помечаются `availability: "unverified"` с предупреждением.
- `same_as_current` учитывает effort: `current.effort` добавлен во вход, совпадение засчитывается только при известных и равных экземпляре, модели и effort.
- Интеграционный тест `test/integration.stdio.test.ts` с настоящим MCP-клиентом.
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
