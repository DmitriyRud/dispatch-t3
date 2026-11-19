# Как работает выбор

```
задача ──► классификация (делает агент: type/size/risk/needs)
              │
              ▼
recommend_executor ──► фильтры ──► fit по бенчмаркам ──► минимальный effort ──► utility ──► топ-3 + карточка
                         ▲              ▲                        ▲                  ▲
                 лимиты/rate limit   benchmarks.yaml        effort_curve      цена + давление на лимит
                 available/needs     + ваша статистика
```

## 1. Фильтры (жёсткие)
- `enabled: false`, провайдер в `exclude_providers`;
- нет нужной возможности (`needs`);
- модель не предлагается в `available` (из `orchestrator_capabilities`);
- пул в rate limit или исчерпан;
- после задачи остаток пула упадёт ниже `reserve` — пул бережётся для `risk: high`. Проверяется
  `remaining − share − margin < reserve`, где `share` — доля окна, которую съест задача на выбранном effort,
  а `margin = (auto | manual) + per_hour × часы с момента отчёта`, не больше `max` (`policy.quota_margin`).
  Для пулов с неизвестным остатком проверка не применяется;
- `risk: high` и `prior < high_risk_min_prior`.

## 2. Качество модели под задачу
Для каждого бенчмарка из `task_benchmarks[task_type]`:
- есть результат → `norm = value / reference` (для Elo: `1 − (reference − value)/400`),
  затем сжатие к приору: `q = w·norm + (1−w)·prior`, где `w = source_weight[kind]`;
- нет результата → `q = prior × imputed_penalty`.

`quality = Σ weight·q / Σ weight`.

## 3. Минимальный effort
`fit(effort) = quality × effort_curve[effort]`. Если в журнале ≥ `min_outcomes_for_learning` исходов для ячейки
(экземпляр × модель × effort × тип задачи × риск), то `fit = (k·fit + n·score) / (k + n)`, `k = learning_prior_weight`.
Ячейка узкая, чтобы исходы на одном effort или у одного провайдера не сдвигали другой.
При `learning.mode: shadow` (по умолчанию на пилот) это учитывается только в теневом расчёте, см. раздел 6. Берётся **первый** effort (снизу вверх), у которого
`fit ≥ threshold`, где `threshold = thresholds[risk] + size_shift + task_shift`.
Слабые модели (`prior < weak_prior_below`) не поднимаются выше `weak_max_effort` —
вместо этого роутер переходит на более сильную модель.

## 4. Utility среди прошедших порог
```
utility = wq·headroom − wc·log_cost − wp·pressure − uncertainty_penalty·imputed_share
headroom  = min(1, (fit − threshold) / headroom_scale)
log_cost  = min(1, ln(cost / cheapest) / ln(cost_log_span))
pressure  = min(1, (cost / window_budget_usd) / remaining)
```
Веса `wq, wc, wp` берутся из профиля (`economy | balanced | quality`). Всё считается в полной точности,
округление только при выводе (карточка, ответ инструмента).

Для каждого кандидата также считается ожидаемая стоимость задачи с учётом эскалации:
`exp_cost = cost + (1 − p_success) × cost(эскалации)`, где `p_success` — собственная доля успехов ячейки
(если данных достаточно), иначе `fit` как грубая замена, а эскалация — сильнейший по `fit` финалист.
При `learning.expected_cost: active` в `log_cost` подставляется `exp_cost` вместо `cost`.
Модели с `fallback_only: true` (Claude через Antigravity) участвуют, только если основной маршрут
того же семейства недоступен (лимит Claude Pro исчерпан, rate limit, исключён провайдер).
Из одного семейства в выдаче остаётся один вариант.
Остаток пулов с `usage_source` перед выбором перечитывается, если данные старше `quota_sync.max_age_minutes`: Claude Pro и ChatGPT Plus из локальных логинов Claude Code и Codex CLI, а при сбое из снимка T3 Code; пулы Antigravity и пулы дополнительных аккаунтов — из снимка T3 Code (`t3_snapshot`, окна выбираются по `usage_windows`, см. [DATA_SOURCES.md](DATA_SOURCES.md#остаток-лимитов)). Остаток считается по самому заполненному окну (5 часов или неделя), которое ещё не сбросилось. Пулы без данных (например, Antigravity, пока он выключен в T3 Code и вы не вызывали `update_quota`) считаются заполненными на `unknown_quota_assumption` (0.6).

## 5. Если никто не прошёл порог
Возвращается один сильнейший вариант с `below_threshold: true` и предупреждением — нужна явная проверка.

## 6. Теневой режим
`routeTask` (`src/router.ts`) строит реальную рекомендацию по настройкам `learning` и параллельно
альтернативные: `learning` — с учётом собственной статистики (если `learning.mode: shadow`),
`expected_cost` — с ранжированием по ожидаемой стоимости (если `learning.expected_cost: shadow`).
Они пишутся в `decisions.shadow` вместе с флагом `changed` (изменился ли первый кандидат: модель или effort),
карточку не меняют. `get_stats` показывает, в скольких задачах теневой вариант изменил бы выбор, с примерами.

## 7. Свежесть данных
Предупреждение об устаревших данных строится по дате каждой оценки, которая повлияла на кандидатов
в карточке (`evidence.stale`), а не по общей `as_of` файла. Устаревшей считается оценка старше
`data_stale_after_days` или без даты; в предупреждении называются модель, бенчмарк и дата.

## 8. Каталог-оверлей
Объективные данные о моделях (цены API, уровни effort, названия) могут приходить не из YAML, а из каталога
`~/.dispatch-t3/catalog.json` (путь меняется через `DISPATCH_CATALOG`), код в `src/catalog.ts`. Роутер YAML сам не переписывает.

- Каждое поле хранится отдельно со значением, источником и датой: `{"value": 2, "source": "openrouter", "date": "2026-11-19"}`,
  для акционных цен ещё `expires`. Поля: `price.input`, `price.output`, `efforts`, `label`.
- Ключ записи — id модели (`gpt-6.2-sol`) или `providerInstanceId/модель` (`antigravity/claude-sonnet-5-5`) для значений,
  которые зависят от провайдера. Запись с провайдером важнее общей, поле за полем.
- Значения моделей в YAML — «семена». Каталог их заменяет, кроме трёх случаев:
  - поле закреплено в модели (`pinned: [price, efforts, label]`) — тогда YAML важнее всегда, значение каталога видно в `shadowed`;
  - цена отличается от YAML больше чем на `catalog_sync.max_price_change` (10 %) — не применяется, показывается в предупреждении
    (для выключенных моделей только в `origin`);
  - временная цена (`expires`) — никогда не заменяет цену из YAML.
  Поля, которых в YAML нет, берутся из каталога.
- Просроченное значение (`expires` в прошлом) не применяется и попадает в предупреждения.
- Уровни effort из каталога, которых не знает роутер или провайдер (`effort_values`), отбрасываются с пометкой, конфиг не ломается.
- Битый файл или запись не ломают роутер: проблемные записи пропускаются, остальное применяется, ошибки видны
  в `router_status.catalog.warnings` и в `warnings` рекомендации.
- `router_status` показывает у каждой модели `origin`: для каждого поля `yaml` (`pinned: true`, если закреплено),
  `catalog:<источник>` (с датой, заменённое семя в `seed`) или `default`. Неприменённое значение каталога и причина — в `shadowed` и `note`.

### Обновление каталога
Инструмент `refresh_catalog` или `npm run refresh-catalog` (код в `src/refresh.ts`). YAML не меняется.

- **Цены API** (Д2): LiteLLM `model_prices_and_context_window.json` и OpenRouter `GET /api/v1/models`, оба без ключа.
  Варианты `:batch` и `-pro` OpenRouter пропускаются. Соответствие id по префиксу:
  `claude-opus-5-5` ↔ `anthropic/claude-opus-5.5` / `claude-opus-5-5`, `gpt-6.2-sol` ↔ `openai/gpt-6.2-sol` / `gpt-6.2-sol`,
  `gemini-4-argon` ↔ `google/gemini-4-argon` / `gemini/gemini-4-argon`; переопределяется в модели через `source_ids`.
  Приоритет — порядок `catalog_sync.price_sources` (по умолчанию LiteLLM, затем OpenRouter: LiteLLM повторяет прайсы вендоров,
  OpenRouter бывает с наценкой, как у Gemini 3.8 Flash 0.825 против 0.75). Значение второго источника пишется в `note`,
  расхождение больше `max_price_change` попадает в `disagreements` отчёта.
- **Акции**: если у модели задан `promo: { price, until }` и источник даёт эту цену, запись сохраняется с `expires: until`.
  Пока акция идёт, цена не применяется и не шумит; после даты окончания запись просрочена (предупреждение),
  а та же цена без акции — это изменение больше 10 % (тоже предупреждение). Молча постоянной она не становится.
- **Модели и effort Codex** (Д3): `~/.codex/models_cache.json` (или `$CODEX_HOME`, или `catalog_sync.codex_models_cache`).
  Для каждого экземпляра с `driver_kind: codex` пишутся записи `<экземпляр>/<slug>` с уровнями effort и датой `fetched_at` кэша;
  скрытые модели (`visibility: hide`) пропускаются. Уровень `ultra` (максимум рассуждений с автоматическим делегированием)
  есть в `EFFORTS`, но выше `policy.max_effort: max`, поэтому по умолчанию не рекомендуется.
- **Снимки провайдеров T3 Code** (Д8, основной источник моделей и effort, код в `src/t3snapshot.ts`):
  `<t3 home>/caches/<instanceId>.json`, где `<t3 home>` — `catalog_sync.t3_home`, `$T3CODE_HOME` или `~/.t3`.
  Читаются только снимки драйверов, для которых в YAML есть провайдер; формат внутренний для T3 Code, поэтому форма
  проверяется (`instanceId`, `driver`, `checkedAt`, `models[]`), а непонятный снимок своего экземпляра — ошибка источника.
  - Для каждой модели пишутся `<instanceId>/<slug>`: `label`, `efforts` и источник `t3-snapshot` с датой `checkedAt`.
    Опция effort — `effort_option_id` провайдера, иначе select-опция с `effort` / `reasoning` / `thinking` в id.
    Значения переводятся в канонические через обратное `effort_values`. Значения из `promptInjectedValues`
    (Claude `ultrathink` — ключевое слово в промпте, а не уровень effort) явно отклоняются и записываются в `note`.
  - Модели без опции effort со slug вида `<base>-low|medium|high|…` (Antigravity `gemini-3.8-flash-high`) сворачиваются
    в `<base>` с уровнями effort и полем `effort_slugs` (effort → slug). Для такой модели `target.model` — slug уровня,
    а `options` пустые; `resolveInstance` принимает любой из этих slug в `available`.
  - В каталог пишется и сам экземпляр (`instances.<id>`: драйвер, название, статус, группа продолжения, список slug,
    id опций effort и их значения). При загрузке конфига `effort_option_id` и `effort_values` провайдера сверяются
    с ним, расхождения идут в `warnings`.
  - Снимок со `status: disabled` (или выключенный в настройках) и снимок старше `catalog_sync.t3_snapshot_max_age_days`
    (7 дней) не применяются, только попадают в `warnings` отчёта.
  - Codex: снимок важнее `~/.codex/models_cache.json`; кэш заполняет только модели, которых нет в свежем снимке.
  - Названия Codex из снимка (`GPT-6.2-Sol`) в карточку не попадают: у моделей Codex в YAML `pinned: [label]`.
- **Экземпляры из снимков** (`catalog_sync.auto_instances`, по умолчанию включено). Экземпляр, который есть в снимках,
  но не в `providers` (второй аккаунт `claude-work`), добавляется копией YAML-провайдера того же `driver_kind`
  (`auto_instance: true`, название — `displayName` снимка) вместе с моделями этого провайдера, которые есть в снимке
  (ключ `<модель>@<экземпляр>`). Пул: если группа продолжения (`continuation.groupKey`, домашний каталог аккаунта) совпадает
  с YAML-экземпляром, то тот же пул; иначе свой пул `<пул>@<экземпляр>` с `usage_source: t3_snapshot` и `usage_instance`
  этого экземпляра, потому что локальный логин Claude Code / Codex принадлежит основному аккаунту. Отбор по драйверу в `resolveInstance` не берёт экземпляры,
  принадлежащие другим провайдерам конфига, чтобы расход не записывался не в тот пул.
  `router_status.catalog.instances` показывает все экземпляры из снимков и какой провайдер им соответствует.
- Ошибка одного источника не ломает обновление: она есть в `sources`, старые записи этого источника остаются.

## Состояние
Всё хранится в SQLite-базе `~/.dispatch-t3/dispatch.db` (встроенный `node:sqlite`, режим WAL), код в `src/store.ts`:

- `pools` — состояние пулов (остаток, окна лимитов, источник, сброс, rate limit, локальный расход, последняя ошибка синхронизации);
- `decisions` — каждая рекомендация: классификация задачи, кандидаты с рангами и `target` (в полной точности), исключённые модели, предупреждения, `benchmarks_as_of`, теневые рекомендации (`shadow`);
- `approvals` — ответ пользователя на карточку: `choice` (`first` / `alternative` / `custom` / `declined`), ранг, модель, экземпляр, effort, `target`;
- `attempts` — попытки выполнения: `attempt_id` = `<decision_id>#<номер>`, фактические экземпляр, модель и effort, риск, роль, исход, `api_usd`.
  Снимки остатка пула при планировании и при `log_outcome` (`quota_before`, `quota_after`, по последнему отчёту `sync_quota` / `update_quota`, без локального расхода);
  `quota_delta` заполняется, только если квота была перечитана между ними и окно не сбросилось. Оно включает и любое другое использование подписки за это время,
  поэтому показывается рядом с API-эквивалентом, а не вместо него. Расход треда-оркестратора — строка с номером 0 и ролью `orchestrator` (`log_outcome(orchestrator_tokens)`).

Стоимость задачи (`get_stats`) — сумма по `decision_id`: все попытки исполнителя, включая эскалации, плюс оркестратор.
Группировка по риску × размеру: число задач, принятых результатов, успехов с первой попытки, эскалаций, API-эквивалент и его доля на принятый результат, наблюдаемое изменение квоты по пулам.

Жизненный цикл: `recommend_executor` пишет решение → `approve_executor` пишет одобрение и планирует попытку 1 → `log_outcome` закрывает попытку и списывает расход с пула в одной транзакции (`BEGIN IMMEDIATE`), повтор возвращает сохранённую запись → для эскалации `approve_executor` вызывается снова и планирует попытку 2, исходное одобрение не меняется.
Несколько MCP-процессов с общим каталогом состояния безопасно пишут в одну базу. При первом открытии старые `state.json` и `log.jsonl` импортируются и переименовываются в `*.migrated`.
