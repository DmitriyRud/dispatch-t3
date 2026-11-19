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
- остаток пула ниже `reserve` — пул бережётся для `risk: high`;
- `risk: high` и `prior < high_risk_min_prior`.

## 2. Качество модели под задачу
Для каждого бенчмарка из `task_benchmarks[task_type]`:
- есть результат → `norm = value / reference` (для Elo: `1 − (reference − value)/400`),
  затем сжатие к приору: `q = w·norm + (1−w)·prior`, где `w = source_weight[kind]`;
- нет результата → `q = prior × imputed_penalty`.

`quality = Σ weight·q / Σ weight`. Если в логе ≥ `min_outcomes_for_learning` исходов для пары
(семейство модели × тип задачи), то `quality = (k·quality + n·score) / (k + n)`, `k = learning_prior_weight`.

## 3. Минимальный effort
`fit(effort) = quality × effort_curve[effort]`. Берётся **первый** effort (снизу вверх), у которого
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
Веса `wq, wc, wp` берутся из профиля (`economy | balanced | quality`).
Модели с `fallback_only: true` (Claude через Antigravity) участвуют, только если основной маршрут
того же семейства недоступен (лимит Claude Pro исчерпан, rate limit, исключён провайдер).
Из одного семейства в выдаче остаётся один вариант.
Остаток пулов с `usage_source` (Claude Pro, ChatGPT Plus) перед выбором перечитывается из локальных логинов Claude Code и Codex CLI, если данные старше `quota_sync.max_age_minutes`. Остаток считается по самому заполненному окну (5 часов или неделя), которое ещё не сбросилось. Пулы без данных (например, Antigravity, если вы не вызывали `update_quota`) считаются заполненными на `unknown_quota_assumption` (0.6).

## 5. Если никто не прошёл порог
Возвращается один сильнейший вариант с `below_threshold: true` и предупреждением — нужна явная проверка.

## Состояние
`~/.dispatch-t3/state.json` — пулы (остаток, окна лимитов, источник, сброс, rate limit, локальный расход, последняя ошибка синхронизации);
`~/.dispatch-t3/log.jsonl` — решения и исходы (для статистики и аудита).
