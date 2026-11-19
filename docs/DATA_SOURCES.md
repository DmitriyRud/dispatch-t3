# Источники данных (seed на 2026-11-19)

Всё ниже — стартовые значения. Модели, цены, лимиты и бенчмарки меняются часто:
перед использованием сверяйтесь с официальными страницами и обновляйте `config/*.yaml`
(поле `as_of` в `benchmarks.yaml` → роутер предупреждает, если данные старше `data_stale_after_days`).

## Предположения о подписках

| Провайдер в T3 Code | Подписка | Что включено (по состоянию на 2026-11-19) |
|---|---|---|
| Codex | ChatGPT **Plus** | GPT-6.2 Astra, GPT-6.2 Sol (с 17.11.2026), GPT-6 Luna; лимит — 5-часовое окно + недельный |
| Claude Code | Claude **Pro** | Opus 5.5, Sonnet 5.5, Haiku 5.5; Fable 5.2 — только через платные usage credits (выключен) |
| Antigravity | Google AI **Pro** (платный, не trial) | Gemini 3.8 Flash, Gemini 4 Hydrogen, Gemini 4 Argon (отдельная недельная квота), Claude Sonnet/Opus 5.5; Gemini 4 Carbon — только Ultra (выключен) |

Если у вас другие планы — поменяйте `enabled`, `pool` и `pools.*.window_budget_usd`.

## Остаток лимитов

| Пул | `usage_source` | Источник |
|---|---|---|
| ChatGPT Plus | `[codex, t3_snapshot]` | `~/.codex/auth.json` → `GET https://chatgpt.com/backend-api/wham/usage` (заголовки `Authorization: Bearer`, `ChatGPT-Account-Id`); запасной вариант — последнее событие `token_count.rate_limits` в `~/.codex/sessions/ГГГГ/ММ/ДД/*.jsonl` |
| Claude Pro | `[claude_code, t3_snapshot]` | Keychain «Claude Code-credentials» (`claudeAiOauth.accessToken`), иначе `~/.claude/.credentials.json` → `GET https://api.anthropic.com/api/oauth/usage` (заголовок `anthropic-beta: oauth-2025-04-20`) |
| Google AI Pro, Gemini 4 Argon, Claude & GPT через Antigravity | `[antigravity_hub, t3_snapshot]` | локальный хаб Antigravity 2.0 (`agy --hub`): `~/.gemini/antigravity/daemon/hub_<port>.json` (`csrfToken`, `httpPort`) → `POST http://127.0.0.1:<httpPort>/exa.language_server_pb.LanguageServerService/GetUserStatus` с заголовком `X-Codeium-Csrf-Token`; модели пула по `usage_models` (метки: `Gemini*` без Argon и Carbon, `Gemini 4 Argon*`, `Claude*` / `GPT*`). Запасной вариант — снимок `~/.t3/caches/antigravity.json`, бакеты по `usage_windows` |

`antigravity_hub` — квоты по моделям из `userStatus.cascadeModelConfigData.clientModelConfigs[].quotaInfo` (`remainingFraction`, `resetTime`). Модели одного бакета делят остаток и время сброса, поэтому пул получает одно окно на каждую пару (остаток, сброс). `quotaInfo: {}` (модель без квоты, Gemini 4 Carbon) пропускается; `resetTime` без `remainingFraction` — квота исчерпана (protobuf не пишет 0.0 в JSON); `resetTime` в прошлом — окно уже сброшено. Работает, только пока запущен Antigravity 2.0 или `agy`: без хаба источник «недоступен», и берётся снимок T3 Code. Читаются только метки и квоты; email, имя и фото из ответа не используются и не сохраняются. Нужен потому, что T3 Code при agy 1.5.12 лимиты Antigravity не получает (токен agy хранит в Keychain, а T3 Code ждёт файл). Бакеты на 2026-11-19 (Google AI Pro): 5 часов — Gemini 4 Neon, Hydrogen, 3.8 Flash и Orchestrator (Neon); 5 часов — Claude Opus / Sonnet 5.5 и GPT-OSS 120B; неделя — Gemini 4 Argon и Orchestrator (Argon).

`t3_snapshot` — окна `usageLimits` из снимка экземпляра T3 Code (`usedPercent`, `resetsAt`, `windowDurationMins`, время — `usageLimits.checkedAt`).
T3 Code сам опрашивает провайдеров (`claudeUsageLimits.ts`, `codexUsageLimits.ts`, `antigravityUsageLimits.ts`), поэтому данные свежи настолько,
насколько недавно T3 Code их перечитал. Для Claude и Codex главный источник — прямой запрос к API (он всегда «сейчас»),
снимок — запасной. Из списка источников берётся первое показание не старше `quota_sync.max_age_minutes`, иначе самое свежее
(например, снимок свежее журналов `~/.codex/sessions`). Окна, ограниченные отдельными моделями (`modelIds`, `providerIds`), по умолчанию
не учитываются. Antigravity считает Gemini, Argon, Carbon и партнёрские модели (Claude, GPT) отдельными бакетами (id окна = id бакета),
поэтому у его пулов окна выбираются шаблонами `usage_windows`, а Claude и GPT через Antigravity вынесены в отдельный пул `google-ai-pro-partner`.
Выключенный в T3 Code экземпляр — статус `unavailable`, без предупреждения в рекомендации.

Расхождение 2026-11-19 (недельное окно Claude 97 % по API днём и 3 % в снимке вечером) объяснилось сбросом недели по промо-акции,
а не ошибкой источника: вечером API и снимок совпали.

Используемые поля: у Claude `five_hour` и `seven_day` (`utilization` в %, `resets_at`). Лимиты на отдельные модели (`seven_day_opus` и т. п.) не учитываются, потому что относятся не ко всему пулу. У Codex — `rate_limit.primary_window` и `secondary_window` (`used_percent`, `limit_window_seconds`, `reset_at` в секундах Unix), а также `limit_reached`. Форматы сверены с ответами реальных эндпоинтов 2026-11-19. Эндпоинты внутренние и могут измениться.

## Модели и параметры

| Модель | ID | Effort / thinking | Цена API, $/1M (in/out) | Источник |
|---|---|---|---|---|
| GPT-6.2 Astra | `gpt-6.2-astra` | low…max (`none` отклоняется) | 8 / 40 | openai.com/index/introducing-gpt-6-2-astra-sol, developers.openai.com/api/docs/guides/reasoning |
| GPT-6.2 Sol | `gpt-6.2-sol` | low, medium, high, xhigh, max | 2 / 10 | там же |
| GPT-6 Luna | `gpt-6-luna` | low…max | 0.10 / 0.50 | learn.chatgpt.com/docs/models; прайс OpenAI API |
| Claude Opus 5.5 | `claude-opus-5-5` | low, medium, high, xhigh, max | 4 / 20 | docs Anthropic (models overview), Claude Code model config |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | low…max | 2 / 10 | там же |
| Claude Haiku 5.5 | `claude-haiku-5-5` | low…max | 0.10 / 0.50 (≤100K prompt) | там же |
| Gemini 4 Argon | `gemini-4-argon` | low, medium, high | 4 / 20 (2 / 10 до 30.11.2026) | ai.google.dev/gemini-api/docs/latest-model |
| Gemini 4 Hydrogen | `gemini-4-hydrogen` | low…xhigh («Extra» в UI) | 1.5 / 7.5 | antigravity.google/docs/models, Gemini API pricing |
| Gemini 3.8 Flash | `gemini-3.8-flash` | low, medium, high | 0.75 / 3.75 (1.5 / 7.5 с 2027) | Gemini API pricing |

Цены API используются только как **прокси скорости расхода лимита подписки** (`est_api_usd`).

Цены и списки effort в YAML — начальные значения. `refresh_catalog` (или `npm run refresh-catalog`) обновляет их в каталоге-оверлее
`~/.dispatch-t3/catalog.json` из LiteLLM, OpenRouter, снимков провайдеров T3 Code (`~/.t3/caches/<instanceId>.json`: модели,
названия, уровни effort каждого экземпляра) и `~/.codex/models_cache.json` (запасной источник для Codex), с источником и датой каждого значения
(см. [ARCHITECTURE.md](ARCHITECTURE.md#8-каталог-оверлей)). Цена, изменившаяся больше чем на 10 %, сама не применяется;
закреплённые поля (`pinned`) каталог не трогает. Модели из этих источников, которых нет в конфиге, и модели конфига,
пропавшие из списков, видны в `router_status.catalog.model_changes` с черновиком записи для YAML (см. [ARCHITECTURE.md](ARCHITECTURE.md#новые-и-пропавшие-модели-д4)). Акционная цена Argon описана в `promo` и постоянной не становится.

## Ключи опций effort в T3 Code

| Провайдер | `effort_option_id` | Основание |
|---|---|---|
| Codex | `reasoningEffort` | pingdotgg/t3code#32850, #31344 |
| Claude | `effort` | pingdotgg/t3code#32850 |
| Antigravity | `thought_level` (`Extra` = `xhigh`) | снимок T3 Code `~/.t3/caches/antigravity.json`, agy 1.5.12, проверено 2026-11-19 |

Ключи и значения сверяются со снимками T3 Code при каждой загрузке конфига (после `refresh_catalog`): расхождение
показывается в `warnings`. Claude `ultrathink` — ключевое слово в промпте (`promptInjectedValues`), а не уровень effort;
роутер его не предлагает. У Antigravity Gemini 3.8 Flash effort задаётся slug модели (`gemini-3.8-flash-high`), это
учитывается автоматически, когда снимок Antigravity появится.

Формат `options` в `delegate_task` — массив `[{id, value}]` (как в `modelSelection`). Если ваша
версия T3 Code ожидает объект — `options_format: object`.

## Бенчмарки (benchmarks.yaml)

| Бенчмарк | Тип | Reference | Ссылка |
|---|---|---|---|
| SWE-bench Pro | агрегат vendor-отчётов | 89.9 (Opus 5.5) | llm-stats.com/benchmarks/swe-bench-pro |
| Terminal-Bench 4.1 | независимый лидерборд | 65.76 (Opus 5.5, Fable 5.2; лучшая модель конфига) | tbench.ai/leaderboard |
| DeepSWE v1.1 | в основном vendor | 77.9 (Argon) | ai.google.dev (Gemini 4 Argon) |
| Code Arena WebDev | независимый (Elo, голоса) | 1824 | arena.ai/leaderboard/code/webdev |
| Terminal-Bench-Science 0.1 | vendor | 77.1 (GPT-6.2 Astra) | openai.com (анонс GPT-6.2) |

### Автоматическое обновление (`npm run update-data`, Д6)

Бенчмарк с блоком `sync` в `config/benchmarks.yaml` обновляется еженедельным PR:

| Бенчмарк | `sync` | Откуда | `kind` |
|---|---|---|---|
| SWE-bench Pro | `{ source: llm-stats, page: swe-bench-pro }` | JSON в странице llm-stats.com (`model_id` = семейство) | `vendor` для self-reported, `independent` для verified |
| Terminal-Bench | `{ source: tbench, board: Terminal-Bench 4.1, reference: configured }` | JSON в странице tbench.ai (текущая версия лидерборда) | `independent` |
| Code Arena WebDev | `{ source: arena, category: webdev }` | датасет `lmarena-ai/leaderboard-dataset` через datasets-server Hugging Face (сайт arena.ai закрыт Cloudflare), строки `category: overall` | `independent` |

- Для каждого семейства из `config/router.yaml` берётся лучший результат среди его вариантов effort и обвязок; effort и обвязка пишутся в `note`, дата — дата результата. Имя на лидерборде сопоставляется с семейством по нормализованному имени (`Opus 5.5` от Anthropic → `claude-opus-5-5`).
- `reference` — по умолчанию лидер лидерборда, в том числе модели, которых нет в конфиге (см. `sync.reference` ниже). `as_of` бенчмарка и файла меняется, только если что-то изменилось.
- tbench.ai показывает только текущую версию Terminal-Bench. Когда она сменится (сейчас 4.1), цифры не обновляются, а в PR попадает предложение завести бенчмарк новой версии со значениями нового лидерборда.
- `sync.reference`: `leader` (по умолчанию) — эталон по первой строке борда, `configured` — по лучшей модели конфига (для бордов, где лидирует то, что нельзя выбрать).
- DeepSWE и Terminal-Bench-Science синхронизации не имеют (цифры из анонсов вендоров).

### Известные оговорки
- Vendor-цифры систематически выше независимых (пример: Sonnet 5.5 на Terminal-Bench 4.0 — 70.6% у вендора и 61.8% на официальном борде). Поэтому `policy.source_weight.vendor = 0.6`.
- Для GPT-6.2 Astra/Sol на SWE-bench Pro числовых значений на дату сборки не найдено (только места в рейтинге) — используется `prior`.
- **Terminal-Bench 4.0 → 4.1 (2026-11-19).** tbench.ai показывает только текущую версию, поэтому бенчмарк заменён на `terminal_bench_4_1`
  с теми же весами в `task_benchmarks`. Все оценки — с официального борда 4.1 (`independent`, лучший запуск модели, обвязка и effort в `note`);
  прежние vendor-цифра Argon (57.4) и выведенная оценка Hydrogen (55.1) больше не нужны. Новые оценки есть у Haiku 5.5 (40),
  GPT-6.2 Astra/Sol, GPT-6 Luna (15.2) и Gemini 3.8 Flash (18.2, обвязка mini-SWE-agent, а не Antigravity CLI — вероятно, занижена).
  `reference` — лучшая модель конфига (65.76), а не лидер борда Copilot Fusion (71.2): это мультимодельная система GitHub, к ней
  нельзя направить задачу, и эталон по ней занизил бы `fit` всех моделей на ~8 % и поднял бы effort.
- Effort-кривые (`default_effort_curve`) — экспертная оценка, не измерение. Калибруйте через `log_outcome`.
