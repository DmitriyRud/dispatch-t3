import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ROOT } from "../src/config.ts";

const FIXTURES = join(ROOT, "test", "fixtures", "config");

describe("Reproducibility: isolated demo and synthetic benchmark", () => {
  it("runs scripts/demo.ts cleanly with an empty DISPATCH_STATE_DIR", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-demo-isolated-"));
    try {
      const out = execFileSync(process.execPath, [join(ROOT, "scripts", "demo.ts")], {
        encoding: "utf8",
        env: {
          ...process.env,
          DISPATCH_STATE_DIR: dir,
          DISPATCH_CONFIG: join(FIXTURES, "router.yaml"),
          DISPATCH_BENCHMARKS: join(FIXTURES, "benchmarks.yaml"),
        },
      });
      assert.match(out, /isolated via DISPATCH_STATE_DIR/);
      assert.match(out, /=== Fix off-by-one in pagination/);
      assert.match(out, /Claude Opus 5\.5/);
      assert.deepEqual(readdirSync(dir), [], "demo must not write files into DISPATCH_STATE_DIR");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs scripts/eval-synthetic.ts deterministically with synthetic benchmark label", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-eval-syn-env-"));
    try {
      const raw1 = execFileSync(process.execPath, [join(ROOT, "scripts", "eval-synthetic.ts"), "--json"], {
        encoding: "utf8",
        env: { ...process.env, DISPATCH_STATE_DIR: dir },
      });
      const raw2 = execFileSync(process.execPath, [join(ROOT, "scripts", "eval-synthetic.ts"), "--json"], {
        encoding: "utf8",
        env: { ...process.env, DISPATCH_STATE_DIR: dir },
      });
      const parsed1 = JSON.parse(raw1);
      const parsed2 = JSON.parse(raw2);

      assert.equal(parsed1.benchmark_type, "synthetic benchmark");
      assert.match(parsed1.disclaimer, /synthetic/i);
      assert.equal(parsed1.methodology.sample_size, 112);
      assert.equal(parsed1.strategy_comparison.length, 3);
      assert.equal(parsed1.walk_forward_eval.dataset.decisions, 112);
      assert.ok(parsed1.walk_forward_eval.dataset.learned_cells >= 5);
      assert.deepEqual(parsed1.strategy_comparison, parsed2.strategy_comparison);
      assert.deepEqual(parsed1.walk_forward_eval.calibration, parsed2.walk_forward_eval.calibration);
      assert.deepEqual(readdirSync(dir), [], "eval:synthetic must not touch DISPATCH_STATE_DIR");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
