// D8: T3 Code provider snapshots. Fixtures in test/fixtures/t3-caches are real snapshots from 2026-11-19
// (account data, slash commands and skills removed). Antigravity was disabled there; its enabled snapshot below is
// built from the model list of T3 Code's model manifest (gemini-3.8-flash-high/-medium/-low slugs).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { groupHash, readCatalog } from "../src/catalog.ts";
import { buildConfig, loadConfig, validateConfig } from "../src/config.ts";
import { refreshCatalog, type RefreshDeps } from "../src/refresh.ts";
import { poolStatuses } from "../src/store.ts";
import { recommend, buildTarget, resolveInstance } from "../src/router.ts";
import { analyseSnapshot, effortMismatches, mapEffortValues, parseT3Snapshot } from "../src/t3snapshot.ts";
import type { RouterConfig } from "../src/types.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "t3-caches");
const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
const CONFIG_DIR = join(import.meta.dirname, "fixtures", "config");
const RAW = parse(readFileSync(join(CONFIG_DIR, "router.yaml"), "utf8"));
const BENCH = parse(readFileSync(join(CONFIG_DIR, "benchmarks.yaml"), "utf8"));
const raw = () => structuredClone(RAW);

const now = new Date("2026-11-20T08:00:00Z");

let cfg: RouterConfig;
before(async () => {
  process.env.DISPATCH_CONFIG = join(CONFIG_DIR, "router.yaml");
  process.env.DISPATCH_BENCHMARKS = join(CONFIG_DIR, "benchmarks.yaml");
  cfg = await loadConfig({ catalog: null });
});

const select = (id: string, values: string[], extra = {}) => ({
  id,
  label: id,
  type: "select",
  options: values.map((v) => ({ id: v, label: v })),
  ...extra,
});
const agModel = (slug: string, name: string, options: unknown[] = []) => ({
  slug,
  name,
  isCustom: false,
  capabilities: { optionDescriptors: options },
});
const ANTIGRAVITY_ENABLED = {
  ...fixture("antigravity"),
  enabled: true,
  installed: true,
  status: "ready",
  checkedAt: "2026-11-20T07:00:00.000Z",
  models: [
    agModel("gemini-4-argon", "Gemini 4 Argon", [
      select("thought_level", ["low", "medium", "high"], { role: "reasoning" }),
    ]),
    agModel("gemini-3.8-flash", "Gemini 3.8 Flash"),
    agModel("gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"),
    agModel("gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"),
    agModel("gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"),
    agModel("gemini-pro-agent", "Gemini 3.1 Pro (High)"),
  ],
};

/** A T3 Code home with the given snapshots in caches/ (and no Codex models cache). */
function t3home(snapshots: Record<string, unknown>): { home: string; t3: string } {
  const home = mkdtempSync(join(tmpdir(), "dispatch-t3snap-"));
  const t3 = join(home, "t3");
  mkdirSync(join(t3, "caches"), { recursive: true });
  for (const [name, body] of Object.entries(snapshots))
    writeFileSync(join(t3, "caches", `${name}.json`), JSON.stringify(body));
  return { home, t3 };
}

const deps = (home: string, t3: string, at = now): RefreshDeps => ({
  home,
  env: { T3CODE_HOME: t3 },
  now: () => at,
  fetch: (async () => new Response("", { status: 404 })) as typeof fetch,
});

describe("D8: parsing T3 Code snapshots", () => {
  it("reads instance, driver, group, checkedAt and the option descriptors", () => {
    const s = parseT3Snapshot(fixture("claudeAgent"));
    assert.equal(s.instanceId, "claudeAgent");
    assert.equal(s.driver, "claudeAgent");
    assert.equal(s.status, "ready");
    assert.equal(s.groupKey, "claude:home:/home/user/.claude");
    const opus = s.models.find((m) => m.slug === "claude-opus-5-5")!;
    assert.deepEqual(opus.options[0], {
      id: "effort",
      type: "select",
      values: ["low", "medium", "high", "xhigh", "max", "ultrathink"],
      default: "medium",
      promptInjected: ["ultrathink"],
    });
    assert.deepEqual(
      opus.options.map((o) => o.id),
      ["effort", "ultracode", "fastMode"],
    );
  });

  it("rejects files it does not understand", () => {
    assert.throws(() => parseT3Snapshot([]), /not a JSON object/);
    assert.throws(() => parseT3Snapshot({ models: [] }), /no instanceId/);
    assert.throws(() => parseT3Snapshot({ instanceId: "x", driver: "y", checkedAt: "soon", models: [] }), /checkedAt/);
    assert.throws(
      () => parseT3Snapshot({ instanceId: "x", driver: "y", checkedAt: "2026-11-19T00:00:00Z", models: {} }),
      /models/,
    );
  });

  it("Claude: ultrathink is a prompt keyword and is refused explicitly; boolean options are not effort", () => {
    const a = analyseSnapshot(parseT3Snapshot(fixture("claudeAgent")), cfg.providers.claude);
    const opus = a.models.find((m) => m.slug === "claude-opus-5-5")!;
    assert.deepEqual(opus.efforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(opus.refused, [
      { value: "ultrathink", reason: "prompt keyword injected by T3 Code, not an effort level" },
    ]);
    assert.equal(opus.label, "Claude Opus 5.5");
    // claude-opus-4-6 has no xhigh; claude-haiku-4-5 only has a boolean `thinking` option.
    assert.deepEqual(a.models.find((m) => m.slug === "claude-opus-4-6")!.efforts, ["low", "medium", "high", "max"]);
    assert.deepEqual(a.models.find((m) => m.slug === "claude-haiku-4-5")!.efforts, []);
    assert.deepEqual(a.effortOptionIds, ["effort"]);
    assert.deepEqual(
      effortMismatches(
        "claudeAgent",
        { effort_option_ids: a.effortOptionIds, effort_values: a.effortValues },
        cfg.providers.claude,
      ),
      [],
    );
  });

  it("Codex: reasoningEffort with ultra, matches providers.codex", () => {
    const a = analyseSnapshot(parseT3Snapshot(fixture("codex")), cfg.providers.codex);
    assert.deepEqual(a.models.find((m) => m.slug === "gpt-6.2-sol")!.efforts, [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
    assert.deepEqual(a.models.find((m) => m.slug === "gpt-6-luna")!.efforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(a.effortOptionIds, ["reasoningEffort"]);
    assert.deepEqual(
      effortMismatches(
        "codex",
        { effort_option_ids: a.effortOptionIds, effort_values: a.effortValues },
        cfg.providers.codex,
      ),
      [],
    );
  });

  it("Antigravity: -high/-medium/-low slugs become efforts of the base model with a slug per level", () => {
    const a = analyseSnapshot(parseT3Snapshot(ANTIGRAVITY_ENABLED), cfg.providers.antigravity);
    const flash = a.models.find((m) => m.slug === "gemini-3.8-flash")!;
    assert.deepEqual(flash.efforts, ["low", "medium", "high"]);
    assert.deepEqual(flash.effortSlugs, {
      high: "gemini-3.8-flash-high",
      medium: "gemini-3.8-flash-medium",
      low: "gemini-3.8-flash-low",
    });
    assert.ok(!a.models.some((m) => m.slug === "gemini-3.8-flash-high"));
    assert.deepEqual(a.models.find((m) => m.slug === "gemini-4-argon")!.efforts, ["low", "medium", "high"]);
    // A lone suffixed slug is a model name, not an effort family.
    assert.deepEqual(a.models.find((m) => m.slug === "gemini-pro-agent")!.efforts, []);
  });

  it("Antigravity (real snapshot, agy 1.5.12): thought_level with Extra = xhigh, partner models listed, no mismatches", () => {
    const a = analyseSnapshot(parseT3Snapshot(fixture("antigravity-ready")), cfg.providers.antigravity);
    assert.deepEqual(a.effortOptionIds, ["thought_level"]);
    const eff = (slug: string) => a.models.find((m) => m.slug === slug)!.efforts;
    assert.deepEqual(eff("gemini-4-hydrogen"), ["low", "medium", "high", "xhigh"]);
    assert.deepEqual(eff("gemini-4-argon"), ["low", "medium", "high"]);
    assert.deepEqual(eff("gemini-3.8-flash"), ["low", "medium", "high"]);
    assert.deepEqual(eff("claude-opus-5-5"), ["low", "medium", "high"]);
    assert.deepEqual(
      effortMismatches(
        "antigravity",
        { effort_option_ids: a.effortOptionIds, effort_values: a.effortValues },
        cfg.providers.antigravity,
      ),
      [],
    );
  });

  it("an option marked role: reasoning is the effort control whatever its id, and a renamed id is reported", () => {
    const snap = {
      ...ANTIGRAVITY_ENABLED,
      models: [agModel("gemini-4-argon", "Gemini 4 Argon", [select("depth", ["low", "high"], { role: "reasoning" })])],
    };
    const a = analyseSnapshot(parseT3Snapshot(snap), cfg.providers.antigravity);
    assert.deepEqual(a.models[0].efforts, ["low", "high"]);
    assert.deepEqual(a.effortOptionIds, ["depth"]);
    const w = effortMismatches(
      "antigravity",
      { effort_option_ids: a.effortOptionIds, effort_values: a.effortValues },
      cfg.providers.antigravity,
    );
    assert.ok(
      w.some((x) => x.includes("uses 'depth'")),
      w.join("; "),
    );
  });

  it("maps provider values through effort_values and refuses unknown ones", () => {
    const m = mapEffortValues(["Low", "extra", "medium"], [], { effort_values: { low: "Low", xhigh: "extra" } });
    assert.deepEqual(m.efforts, ["low", "medium", "xhigh"]);
    assert.deepEqual(mapEffortValues(["turbo"], [], { effort_values: {} }).refused, [
      { value: "turbo", reason: "unknown effort value" },
    ]);
  });
});

describe("D8: refresh from snapshots", () => {
  it("writes <instanceId>/<slug> efforts and labels with source t3-snapshot and the checkedAt date", async () => {
    const { home, t3 } = t3home({
      claudeAgent: fixture("claudeAgent"),
      codex: fixture("codex"),
      antigravity: fixture("antigravity"),
      cursor: {
        instanceId: "cursor",
        driver: "cursor",
        status: "ready",
        checkedAt: "2026-11-19T00:00:00Z",
        models: [],
      },
    });
    const path = join(home, "catalog.json");
    const report = await refreshCatalog(cfg, path, deps(home, t3));
    const cat = readCatalog(path).catalog;
    assert.deepEqual(cat.models["claudeAgent/claude-opus-5-5"].efforts, {
      value: ["low", "medium", "high", "xhigh", "max"],
      source: "t3-snapshot",
      date: "2026-11-19",
      note: "not effort levels: ultrathink (prompt keyword injected by T3 Code, not an effort level)",
    });
    assert.equal(cat.models["codex/gpt-6.2-sol"].label?.value, "GPT-6.2-Sol");
    assert.deepEqual(cat.models["codex/gpt-6.1-terra"].efforts?.value, [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
    assert.deepEqual(cat.instances?.codex, {
      driver: "codex",
      label: "codex",
      selection: cat.instances!.codex.selection,
      status: "ready",
      group_key: groupHash("codex:home:/home/user/.codex"),
      models: cat.instances!.codex.models,
      effort_option_ids: ["reasoningEffort"],
      effort_values: ["low", "medium", "high", "xhigh", "max", "ultra"],
      source: "t3-snapshot",
      date: "2026-11-19T19:43:24.298Z",
    });
    assert.equal(cat.instances!.codex.models.length, 11);
    // Disabled Antigravity: reported, nothing written. Unknown drivers remain visible.
    assert.ok(report.warnings.some((w) => /'antigravity' is disabled .*not applied/.test(w)));
    assert.equal(cat.instances?.antigravity, undefined);
    assert.ok(report.sources.some((s) => s.source.includes("cursor")));
    assert.deepEqual(
      report.sources
        .filter((s) => s.source.startsWith("t3-snapshot"))
        .map((s) => `${s.source}:${s.status}:${s.entries}`),
      [
        "t3-snapshot:antigravity:ok:0",
        "t3-snapshot:claudeAgent:ok:14",
        "t3-snapshot:codex:ok:11",
        "t3-snapshot:cursor:ok:0",
      ],
    );
  });

  it("the Codex models cache is only a fallback for models the snapshot does not list", async () => {
    const { home, t3 } = t3home({ codex: fixture("codex") });
    mkdirSync(join(home, ".codex"));
    writeFileSync(
      join(home, ".codex", "models_cache.json"),
      JSON.stringify({
        fetched_at: "2026-11-18T09:00:00Z",
        models: [
          { slug: "gpt-6.2-sol", supported_reasoning_levels: [{ effort: "low" }] },
          { slug: "gpt-old", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
        ],
      }),
    );
    const path = join(home, "catalog.json");
    await refreshCatalog(cfg, path, deps(home, t3));
    const cat = readCatalog(path).catalog;
    assert.equal(cat.models["codex/gpt-6.2-sol"].efforts?.source, "t3-snapshot");
    assert.equal(cat.models["codex/gpt-old"].efforts?.source, "codex-models-cache");
  });

  it("a stale snapshot is not applied, only warned about; a broken snapshot of a configured instance is a source error", async () => {
    const { home, t3 } = t3home({ claudeAgent: fixture("claudeAgent") });
    writeFileSync(join(t3, "caches", "codex.json"), "{ not json");
    const path = join(home, "catalog.json");
    const report = await refreshCatalog(cfg, path, deps(home, t3, new Date("2026-12-10T00:00:00Z")));
    assert.ok(report.warnings.some((w) => /'claudeAgent' was checked 20 days ago .*not applied/.test(w)));
    assert.equal(readCatalog(path).catalog.models["claudeAgent/claude-opus-5-5"], undefined);
    assert.equal(report.sources.find((s) => s.source === "t3-snapshot:codex")?.status, "error");
  });

  it("a missing T3 Code home is a source error, not a failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "dispatch-t3snap-"));
    const report = await refreshCatalog(cfg, join(home, "catalog.json"), deps(home, join(home, "nope")));
    assert.match(report.sources.find((s) => s.source === "t3-snapshot")?.error ?? "", /not found/);
  });

  it("applied: efforts come from the snapshot, Codex labels stay pinned, no effort mismatches", async () => {
    const { home, t3 } = t3home({ claudeAgent: fixture("claudeAgent"), codex: fixture("codex") });
    const path = join(home, "catalog.json");
    await refreshCatalog(cfg, path, deps(home, t3));
    const c = buildConfig(raw(), BENCH, readCatalog(path), now);
    assert.deepEqual(validateConfig(c), []);
    const opus = c.models.find((m) => m.key === "claude-opus-5-5")!;
    assert.equal(opus.origin?.efforts.source, "catalog:t3-snapshot");
    assert.equal(opus.label, "Claude Opus 5.5");
    const sol = c.models.find((m) => m.key === "gpt-6.2-sol")!;
    assert.equal(sol.label, "GPT-6.2 Sol");
    assert.equal(sol.origin?.label.pinned, true);
    assert.deepEqual(sol.efforts, ["low", "medium", "high", "xhigh", "max", "ultra"]);
    assert.deepEqual(c.catalog.warnings, []);
    assert.deepEqual(
      c.catalog.instances.map((i) => `${i.id}:${i.provider}:${i.auto}`),
      ["claudeAgent:claude:false", "codex:codex:false"],
    );
  });

  it("effort_option_id and effort_values that differ from the snapshot are warnings", async () => {
    const { home, t3 } = t3home({ claudeAgent: fixture("claudeAgent") });
    const path = join(home, "catalog.json");
    await refreshCatalog(cfg, path, deps(home, t3));
    const r = raw();
    r.providers.claude.effort_option_id = "reasoning";
    r.providers.claude.effort_values = { low: "low", medium: "medium", high: "high", max: "maximum" };
    const w = buildConfig(r, BENCH, readCatalog(path), now).catalog.warnings;
    assert.ok(
      w.some((x) =>
        /providers\.claude\.effort_option_id is 'reasoning', T3 Code snapshot 'claudeAgent' uses 'effort'/.test(x),
      ),
    );
    assert.ok(w.some((x) => /providers\.claude\.effort_values not offered .*max: maximum/.test(x)));
    assert.ok(w.some((x) => /offers effort values missing in providers\.claude\.effort_values: xhigh, max/.test(x)));
  });
});

describe("D8: instances from snapshots", () => {
  const work = (groupKey: string) => ({
    ...fixture("claudeAgent"),
    instanceId: "claude-work",
    displayName: "Claude (work)",
    continuation: { groupKey },
  });

  async function withWork(groupKey: string, autoInstances = true) {
    const { home, t3 } = t3home({ claudeAgent: fixture("claudeAgent"), "claude-work": work(groupKey) });
    const path = join(home, "catalog.json");
    await refreshCatalog(cfg, path, deps(home, t3));
    const r = raw();
    if (!autoInstances) r.catalog_sync.auto_instances = false;
    return buildConfig(r, BENCH, readCatalog(path), now);
  }

  it("an extra account is added as a copy of the YAML provider of its driver, with a pool of its own", async () => {
    const c = await withWork("claude:home:/home/user/.claude-work");
    assert.deepEqual(validateConfig(c), []);
    const p = c.providers["claude-work"];
    assert.equal(p.providerInstanceId, "claude-work");
    assert.equal(p.driver_kind, "claudeAgent");
    assert.equal(p.effort_option_id, "effort");
    assert.equal(p.label, "claude-work");
    assert.equal(p.auto_instance, true);
    const opus = c.models.find((m) => m.key === "claude-opus-5-5@claude-work")!;
    assert.equal(opus.provider, "claude-work");
    assert.equal(opus.pool, "claude-pro@claude-work");
    assert.equal(opus.auto_instance, "claude-work");
    assert.equal(opus.origin?.efforts.source, "catalog:t3-snapshot");
    assert.equal(c.pools["claude-pro@claude-work"].usage_source, "t3_snapshot");
    assert.equal(c.pools["claude-pro@claude-work"].usage_instance, "claude-work");
    assert.equal(c.pools["claude-pro@claude-work"].label, "Claude Pro (claude-work)");
    // Only YAML models of that provider that the instance lists; disabled ones stay disabled.
    assert.equal(c.models.filter((m) => m.auto_instance).length, 4);
    assert.equal(c.models.find((m) => m.key === "claude-fable-5-2@claude-work")!.enabled, false);
    assert.equal(buildTarget(c, p, "claude-work", opus, "high").providerInstanceId, "claude-work");
    assert.ok(c.catalog.instances.some((i) => i.id === "claude-work" && i.auto && i.provider === "claude-work"));
  });

  it("the same account home (continuation group) shares the YAML pool", async () => {
    const c = await withWork("claude:home:/home/user/.claude");
    assert.equal(c.models.find((m) => m.key === "claude-opus-5-5@claude-work")!.pool, "claude-pro");
    assert.equal(c.pools["claude-pro@claude-work"], undefined);
  });

  it("auto_instances: false keeps only YAML providers", async () => {
    const c = await withWork("claude:home:/home/user/.claude-work", false);
    assert.equal(c.providers["claude-work"], undefined);
    assert.ok(!c.models.some((m) => m.auto_instance));
  });

  it("the driver fallback never borrows an instance that belongs to another configured provider", async () => {
    const c = await withWork("claude:home:/home/user/.claude-work");
    const opus = c.models.find((m) => m.key === "claude-opus-5-5")!;
    const available = [{ providerInstanceId: "claude-work", model: "claude-opus-5-5", driverKind: "claudeAgent" }];
    assert.equal(resolveInstance(opus, c.providers.claude, { available }, new Set(["claude-work"])), null);
    assert.equal(resolveInstance(opus, c.providers.claude, { available }), "claude-work");
  });
});

describe("D8: effort by model slug", () => {
  it("Antigravity Flash gets effort through the slug and no effort option", async () => {
    const { home, t3 } = t3home({ antigravity: ANTIGRAVITY_ENABLED });
    const path = join(home, "catalog.json");
    await refreshCatalog(cfg, path, deps(home, t3));
    assert.equal(readCatalog(path).catalog.models["antigravity/gemini-3.8-flash"].effort_slugs?.source, "t3-snapshot");
    const c = buildConfig(raw(), BENCH, readCatalog(path), now);
    const flash = c.models.find((m) => m.key === "gemini-3.8-flash")!;
    assert.deepEqual(flash.effort_slugs, {
      high: "gemini-3.8-flash-high",
      medium: "gemini-3.8-flash-medium",
      low: "gemini-3.8-flash-low",
    });
    assert.deepEqual(buildTarget(c, c.providers.antigravity, "antigravity", flash, "medium"), {
      providerInstanceId: "antigravity",
      model: "gemini-3.8-flash-medium",
      options: [],
    });
    // orchestrator_capabilities lists the suffixed slugs.
    const available = [
      { providerInstanceId: "antigravity", model: "gemini-3.8-flash-high", driverKind: "antigravity" },
    ];
    assert.equal(resolveInstance(flash, c.providers.antigravity, { available }), "antigravity");
    // Argon keeps the thought_level option.
    const argon = c.models.find((m) => m.key === "gemini-4-argon")!;
    assert.deepEqual(buildTarget(c, c.providers.antigravity, "antigravity", argon, "high").options, [
      { id: "thought_level", value: "high" },
    ]);
  });
});

it("registers a generic driver without borrowing options, capabilities or account details", async () => {
  const { home, t3 } = t3home({
    custom: {
      instanceId: "custom",
      driver: "novel",
      status: "ready",
      checkedAt: now.toISOString(),
      displayName: "private label",
      continuation: { groupKey: "private location" },
      models: [
        agModel("gpt-demo", "Demo", [select("depth", ["medium"], { role: "reasoning" })]),
        agModel("no-controls", "Unknown"),
        agModel("no-price", "Unpriced", [select("effort", ["low"])]),
      ],
    },
  });
  const path = join(home, "catalog.json");
  await refreshCatalog(cfg, path, {
    ...deps(home, t3),
    fetch: async () => Response.json({ "gpt-demo": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } }),
  });
  assert.doesNotMatch(readFileSync(path, "utf8"), /private/);
  const c = buildConfig(raw(), BENCH, readCatalog(path), now);
  assert.deepEqual(validateConfig(c), []);
  const m = c.models.find((x) => x.model === "gpt-demo")!;
  assert.match(m.pool, /^t3-group:novel:[a-f0-9]{64}$/);
  assert.equal(m.prior, 0.8);
  assert.deepEqual(m.capabilities, []);
  assert.deepEqual(buildTarget(c, c.providers.custom, "custom", m, "medium"), {
    providerInstanceId: "custom",
    model: "gpt-demo",
    options: [{ id: "depth", value: "medium" }],
  });
  assert.equal(resolveInstance(m, c.providers.custom, { available: [] }), null);
  assert.ok(c.catalog.discovery.find((x) => x.model === "no-controls")!.missing.includes("supported efforts"));
  assert.match(c.catalog.discovery.find((x) => x.model === "no-price")!.missing.join(), /price/);
  assert.ok(!c.models.some((x) => x.model === "no-price"));
});

it("reconciles changes, disablement, removal and restoration locally, without a second scan on a reorder", async () => {
  const { reconcileLocal } = await import("../src/refresh.ts");
  const { unlinkSync, statSync } = await import("node:fs");
  const { home, t3 } = t3home({ codex: fixture("codex") });
  const path = join(home, "catalog.json");
  let calls = 0;
  const d = {
    ...deps(home, t3),
    fetch: async () => {
      calls++;
      return Response.error();
    },
  };
  const list = [
    {
      providerInstanceId: "new",
      driverKind: "novel",
      model: "custom",
      effortOptionId: "reasoning",
      efforts: ["low" as const],
    },
    { providerInstanceId: "codex", model: "gpt-6.2-sol" },
  ];
  assert.ok(reconcileLocal(cfg, path, list, d).changed);
  const local = buildConfig(raw(), BENCH, readCatalog(path), now);
  const rec = recommend(
    local,
    {
      task_summary: "fix",
      task_type: "bugfix",
      size: "small",
      risk: "normal",
      exclude_providers: ["claude", "antigravity"],
    },
    { now, pools: poolStatuses(local, { pools: {} }, now), stats: {} },
  );
  const sol = rec.candidates.find((c) => c.target.model === "gpt-6.2-sol")!;
  assert.equal(sol.availability, "inferred");
  assert.equal(sol.evidence.availability_source, "t3-snapshot");
  assert.ok(!local.catalog.inventory?.local?.new);
  const mtime = statSync(path).mtimeMs;
  assert.equal(reconcileLocal(cfg, path, list.toReversed(), d).changed, false);
  assert.equal(statSync(path).mtimeMs, mtime);
  const load = () => buildConfig(raw(), BENCH, readCatalog(path), now);
  assert.ok(load().providers.new);
  assert.ok(reconcileLocal(cfg, path, [], d).changed);
  assert.ok(!load().providers.new);
  const file = join(t3, "caches", "codex.json");
  writeFileSync(file, JSON.stringify({ ...fixture("codex"), enabled: false }));
  assert.ok(reconcileLocal(cfg, path, [], d).changed);
  assert.ok(!load().models.some((m) => m.provider === "codex" && m.enabled));
  unlinkSync(file);
  assert.ok(reconcileLocal(cfg, path, list, d).changed);
  assert.ok(load().providers.new);
  writeFileSync(file, JSON.stringify(fixture("codex")));
  assert.ok(reconcileLocal(cfg, path, list, d).changed);
  assert.equal(load().catalog.instances.filter((i) => i.id === "codex" && i.status === "ready").length, 1);
  assert.equal(calls, 0);
});
