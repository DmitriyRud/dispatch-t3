# Implementation prompt — Automatic provider, model and benchmark discovery

## Ready-to-use prompt

### Objective

Implement automatic discovery, reconciliation and enrichment of providers and models available to each user of **Dispatch for T3 Code**.

Repository root: `/Users/dmitriyrudakov/PROJECTS/T3-Advisor`

The implementation must keep recommendations aligned with the user's actual execution capabilities, including newly available providers, models, reasoning efforts, prices, quota pools and benchmark measurements.

Discovery must work for fresh installations, existing installations receiving an upgrade, new sessions and long-running sessions. Preserve offline operation and keep network-intensive work off the recommendation request path.

Before implementation, read AGENTS.md, docs/ARCHITECTURE.md, docs/ROADMAP.md and docs/DATA_SOURCES.md. Inspect `git status` and `git log --oneline -10`.

### Existing architecture to reuse

Extend the existing mechanisms and preserve their responsibilities.

| Component | Existing implementation |
|---|---|
| Configuration seeds and loading | config/router.yaml, src/config.ts — `loadConfig`, `buildConfig` |
| Runtime catalog | src/catalog.ts — `readCatalog`, `applyCatalog`, `applyInstances` |
| Local provider discovery | src/t3snapshot.ts, src/refresh.ts — `refreshFromSnapshots`, `parseCodexModelsCache` |
| Pricing and model listings | src/refresh.ts — `parseLiteLLM`, `parseOpenRouter`, `sourceIds`, `markFirstSeen` |
| Background refresh | src/autorefresh.ts — `refreshDue`, `runRefresh`, `maybeRefreshCatalog` |
| Availability and routing | src/index.ts, src/router.ts, src/availability.ts |
| Model changes and drafts | src/changes.ts — `unknownAvailable`, `yamlDraft` |
| Quota sources | src/usage.ts |
| Benchmark definitions and parsers | config/benchmarks.yaml, src/benchdata.ts, src/updatedata.ts |
| Recommendation cards | src/card.ts |
| Maintainer data updates | scripts/update-data.ts, .github/workflows/update-data.yml |
| Release packaging | package.json, scripts/release/package.mjs |

Address these verified limitations:

- `applyInstances` currently skips providers whose `driver_kind` has no YAML template. It also copies only matching models already defined in the template.
- Newly discovered models currently receive disabled YAML drafts. They cannot participate fully in routing until configured.
- `bestRows` in `src/updatedata.ts` currently restricts benchmark matching to configured model families.
- Runtime catalog refresh does not currently update benchmark scores.
- The release package excludes `scripts/update-data.ts`. Runtime discovery must work independently of this script.
- `available` is supplied to `recommend_executor` by the orchestrator. Dispatch cannot assume that it can call another MCP server's `orchestrator_capabilities` directly.
- The existing `new_model_days` baseline logic controls notifications. It must not suppress initial enrichment of previously unknown models.

## Implementation order

### Stage 1: Unified provider registration

**Goal:** Register providers whose `driverKind` has no YAML template using a validated runtime record. Expose missing execution metadata in `router_status` and do not copy effort mappings from another driver.

**Files:** `src/catalog.ts`, `src/config.ts`, `src/router.ts`, `src/availability.ts`, focused catalog and routing tests.

**Verification:** `npm run check`; focused catalog and availability tests for unknown drivers with sufficient and insufficient execution metadata.

### Stage 2: Session reconciliation

**Goal:** Reconcile supplied `available` data and local snapshots each session with a deterministic inventory and file metadata fingerprint. Keep network requests off the synchronous recommendation path.

**Files:** `src/index.ts`, `src/t3snapshot.ts`, `src/refresh.ts`, `src/catalog.ts`, focused session and snapshot tests.

**Verification:** `npm run check`; focused tests showing unchanged inventory skips work and changed local snapshots are reconciled without network requests on the hot path.

### Stage 3: Family benchmark cache

**Goal:** Cache benchmarks by family, deduplicate acquisitions, and support opt-in manual refresh through `refresh_catalog`.

**Files:** `src/benchdata.ts`, `src/updatedata.ts` or extracted runtime-safe modules, `src/autorefresh.ts`, `src/index.ts`, benchmark tests.

**Verification:** `npm run check`; focused benchmark tests for family reuse, deduplication, negative caching and explicit `refresh_catalog` refresh.

### Stage 4: Evidence cards and release readiness

**Goal:** Show measured versus estimated evidence in English and Russian, document behavior and verify release packaging.

**Files:** `src/card.ts`, `src/router.ts`, `src/availability.ts`, documentation, `test/card.test.ts`, release packaging tests and `scripts/release/package.mjs` as needed.

**Verification:** `npm run check`; focused bilingual card tests and release-package tests confirming runtime discovery works without `scripts/update-data.ts`.

### 1. Discovery lifecycle

Implement three distinct lifecycle scenarios.

| Operation | First launch | Every new session | Periodic refresh |
|---|---|---|---|
| Load seed and persisted catalog | Yes | Yes | Yes |
| Reconcile supplied runnable models | When supplied | Yes | When supplied |
| Inspect local snapshots and caches | Yes | Incrementally | Yes |
| Detect new and missing models | Yes | Yes | Yes |
| Refresh remote prices | Background | Only when due or required for new entries | Every 24 hours by default |
| Fetch benchmark data for existing models | Once | No | No |
| Fetch benchmarks for newly discovered families | Yes | Only for new families | Only for new families |
| Check for new benchmark definitions or versions | Yes | Only when enriching new providers/models | Only when enriching new providers/models |
| Refresh quota information | Existing policy | Existing policy | Existing policy |

#### First launch after installation

- Detect initialization through durable, versioned state under `DISPATCH_STATE_DIR`, defaulting to `~/.dispatch-t3`.
- Treat an existing installation without discovery state as requiring initialization. Preserve its catalog, preferences, learning history and quota data.
- Load packaged seeds immediately and inspect enabled local sources.
- Reconcile all available providers, instances and models, including those absent from YAML.
- Start a background enrichment run for prices, benchmark measurements and supported benchmark discovery.
- Process `available` whenever it first arrives, even if initial background work has already completed.
- Track completion per source and model family. A failed request must remain retryable.
- Do not perform network discovery during package installation.

#### Every new session

Use MCP server initialization as a best-effort session boundary. Because a server process may survive multiple T3 sessions, also reconcile the supplied `available` list on every `recommend_executor` call.

Use a deterministic fingerprint of the normalized runnable inventory and local file metadata to avoid repeating unchanged work.

- Reconcile local availability before candidate selection.
- Detect added, removed, disabled and re-enabled instances and models.
- Refresh changed local snapshots without waiting for the daily remote refresh interval.
- Immediately use validated local metadata when sufficient for routing.
- Schedule asynchronous enrichment only for genuinely new or previously incomplete entries.
- Do not download benchmark leaderboards for unchanged inventories.
- Do not introduce a mandatory session identifier or breaking MCP parameter.

#### Periodic reconciliation

Extend the existing background scheduler.

Preserve current defaults unless a documented compatibility issue requires a change.

| Setting | Default |
|---|---:|
| `quota_sync.max_age_minutes` | 5 minutes |
| `catalog_refresh.interval_hours` | 24 hours |
| `catalog_refresh.retry_after_error_hours` | 6 hours |
| `catalog_refresh.stale_after_days` | 7 days |
| `catalog_sync.t3_snapshot_max_age_days` | 7 days |
| `catalog_sync.new_model_days` | 14 days |
| `data_stale_after_days` | 90 days |
| Abandoned background run timeout | 10 minutes |

Keep daily remote catalog maintenance separate from benchmark acquisition. Existing model benchmarks continue to receive curated updates through the established weekly data workflow and subsequent package releases.

Add an explicit, opt-in manual benchmark refresh for users who need updated measurements between releases. Never trigger a full benchmark refresh automatically at each session start.

Respect existing automatic-refresh disablement and document how users can disable remote enrichment while retaining local discovery.

### 2. Provider and model discovery

Use the following sources according to their evidence quality.

1. `orchestrator_capabilities` results supplied through `available`, restricted to instances with `canRunChildTask=true`.
2. Fresh, enabled T3 snapshots under the configured T3 home.
3. Supported provider-specific local caches, including the Codex models cache.
4. Packaged configuration and previously validated catalog entries.
5. Remote public catalogs for metadata and discovery hints.

Preserve existing availability semantics.

- Omitted `available` means execution availability is unverified.
- An explicit empty array means no runnable models.
- A non-empty list constrains selection, subject to the existing explicitly configured availability fallback.
- Public listings, installed CLI tools, cached credentials and quota readings alone do not prove execution availability.

When orchestrator capabilities are unavailable, use fresh local evidence to discover inventory and expose its provenance. Clearly distinguish locally inferred availability from orchestrator-confirmed availability.

Never launch a paid inference request, child task or interactive authentication flow to test a model.

#### Unknown provider drivers

Implement the currently missing case where a discovered `driverKind` has no YAML provider template.

Create a validated runtime provider record containing the observed driver, instance identity, display label, model inventory, supported selection options, quota pool and provenance.

Do not require a hardcoded provider allowlist for discovery.

- Reuse known driver adapters when available.
- For an unknown driver, use generic handling based on observed T3 metadata.
- Never copy another driver's effort mapping, capabilities, authentication assumptions or quota configuration.
- If a valid execution target cannot be constructed, retain the discovered provider and explain which metadata is missing in `router_status`.
- Automatically promote it into routing once sufficient verified metadata exists.

Preserve `auto_instances: false`, snapshot disablement, ignored models and explicit user exclusions.

#### Quota pools and multiple accounts

Preserve the established same-account grouping logic in `applyInstances`.

- Share a pool only when reliable account-group evidence supports it.
- Otherwise create an isolated instance-specific pool.
- Use the instance's own snapshot for usage information when supported.
- Apply the existing unknown-quota policy when trustworthy usage information is unavailable.
- Never attribute another account's quota to a newly discovered instance.

### 3. Runtime persistence and configuration

Keep packaged YAML files as curated seeds. Persist user-specific discovery in the runtime catalog and, if necessary, a separate versioned benchmark overlay inside the state directory.

Extend the effective configuration assembled by `buildConfig` so validated discovered providers, pools, models and scores participate in the same routing pipeline as seed-defined entries.

Persist the minimum required metadata:

- Provider, driver and instance identities.
- Canonical model ID, family, display label and verified aliases.
- Supported efforts, option mappings and effort-specific model slugs.
- Capabilities and their provenance.
- Price, currency/unit normalization, source and retrieval date.
- Quota pool association.
- First-seen, last-seen and last-successful-enrichment timestamps.
- Benchmark measurements and source metadata.
- Discovery and enrichment status, including unresolved fields.

Use stable identities and idempotent merging. Repeated scans must not create duplicate models, providers or pools.

Preserve pinned fields, explicit overrides, disabled entries, promotional prices, configured price-change safeguards and existing user decisions.

Generate complete, reviewable YAML drafts for newly discovered providers, models and pools through the existing change-reporting mechanism. Extend the maintainer update workflow to support validated promotion into seed YAML without automatically writing private user configuration into the repository.

Runtime operation must remain compatible with read-only package installations.

Implement atomic persistence, concurrency protection across MCP processes, recovery from interrupted writes and backward-compatible loading of existing catalogs.

### 4. Pricing, capabilities and recommendation eligibility

Reuse LiteLLM and OpenRouter pricing with the existing source priority and price-change safeguards.

Support newly discovered model IDs outside the currently recognized vendor families through explicit source mappings or unambiguous normalized matches.

Do not equate similar names, different model generations, preview variants, quantizations or provider-specific aliases without sufficient evidence.

For newly discovered models:

- Populate supported reasoning efforts and capabilities from trustworthy metadata.
- Reuse existing validated family metadata where identity is certain.
- Use the existing `0.80` draft prior as a configurable provisional default for unknown families, clearly marked as estimated.
- Preserve the existing imputation and uncertainty penalties.
- Never represent unknown pricing as free.
- Exclude models lacking required execution metadata or a defensible cost estimate from automatic recommendations, and report the precise reason.
- Permit models with missing benchmark measurements to participate through the established imputation mechanism once other eligibility requirements are met.

Ensure a newly eligible model produces a valid `approve_executor` target with the correct provider instance, model and options.

### 5. Benchmark acquisition and maintenance

Extract reusable benchmark acquisition and matching logic from `src/updatedata.ts` and `src/benchdata.ts` into runtime-safe modules under `src/`.

Retain compatibility with the maintainer update script.

Initially support all existing benchmark definitions with `sync` metadata, including:

- SWE-bench Pro through `llm-stats`.
- Terminal-Bench 4.1 through `tbench`.
- WebDev Arena through the existing Arena/Hugging Face source.

Extend family matching to include validated runtime-discovered families alongside packaged families.

#### Acquisition policy

- On first initialization, fetch each enabled benchmark source once and match all eligible families.
- For a newly discovered provider, reuse cached benchmark measurements for already known families.
- For a newly discovered family, consult cached leaderboard data first. Fetch each relevant missing or stale source at most once per enrichment batch.
- Deduplicate requests across providers, instances, models and simultaneous sessions.
- Do not re-enrich existing families merely because an account was added, a model reappeared or a session restarted.
- Retry incomplete acquisitions with bounded backoff.
- Distinguish a successful lookup with no matching measurement from a network or parser failure. Cache negative results to avoid repeated downloads.

Persist benchmark identity, version, raw score, scale, reference, source, measurement date and retrieval date where available.

Validate numeric ranges and family identity before accepting measurements. Preserve prior valid values when a source becomes unavailable or malformed.

When a newer packaged benchmark measurement supersedes an older runtime measurement, use the newer compatible measurement. Do not compare or merge incompatible leaderboard versions silently.

#### Discovery of new benchmarks

During initial discovery and enrichment of new providers or model families, check supported sources for new benchmark definitions and version changes.

Automatically ingest compatible measurements for existing definitions.

For an unknown benchmark, incompatible version or changed scoring methodology, generate a structured review notice with source and version information. Require explicit configuration of normalization and task weights before using it in routing.

Do not automatically change task weights based solely on the appearance of a new leaderboard.

### 6. Recommendation cards and diagnostics

Update recommendation cards so users can understand the evidence behind each recommended model.

Keep the existing compact ranking and approval workflow. Add concise information covering:

- Availability confidence and source.
- Relevant measured benchmark scores and dates.
- Missing or imputed benchmark evidence.
- Estimated versus verified pricing.
- Stale data and pending enrichment when relevant.

Do not display an imputed value as a measured benchmark or a fit score as a benchmark result.

Provide full details through `router_status`, including discovered providers, models, pending entries, last successful refreshes, source failures and reasons for exclusion.

Extend `refresh_catalog` with an optional benchmark refresh mode while preserving current behavior for existing callers.

All user-facing card and warning strings in `src/card.ts`, `src/router.ts`, `src/availability.ts` and any new presentation modules must support English and Russian.

### 7. Performance, reliability and privacy

Treat local discovery and remote enrichment as independently scheduled operations.

- Avoid network requests on the synchronous discovery path.
- Preserve the existing quota-refresh policy as a separate concern.
- Reuse parsed snapshots when their file metadata has not changed.
- Batch remote lookups by source, with bounded concurrency, timeouts and retry limits.
- Respect HTTP rate limits and `Retry-After`.
- Use conditional HTTP requests when supported.
- Preserve last-known-good data during outages.
- Prevent simultaneous processes from launching duplicate enrichment jobs or losing catalog updates.
- Sanitize errors before displaying or persisting them.

Never store or log personal email addresses, account names, access tokens, OAuth credentials, Keychain secrets, hub CSRF tokens or raw authentication files.

Use opaque identifiers or existing privacy-preserving group keys for account correlation.

Never transmit the user's local provider inventory, account identifiers or credentials to public benchmark services. Retrieve public datasets and match locally.

### 8. Testing requirements

Use isolated fixtures under test/fixtures/config, temporary `DISPATCH_STATE_DIR` directories, mocked HTTP responses, injected clocks and synthetic local caches.

Extend test/t3snapshot.test.ts and test/card.test.ts and add focused discovery and benchmark tests.

Cover at least these scenarios:

1. Fresh installation with empty state and successful background enrichment.
2. Existing installation upgraded without losing configuration or learning data.
3. Repeated sessions with unchanged inventory and zero automatic benchmark downloads.
4. A new model under an existing provider.
5. A new provider instance using a known driver.
6. **A completely unknown driver absent from YAML**, with both sufficient and insufficient execution metadata.
7. Shared and isolated quota pools across multiple accounts.
8. Omitted, empty and populated `available` inputs.
9. Missing, disabled, malformed and stale snapshots.
10. Removed and subsequently restored models without duplicate enrichment.
11. New providers offering already benchmarked model families.
12. Missing benchmark measurements, negative caching and existing imputation penalties.
13. New benchmark versions and incompatible leaderboard changes.
14. Pricing conflicts, missing prices, pinned fields and promotional overrides.
15. Offline startup, HTTP 429, timeouts, parser errors and partial source failures.
16. Concurrent MCP processes, interrupted refreshes and catalog recovery.
17. English and Russian recommendation cards with measured and estimated evidence.
18. Correct approval targets for automatically discovered models.
19. Disabled automatic refresh and explicit manual benchmark refresh.
20. Runtime operation from the release package without `scripts/update-data.ts` or a writable installation directory.

Add a reproducible performance comparison for cold initialization, unchanged session startup and incremental model discovery. Report local processing time, network request counts and catalog growth separately.

### Done criteria

The feature is complete when:

- A fresh installation discovers and enriches the user's providers and models without requiring manual YAML edits for supported configurations.
- Previously unknown drivers and models are persisted, diagnosed and automatically routable when sufficient trustworthy metadata exists.
- New sessions reconcile actual availability without repeatedly downloading benchmarks.
- New model families receive automatic benchmark enrichment.
- Existing supported providers, availability rules, quota handling, learning and approval flows remain compatible.
- Recommendation cards expose measured evidence and identify estimates honestly.
- Offline startup remains functional.
- Discovery works in the distributed release package.
- All automated checks pass.
- Documentation explains the lifecycle, sources, configuration, limitations and manual recovery procedures.

### Verification method

Run the full project verification:

```bash
npm run check
```

Run the reproducible demo with isolated state and verify the new discovery scenarios using deterministic fixtures.

If verifying the maintainer data-update workflow, use only:

```bash
npm run update-data -- --dry-run
```

Inspect the final diff and confirm that runtime discovery does not rewrite packaged configuration or introduce personal data.

Report the test results, performance measurements, changed interfaces, remaining limitations and any unresolved provider-specific integration gaps.

### Scope boundaries

Permitted changes include relevant modules under `src/`, configuration schema and defaults under `config/`, tests and fixtures under `test/`, necessary maintenance and release scripts, and associated documentation.

Update README.md and README.ru.md together. Update CHANGELOG.md, architecture and data-source documentation.

Follow Node.js 22.18+ and erasable TypeScript requirements. Do not use `enum`, `namespace` or constructor parameter properties.

Write code, comments, MCP descriptions and primary documentation in English.

Do not modify upstream T3 Code, implement the virtual Auto provider, introduce paid probing, change unrelated routing policies or add unnecessary dependencies.

Do not commit, push, publish, deploy, create external issues or open pull requests without explicit user approval.

### Blocker behavior

If a provider does not expose sufficient information for safe automatic execution, retain its discovery record, identify the missing fields and continue implementing independent functionality.

If an external benchmark source cannot be accessed or parsed, preserve existing valid data and report the exact source limitation.

Never fabricate measurements, prices, model capabilities, availability or successful verification.

If a fundamental integration limitation prevents completion, stop the affected work and report the precise blocker, supporting evidence and the smallest required upstream change.
