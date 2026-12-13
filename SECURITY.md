# Security Policy

## Supported Versions

Dispatch for T3 Code (`dispatch-t3`) is currently in `0.2.x` development. Security fixes are applied to the `main` branch and shipped in patch releases.

## Reporting a Vulnerability

Please report security vulnerabilities privately through GitHub Security Advisories on this repository rather than opening a public issue.

- Include a clear description of the issue, affected files, and reproduction steps.
- **Never** include real OAuth tokens, Keychain entries, `auth.json` contents, CSRF tokens, or personal account data in a report.

---

## Trust Boundaries & Data Handling

Dispatch runs strictly locally as an MCP server over stdio (`src/index.ts`) backed by a local SQLite database (`~/.dispatch-t3/dispatch.db`, or `$DISPATCH_STATE_DIR`).

- **No prompt or code exfiltration:** Dispatch never sends user prompts, source code, or repository files to external services.
- **Anonymised hook metrics:** `hooks/user-prompt-submit.mjs` logs only timestamps, a boolean `routable` flag, and 12-character SHA-256 hashes of `session_id` and `cwd` to `prompt-events.jsonl` (no prompt text). Disable logging completely with `DISPATCH_HOOK_LOG=0`.
- **Outbound network requests are strictly opt-out and limited to:**
  1. Optional quota sync (`src/usage.ts`) to the user's own provider usage endpoints.
  2. Optional catalog/benchmark refreshes (`src/refresh.ts`, `src/benchdata.ts`) against public keyless endpoints (LiteLLM, OpenRouter, tbench.ai, llm-stats.com, Hugging Face datasets-server). Disable automatic background catalog refreshes with `catalog_refresh.enabled: false`.

---

## Threat Model

### 1. Reading Local Provider Credentials (`src/usage.ts`)

When automatic quota sync is enabled (`quota_sync.enabled: true`), Dispatch reads existing local CLI credentials strictly in **read-only** mode:

| Source | What is read | Destination |
|---|---|---|
| `claude_code` | macOS Keychain `"Claude Code-credentials"` via `/usr/bin/security`, fallback `~/.claude/.credentials.json` (`$CLAUDE_CONFIG_DIR`) | `GET https://api.anthropic.com/api/oauth/usage` |
| `codex` | `~/.codex/auth.json` (`tokens.access_token`, `tokens.account_id`; `$CODEX_HOME`), fallback `~/.codex/sessions/**/*.jsonl` | `GET https://chatgpt.com/backend-api/wham/usage` |
| `t3_snapshot` | `~/.t3/caches/<instanceId>.json` (`$T3CODE_HOME`) — no credentials, only cached `usageLimits` | Local file only |

**Implemented controls:**
- Credentials are never refreshed, modified, written to disk, or persisted into `dispatch.db` or `catalog.json`. Only normalized utilization percentages and reset timestamps are stored.
- Tokens are sent exclusively to hardcoded provider URLs (`CLAUDE_USAGE_URL`, `CODEX_USAGE_URL`) with a request timeout (`quota_sync.timeout_ms`, default 4000 ms).
- Expired Claude OAuth tokens are rejected locally in `readClaudeToken` before any network request is made.
- HTTP failures in `getJson` throw only `HTTP <status> from <host>`; response bodies, headers, and bearer tokens are excluded from error messages and `pools.sync_error`.

**Residual risk:** Dispatch runs under the same OS user account as Claude Code and Codex CLI and therefore shares access to their local credential stores. Users who do not want Dispatch to access local credentials should disable `quota_sync` (see [Disabling Automatic Quota Sync](#4-disabling-automatic-quota-sync-quota_sync)).

### 2. Loopback-Only Antigravity Hub (`antigravity_hub`, `src/usage.ts`)

For Antigravity 2.0 (`agy --hub`), Dispatch discovers local daemon files matching `hub_<port>.json` in `~/.gemini/antigravity/daemon` (overridable via `quota_sync.antigravity_daemon_dir`), reads `httpPort` and `csrfToken`, and calls `GetUserStatus`.

**Implemented controls:**
- **Loopback-only target:** `postHubStatus` hardcodes `http://127.0.0.1:<port>`, `readHubFiles` validates that `httpPort` is an integer in `1..65535`, and `fetch` is called with `redirect: "error"` so a malicious redirect cannot route requests or leak `X-Codeium-Csrf-Token` off loopback.
- **No TLS weakening:** Dispatch talks to the hub's local loopback HTTP port instead of disabling TLS certificate verification.
- **Data minimization:** `parseHubQuotas` reads only model labels and `quotaInfo` (`remainingFraction`, `resetTime`); account fields in the hub response (email, name, avatar) are ignored and never stored.

**Residual risk:** Any local process running as the same OS user can read `~/.gemini/antigravity/daemon/hub_*.json`. Dispatch operates within the existing local-user trust boundary.

### 3. Fail-Open Hook Behavior & Enforcement Boundaries (`hooks/*.mjs`, `src/guard.ts`, `src/action-guard.ts`)

Dispatch ships three optional Claude Code hooks:
- `hooks/user-prompt-submit.mjs` (`UserPromptSubmit`)
- `hooks/pre-delegate-guard.mjs` (`PreToolUse` on `delegate_task`)
- `hooks/pre-tool-action-guard.mjs` (`PreToolUse` on `Bash` and browser/preview tools)

**Intentional fail-open design:**
- If Node.js is older than `22.18` (`hooks/lib/node-version.mjs`), if stdin JSON is malformed, or if SQLite/module loading throws an error, the hooks log a notice to `stderr` and exit `0` (allowing the tool call).
- Guards can also be downgraded or turned off via environment variables (`DISPATCH_GUARD_MODE=enforce|warn|off`, `DISPATCH_ACTION_GUARD_MODE=enforce|warn|off`).

**Why fail-open:** Preventing a broken hook configuration or transient DB lock from bricking the developer's interactive session is prioritized over hard blocking.

**Security boundary:** Client-side hooks are **workflow guardrails for cooperative agents**, not a security sandbox against prompt injection or untrusted code:
- They run only in Claude Code sessions where the hooks are installed (not in Codex or Antigravity threads).
- An agent with unrestricted shell access can bypass client-side hooks or edit files directly.
- `verifyCurrent` (`src/router.ts`) detects mismatched or unverified `current` thread claims, but trusts the `thread_state` argument passed by the caller.
- Stronger enforcement requires server-side integration in T3 Code itself (see the planned Path B architecture in [docs/T3_INTEGRATION_DESIGN.md](docs/T3_INTEGRATION_DESIGN.md)).

### 4. Disabling Automatic Quota Sync (`quota_sync`)

To run Dispatch with zero local credential access and zero outbound usage-endpoint requests, disable `quota_sync` in `config/router.yaml`:

```yaml
quota_sync:
  enabled: false
```

Alternatively:
- Set `usage_source: none` on individual pools and report remaining quota manually via `update_quota`.
- Set `usage_source: t3_snapshot` to read only T3 Code's local cache files (`~/.t3/caches/*.json`) without reading CLI tokens.
- Set `catalog_refresh.enabled: false` to prevent automatic background fetches to LiteLLM / OpenRouter.

### 5. Provider Compliance

Dispatch is an **advisory model-and-effort selection tool** for the user's own local T3 Code environment:
- **What Dispatch does:** scores configured models from public benchmarks, API price proxies, remaining subscription quota, and local outcome history, and displays an approval card before the user chooses an executor.
- **What Dispatch does not do:** it does not proxy inference requests, bypass subscription rate limits, pool or share credentials across users, spoof client telemetry, or execute tasks outside the providers' official local harnesses (Claude Code, Codex CLI, Antigravity via T3 Code).
- **Internal quota endpoints caveat:** The `claude_code` (`api.anthropic.com/api/oauth/usage`), `codex` (`chatgpt.com/backend-api/wham/usage`), and `antigravity_hub` (`127.0.0.1` local daemon RPC) sources use **internal, undocumented endpoints** that back each CLI's own usage view (`/usage`, `/status`). These endpoints have no stability guarantee and may change without notice. Users are responsible for ensuring their use of optional quota sync complies with their current Anthropic, OpenAI, and Google Terms of Service; disabling `quota_sync` removes all calls to these endpoints.
- Nothing in this repository or policy constitutes legal advice or a compliance warranty.

---

## Supply-Chain & CI Controls

- Minimal runtime dependency surface: 3 direct runtime dependencies (`@modelcontextprotocol/sdk`, `yaml`, `zod`), zero native binaries (`*.node` / `binding.gyp`), and zero production lifecycle install scripts.
- All GitHub Actions workflows (`.github/workflows/ci.yml`, `.github/workflows/update-data.yml`, `.github/workflows/release.yml`) declare top-level `permissions: {}` with per-job least privilege, explicit `timeout-minutes`, and full 40-character commit-SHA-pinned actions.
- Continuous integration runs `npm ci`, `npm audit --audit-level=high`, `npm audit signatures`, Biome lint/format checks, TypeScript typechecking, config validation, the full test suite, and checksum-verified `gitleaks` secret scanning across git history.
- Dependency and GitHub Actions updates are automated via `.github/dependabot.yml`.

### Release Verification & Distribution Boundaries

- Official portable bundles (`.tar.gz` and `.zip`) are produced by `.github/workflows/release.yml` from `git archive` using the `package.json` `files` allowlist (`scripts/update-data.ts`, tests, and untracked files are excluded), alongside `SHA256SUMS`, a CycloneDX SBOM (`dispatch-t3-<version>.cdx.json`), `release-manifest.json`, and GitHub Artifact Attestations (Sigstore).
- Verify downloaded archives before use:
  ```bash
  sha256sum --check SHA256SUMS --ignore-missing
  gh attestation verify dispatch-t3-<version>.tar.gz -R DmitriyRud/dispatch-t3
  ```
- **Release flow:** pushing an annotated `v*` tag runs `release.yml` in `publish` mode. The tag must point to a commit on `main`, and its version must match `package.json` and have a `CHANGELOG.md` entry. The `publish` job runs in the `release` environment, which requires owner approval. Assets are uploaded to a draft release, checked against `release-manifest.json` and `SHA256SUMS` (existing assets are never overwritten), and only then published.
- **Draft and dry-run:** `workflow_dispatch` with `mode=draft` builds and uploads to a draft release without publishing; `mode=dry-run` builds and tests without touching GitHub Releases.
- **Site rebuild:** after a public (non-prerelease) `publish`, the `notify-site` job calls the Cloudflare Workers Builds Deploy Hook, stored as a secret in the `site-deploy` environment, and `confirm-site` checks that the version appears on methodgrain.dev/downloads/. Prerelease tags, drafts and dry-runs do not trigger a site rebuild.
- **Unsigned script bundle:** Dispatch ships TypeScript/JavaScript source executed by the user's system `node` binary rather than a compiled executable; release archives are not Apple Developer ID signed/notarized or Authenticode signed (`signing: unsigned`, `notarization: not-applicable`). Checksums and GitHub attestations verify artifact integrity and build provenance, not OS code-signing trust.

### Repository Governance Settings (Maintainer Checklist)

The following GitHub repository settings are managed manually by the repository owner in GitHub Settings (never automated via API from CI):

- **Code security:** Enable GitHub Secret Scanning, Push Protection, and Dependabot security alerts.
- **Rulesets:**
  - Tag ruleset matching `v*`: restrict creation to repository admin/owner; block tag deletion and force-updates.
  - Branch ruleset on `main`: require pull requests and passing CI checks before merge; block force-pushes and branch deletion.
- **Actions security:** Keep default `GITHUB_TOKEN` permissions read-only; optionally enable "Require actions to be pinned to a full-length commit SHA".
- **Environments:** `release` (used only by the `publish` job, requires owner approval, deployments allowed from `v*` tags and `v*` branches) and `site-deploy` (holds the Deploy Hook secret, used only by `notify-site`/`confirm-site`, deployments allowed from the `main` branch and `v*` tags).
- **Immutable releases:** enabled for the repository. Releases published before it was enabled are not immutable.
