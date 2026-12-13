import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { removeTmpDir } from "./helpers/tmp.ts";
import { approve, planEscalation } from "../src/approval.ts";
import {
  classifyToolAction,
  evaluateActionGuard,
  readActiveApprovedActions,
  type ActiveApprovedStepRow,
} from "../src/action-guard.ts";
import { ROOT, buildConfig } from "../src/config.ts";
import { recommend } from "../src/router.ts";
import { Store, poolStatuses } from "../src/store.ts";

const HOOK_PATH = resolve(import.meta.dirname, "..", "hooks", "pre-tool-action-guard.mjs");
const FIXTURES = join(ROOT, "test", "fixtures", "config");
const now = new Date("2026-12-11T10:00:00Z");

function loadFixtureConfig() {
  return buildConfig(
    parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8")),
    parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8")),
    undefined,
    new Date(),
  );
}

function runActionGuardHook(payload: unknown, env: Record<string, string | undefined>): string {
  return execFileSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

const sampleStep: ActiveApprovedStepRow = {
  attempt_id: "d1#1",
  decision_id: "d1",
  created_at: "2026-12-11T09:55:00Z",
  approved_at: "2026-12-11T09:55:00Z",
  providerInstanceId: "claudeAgent",
  model: "claude-sonnet-5-5",
  effort: "low",
  allowed_actions: [],
};

describe("action guard: classifyToolAction", () => {
  it("matches server and dev-process Bash commands as start_process", () => {
    const serverCommands = [
      "npm run dev",
      "npm start",
      "npm run start:prod",
      "npm --prefix web run dev",
      "pnpm dev",
      "pnpm run preview",
      "yarn start",
      "bun dev",
      "node server",
      "node server.js",
      "node --watch src/server.ts",
      "node ./server/index.mjs",
      "tsx app.ts",
      "nodemon index.js",
      "vite",
      "vite --port 5173",
      "npx vite preview",
      "next dev",
      "npx next start -p 3001",
      "nuxt dev",
      "astro dev",
      "webpack serve",
      "python3 -m http.server 8000",
      "uvicorn main:app --reload",
      "flask run --port 5000",
      "python3 manage.py runserver",
      "docker compose up -d",
      "cd frontend && PORT=3000 npm run dev",
      "nohup node server.js > /tmp/dev.log 2>&1 &",
      "bash -c 'vite --host'",
    ];

    for (const command of serverCommands) {
      const hits = classifyToolAction("Bash", { command });
      assert.ok(
        hits.some((h) => h.action === "start_process"),
        `expected start_process for: ${command} (got ${JSON.stringify(hits)})`,
      );
    }
  });

  it("does not flag ordinary build, test, inspect, or quoted-text Bash commands", () => {
    const safeCommands = [
      "npm test",
      "npm run check",
      "npm run build",
      "npm run lint",
      "npm run typecheck",
      "vite build",
      "vite --version",
      "next build",
      "next lint",
      "node --test test/router.test.ts",
      "node scripts/validate-config.ts",
      "node -e 'console.log(\"server\")'",
      "git status",
      "git diff --stat",
      'git commit -m "avoid unapproved npm run dev and git push"',
      'echo "npm run dev && vite"',
      'grep "next dev" package.json',
      "git push --dry-run origin main",
      "npm publish --dry-run",
    ];

    for (const command of safeCommands) {
      const hits = classifyToolAction("Bash", { command });
      assert.deepEqual(hits, [], `expected no guarded action for: ${command} (got ${JSON.stringify(hits)})`);
    }
  });

  it("matches browser MCP and T3 preview tools as browser_check", () => {
    const browserTools: Array<[string, Record<string, unknown>]> = [
      ["mcp__Claude_Browser__navigate", { url: "http://localhost:3000" }],
      ["mcp__claude-in-chrome__tabs_context_mcp", {}],
      ["preview_open", { url: "http://localhost:5173" }],
      ["preview_status", {}],
      ["mcp__t3-code__preview_open", { url: "http://localhost:5173" }],
      ["mcp__t3-code__preview_snapshot", {}],
      ["mcp__t3-code__tool_call", { name: "preview_open", arguments: { url: "http://localhost:5173" } }],
      ["mcp__playwright__browser_navigate", { url: "http://localhost:3000" }],
    ];

    for (const [toolName, toolInput] of browserTools) {
      const hits = classifyToolAction(toolName, toolInput);
      assert.equal(hits.length, 1, `expected 1 hit for ${toolName}`);
      assert.equal(hits[0].action, "browser_check", `expected browser_check for ${toolName}`);
    }

    // Non-browser tools and non-browser deferred tool_call invocations are ignored.
    assert.deepEqual(classifyToolAction("Read", { file_path: "README.md" }), []);
    assert.deepEqual(classifyToolAction("mcp__t3-code__tool_call", { name: "t3_thread_read", arguments: {} }), []);
    assert.deepEqual(classifyToolAction("mcp__dispatch__recommend_executor", {}), []);
  });

  it("matches push, publish, deploy, and multi-action compound commands", () => {
    assert.deepEqual(
      classifyToolAction("Bash", { command: "git -C /repo push origin main" }).map((h) => h.action),
      ["push"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "npm publish --access public" }).map((h) => h.action),
      ["publish"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "cargo publish" }).map((h) => h.action),
      ["publish"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "gh release create v1.0.0" }).map((h) => h.action),
      ["publish"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "vercel --prod" }).map((h) => h.action),
      ["deploy"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "fly deploy" }).map((h) => h.action),
      ["deploy"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "npm run deploy:prod" }).map((h) => h.action),
      ["deploy"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "git push origin main && vercel deploy" }).map((h) => h.action),
      ["push", "deploy"],
    );
  });
});

describe("action guard: parsing fixes", () => {
  it("ignores heredoc bodies but still checks commands around them", () => {
    const bodyOnly = [
      "cat <<'EOF'\nnpm run dev\ngit push origin main\nEOF",
      "cat > notes.md <<EOF\nvite\nserve\nEOF",
      "cat <<-EOF\n\tnode server.js\n\tEOF",
      "python3 - <<'PY'\nprint('docker compose up')\nPY\nnpm test",
      "cat <<EOF\nit's a \"quote\nnode server\nEOF",
      "cat <<A <<B\nvite\nA\nnpm run dev\nB",
    ];
    for (const command of bodyOnly) {
      assert.deepEqual(classifyToolAction("Bash", { command }), [], `expected nothing for: ${JSON.stringify(command)}`);
    }

    // Commands before, after, and on the heredoc line are still classified.
    assert.deepEqual(
      classifyToolAction("Bash", { command: "npm run dev\ncat <<EOF\nhello\nEOF" }).map((h) => h.action),
      ["start_process"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "cat <<EOF\nhello\nEOF\ngit push origin main" }).map((h) => h.action),
      ["push"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "cat <<EOF && npm run dev\nhello\nEOF" }).map((h) => h.action),
      ["start_process"],
    );

    // No terminator, here-strings and arithmetic shifts are not heredocs: the following lines stay visible.
    for (const command of ["cat <<EOF\nnpm run dev", "cat <<< word\nnpm run dev", "echo $((1<<2))\nnpm run dev\n2"]) {
      assert.deepEqual(
        classifyToolAction("Bash", { command }).map((h) => h.action),
        ["start_process"],
        `expected start_process for: ${JSON.stringify(command)}`,
      );
    }
  });

  it("does not treat dev:* scripts as server starts, but keeps start and deploy scripts as before", () => {
    for (const command of ["npm run dev:web", "yarn dev:web", "npm run dev:docker", "pnpm DEV:Api", "npm run dev:x"]) {
      assert.deepEqual(classifyToolAction("Bash", { command }), [], `expected nothing for: ${command}`);
    }
    // `dev:` with nothing after the colon is not covered by the exclusion.
    assert.deepEqual(
      classifyToolAction("Bash", { command: "npm run dev" }).map((h) => h.action),
      ["start_process"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "npm run start" }).map((h) => h.action),
      ["start_process"],
    );
    assert.deepEqual(
      classifyToolAction("Bash", { command: "npm run deploy:prod" }).map((h) => h.action),
      ["deploy"],
    );
  });

  it("does not treat build, lint, test, check, and docs script variants as server starts", () => {
    const notServers = [
      "npm run storybook:build",
      "npm run preview-docs",
      "npm run dev:lint",
      "npm run start:test",
      "pnpm dev:check",
      "yarn storybook:build",
      "npm run serve_docs",
      "npm run start:build:prod",
    ];
    for (const command of notServers) {
      assert.deepEqual(classifyToolAction("Bash", { command }), [], `expected nothing for: ${command}`);
    }
    for (const command of [
      "npm run dev",
      "npm run start:prod",
      "npm run storybook",
      "npm run preview",
      "npm run server",
      "npm run serve",
      "pnpm start",
    ]) {
      assert.deepEqual(
        classifyToolAction("Bash", { command }).map((h) => h.action),
        ["start_process"],
        `expected start_process for: ${command}`,
      );
    }
  });

  it("treats kubectl rollout status and history as reads, not deploys", () => {
    assert.deepEqual(classifyToolAction("Bash", { command: "kubectl rollout status deployment/web" }), []);
    assert.deepEqual(classifyToolAction("Bash", { command: "kubectl -n prod rollout history deployment/web" }), []);
    for (const command of [
      "kubectl rollout restart deployment/web",
      "kubectl rollout undo deployment/web",
      "kubectl apply -f x.yaml",
    ]) {
      assert.deepEqual(
        classifyToolAction("Bash", { command }).map((h) => h.action),
        ["deploy"],
        `expected deploy for: ${command}`,
      );
    }
  });

  it("marks ambiguous script names as soft and clear server names as hard", () => {
    for (const command of ["node app.ts --once", "tsx preview.ts", "node serve.js"]) {
      const hits = classifyToolAction("Bash", { command });
      assert.equal(hits.length, 1, command);
      assert.equal(hits[0].action, "start_process");
      assert.equal(hits[0].soft, true, `expected soft for: ${command}`);
    }
    for (const command of ["node server.js", "tsx http-server.ts", "node ./server/index.mjs"]) {
      const hits = classifyToolAction("Bash", { command });
      assert.equal(hits[0]?.action, "start_process", command);
      assert.notEqual(hits[0].soft, true, `expected hard for: ${command}`);
    }
  });
});

describe("action guard: evaluateActionGuard", () => {
  it("allows unguarded tools, denies when no approval or missing action class, and allows when approved", () => {
    const safe = evaluateActionGuard("Bash", { command: "npm test" }, [], { now });
    assert.equal(safe.allowed, true);
    assert.deepEqual(safe.detected, []);

    const noApproval = evaluateActionGuard("Bash", { command: "npm run dev" }, [], { now });
    assert.equal(noApproval.allowed, false);
    assert.deepEqual(noApproval.missing_actions, ["start_process"]);
    assert.match(noApproval.reason, /no recent active approved step/);

    const defaultEmpty = evaluateActionGuard("Bash", { command: "npm run dev" }, [sampleStep], { now });
    assert.equal(defaultEmpty.allowed, false);
    assert.deepEqual(defaultEmpty.missing_actions, ["start_process"]);
    assert.equal(defaultEmpty.matched_attempt_id, "d1#1");

    const allowedProcess = evaluateActionGuard(
      "Bash",
      { command: "npm run dev" },
      [{ ...sampleStep, allowed_actions: ["start_process"] }],
      { now },
    );
    assert.equal(allowedProcess.allowed, true);
    assert.equal(allowedProcess.matched_attempt_id, "d1#1");

    const blockedBrowser = evaluateActionGuard(
      "mcp__t3-code__preview_open",
      { url: "http://localhost:5173" },
      [{ ...sampleStep, allowed_actions: ["start_process"] }],
      { now },
    );
    assert.equal(blockedBrowser.allowed, false);
    assert.deepEqual(blockedBrowser.missing_actions, ["browser_check"]);

    const allowedBoth = evaluateActionGuard(
      "mcp__t3-code__preview_open",
      { url: "http://localhost:5173" },
      [{ ...sampleStep, allowed_actions: ["start_process", "browser_check"] }],
      { now },
    );
    assert.equal(allowedBoth.allowed, true);
  });

  it("allows push regardless of the active step or its allowed actions", () => {
    const noStep = evaluateActionGuard("Bash", { command: "git push origin main" }, [], { now });
    assert.equal(noStep.allowed, true);
    assert.deepEqual(
      noStep.detected.map((d) => d.action),
      ["push"],
    );

    // An expired step counts as no active step.
    const expired = evaluateActionGuard(
      "Bash",
      { command: "git push origin main" },
      [{ ...sampleStep, created_at: "2026-12-11T08:00:00Z", approved_at: "2026-12-11T08:00:00Z" }],
      { now },
    );
    assert.equal(expired.allowed, true);

    const openStep = evaluateActionGuard("Bash", { command: "git push origin main" }, [sampleStep], { now });
    assert.equal(openStep.allowed, true);
    assert.deepEqual(
      openStep.detected.map((d) => d.action),
      ["push"],
    );
    assert.equal(
      evaluateActionGuard("Bash", { command: "git push origin main" }, [{ ...sampleStep, allowed_actions: ["push"] }], {
        now,
      }).allowed,
      true,
    );
  });

  it("still requires approval for publish, deploy and process starts alongside push", () => {
    for (const [command, action] of [
      ["npm publish", "publish"],
      ["vercel deploy", "deploy"],
      ["npm run dev", "start_process"],
    ] as const) {
      const input = { command: `git push origin main && ${command}` };
      for (const steps of [[], [sampleStep]]) {
        const result = evaluateActionGuard("Bash", input, steps, { now });
        assert.equal(result.allowed, false);
        assert.deepEqual(result.missing_actions, [action]);
      }
      const approved = evaluateActionGuard("Bash", input, [{ ...sampleStep, allowed_actions: [action] }], { now });
      assert.equal(approved.allowed, true);
    }
  });

  it("warns instead of blocking for ambiguous script names, unless covered by the approved step", () => {
    for (const steps of [[], [sampleStep]]) {
      const d = evaluateActionGuard("Bash", { command: "node app.ts --once" }, steps, { now });
      assert.equal(d.allowed, true);
      assert.match(d.warning ?? "", /ambiguous/);
    }
    const covered = evaluateActionGuard(
      "Bash",
      { command: "tsx preview.ts" },
      [{ ...sampleStep, allowed_actions: ["start_process"] }],
      { now },
    );
    assert.equal(covered.allowed, true);
    assert.equal(covered.warning, undefined);

    // A hard hit in the same command still blocks.
    const mixed = evaluateActionGuard("Bash", { command: "node app.ts && npm run dev" }, [sampleStep], { now });
    assert.equal(mixed.allowed, false);
    assert.deepEqual(mixed.missing_actions, ["start_process"]);
    // Hard server names still block without approval.
    assert.equal(evaluateActionGuard("Bash", { command: "node server.js" }, [], { now }).allowed, false);
  });

  it("rejects expired steps, partial multi-action approval, and prevents stale unclosed steps from leaking permissions", () => {
    const expired = evaluateActionGuard(
      "Bash",
      { command: "vite" },
      [
        {
          ...sampleStep,
          created_at: "2026-12-11T08:00:00Z",
          approved_at: "2026-12-11T08:00:00Z",
          allowed_actions: ["start_process"],
        },
      ],
      { now, maxAgeMinutes: 30 },
    );
    assert.equal(expired.allowed, false);
    assert.match(expired.reason, /no recent active approved step/);

    // The lifetime counts from the last update (re-approval), not from the attempt creation.
    const reapproved = evaluateActionGuard(
      "Bash",
      { command: "vite" },
      [
        {
          ...sampleStep,
          created_at: "2026-12-11T08:00:00Z",
          approved_at: "2026-12-11T09:45:00Z",
          allowed_actions: ["start_process"],
        },
      ],
      { now, maxAgeMinutes: 30 },
    );
    assert.equal(reapproved.allowed, true);

    const partial = evaluateActionGuard(
      "Bash",
      { command: "npm publish && vercel deploy" },
      [{ ...sampleStep, allowed_actions: ["publish"] }],
      { now },
    );
    assert.equal(partial.allowed, false);
    assert.deepEqual(partial.missing_actions, ["deploy"]);

    // Older unclosed step had start_process, newer active step has [] -> denied.
    const olderWithAction: ActiveApprovedStepRow = {
      ...sampleStep,
      attempt_id: "d-old#1",
      decision_id: "d-old",
      created_at: "2026-12-11T09:50:00Z",
      allowed_actions: ["start_process"],
    };
    const newerWithoutAction: ActiveApprovedStepRow = {
      ...sampleStep,
      attempt_id: "d-new#1",
      decision_id: "d-new",
      created_at: "2026-12-11T09:58:00Z",
      allowed_actions: [],
    };
    const noLeak = evaluateActionGuard("Bash", { command: "npm run dev" }, [olderWithAction, newerWithoutAction], {
      now,
    });
    assert.equal(noLeak.allowed, false);
    assert.equal(noLeak.matched_attempt_id, "d-new#1");
  });
});

describe("action guard: store persistence, escalation, and v4 compatibility", () => {
  it("persists allow_actions via approve, defaults to empty, and updates/preserves on escalation", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-action-store-"));
    let store: Store | undefined;
    try {
      const cfg = loadFixtureConfig();
      store = new Store(dir);
      const rec = recommend(
        cfg,
        { task_summary: "Implement widget", task_type: "feature", size: "small", risk: "normal" },
        { now, pools: poolStatuses(cfg, { pools: {} }, now), stats: {}, decisionId: "d-act" },
      );
      store.recordDecision(rec, cfg, now);
      const decision = store.getDecision("d-act")!;

      // Default: empty allowed_actions
      const a1 = approve(cfg, store, decision, { decision_id: "d-act", rank: 1 }, now);
      assert.ok(!("error" in a1));
      assert.deepEqual(a1.allowed_actions, []);
      assert.deepEqual(store.getApproval("d-act")?.allowed_actions, []);

      // Re-approve with explicit actions (deduplicated)
      const a2 = approve(
        cfg,
        store,
        decision,
        { decision_id: "d-act", rank: 1, allow_actions: ["start_process", "browser_check", "start_process"] },
        now,
      );
      assert.ok(!("error" in a2));
      assert.deepEqual(a2.allowed_actions, ["start_process", "browser_check"]);
      assert.deepEqual(store.getApproval("d-act")?.allowed_actions, ["start_process", "browser_check"]);

      // Escalation preserves allowed_actions when allow_actions is omitted
      store.finishAttempt("d-act", 1, { outcome: "escalated", api_usd: 0.1 }, now);
      const esc1 = planEscalation(cfg, store, decision, { decision_id: "d-act", rank: 2 }, now);
      assert.ok(!("error" in esc1));
      assert.deepEqual(esc1.allowed_actions, ["start_process", "browser_check"]);

      // Escalation with explicit allow_actions replaces them
      const esc2 = planEscalation(
        cfg,
        store,
        decision,
        { decision_id: "d-act", rank: 2, allow_actions: ["start_process"] },
        now,
      );
      assert.ok(!("error" in esc2));
      assert.deepEqual(esc2.allowed_actions, ["start_process"]);
      assert.deepEqual(store.getApproval("d-act")?.allowed_actions, ["start_process"]);
    } finally {
      store?.close();
      removeTmpDir(dir);
    }
  });

  it("reads an unmigrated v4 database safely and upgrades it to v5 on Store open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-action-v4-"));
    let store: Store | undefined;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(join(dir, "dispatch.db"));
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO meta VALUES ('schema_version', '4');
        CREATE TABLE pools (key TEXT PRIMARY KEY, state TEXT NOT NULL);
        CREATE TABLE decisions (
          decision_id TEXT PRIMARY KEY, created_at TEXT NOT NULL,
          task_type TEXT, size TEXT, risk TEXT, profile TEXT, threshold REAL,
          task TEXT NOT NULL, candidates TEXT NOT NULL,
          excluded TEXT NOT NULL DEFAULT '[]', warnings TEXT NOT NULL DEFAULT '[]',
          benchmarks_as_of TEXT, shadow TEXT, data_version TEXT
        );
        INSERT INTO decisions (decision_id, created_at, task, candidates) VALUES ('d-v4', '2026-12-11T09:55:00Z', '{}', '[]');
        CREATE TABLE approvals (
          decision_id TEXT PRIMARY KEY REFERENCES decisions(decision_id),
          approved_at TEXT NOT NULL,
          choice TEXT NOT NULL CHECK (choice IN ('first', 'alternative', 'custom', 'declined')),
          rank INTEGER, model_key TEXT, providerInstanceId TEXT, model TEXT, effort TEXT,
          target TEXT, same_as_current INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO approvals (decision_id, approved_at, choice, rank, model_key, providerInstanceId, model, effort)
        VALUES ('d-v4', '2026-12-11T09:55:00Z', 'first', 1, 'claude-sonnet-5-5', 'claudeAgent', 'claude-sonnet-5-5', 'low');
        CREATE TABLE attempts (
          attempt_id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, attempt_no INTEGER NOT NULL,
          role TEXT NOT NULL DEFAULT 'executor', created_at TEXT NOT NULL,
          model_key TEXT NOT NULL, family TEXT NOT NULL, pool TEXT NOT NULL,
          providerInstanceId TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
          task_type TEXT NOT NULL, risk TEXT NOT NULL, target TEXT,
          outcome TEXT CHECK (outcome IN ('success', 'corrected', 'failure', 'escalated', 'blocked')),
          finished_at TEXT, api_usd REAL, actual_tokens INTEGER, quota_delta REAL, note TEXT,
          quota_before REAL, quota_before_at TEXT, quota_after REAL, quota_after_at TEXT,
          UNIQUE (decision_id, attempt_no)
        );
        INSERT INTO attempts (attempt_id, decision_id, attempt_no, created_at, model_key, family, pool, providerInstanceId, model, effort, task_type, risk)
        VALUES ('d-v4#1', 'd-v4', 1, '2026-12-11T09:55:00Z', 'claude-sonnet-5-5', 'claude-sonnet-5-5', 'claude-pro', 'claudeAgent', 'claude-sonnet-5-5', 'low', 'bugfix', 'normal');
      `);
      db.close();

      // Read-only guard works even before migration runs.
      const rows = await readActiveApprovedActions(dir);
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].allowed_actions, []);

      // Opening Store upgrades v4 -> v5 and preserves existing approval with empty allowed_actions.
      store = new Store(dir);
      assert.equal(
        (store.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value,
        "5",
      );
      assert.deepEqual(store.getApproval("d-v4")?.allowed_actions, []);
    } finally {
      store?.close();
      removeTmpDir(dir);
    }
  });
});

describe("action guard: pre-tool-action-guard.mjs hook integration", () => {
  it("enforces approved actions from dispatch.db, supports warn/off modes, and expires after finishAttempt", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-action-hook-"));
    let store: Store | undefined;
    try {
      const cfg = loadFixtureConfig();
      store = new Store(dir);
      const liveNow = new Date();
      const rec = recommend(
        cfg,
        { task_summary: "Check UI in browser", task_type: "ui", size: "small", risk: "normal" },
        { now: liveNow, pools: poolStatuses(cfg, { pools: {} }, liveNow), stats: {}, decisionId: "d-hook" },
      );
      store.recordDecision(rec, cfg, liveNow);

      const devPayload = { tool_name: "Bash", tool_input: { command: "npm run dev" } };
      const testPayload = { tool_name: "Bash", tool_input: { command: "npm test" } };
      const browserPayload = { tool_name: "mcp__t3-code__preview_open", tool_input: { url: "http://localhost:5173" } };
      const deferredBrowserPayload = {
        tool_name: "mcp__t3-code__tool_call",
        tool_input: { name: "preview_open", arguments: { url: "http://localhost:5173" } },
      };
      const chromePayload = {
        tool_name: "mcp__claude-in-chrome__navigate",
        tool_input: { url: "http://localhost:5173" },
      };

      // No open step: push is not guarded; an ambiguous script only warns (also in enforce mode)
      const pushPayload = { tool_name: "Bash", tool_input: { command: "git push origin main" } };
      assert.equal(
        runActionGuardHook(pushPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }),
        "",
      );
      const ambiguousOut = JSON.parse(
        runActionGuardHook(
          { tool_name: "Bash", tool_input: { command: "node app.ts --once" } },
          { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" },
        ),
      );
      assert.equal(ambiguousOut.hookSpecificOutput.permissionDecision, undefined);
      assert.match(ambiguousOut.hookSpecificOutput.additionalContext, /dispatch action guard warning/);

      // Ordinary test command -> always allowed (empty stdout) even with no approval
      const testOut = runActionGuardHook(testPayload, {
        DISPATCH_STATE_DIR: dir,
        DISPATCH_ACTION_GUARD_MODE: "enforce",
      });
      assert.equal(testOut, "");

      // Before approval -> enforce denies both server start and browser check
      const beforeDev = JSON.parse(
        runActionGuardHook(devPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }),
      );
      assert.equal(beforeDev.hookSpecificOutput.permissionDecision, "deny");
      assert.match(beforeDev.hookSpecificOutput.permissionDecisionReason, /start_process/);

      const beforeBrowser = JSON.parse(
        runActionGuardHook(browserPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }),
      );
      assert.equal(beforeBrowser.hookSpecificOutput.permissionDecision, "deny");
      assert.match(beforeBrowser.hookSpecificOutput.permissionDecisionReason, /browser_check/);

      // Warn mode -> allows with additionalContext warning and no permissionDecision
      const warned = JSON.parse(
        runActionGuardHook(chromePayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "warn" }),
      );
      assert.equal(warned.hookSpecificOutput.permissionDecision, undefined);
      assert.match(warned.hookSpecificOutput.additionalContext, /dispatch action guard warning/);

      // Off mode -> empty output even for guarded commands
      const off = runActionGuardHook(devPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "off" });
      assert.equal(off, "");

      // Approve rank 1 with default allow_actions (empty) -> still denied
      const apDefault = approve(cfg, store, store.getDecision("d-hook")!, { decision_id: "d-hook", rank: 1 }, liveNow);
      assert.ok(!("error" in apDefault));
      const deniedDefault = JSON.parse(
        runActionGuardHook(devPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }),
      );
      assert.equal(deniedDefault.hookSpecificOutput.permissionDecision, "deny");
      assert.match(
        deniedDefault.hookSpecificOutput.permissionDecisionReason,
        /not covered by the current approved step/,
      );

      const project = join(dir, "web");
      const allowEnv = {
        DISPATCH_STATE_DIR: dir,
        DISPATCH_ACTION_GUARD_MODE: "enforce",
        DISPATCH_ACTION_GUARD_ALLOW: JSON.stringify([{ cwd: project, commands: ["npm run dev"] }]),
      };
      const runIn = (cwd: string, command: string) =>
        runActionGuardHook({ cwd, tool_name: "Bash", tool_input: { command } }, allowEnv);
      assert.equal(runIn(project, "npm run dev"), "");
      assert.equal(runIn(join(project, "client"), " npm   run\tdev "), "");
      for (const [cwd, command] of [
        [project + "-other", "npm run dev"],
        [project, "npm run dev -- --port 3000"],
        [project, "npm run dev && npm publish"],
      ]) {
        assert.equal(JSON.parse(runIn(cwd, command)).hookSpecificOutput.permissionDecision, "deny");
      }

      // Push is allowed even with an open step whose allow_actions is empty.
      assert.equal(
        runActionGuardHook(pushPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }),
        "",
      );

      // Re-approve with allow_actions: ["start_process"] -> dev allowed, browser still denied
      const apStart = approve(
        cfg,
        store,
        store.getDecision("d-hook")!,
        { decision_id: "d-hook", rank: 1, allow_actions: ["start_process"] },
        liveNow,
      );
      assert.ok(!("error" in apStart));
      assert.equal(
        runActionGuardHook(devPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }).trim(),
        "",
      );
      const stillDeniedBrowser = JSON.parse(
        runActionGuardHook(browserPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }),
      );
      assert.equal(stillDeniedBrowser.hookSpecificOutput.permissionDecision, "deny");
      const stillDeniedDeferred = JSON.parse(
        runActionGuardHook(deferredBrowserPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }),
      );
      assert.equal(stillDeniedDeferred.hookSpecificOutput.permissionDecision, "deny");

      // Re-approve with both start_process and browser_check -> both allowed
      const apBoth = approve(
        cfg,
        store,
        store.getDecision("d-hook")!,
        { decision_id: "d-hook", rank: 1, allow_actions: ["start_process", "browser_check"] },
        liveNow,
      );
      assert.ok(!("error" in apBoth));
      assert.equal(
        runActionGuardHook(devPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }).trim(),
        "",
      );
      assert.equal(
        runActionGuardHook(browserPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }).trim(),
        "",
      );
      assert.equal(
        runActionGuardHook(chromePayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }).trim(),
        "",
      );
      assert.equal(
        runActionGuardHook(deferredBrowserPayload, {
          DISPATCH_STATE_DIR: dir,
          DISPATCH_ACTION_GUARD_MODE: "enforce",
        }).trim(),
        "",
      );

      // Finish the attempt -> permissions expire immediately with the step
      store.finishAttempt("d-hook", 1, { outcome: "success", api_usd: 0.1 }, liveNow);
      const afterFinish = JSON.parse(
        runActionGuardHook(devPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }),
      );
      assert.equal(afterFinish.hookSpecificOutput.permissionDecision, "deny");
      // Push is also allowed after the step closes.
      assert.equal(
        runActionGuardHook(pushPayload, { DISPATCH_STATE_DIR: dir, DISPATCH_ACTION_GUARD_MODE: "enforce" }),
        "",
      );
    } finally {
      store?.close();
      removeTmpDir(dir);
    }
  });
});
