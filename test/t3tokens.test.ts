import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { captureTokens, turnTokens, type TokenCaptureQuery } from "../src/t3tokens.ts";
import { createT3Db, usage, type Selection } from "./helpers/t3-db.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString();
const child: Selection = {
  instanceId: "claudeAgent",
  model: "claude-sonnet-5-6",
  options: [{ id: "effort", value: "low" }],
};
const parent: Selection = {
  instanceId: "codex",
  model: "gpt-6-luna",
  options: [{ id: "reasoningEffort", value: "medium" }],
};
const query = (over: Partial<TokenCaptureQuery> = {}): TokenCaptureQuery => ({
  decision_created_at: at(0),
  attempt_created_at: at(2),
  target: { providerInstanceId: child.instanceId, model: child.model, options: child.options },
  other_attempts_at: [],
  now: new Date(at(20)),
  ...over,
});

function seeded() {
  const db = createT3Db(mkdtempSync(join(tmpdir(), "dispatch-t3db-")));
  db.delegate("p", "c", at(3), child);
  db.turn("c", at(3), at(8), usage(100_000, 90_000, 2_000));
  db.turn("p", at(0), at(1), usage(30_000, 20_000, 500)); // showed the card
  db.turn("p", at(2), at(4), usage(40_000, 35_000, 500)); // approved and delegated
  db.turn("p", at(9), null); // the running turn that calls log_outcome
  db.run("p", at(0), null, parent);
  return db;
}

describe("token capture from T3 Code", () => {
  it("counts uncached input + output, and only complete provider usage", () => {
    assert.equal(turnTokens({ turnTokenUsage: usage(100_000, 90_000, 2_000) }), 12_000);
    assert.equal(turnTokens({ turnTokenUsage: { usageStatus: "unavailable" } }), null);
    assert.equal(turnTokens({}), null);
  });

  it("reads the child thread and the finished turns of its parent", () => {
    const db = seeded();
    assert.deepEqual(captureTokens(db.path, query()), {
      status: "captured",
      actual_tokens: 12_000,
      orchestrator: { tokens: 16_000, providerInstanceId: "codex", model: "gpt-6-luna", effort: "medium" },
    });
    db.close();
  });

  it("does not match another effort, a run before approval, or one long after it", () => {
    const db = seeded();
    const high = { ...query().target!, options: [{ id: "effort", value: "high" }] };
    assert.equal(captureTokens(db.path, query({ target: high })).status, "no_matching_run");
    assert.equal(captureTokens(db.path, query({ attempt_created_at: at(4) })).status, "no_matching_run");
    const early = new Date(Date.parse(at(3)) - 31 * 60_000).toISOString();
    assert.equal(captureTokens(db.path, query({ attempt_created_at: early })).status, "no_matching_run");
    db.close();
  });

  it("records nothing when the run could belong to another attempt", () => {
    const db = seeded();
    assert.equal(captureTokens(db.path, query({ other_attempts_at: [at(3)] })).status, "ambiguous_run");
    db.delegate("p2", "c2", at(5), child);
    assert.equal(captureTokens(db.path, query()).status, "ambiguous_run");
    db.close();
  });

  it("does not record a partial sum", () => {
    const db = seeded();
    db.turn("c", at(9), at(10), { usageStatus: "unavailable" });
    const r = captureTokens(db.path, query());
    assert.equal(r.status, "usage_unavailable");
    assert.equal(r.actual_tokens, undefined);
    db.close();
  });

  it("skips the orchestrator when its turns served another delegation or it switched model", () => {
    const shared = seeded();
    shared.delegate("p", "other", at(6), { ...child, model: "claude-opus-5-6" });
    assert.equal(captureTokens(shared.path, query()).orchestrator, undefined);
    assert.equal(captureTokens(shared.path, query()).actual_tokens, 12_000);
    shared.close();
    const switched = seeded();
    switched.run("p", at(8), null, { ...parent, model: "gpt-6.2-sol" });
    assert.equal(captureTokens(switched.path, query()).orchestrator, undefined);
    switched.close();
  });

  it("never throws on a missing or foreign database", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-t3db-"));
    assert.equal(captureTokens(join(dir, "none.sqlite"), query()).status, "no_t3_database");
    const path = join(dir, "bad.sqlite");
    writeFileSync(path, "not a database");
    assert.equal(captureTokens(path, query()).status, "read_error");
  });
});
