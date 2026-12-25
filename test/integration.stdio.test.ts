// End-to-end: starts the real server over stdio and drives it with the MCP SDK client.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse, stringify } from "yaml";
import { emptyCatalog, setCatalogField, writeCatalog } from "../src/catalog.ts";
import { ROOT } from "../src/config.ts";
import { createT3Db, usage } from "./helpers/t3-db.ts";

let client: Client;
let stateDir: string;

/** Calls a tool and returns its parsed JSON payload; fails the test on transport errors. */
async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  const body = JSON.parse(res.content[0].text);
  return res.isError ? { isError: true, ...body } : body;
}

const bugfix = { task_summary: "Fix pagination off-by-one", task_type: "bugfix", size: "small", risk: "normal" };
const feature = { task_summary: "Add CSV export", task_type: "feature", size: "medium", risk: "normal" };

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-it-"));
  stateDir = join(dir, "state");
  // Same config as shipped, but without reading real Claude Code / Codex logins.
  const raw = parse(readFileSync(join(import.meta.dirname, "fixtures", "config", "router.yaml"), "utf8"));
  raw.quota_sync = { ...(raw.quota_sync ?? {}), enabled: false };
  // …and without the background catalog refresh (network, real ~/.t3 and ~/.codex).
  raw.catalog_refresh = { ...(raw.catalog_refresh ?? {}), enabled: false };
  writeFileSync(join(dir, "router.yaml"), stringify(raw));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !k.startsWith("DISPATCH_") && !k.startsWith("ROUTER_")) env[k] = v;
  client = new Client({ name: "dispatch-integration-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(ROOT, "src", "index.ts")],
      env: {
        ...env,
        T3CODE_HOME: join(dir, "t3"),
        CODEX_HOME: join(dir, "codex"),
        DISPATCH_STATE_DIR: stateDir,
        DISPATCH_CONFIG: join(dir, "router.yaml"),
        DISPATCH_BENCHMARKS: join(import.meta.dirname, "fixtures", "config", "benchmarks.yaml"),
      },
      stderr: "ignore",
    }),
  );
});

after(async () => {
  await client?.close();
});

describe("stdio integration", () => {
  it("lists the tools including approve_executor", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of [
      "recommend_executor",
      "approve_executor",
      "log_outcome",
      "router_status",
      "get_stats",
      "refresh_catalog",
    ])
      assert.ok(names.includes(n), n);
  });

  it("P1: empty available list → no candidates, no «ок»", async () => {
    const rec = await call("recommend_executor", { ...bugfix, available: [] });
    assert.equal(rec.candidates.length, 0);
    assert.doesNotMatch(rec.card_markdown, /«ок»|“ok”/);
    assert.match(rec.card_markdown, /orchestrator_capabilities/);
    const approve = await call("approve_executor", { decision_id: rec.decision_id, rank: 1 });
    assert.equal(approve.isError, true);

    const unverified = await call("recommend_executor", bugfix);
    assert.ok(unverified.candidates.length > 0);
    assert.ok(unverified.candidates.every((c: any) => c.availability === "unverified"));
    assert.ok(unverified.warnings.some((w: string) => w.includes("available")));
  });

  it("P2: choosing an alternative by its number counts as an override", async () => {
    const rec = await call("recommend_executor", feature);
    const second = rec.candidates.find((c: any) => c.rank === 2);
    assert.ok(second, "card has a second option");
    assert.match(rec.card_markdown, new RegExp(`^\\| \\*\\*2\\*\\* \\| ${second.label}`, "m"));

    const approved = await call("approve_executor", { decision_id: rec.decision_id, rank: 2 });
    assert.equal(approved.choice, "alternative");
    assert.deepEqual(approved.target, second.target);

    const logged = await call("log_outcome", { decision_id: rec.decision_id, outcome: "success" });
    assert.equal(logged.model_key, second.model_key);
    assert.equal(logged.effort, second.effort);

    const stats = await call("get_stats");
    assert.equal(stats.approvals.alternative, 1);
    assert.ok(stats.user_overrides >= 1);
  });

  it("P3: a repeated log_outcome is stored and charged once; escalation adds an attempt", async () => {
    const before = await call("get_stats");
    const rec = await call("recommend_executor", bugfix);
    await call("approve_executor", { decision_id: rec.decision_id, rank: 1 });
    const a = await call("log_outcome", { decision_id: rec.decision_id, outcome: "escalated" });
    const b = await call("log_outcome", { decision_id: rec.decision_id, outcome: "escalated" });
    assert.equal(a.duplicate, false);
    assert.equal(b.duplicate, true);
    assert.equal(b.spent_usd_added, 0);
    assert.equal(a.attempt_id, b.attempt_id);
    const mid = await call("get_stats");
    assert.equal(mid.attempts - before.attempts, 1);
    assert.ok(Math.abs(mid.api_usd_total - before.api_usd_total - a.spent_usd_added) < 0.011);

    const esc = await call("approve_executor", { decision_id: rec.decision_id, rank: 2 });
    assert.equal(esc.attempt, 2);
    const c = await call("log_outcome", { decision_id: rec.decision_id, outcome: "success" });
    assert.equal(c.attempt, 2);
    const end = await call("get_stats");
    assert.equal(end.attempts - before.attempts, 2);
    assert.equal(end.escalated_decisions - before.escalated_decisions, 1);
    assert.equal(end.approvals.first - before.approvals.first, 1, "escalation keeps the original choice");
  });

  it("U2: the tool response rounds, the journal keeps full precision", async () => {
    const rec = await call("recommend_executor", feature);
    for (const c of rec.candidates) {
      assert.equal(c.fit, Math.round(c.fit * 100) / 100);
      assert.equal(c.est_api_usd, Math.round(c.est_api_usd * 100) / 100);
    }
  });

  it("current not verified or mismatched: orchestrator tokens are not recorded", async () => {
    const current = { providerInstanceId: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
    for (const thread_state of [undefined, { ...current, model: "claude-sonnet-5-5" }]) {
      const rec = await call("recommend_executor", { ...feature, current, ...(thread_state ? { thread_state } : {}) });
      const approved = await call("approve_executor", { decision_id: rec.decision_id, rank: 1 });
      assert.equal(approved.same_as_current, false);
      const out = await call("log_outcome", {
        decision_id: rec.decision_id,
        outcome: "success",
        orchestrator_tokens: 20_000,
      });
      assert.equal(out.orchestrator ?? undefined, undefined);
      assert.ok(out.warnings.includes("orchestrator_tokens ignored: current not verified"));
      assert.equal((await call("get_stats", { decision_id: rec.decision_id })).orchestrator ?? undefined, undefined);
    }
  });

  it("log_outcome reads executor and orchestrator tokens from T3 Code when the agent passes none", async () => {
    const db = createT3Db(join(stateDir, "..", "t3"));
    try {
      const rec = await call("recommend_executor", feature);
      const { target } = await call("approve_executor", { decision_id: rec.decision_id, rank: 1 });
      const t = new Date().toISOString();
      const orchestrator = {
        instanceId: "claudeAgent",
        model: "claude-haiku-5-5",
        options: [{ id: "effort", value: "low" }],
      };
      db.delegate("parent", "child", t, {
        instanceId: target.providerInstanceId,
        model: target.model,
        options: target.options,
      });
      db.turn("child", t, t, usage(500_000, 450_000, 5_000));
      db.turn("parent", t, t, usage(60_000, 50_000, 1_000));
      db.run("parent", t, null, orchestrator);

      const out = await call("log_outcome", { decision_id: rec.decision_id, outcome: "success" });
      assert.equal(out.token_capture, "captured");
      assert.equal(out.actual_tokens, 55_000);
      assert.equal(out.orchestrator.model_key, "claude-haiku-5-5");
      const one = await call("get_stats", { decision_id: rec.decision_id });
      assert.equal(one.attempts[0].actual_tokens, 55_000);
      assert.equal(one.orchestrator.actual_tokens, 11_000);

      const again = await call("log_outcome", { decision_id: rec.decision_id, outcome: "success" });
      assert.equal(again.duplicate, true);
      assert.equal(again.actual_tokens, 55_000);
    } finally {
      db.close();
      rmSync(db.path);
    }
  });

  it("U3/U4: task cost with orchestrator usage, shadow rankings in get_stats", async () => {
    const current = { providerInstanceId: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
    const rec = await call("recommend_executor", { ...feature, current, thread_state: current });
    const approved = await call("approve_executor", { decision_id: rec.decision_id, rank: 1 });
    assert.equal(approved.same_as_current, false);
    const a = await call("log_outcome", { decision_id: rec.decision_id, outcome: "escalated" });
    await call("approve_executor", { decision_id: rec.decision_id, rank: 2 });
    const b = await call("log_outcome", {
      decision_id: rec.decision_id,
      outcome: "success",
      orchestrator_tokens: 20_000,
    });
    assert.equal(b.orchestrator.model_key, "claude-opus-5-5");
    assert.equal(b.orchestrator.duplicate, false);
    const again = await call("log_outcome", {
      decision_id: rec.decision_id,
      outcome: "success",
      orchestrator_tokens: 20_000,
    });
    assert.equal(again.duplicate, true);
    assert.equal(again.orchestrator.duplicate, true);

    const one = await call("get_stats", { decision_id: rec.decision_id });
    assert.equal(one.attempts.length, 2);
    assert.equal(one.escalations, 1);
    assert.equal(one.accepted, true);
    assert.equal(one.orchestrator.role, "orchestrator");
    assert.ok(Math.abs(one.total_usd - one.executor_usd - one.orchestrator_usd) < 1e-9);
    assert.ok(Math.abs(one.executor_usd - a.spent_usd_added - b.spent_usd_added) < 0.011);
    assert.ok(one.shadow.variants.learning);

    const stats = await call("get_stats");
    assert.ok(stats.task_cost_by_risk_and_size["normal|medium"].tasks >= 1);
    assert.ok(stats.shadow.learning.compared >= 1);
    assert.ok(stats.by_executor_and_task);
    assert.ok(Array.isArray(stats.bayesian_p_success));
    assert.equal(typeof stats.learning_eval?.readiness?.ready, "boolean");
    assert.equal(stats.learning_eval.readiness.recommended_mode, "shadow");
  });

  it("P4: a thread on another effort is not the same as the approved executor", async () => {
    const probe = await call("recommend_executor", bugfix);
    const top = probe.candidates[0];
    const other = top.effort === "low" ? "max" : "low";
    const current = { providerInstanceId: top.target.providerInstanceId, model: top.target.model };

    const mismatch = await call("recommend_executor", { ...bugfix, current: { ...current, effort: other } });
    assert.equal(mismatch.candidates.find((c: any) => c.model_key === top.model_key).same_as_current, false);
    const approved = await call("approve_executor", { decision_id: mismatch.decision_id, model_key: top.model_key });
    assert.equal(approved.same_as_current, false);
    assert.match(approved.next_steps, /delegate_task/);

    const match = await call("recommend_executor", {
      ...bugfix,
      current: { ...current, effort: top.effort },
      thread_state: { ...current, effort: top.effort },
    });
    assert.equal(match.candidates.find((c: any) => c.model_key === top.model_key).same_as_current, true);
  });

  it("D1: router_status shows the catalog and where each model field comes from", async () => {
    const before = await call("router_status");
    assert.equal(before.catalog.models, 0);
    assert.equal(before.paths.catalog, join(stateDir, "catalog.json"));

    const c = emptyCatalog();
    setCatalogField(c, "gemini-3.8-flash", "price.input", { value: 1.5, source: "openrouter", date: "2026-11-19" });
    setCatalogField(c, "gemini-3.8-flash", "label", {
      value: "Gemini 3.8 Flash",
      source: "openrouter",
      date: "2026-11-19",
    });
    setCatalogField(c, "broken", "price.input", { value: "x" as any, source: "openrouter", date: "2026-11-19" });
    writeCatalog(join(stateDir, "catalog.json"), c);

    const status = await call("router_status");
    assert.equal(status.catalog.models, 2);
    assert.equal(status.catalog.updated_at, "2026-11-19");
    assert.ok(status.catalog.warnings.some((w: string) => /broken\.price\.input/.test(w)));
    const flash = status.models.find((m: any) => m.key === "gemini-3.8-flash");
    assert.equal(flash.price.input, 0.75);
    assert.equal(flash.origin["price.input"].source, "yaml");
    assert.equal(flash.origin["price.input"].shadowed.value, 1.5);
    assert.equal(flash.label, "Gemini 3.8 Flash");
    assert.equal(flash.origin.label.source, "catalog:openrouter");

    const rec = await call("recommend_executor", bugfix);
    assert.ok(rec.warnings.some((w: string) => /broken\.price\.input/.test(w)));
    assert.ok(rec.warnings.some((w: string) => /gemini-3\.8-flash: price\.input 1\.5 .* by 100%/.test(w)));
  });
});

it("reconciles an available-only driver and approves its exact selection", async () => {
  const path = join(stateDir, "catalog.json");
  const cat = emptyCatalog();
  for (const side of ["price.input", "price.output"] as const)
    setCatalogField(cat, "custom-model", side, { value: 2, source: "litellm", date: "2026-11-19" });
  writeCatalog(path, cat);
  const item = {
    providerInstanceId: "unit",
    driverKind: "generic",
    model: "custom-model",
    effortOptionId: "depth",
    efforts: ["medium"],
    capabilities: ["terminal"],
  };
  const rec = await call("recommend_executor", { ...bugfix, risk: "low", available: [item], needs: ["terminal"] });
  assert.equal(rec.candidates.length, 1);
  const approved = await call("approve_executor", { decision_id: rec.decision_id, rank: 1 });
  assert.deepEqual(approved.target, {
    providerInstanceId: "unit",
    model: "custom-model",
    options: [{ id: "depth", value: "medium" }],
  });
  const empty = await call("recommend_executor", { ...bugfix, available: [{ ...item, canRunChildTask: false }] });
  assert.deepEqual(empty.candidates, []);
});

it("infers local Codex availability without an offer and keeps explicit [] authoritative", async () => {
  const { mkdirSync } = await import("node:fs");
  const dir = join(stateDir, "..", "codex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "models_cache.json"),
    JSON.stringify({
      fetched_at: new Date().toISOString(),
      models: [{ slug: "gpt-6.2-sol", supported_reasoning_levels: ["medium", "high"] }],
    }),
  );
  const result = await call("recommend_executor", { ...bugfix, exclude_providers: ["claude", "antigravity"] });
  const sol = result.candidates.find((c: any) => c.target.model === "gpt-6.2-sol");
  assert.equal(sol.availability, "inferred");
  assert.equal(sol.evidence.availability_source, "codex-models-cache");
  assert.deepEqual((await call("recommend_executor", { ...bugfix, available: [] })).candidates, []);
});

it("offers bilingual non-blocking choices for missing effort and remembers the answer", async () => {
  const available = [
    { providerInstanceId: "novel", driverKind: "novel", model: "demo" },
    { providerInstanceId: "codex", model: "gpt-6.2-sol" },
  ];
  const input = { ...bugfix, available };
  const r = await call("recommend_executor", { ...input, language: "ru" });
  assert.ok(r.candidates.length);
  assert.match(r.card_markdown, /Ждать данных/);
  const [q] = r.discovery_questions;
  assert.deepEqual(q.options, ["wait", "exclude"]);
  assert.match((await call("recommend_executor", { ...input, language: "en" })).card_markdown, /Wait for automatic/);
  assert.equal((await call("answer_discovery", { id: q.id, choice: "wait" })).choice, "wait");
  assert.deepEqual((await call("recommend_executor", input)).discovery_questions, []);
});

it("user_named executor passes delegate guard on first attempt without approve_executor; unnamed still requires it", async () => {
  const guardHook = resolve(import.meta.dirname, "..", "hooks", "pre-delegate-guard.mjs");
  const runGuard = (target: unknown) =>
    execFileSync(process.execPath, [guardHook], {
      input: JSON.stringify({
        tool_name: "mcp__t3-code__delegate_task",
        tool_input: { task: "[dispatch:delegated] Run task", target },
      }),
      encoding: "utf8",
      env: { ...process.env, DISPATCH_STATE_DIR: stateDir, DISPATCH_GUARD_MODE: "enforce" },
    });

  // 1) User explicitly names model and effort -> immediately approved on recommend_executor, passes guard on 1st attempt.
  const named = await call("recommend_executor", {
    ...bugfix,
    user_named: { providerInstanceId: "antigravity", model: "gemini-4-hydrogen", effort: "high" },
  });
  assert.equal(named.user_named, true);
  assert.equal(named.approved.attempt, 1);
  assert.equal(named.approved.choice, "custom");
  assert.equal(named.delegate_prefix, "[dispatch:delegated]");
  assert.deepEqual(named.approved.target, {
    providerInstanceId: "antigravity",
    model: "gemini-4-hydrogen",
    options: [{ id: "thought_level", value: "high" }],
  });

  // First delegate_task call passes without calling approve_executor.
  assert.equal(runGuard(named.approved.target).trim(), "");

  // Silent escalation above user-named effort is still blocked.
  const escalated = JSON.parse(
    runGuard({
      providerInstanceId: "antigravity",
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "xhigh" }],
    }),
  );
  assert.equal(escalated.hookSpecificOutput.permissionDecision, "deny");

  // Close attempt via log_outcome -> reusing the target is now blocked.
  const logged = await call("log_outcome", { decision_id: named.decision_id, outcome: "success" });
  assert.equal(logged.ok, true);
  assert.equal(logged.model_key, "gemini-4-hydrogen");
  assert.equal(logged.effort, "high");
  assert.equal(JSON.parse(runGuard(named.approved.target)).hookSpecificOutput.permissionDecision, "deny");

  // 2) Non-user-named recommendation still blocks delegate_task until approve_executor is called.
  const unnamed = await call("recommend_executor", {
    ...feature,
    available: [{ providerInstanceId: "codex", model: "gpt-6.2-sol", driverKind: "codex" }],
  });
  assert.equal(unnamed.user_named, undefined);
  assert.equal(unnamed.approved, undefined);
  const target = unnamed.candidates[0].target;
  assert.equal(JSON.parse(runGuard(target)).hookSpecificOutput.permissionDecision, "deny");

  const approved = await call("approve_executor", { decision_id: unnamed.decision_id, rank: 1 });
  assert.equal(approved.attempt, 1);
  assert.equal(runGuard(approved.target).trim(), "");
  await call("log_outcome", { decision_id: unnamed.decision_id, outcome: "success" });

  // 3) Invalid user_named (unknown model or unsupported effort) fails cleanly without approving anything.
  const bad = await call("recommend_executor", {
    ...bugfix,
    user_named: { model_key: "gemini-4-argon", effort: "max" },
  });
  assert.equal(bad.isError, true);
});
