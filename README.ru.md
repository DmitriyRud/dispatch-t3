# Dispatch for T3 Code

<img src="docs/assets/logo.svg" alt="Логотип Dispatch" width="96">

**[English](README.md) | Русский**

Проект [Methodgrain](https://methodgrain.dev/) · [Страница проекта](https://methodgrain.dev/projects/dispatch-for-t3-code/)

*Ранее `t3-executor-router`. Неофициальный проект, не связан с командой T3 Code.*

> **Dispatch for T3 Code** (`dispatch-t3`) — MCP-сервер для [T3 Code](https://github.com/pingdotgg/t3code), который рекомендует **провайдера, модель и минимальный reasoning effort** под каждую задачу на основе бенчмарков, стоимости и остатка лимитов подписок, и запрашивает подтверждение у пользователя.

В начале каждой новой задачи агент описывает её (тип, размер, риск, что нужно), вызывает `recommend_executor` и показывает карточку. Вы отвечаете «ок», выбираете альтернативу или называете свой вариант. После одобрения задача уходит через `delegate_task` с явными `providerInstanceId`, `model` и effort.

![Пример карточки Dispatch](docs/assets/dispatch-card-devops-en.png)

Пример карточки для задачи devops (`risk: high`)

> Карточка по умолчанию выводится на английском; для русской поставьте `language: ru` в `config/router.yaml` или передайте `language: "ru"` в `recommend_executor`. Пример выше показан на английском.

> **Статус: 0.4.0, рекомендатель с инженерным укреплением** (линтер, проверка форматирования, CI, офлайн-бенчмарк, ADR). Роутер только советует. Вызовет ли агент инструмент, зависит от инструкций и модели. Принудительный роутинг внутри T3 Code — в [ROADMAP](docs/ROADMAP.md).

## Что учитывается

| Фактор | Откуда |
|---|---|
| Сильные стороны модели под тип задачи | `config/benchmarks.yaml` (SWE-bench Pro, Terminal-Bench 4.1, DeepSWE, WebDev Arena и др.) с весами по типам задач |
| Достоверность данных | независимые лидерборды весят больше vendor-цифр; нет данных → приор модели со штрафом |
| Минимальный достаточный effort | effort-кривая: выбирается самый низкий effort, при котором модель проходит порог качества |
| Риск и размер задачи | пороги: `low 0.70 / normal 0.80 / high 0.90`, сдвиги по размеру и типу |
| Стоимость | цена API как прокси скорости расхода подписки |
| Остаток лимитов | пулы подписок: остаток, резерв под критичные задачи (проверяется по остатку *после* задачи с запасом на неточность оценки), rate limit до сброса. Claude Pro и ChatGPT Plus читаются автоматически из локальных логинов Claude Code и Codex CLI |
| Ваш опыт | `log_outcome` → иерархическое байесовское обновление `p_успех` (бета-биномиальная модель по ячейке и `модель × тип задачи`) и остаточный сдвиг `fit`. По умолчанию в теневом режиме (`learning.mode: shadow`); готовность к `active` проверяется через `npm run eval-learning` и `get_stats.learning_eval` |

Подробно: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Модели из коробки (на 25.12.2026)

| T3-провайдер | Подписка | Модели |
|---|---|---|
| Codex | ChatGPT Plus | GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Luna |
| Claude Code | Claude Pro | Claude Opus 5.6, Sonnet 5.6, Haiku 5.5 |
| Antigravity | Google AI Pro (платный) | Gemini 4 Neon, Gemini 4 Hydrogen, Claude Sonnet/Opus 5.5 (как запасной путь, расходует партнёрский лимит Google) |

Выключены, но описаны: GPT-6.1 Sol (заменён 6.2 Sol), Claude Opus 5.5 и Sonnet 5.5 (заменены 5.6), Claude Fable 5.2 (на Pro только за credits), Gemini 4 Argon и Gemini 3.8 Flash (выведены из эксплуатации), Gemini Helium, Gemini 4 Carbon (нужен Ultra). Источники и оговорки: [docs/DATA_SOURCES.md](docs/DATA_SOURCES.md).

## Установка

Нужен Node.js **≥ 22.18**: TypeScript запускается напрямую, сборка не нужна.

```bash
git clone https://github.com/DmitriyRud/dispatch-t3.git
cd dispatch-t3
npm install
npm run check   # lint + typecheck + валидация конфига + тесты
npm run demo    # рекомендации для нескольких типовых задач
```

### Архивы релизов

В каждом опубликованном релизе на [GitHub Releases](https://github.com/DmitriyRud/dispatch-t3/releases) есть `dispatch-t3-<version>.tar.gz` и `.zip`, SBOM в формате CycloneDX (`dispatch-t3-<version>.cdx.json`), `release-manifest.json`, `SHA256SUMS` и аттестация происхождения сборки. Скачайте архив вместе с `SHA256SUMS` и проверьте его перед распаковкой:

```bash
sha256sum --check SHA256SUMS --ignore-missing          # macOS: shasum -a 256 --check SHA256SUMS --ignore-missing
gh attestation verify dispatch-t3-<version>.tar.gz -R DmitriyRud/dispatch-t3
```

Архивы не подписаны (нет нотаризации Apple и Authenticode): целостность и происхождение подтверждают контрольные суммы и аттестация. Подробности: [SECURITY.md](SECURITY.md#release-verification--distribution-boundaries).

Каналы распространения: npm и Homebrew отложены, публикация в них не будет, пока у проекта нет точки входа командной строки и публичного способа установки. WinGet пока не подан. Установка из архивов GitHub Release или из исходников.

## Подключение к T3 Code

T3 Code запускает агентов через их родные харнессы, поэтому MCP-сервер регистрируется **в каждом провайдере**, из треда которого вы будете оркестрировать. Везде замените `/ABSOLUTE/PATH/TO` на путь к репозиторию.

**Antigravity внутри T3 Code** работает со своим профилем (`GEMINI_HOME` = `~/.t3/userdata/providers/antigravity/<hash>`), а не с `~/.gemini`. Поэтому MCP-серверы из `~/.gemini/config/mcp_config.json` в Antigravity-тредах T3 Code не видны: регистрация выше нужна только для `agy` вне T3 Code. Оркестрировать из Antigravity-тредов и так не рекомендуется (см. ниже). Лимиты Antigravity роутер сначала читает из локального хаба `agy --hub` (`antigravity_hub`), а при его отсутствии — из снимка T3 Code (`t3_snapshot`, поддерживается в T3 Code v0.1.11+; в старых установках agy 1.5.12 без файла токена используется `update_quota`, см. [«Откуда берутся данные о лимитах»](#откуда-берутся-данные-о-лимитах)).

**Node в `command`.** T3 Code запускает агентов со своим окружением, и `node` в его `PATH` может быть старше 22.18 (например, nvm по умолчанию на Node 20): тогда сервер не стартует и инструменты `dispatch` просто не появятся. Укажите в `command` абсолютный путь к Node ≥ 22.18 (`nvm which 22.18` или `which node` в нужном окружении). Для Claude Code удобнее подключить сервер для всех проектов: `claude mcp add -s user dispatch -- /path/to/node22/bin/node /ABSOLUTE/PATH/TO/dispatch-t3/src/index.ts`.

| Провайдер | Файл | Шаблон |
|---|---|---|
| Claude Code | `.mcp.json` в корне проекта | [templates/claude/.mcp.json](templates/claude/.mcp.json) |
| Codex | `~/.codex/config.toml` или `.codex/config.toml` проекта | [templates/codex/config.toml](templates/codex/config.toml) |
| Antigravity | `agy mcp add dispatch /path/to/node22/bin/node /ABSOLUTE/PATH/TO/dispatch-t3/src/index.ts` (пишет `~/.gemini/config/mcp_config.json`, agy 1.5) | [templates/antigravity/mcp_config.json](templates/antigravity/mcp_config.json) |

Затем:

1. **Инструкция агенту.** Вставьте [templates/AGENTS.md](templates/AGENTS.md) в `AGENTS.md` и/или `CLAUDE.md` проекта. Для Claude можно вместо этого скопировать скилл [skills/dispatch](skills/dispatch/SKILL.md) в `.claude/skills/`.
2. **Опционально: хуки для Claude Code.** [templates/claude/settings.json](templates/claude/settings.json) → `.claude/settings.json` (или глобально в `~/.claude/settings.json`):
   - `UserPromptSubmit` (`hooks/user-prompt-submit.mjs`) — напоминает агенту о роутинге и дописывает обезличенный счётчик (без текста промпта, с хешами сессии и каталога; отключается через `DISPATCH_HOOK_LOG=0`) в `prompt-events.jsonl` для метрики охвата в `get_stats`. Пропускает отдельные ответы и по-русски, и по-английски («ок»/ok, «да»/yes и т. д.).
   - `PreToolUse` (`hooks/pre-delegate-guard.mjs`, матчер `mcp__t3-code__delegate_task`, требует Node ≥ 22.18) — принудительно проверяет, что `target` (`providerInstanceId`, `model`, `options`) совпадает со свежей одобренной попыткой в `dispatch.db`, блокируя несогласованное делегирование и скрытую эскалацию. Режимы через `DISPATCH_GUARD_MODE`: `enforce` (по умолчанию) | `warn` | `off`. T3 Code выполняет проектные и пользовательские хуки Claude.
   - `PreToolUse` (`hooks/pre-tool-action-guard.mjs`, матчер `Bash|mcp__Claude_Browser__.*|mcp__claude-in-chrome__.*|preview_.*|mcp__t3-code__preview_.*|mcp__t3-code__tool_call`, требует Node ≥ 22.18) — блокирует незапланированные действия внутри шага (`start_process` — запуск серверов вроде `npm run dev/start`, `node server`, `vite`, `next dev`, `browser_check` — инструменты браузера и `preview_*`, а также `publish` и `deploy`; `git push` не блокируется), если текущее активное одобрение в `dispatch.db` не разрешило их явно через `approve_executor(allow_actions: [...])` (по умолчанию пусто). Режимы через `DISPATCH_ACTION_GUARD_MODE`: `enforce` (по умолчанию) | `warn` | `off`.

   Запустите `node scripts/install-hooks.mjs`, чтобы получить настройки хуков Claude и фрагменты MCP для Codex и Antigravity с абсолютными путями. Скрипт ищет Node 22.18.0 в nvm, затем проверяет версию запустившего его Node (нужен 22.18 или новее). С флагом `--write` скрипт добавит хуки в `~/.claude/settings.json`. Выведенные фрагменты MCP можно скопировать в настройки нужных провайдеров.

   Напоминание разрешает запускать локальные сервисы и dev-серверы для ручной проверки в текущем треде без карточки исполнителя. Чтобы action guard пропускал конкретную команду запуска, задайте в окружении хука `DISPATCH_ACTION_GUARD_ALLOW`, например `[{"cwd":"/work/app","commands":["npm run dev"]}]`. Разрешение действует в этом каталоге и его подкаталогах. После схлопывания пробелов и табуляции команда должна совпасть целиком. К остальным командам применяются обычные правила.

3. **Обнаружение моделей.** Dispatch сам сверяет идентификаторы и уровни effort. Если для новой модели не хватает данных, в карточке появится необязательный вопрос.
4. **Лимиты.** Остаток Claude Pro и ChatGPT Plus роутер читает сам: нужно только, чтобы на этой машине был выполнен вход в Claude Code и Codex CLI по подписке (см. [«Откуда берутся данные о лимитах»](#откуда-берутся-данные-о-лимитах)). Остаток Antigravity роутер читает из локального хаба Antigravity 2.0, пока запущен Antigravity или `agy`, а без него — из снимка T3 Code. Иначе его можно сообщить самим: например, «остаток Google AI Pro 60%, сброс через 2 часа», и агент вызовет `update_quota`. Без этого лимит считается неизвестным, и карточка об этом предупредит.

**Оркестрируйте из дешёвого треда.** Тред, который классифицирует задачу и делегирует, держите на быстрой модели с низким effort (например, Sonnet 5.6 low или GPT-6.2 Sol low). Иначе экономия уйдёт на сам роутинг. **Не оркестрируйте из Antigravity**: в некоторых версиях T3 Code `delegate_task` в Antigravity-тредах недоступен (t3code#37911).

## Инструменты MCP

| Инструмент | Назначение |
|---|---|
| `recommend_executor` | Топ-3 исполнителя, готовый `target` для `delegate_task`, `card_markdown` для показа. Необязательный `user_named` (модель и effort, явно названные пользователем) атомарно записывает одобрение и попытку 1, так что `delegate_task` можно вызывать без `approve_executor`. `current` (экземпляр, модель, effort треда) сверяется с `thread_state`, который агент читает через `t3_thread_read`: при расхождении карточка предупреждает и `same_as_current` отключается; без `thread_state` карточка предупреждает, что `current` не проверен, и `same_as_current` тоже отключается, пока пользователь не подтвердит тред (`approve_executor` с `confirm_current=true`). Переданные вручную `orchestrator_tokens` в `log_outcome` пишутся только при проверенном `current` |
| `answer_discovery` | Сохраняет явный ответ на вопрос об обнаруженной модели по `id` и `choice` |
| `approve_executor` | Записывает ответ пользователя на карточку (номер варианта, своя модель + effort или отказ), при необходимости сохраняет `allow_actions` (`start_process`, `browser_check`, `publish`, `push`, `deploy`, по умолчанию пусто) для action-guard и возвращает `target` для запуска; повторный вызов после неудачной попытки планирует эскалацию |
| `log_outcome` | Исход попытки (`success / corrected / escalated / failure / blocked`); обновляет статистику и локальный расход лимита, записывает наблюдаемое изменение квоты (`blocked` учитывается в стоимости, но не снижает оценку качества модели). Если `actual_tokens` или `orchestrator_tokens` не переданы явно для делегированной попытки, автоматически читает их (только чтение, без текстов сообщений) из локальной базы T3 Code (`statev2.sqlite`). Повторный вызов для той же попытки ничего не списывает |
| `update_quota` | Остаток пула в % и время до сброса (вручную; нужен, если источник лимитов недоступен, например Antigravity не запущен) |
| `sync_quota` | Сразу перечитать лимиты Claude Pro и ChatGPT Plus из локальных логинов |
| `mark_rate_limited` | Исключить пул до сброса после ошибки лимита |
| `router_status` | Пулы, модели, свежесть данных, пути к файлам, каталог-оверлей и его источники, локальный инвентарь обнаружения и состояние источников бенчмарков |
| `refresh_catalog` | Обновить локальный список моделей и публичные цены без изменения YAML. Необязательный параметр `benchmarks: true` обновляет кэш измерений бенчмарков для всех семейств. Команда `npm run refresh-catalog` использует режим по умолчанию. |
| `get_stats` | Решения, одобрения по видам выбора, попытки, эскалации, оценка охвата по счётчику Claude-хука (`coverage`), стоимость задач (все попытки и оркестратор, по риску × размеру; наблюдаемое изменение квоты отдельно), сравнение с теневыми рекомендациями, байесовские оценки `p_успех` по моделям × типам задач (`bayesian_p_success`), walk-forward eval и вердикт готовности `learning.mode` (`learning_eval`), статистика успехов, версии данных и смены рекомендаций с причиной (новые данные или нет). С `decision_id` — полная раскладка одной задачи |

## Настройка

Всё в `config/router.yaml` и `config/benchmarks.yaml`. Изменения подхватываются без перезапуска.

- `language`: `en | ru | auto`, язык карточки одобрения (по умолчанию `en`). Инструмент `recommend_executor` также принимает необязательный параметр `language` (`en | ru | auto`): явное `en` или `ru` переопределяет конфиг, а `auto` или отсутствие параметра берёт значение из `config/router.yaml` (с fallback на `en`, если в конфиге `auto`). Агенты передают `language` по языку последнего сообщения пользователя (`ru` для русского, `en` для остальных).
- `profile`: `economy | balanced | quality`. Задаёт баланс между запасом качества, ценой и давлением на лимит.
- `thresholds`, `size_threshold_shift`, `task_threshold_shift`: насколько хорошим должен быть исполнитель.
- `task_benchmarks`: какие бенчмарки важны для какого типа задачи.
- `pools.*.window_budget_usd`: грубая оценка того, сколько «API-долларов» помещается в одно окно подписки. **Откалибруйте за неделю**: сравните остаток в `router_status` до и после нескольких задач.
- `models.*`: `enabled`, `prior`, `efforts`, `effort_curve`, `price`, `capabilities`.
- `catalog_sync`: переключатели локального обнаружения (`auto_instances`, `t3_snapshots`, `ignore_models`), `provisional_prior` для семейств без проверенного приора, таймауты источников и срок актуальности данных; `catalog_refresh.enabled` отдельно управляет автоматическим сетевым обогащением каталога.
- `policy.quota_margin`: запас к резерву пула на неточность оценки остатка (`auto`, `manual`, `per_hour`, `max`).
- `learning.mode`: `shadow | active` — влияет ли ваша статистика на выбор; `learning.expected_cost`: `off | shadow | active` — ранжировать ли по ожидаемой стоимости с учётом возможной эскалации; `learning.bayesian` — параметры калиброванного приора, пулинга по `модель × тип задачи`, масштаба остаточного сдвига `fit` и полураспада по давности (`decay_half_life_days`); `learning.activation` — пороги готовности для перевода `learning.mode` в `active` (проверяются командой `npm run eval-learning`; очистка старых технических `failure` → `blocked` — `npm run cleanup-failures -- --apply`).
- `quota_forecast`: прогноз исчерпания окна по текущему темпу расхода (`lookback_hours`, `burn_pressure_multiplier`), постепенное освобождение резерва перед сбросом окна (`reserve_release_hours`) и автокалибровка `window_budget_usd` по реальным `quota_delta` (`auto_budget`, `min_budget_samples`).
- `quota_sync`: автоматическое чтение лимитов (`enabled`, `max_age_minutes`, `timeout_ms`, `quota_source_divergence_pp` — предупреждает, если прямой API и снимок T3 Code расходятся больше чем на 10 п. п.); `pools.*.usage_source`: `claude_code | codex | t3_snapshot | antigravity_hub | none` или список (первое свежее показание); для `t3_snapshot` — `usage_instance` и шаблоны окон `usage_windows`, для `antigravity_hub` — шаблоны меток моделей `usage_models` (каталог хаба меняется в `quota_sync.antigravity_daemon_dir`).
- `options_format`: `array` (`[{id, value}]`) или `object` (`{id: value}`), в зависимости от того, что принимает `delegate_task` в вашей версии T3 Code.
- `providers.codex.effort_values`: включает `persistent`. Выбирайте его только для задач, которым нужна долгоживущая сессия, а не для обычных задач.

Переменные окружения: `DISPATCH_CONFIG`, `DISPATCH_BENCHMARKS`, `DISPATCH_CATALOG` (каталог-оверлей, по умолчанию `catalog.json` в каталоге состояния, см. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#8-catalog-overlay)), `DISPATCH_STATE_DIR` (по умолчанию `~/.dispatch-t3`, там лежит база `dispatch.db`; старые `state.json` и `log.jsonl` при первом запуске переносятся в неё и переименовываются в `*.migrated`). Старые имена `ROUTER_*` по-прежнему принимаются. Если `~/.dispatch-t3` ещё нет, а `~/.t3-executor-router` есть, используется старый каталог, так что накопленные данные не теряются.

## Откуда берутся данные о лимитах

| Агент | Учётные данные (только чтение) | Лимиты |
|---|---|---|
| Claude Code | Keychain «Claude Code-credentials» через `/usr/bin/security`, запасной вариант — `~/.claude/.credentials.json` (или `$CLAUDE_CONFIG_DIR/.credentials.json`) | `GET https://api.anthropic.com/api/oauth/usage` |
| Codex CLI | `~/.codex/auth.json` (`tokens.access_token`, `tokens.account_id`; учитывается `$CODEX_HOME`) | `GET https://chatgpt.com/backend-api/wham/usage`; если запрос не удался — последние данные из журналов `~/.codex/sessions` |
| Antigravity 2.0 | `~/.gemini/antigravity/daemon/hub_<port>.json` (CSRF-токен локального хаба `agy --hub`) | `POST http://127.0.0.1:<port>/…/GetUserStatus`: остаток по каждой модели; только пока Antigravity или `agy` запущен |
| T3 Code | ничего не читает, кроме снимков `~/.t3/caches/<instanceId>.json` (учитывается `$T3CODE_HOME`) | окна `usageLimits`, которые T3 Code сам получил от провайдера: Antigravity, дополнительные аккаунты и запасной источник для Claude и Codex |

- Значения обновляются перед `recommend_executor` и `router_status`, если они старше `quota_sync.max_age_minutes` (5 минут). После ошибки источник тоже не опрашивается повторно раньше этого срока. `sync_quota` обновляет сразу.
- У подписок два окна: 5 часов и неделя. Остаток пула считается по самому заполненному окну, которое ещё не сбросилось. Когда окно сбрасывается, его использование считается нулевым. Если лимит исчерпан, пул исключается до сброса окна.
- Токены не обновляются и не записываются, а отправляются только своему провайдеру. В базу состояния попадают лишь проценты и время сброса. Если токен Claude Code истёк, откройте Claude Code: он обновит токен сам.
- При первом чтении Keychain macOS может спросить разрешение для `security`.
- Это внутренние эндпоинты, на которых работают `/usage` в Claude Code и `/status` в Codex. Они могут измениться без предупреждения. Тогда роутер покажет ошибку синхронизации в `warnings` и `router_status`, а лимит можно сообщить вручную через `update_quota`. Отключить автоматическое чтение: `quota_sync.enabled: false` или `usage_source: none` у пула.
- Прямой запрос читает аккаунт, под которым выполнен вход в CLI на этой машине. Дополнительные аккаунты T3 Code получают свои пулы, которые читаются из их снимков.

## Ограничения

- **Бенчмарки — только приор.** Часть цифр vendor-reported, у части моделей нужных бенчмарков нет. Effort-кривые — экспертная оценка. Точность придёт из `log_outcome`.
- **Классификацию задачи делает агент.** Ошибки классификации ведут к ошибкам выбора.
- **Остаток лимитов** читается автоматически (см. выше) и между обновлениями уточняется по локальному расходу. Antigravity — из локального хаба, пока запущен Antigravity 2.0 или `agy`; иначе из снимка T3 Code (при agy 1.5.12 T3 Code лимитов не получает) или через `update_quota`.
- **Без `delegate_task`** (Orchestrator V2 выключен или тред в Antigravity) рекомендацию применяете вы: переключите модель и effort треда вручную.
- Модели и тарифы меняются быстро. Цены, модели и уровни effort обновляются в каталоге сами; бенчмарки и цены в `config/*.yaml` еженедельно предлагает PR (см. «Обновление данных»). Роутер предупредит, когда какая-либо оценка, повлиявшая на выбор, старше `data_stale_after_days`, и назовёт её.

## Автоматическое обнаружение

При инициализации сервера и перед рекомендациями Dispatch синхронно сверяет локальный инвентарь с моделями для запуска из `recommend_executor.available`, снимками и настройками провайдеров T3 Code, а также кэшем моделей Codex. Он сохраняет отпечаток метаданных файлов-источников и списка доступных моделей; если инвентарь не изменился и срок его актуальности не истёк, локальное сканирование пропускается. Dispatch не проверяет модели пробными запросами на генерацию. Фоновое обновление каталога запускается при инициализации и также проверяется во время рекомендаций; публичные цены обычно обновляются раз в сутки, а дополнительное обогащение выполняется при обнаружении новых моделей или необходимости обновить бенчмарки. При установке сервер не запускается, поэтому обнаружение не выполняется.

Поле `recommend_executor.available` необязательно. Агент может передать список из `orchestrator_capabilities` с полями `driverKind`, `canRunChildTask`, `effortOptionId`, `efforts` и `capabilities`. Записи с `canRunChildTask: false` отбрасываются. Пустой массив запрещает выбор любых моделей. Без списка Dispatch определяет доступность по свежим снимкам T3 и кэшу Codex. Для таких кандидатов `availability` равно `inferred`, а `evidence.availability_source` указывает `t3-snapshot` или `codex-models-cache`. Без локальных свидетельств доступность остаётся непроверенной.

Модель автоматически участвует в подборе, когда известны драйвер, поддерживаемые уровни effort, параметр выбора уровня или отдельные идентификаторы и действующая публичная цена. Дополнительные аккаунты получают отдельные пулы квот, если группа продолжения не совпадает с основным аккаунтом. YAML менять не нужно. Флаг `--promote-models` предназначен только для сопровождающих проекта.

Если цены новой модели расходятся сильнее порога `catalog_sync.max_price_change` (по умолчанию 10 %), карточка предложит выбрать источник или исключить модель. При нехватке данных можно дождаться автоматического обновления или исключить модель. Вопрос можно отложить и выбрать исполнителя для текущей задачи. Агент передаёт явный ответ через `answer_discovery`. Вопросы доступны в `router_status.catalog.questions`, ответы сохраняются в `DISPATCH_STATE_DIR/catalog.json`. Если спорные цены изменятся, Dispatch запросит новый выбор источника.

- В `router_status.catalog.discovery` указаны обнаруженные модели, источники, отсутствующие параметры запуска или цены и YAML для проверки; `router_status.catalog.model_changes.drafts` содержит отключённые предложения. `catalog_sync.auto_instances: false` отключает автоматическую регистрацию, `catalog_sync.t3_snapshots: false` — обнаружение по снимкам и настройкам, а `catalog_sync.ignore_models` исключает совпадающие с шаблонами имена моделей. `catalog_sync.provisional_prior` (по умолчанию `0.80`) задаёт приор для нового семейства без курируемой записи в начальных данных.
- При появлении нового семейства Dispatch один раз ищет результаты в фоне для каждого поддерживаемого бенчмарка. Сначала проверяет кэш таблицы и сохраняет как совпадения, так и их отсутствие. Ошибки загрузки повторяются после паузы. Карточка показывает измеренные и производные оценки, приор и источники данных. Необязательный вызов `refresh_catalog({ benchmarks: true })` принудительно обновляет результаты для всех семейств.
- `catalog_refresh.enabled: false` отключает автоматическое сетевое обогащение, сохраняя локальное обнаружение. Синхронизация квот отдельно управляется параметром `quota_sync.enabled`. Без сети рекомендации используют начальные данные пакета и кэшированные данные каталога и бенчмарков. Ошибки источников, время следующей попытки и уведомления о версиях бенчмарков для проверки смотрите в `router_status.catalog.refresh` и `router_status.catalog.benchmark_sources`. После устранения проблемы источника или версии повторите обновление через `refresh_catalog` либо дождитесь автоматической попытки после паузы. Для восстановления повреждённого кэша каталога или бенчмарков остановите Dispatch, переместите соответствующий JSON-файл кэша и перезапустите сервер. Не удаляйте `dispatch.db`: в нём хранится история роутинга и состояние квот.

## Обновление данных

- **Каталог** (цены, модели, effort) обновляется в фоне раз в сутки, YAML не трогает. См. `refresh_catalog`.
- **`npm run update-data`** предлагает изменения самих `config/router.yaml` (цены-семена из LiteLLM / OpenRouter) и `config/benchmarks.yaml` (оценки из лидербордов: SWE-bench Pro с llm-stats.com, Terminal-Bench с tbench.ai, Code Arena WebDev из датасета Arena на Hugging Face) и печатает отчёт: каждое изменённое число с источником и `kind`. `--dry-run` — только отчёт, `--report файл` — сохранить отчёт. Правки точечные: в diff попадают только изменённые числа, комментарии сохраняются.
- **GitHub Action** `.github/workflows/update-data.yml` запускает его по понедельникам (и вручную) и открывает или обновляет PR из ветки `data/weekly-update` с отчётом в описании. Сливает PR человек. Один раз нужно включить Settings → Actions → General → «Allow GitHub Actions to create and approve pull requests».
- Ошибка одного источника не ломает PR: она в разделе «Sources that failed». Смена версии лидерборда (Terminal-Bench 4.0 → 4.1) не смешивается со старыми цифрами, а попадает в «Needs a decision» вместе с новыми значениями. Независимая оценка не заменяется vendor-цифрой, закреплённые цены (`pinned`) только упоминаются. `prior`, кривые effort и веса `task_benchmarks` остаются ручными.

## Разработка

```bash
npm run check          # lint + typecheck + validate + тесты
npm run lint
npm run format:check   # форматирование Biome (также в CI)
npm run typecheck
npm test
npm run validate
npm run eval:synthetic     # офлайн-бенчмарк роутера на синтетических задачах
npm run astra-cost-report  # отчёт о стоимости gpt-6.3-astra (только чтение)
```

См. [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), записи архитектурных решений в [docs/adr/README.md](docs/adr/README.md) и [docs/engineering-evidence.md](docs/engineering-evidence.md). Лицензия: [MIT](LICENSE).
