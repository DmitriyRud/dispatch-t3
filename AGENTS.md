# Инструкции для агентов в этом репозитории

Проект: **Dispatch for T3 Code** (`dispatch-t3`), MCP-сервер `dispatch`, который советует провайдера, модель и effort для задач в T3 Code.

Этот файл — для агентов, которые **работают над кодом Dispatch**. Шаблон инструкций для пользователей Dispatch лежит отдельно, в `templates/AGENTS.md`; путать их нельзя.

## С чего начать сессию

1. Прочитать `roadmap.md`: там текущая фаза, чек-листы, открытые решения и журнал сессий.
2. Посмотреть `git log --oneline -10` и `git status`: работа идёт и в других сессиях.
3. В конце работы обновить `roadmap.md`: чек-боксы, строку «Обновлено / Текущая фаза» и запись в «Журнале сессий».

## Правила пользователя

- **Язык.** Отвечать пользователю по-русски, даже если вопрос или вывод инструмента на английском. Документацию (README, `docs/`, CHANGELOG, `roadmap.md`, кроме журнала сессий) писать по-английски (перевод сделан в фазе 9); `README.ru.md` — русская версия README, при правке README обновлять оба файла. Журнал сессий в `roadmap.md` вести по-русски. Код, комментарии в коде, описания MCP-инструментов, `skills/dispatch` и `templates/AGENTS.md` — по-английски.
- **Git.** Коммитить и пушить только по явной просьбе пользователя.
- **Не коммитить** `autopilot.md` и `audit.md`: это локальные документы, они в `.gitignore`.
- **Персональные данные.** Никогда не сохранять, не логировать и не класть в фикстуры email, имена и токены (Keychain, `auth.json`, CSRF-токен хаба Antigravity и т. п.). Ошибки не должны содержать токенов.
- **Внешние действия** (комментарии в чужих репозиториях, issue, PR) — только после согласия пользователя на конкретный текст.
- **Коммит, push и слияние — без исполнителя.** Коммит, push и слияние веток делаются в текущей сессии: не вызывать recommend_executor и не передавать эти действия в delegate_task. Остальные шаги по-прежнему маршрутизируются.
- **Исход делегирования.** Получив результат `delegate_task`, оркестратор до ответа пользователю закрывает попытку через `log_outcome`. Если инструмент недоступен в сессии, нужно организовать ручную запись и после её подтверждения указать в отчёте «исход записан вручную». Открытая попытка без исхода может заблокировать действия следующих шагов.

## Окружение и проверка

- Нужен Node ≥ 22.18 (`.nvmrc`). По умолчанию в nvm стоит 20.2.0, поэтому в каждой команде с node/npm переключаться явно:
  `export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; nvm use`
  Не пропускать проверки из-за «не той версии Node» — переключиться и запустить.
- Полная проверка: `npm run check` (typecheck, validate, тесты; сейчас 226 тестов).
- `scripts/update-data.ts` без `--dry-run` переписывает `config/*.yaml` реальными данными — для экспериментов только `--dry-run`.
- Тесты не должны зависеть от живого `config/` там, где его меняет `update-data`: для этого есть `test/fixtures/config`.

## Что важно знать о локальной установке

- Сервер `dispatch` подключён глобально в Claude Code (user scope), Codex (`~/.codex/config.toml`) и agy (`~/.gemini/config/mcp_config.json`) с абсолютным путём к Node 22.18: T3 Code запускает агентов с Node 20.2.
- В тредах Antigravity внутри T3 Code сервер не виден: T3 Code запускает Antigravity с приватным `GEMINI_HOME`. Профиль T3 Code не править.
- Лимиты Antigravity Dispatch читает сам из локального хаба `agy --hub` (`usage_source: antigravity_hub`); работает, пока запущен Antigravity. Снимок T3 Code — запасной источник (лимиты Antigravity в T3 Code появились в 0.1.11).

## Delegation brief checklist

Include the following in every `delegate_task` prompt:

- **Done criteria:** what concrete outcome marks the task complete.
- **Verification method:** exact command(s) or checks to run before finishing.
- **Scope boundaries:** which files may be edited and what actions are forbidden.
- **Blocker behavior:** stop and report the exact blocker instead of bypassing constraints.
