# Contributing

- Node ≥ 22.18 (TypeScript запускается напрямую, без сборки).
- `npm install && npm run check` — typecheck, валидация конфига и тесты.
- Код: только «стираемый» TypeScript (без `enum`, `namespace`, parameter properties) — требование Node type stripping.
- Изменения данных (модели, цены, бенчмарки): укажите официальный источник и дату в PR и в `docs/DATA_SOURCES.md`, обновите `as_of`.
- Изменения формулы выбора сопровождайте тестом в `test/router.test.ts` и примером из `npm run demo`.
