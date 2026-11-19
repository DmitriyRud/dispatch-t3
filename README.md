# Dispatch for T3 Code

*Ранее `t3-executor-router`. Неофициальный проект, не связан с командой T3 Code.*

> **Dispatch for T3 Code** (`dispatch-t3`) is an MCP server for [T3 Code](https://github.com/pingdotgg/t3code) that recommends **which provider, model and minimal reasoning effort** should handle a task, based on benchmarks, cost and remaining subscription quota, and asks the user to approve the choice.

В начале каждой новой задачи агент описывает её (тип, размер, риск, что нужно), вызывает `recommend_executor` и показывает карточку. Вы отвечаете «ок», выбираете альтернативу или называете свой вариант. После одобрения задача уходит через `delegate_task` с явными `providerInstanceId`, `model` и effort.

```
**Задача:** bugfix · small · риск normal (порог 0.75)
**Рекомендую:** Claude Code · **Claude Opus 5.5** · effort **low** — fit 0.84 · ~24k токенов (~$0.15 API-экв.) · лимит Claude Pro: 62% → ~59%
Почему: минимальный effort, проходящий порог 0.75: low (fit 0.84); лучший fit среди кандидатов.
**Альтернативы:**
1. Claude Code · **Claude Sonnet 5.5** · effort **low** — fit 0.78 · ~24k токенов (~$0.08 API-экв.) · лимит Claude Pro: 62% → ~60%
2. Codex · **GPT-6.2 Sol** · effort **medium** — fit 0.8 · ~40k токенов (~$0.13 API-экв.) · лимит ChatGPT Plus: неизвестен
Ответьте «ок», номер альтернативы или свой вариант (модель + effort).
```

> **Статус: 0.1, рекомендатель.** Роутер только советует. Вызовет ли агент инструмент, зависит от инструкций и модели. Принудительный роутинг внутри T3 Code — в [ROADMAP](docs/ROADMAP.md).

## Что учитывается

| Фактор | Откуда |
|---|---|
| Сильные стороны модели под тип задачи | `config/benchmarks.yaml` (SWE-bench Pro, Terminal-Bench 4.0, DeepSWE, WebDev Arena и др.) с весами по типам задач |
| Достоверность данных | независимые лидерборды весят больше vendor-цифр; нет данных → приор модели со штрафом |
| Минимальный достаточный effort | effort-кривая: выбирается самый низкий effort, при котором модель проходит порог качества |
| Риск и размер задачи | пороги: `low 0.70 / normal 0.80 / high 0.90`, сдвиги по размеру и типу |
| Стоимость | цена API как прокси скорости расхода подписки |
| Остаток лимитов | пулы подписок: остаток, резерв под критичные задачи, rate limit до сброса |
| Ваш опыт | `log_outcome` → статистика успехов по (модель × тип задачи) постепенно корректирует бенчмарки |

Подробно: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Модели из коробки (на 19.11.2026)

| T3-провайдер | Подписка | Модели |
|---|---|---|
| Codex | ChatGPT Plus | GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Luna |
| Claude Code | Claude Pro | Claude Opus 5.5, Sonnet 5.5, Haiku 5.5 |
| Antigravity | Google AI Pro (платный) | Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash, Claude Sonnet/Opus 5.5 (как запасной путь, расходует лимит Google) |

Выключены, но описаны: GPT-6.1 Sol (заменён 6.2 Sol), Claude Fable 5.2 (на Pro только за credits), Gemini 4 Carbon (нужен Ultra). Источники и оговорки: [docs/DATA_SOURCES.md](docs/DATA_SOURCES.md).

## Установка

Нужен Node.js **≥ 22.18**: TypeScript запускается напрямую, сборка не нужна.

```bash
git clone https://github.com/DmitriyRud/dispatch-t3.git
cd dispatch-t3
npm install
npm run check   # typecheck + валидация конфига + тесты
npm run demo    # рекомендации для нескольких типовых задач
```

## Подключение к T3 Code

T3 Code запускает агентов через их родные харнессы, поэтому MCP-сервер регистрируется **в каждом провайдере**, из треда которого вы будете оркестрировать. Везде замените `/ABSOLUTE/PATH/TO` на путь к репозиторию.

| Провайдер | Файл | Шаблон |
|---|---|---|
| Claude Code | `.mcp.json` в корне проекта | [templates/claude/.mcp.json](templates/claude/.mcp.json) |
| Codex | `~/.codex/config.toml` или `.codex/config.toml` проекта | [templates/codex/config.toml](templates/codex/config.toml) |
| Antigravity | `~/.gemini/antigravity/mcp_config.json` (путь проверьте в *Manage MCPs → View raw config*) | [templates/antigravity/mcp_config.json](templates/antigravity/mcp_config.json) |

Затем:

1. **Инструкция агенту.** Вставьте [templates/AGENTS.md](templates/AGENTS.md) в `AGENTS.md` и/или `CLAUDE.md` проекта. Для Claude можно вместо этого скопировать скилл [skills/dispatch](skills/dispatch/SKILL.md) в `.claude/skills/`.
2. **Опционально: хук-напоминание для Claude Code.** [templates/claude/settings.json](templates/claude/settings.json) → `.claude/settings.json`. Хук на каждое новое сообщение напоминает агенту о роутинге. Выполняет ли T3 Code проектные хуки, зависит от версии, это нужно проверить.
3. **Сверьте идентификаторы.** Попросите агента вызвать `orchestrator_capabilities` и сравните `providerInstanceId`, id моделей и опции effort с `config/router.yaml` (`providers.*`, `models.*.model`). Если у вас несколько аккаунтов (`claude-work` и т. п.), роутер сопоставит их по `driverKind`, когда агент передаст `available`.
4. **Сообщите остаток лимитов.** Например: «остаток Claude Pro 60%, сброс через 2 часа». Агент вызовет `update_quota`. Без этого лимиты считаются неизвестными, и карточка об этом предупредит.

**Оркестрируйте из дешёвого треда.** Тред, который классифицирует задачу и делегирует, держите на быстрой модели с низким effort (например, Sonnet 5.5 low или GPT-6.2 Sol low). Иначе экономия уйдёт на сам роутинг. **Не оркестрируйте из Antigravity**: в некоторых версиях T3 Code `delegate_task` в Antigravity-тредах недоступен (t3code#37911).

## Инструменты MCP

| Инструмент | Назначение |
|---|---|
| `recommend_executor` | Топ-3 исполнителя, готовый `target` для `delegate_task`, `card_markdown` для показа |
| `log_outcome` | Исход задачи (`success / corrected / escalated / failure`); обновляет статистику и локальный расход лимита |
| `update_quota` | Остаток пула в % и время до сброса |
| `mark_rate_limited` | Исключить пул до сброса после ошибки лимита |
| `router_status` | Пулы, модели, свежесть данных, пути к файлам |
| `get_stats` | Статистика успехов по моделям и типам задач |

## Настройка

Всё в `config/router.yaml` и `config/benchmarks.yaml`. Изменения подхватываются без перезапуска.

- `profile`: `economy | balanced | quality`. Задаёт баланс между запасом качества, ценой и давлением на лимит.
- `thresholds`, `size_threshold_shift`, `task_threshold_shift`: насколько хорошим должен быть исполнитель.
- `task_benchmarks`: какие бенчмарки важны для какого типа задачи.
- `pools.*.window_budget_usd`: грубая оценка того, сколько «API-долларов» помещается в одно окно подписки. **Откалибруйте за неделю**: сравните `update_quota` до и после нескольких задач.
- `models.*`: `enabled`, `prior`, `efforts`, `effort_curve`, `price`, `capabilities`.
- `options_format`: `array` (`[{id, value}]`) или `object` (`{id: value}`), в зависимости от того, что принимает `delegate_task` в вашей версии T3 Code.

Переменные окружения: `DISPATCH_CONFIG`, `DISPATCH_BENCHMARKS`, `DISPATCH_STATE_DIR` (по умолчанию `~/.dispatch-t3`, там лежат `state.json` и `log.jsonl`). Старые имена `ROUTER_*` по-прежнему принимаются. Если `~/.dispatch-t3` ещё нет, а `~/.t3-executor-router` есть, используется старый каталог, так что накопленные данные не теряются.

## Ограничения

- **Бенчмарки — только приор.** Часть цифр vendor-reported, у части моделей нужных бенчмарков нет. Effort-кривые — экспертная оценка. Точность придёт из `log_outcome`.
- **Классификацию задачи делает агент.** Ошибки классификации ведут к ошибкам выбора.
- **Остаток лимитов** известен роутеру, только если вы его сообщаете. Между отчётами он оценивается по локальному расходу.
- **Без `delegate_task`** (Orchestrator V2 выключен или тред в Antigravity) рекомендацию применяете вы: переключите модель и effort треда вручную.
- Модели и тарифы меняются быстро. Обновляйте `config/*.yaml`, а роутер предупредит, когда данные старше `data_stale_after_days`.

## Разработка

```bash
npm run typecheck
npm test
npm run validate
```

См. [CONTRIBUTING.md](CONTRIBUTING.md). Лицензия: [MIT](LICENSE).
