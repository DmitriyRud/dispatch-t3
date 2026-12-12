import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { augmentAvailable } from "../src/availability.ts";
import { ROOT, buildConfig } from "../src/config.ts";
import { routeTask } from "../src/router.ts";
import { poolStatuses } from "../src/store.ts";

const FIXTURES = join(ROOT, "test", "fixtures", "config");
const now = new Date("2026-12-04T18:00:00Z");

function makeCfg() {
  const raw = parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8"));
  const bench = parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8"));
  raw.providers.antigravity.availability_fallback = true;
  return buildConfig(raw, bench, undefined, now);
}

function makeT3Home(opts: { settings?: unknown; snapshot?: unknown }) {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-t3home-"));
  if (opts.settings !== undefined) {
    mkdirSync(join(dir, "userdata"), { recursive: true });
    writeFileSync(join(dir, "userdata", "settings.json"), JSON.stringify(opts.settings), "utf8");
  }
  if (opts.snapshot !== undefined) {
    mkdirSync(join(dir, "caches"), { recursive: true });
    writeFileSync(join(dir, "caches", "antigravity.json"), JSON.stringify(opts.snapshot), "utf8");
  }
  return dir;
}

const baseAvailable = [
  { providerInstanceId: "claudeAgent", model: "claude-sonnet-5-5", driverKind: "claudeAgent" },
  { providerInstanceId: "codex", model: "gpt-6.2-sol", driverKind: "codex" },
];

describe("availability_fallback (Antigravity local recovery)", () => {
  it("preserves P1: undefined stays undefined and [] stays []", () => {
    const cfg = makeCfg();
    const t3Home = makeT3Home({ settings: { providerInstances: { antigravity: { enabled: true } } } });
    try {
      assert.equal(augmentAvailable(cfg, undefined, { t3Home, now }).available, undefined);
      assert.deepEqual(augmentAvailable(cfg, [], { t3Home, now }).available, []);
    } finally {
      rmSync(t3Home, { recursive: true, force: true });
    }
  });

  it("does nothing when the provider is already present in available", () => {
    const cfg = makeCfg();
    const t3Home = makeT3Home({
      settings: { providerInstances: { antigravity: { enabled: true } } },
      snapshot: {
        instanceId: "antigravity",
        driver: "antigravity",
        status: "ready",
        enabled: true,
        checkedAt: "2026-12-04T17:00:00Z",
        models: [{ slug: "gemini-4-argon" }, { slug: "gemini-4-hydrogen" }],
      },
    });
    try {
      const input = [
        ...baseAvailable,
        { providerInstanceId: "antigravity", model: "gemini-4-argon", driverKind: "antigravity" },
      ];
      const res = augmentAvailable(cfg, input, { t3Home, now });
      assert.deepEqual(res.augmented, []);
      assert.equal(res.available?.length, input.length);
    } finally {
      rmSync(t3Home, { recursive: true, force: true });
    }
  });

  it("infers models from a fresh ready T3 Code snapshot when omitted from available", () => {
    const cfg = makeCfg();
    const t3Home = makeT3Home({
      settings: { providerInstances: { antigravity: { enabled: true } } },
      snapshot: {
        instanceId: "antigravity",
        driver: "antigravity",
        status: "ready",
        enabled: true,
        checkedAt: "2026-12-04T17:00:00Z",
        models: [{ slug: "gemini-4-argon" }, { slug: "gemini-4-hydrogen" }],
      },
    });
    try {
      const res = augmentAvailable(cfg, baseAvailable, { t3Home, now });
      assert.deepEqual(res.augmented, [{ provider: "antigravity", source: "t3_snapshot", models: 2 }]);
      assert.deepEqual(res.warnings, []);
      const ag = res.available!.filter((a) => a.providerInstanceId === "antigravity");
      assert.deepEqual(
        ag.map((a) => [a.model, a.availability]),
        [
          ["gemini-4-argon", "inferred"],
          ["gemini-4-hydrogen", "inferred"],
        ],
      );

      // End-to-end with routeTask: Antigravity is not excluded as "not offered by orchestrator_capabilities".
      const rec = routeTask(
        cfg,
        {
          task_summary: "Build UI component",
          task_type: "ui",
          size: "medium",
          risk: "normal",
          available: res.available,
        },
        {
          now,
          pools: poolStatuses(cfg, { pools: {} }, now),
          stats: {},
        },
      );
      assert.ok(
        !rec.excluded.some(
          (e) => e.model_key === "gemini-4-argon" && e.reason === "not offered by orchestrator_capabilities",
        ),
      );
    } finally {
      rmSync(t3Home, { recursive: true, force: true });
    }
  });

  it("never augments a provider explicitly disabled in settings.json", () => {
    const cfg = makeCfg();
    const t3Home = makeT3Home({
      settings: { providerInstances: { antigravity: { enabled: false } } },
      snapshot: {
        instanceId: "antigravity",
        driver: "antigravity",
        status: "ready",
        enabled: true,
        checkedAt: "2026-12-04T17:00:00Z",
        models: [{ slug: "gemini-4-argon" }],
      },
    });
    try {
      const res = augmentAvailable(cfg, baseAvailable, { t3Home, now });
      assert.deepEqual(res.augmented, []);
      assert.equal(res.available?.length, baseAvailable.length);
    } finally {
      rmSync(t3Home, { recursive: true, force: true });
    }
  });

  it("uses live antigravity-hub pool status as inferred when snapshot is stale", () => {
    const cfg = makeCfg();
    const t3Home = makeT3Home({
      settings: { providerInstances: { antigravity: { enabled: true } } },
      snapshot: {
        instanceId: "antigravity",
        driver: "antigravity",
        status: "ready",
        enabled: true,
        checkedAt: "2026-11-01T10:00:00Z", // stale (> 7d)
        models: [{ slug: "gemini-4-argon" }],
      },
    });
    try {
      const pools = poolStatuses(
        cfg,
        {
          pools: {
            "google-ai-pro": { remaining: 0.9, source: "antigravity-hub", reported_at: "2026-12-04T17:55:00Z" },
          },
        },
        now,
      );
      const res = augmentAvailable(cfg, baseAvailable, { t3Home, pools, now });
      assert.equal(res.augmented.length, 1);
      assert.equal(res.augmented[0].source, "live_hub");
      assert.deepEqual(res.warnings, []);
      const ag = res.available!.filter((a) => a.providerInstanceId === "antigravity");
      assert.deepEqual(
        ag.map((a) => [a.model, a.availability]),
        [["gemini-4-argon", "inferred"]],
      );
    } finally {
      rmSync(t3Home, { recursive: true, force: true });
    }
  });

  it("falls back to configured models as unverified when snapshot is stale/missing but settings.json enables the provider", () => {
    const cfg = makeCfg();
    const t3Home = makeT3Home({
      settings: { providerInstances: { antigravity: { enabled: true } } },
    });
    try {
      const res = augmentAvailable(cfg, baseAvailable, { t3Home, now });
      assert.equal(res.augmented.length, 1);
      assert.equal(res.augmented[0].source, "settings_fallback");
      assert.equal(res.warnings.length, 1);
      assert.match(res.warnings[0], /Antigravity/);
      const ag = res.available!.filter((a) => a.providerInstanceId === "antigravity");
      assert.ok(ag.length > 0);
      assert.ok(ag.every((a) => a.availability === "unverified"));
    } finally {
      rmSync(t3Home, { recursive: true, force: true });
    }
  });
});
