# Contributing

- Node ≥ 22.18 (TypeScript runs directly, no build step).
- `npm install && npm run check` — lint, format check, typecheck, config validation and tests (the same steps as CI).
- Code: only "erasable" TypeScript (no `enum`, `namespace`, parameter properties) — a Node type-stripping requirement.
- Code, code comments, MCP tool descriptions, the skill and `templates/AGENTS.md` are written in English.
- Documentation is written in English. `README.ru.md` is the Russian version of `README.md`: when you change the README, update both files and keep the language switcher at the top of each.
- Data changes (models, prices, benchmarks): cite the official source and date in the PR and in `docs/DATA_SOURCES.md`, and update `as_of`.
- Changes to the selection formula come with a test in `test/router.test.ts` and an example from `npm run demo`.
- Every user-visible string in `src/card.ts` and `src/router.ts` needs both an English and a Russian variant (`language: en | ru`); `test/card.test.ts` checks both.
