import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildAstraCostReport, type RawAttemptRow } from "../scripts/astra-cost-report.ts";

function makeRow(overrides: Partial<RawAttemptRow>): RawAttemptRow {
  return {
    attempt_id: "d1#1",
    decision_id: "d1",
    attempt_no: 1,
    role: "executor",
    created_at: "2026-12-01T10:00:00.000Z",
    finished_at: "2026-12-01T10:01:00.000Z",
    model_key: "gpt-6.3-astra",
    model: "gpt-6.3-astra",
    effort: "low",
    outcome: "success",
    api_usd: 0.1,
    actual_tokens: 10000,
    ...overrides,
  };
}

describe("buildAstraCostReport", () => {
  it("computes all five metrics and flags insufficient data below threshold", () => {
    const rows: RawAttemptRow[] = [
      // Decision 1: low, succeeds on first attempt (60s, 10k tokens, $0.10)
      makeRow({
        attempt_id: "d1#1",
        decision_id: "d1",
        attempt_no: 1,
        effort: "low",
        outcome: "success",
        created_at: "2026-12-01T10:00:00.000Z",
        finished_at: "2026-12-01T10:01:00.000Z",
        actual_tokens: 10000,
        api_usd: 0.1,
      }),
      // Decision 2: low -> escalated -> medium corrected (total 180s, 1 retry, 1 effort escalation, 30k tokens, $0.35)
      makeRow({
        attempt_id: "d2#1",
        decision_id: "d2",
        attempt_no: 1,
        effort: "low",
        outcome: "escalated",
        created_at: "2026-12-01T11:00:00.000Z",
        finished_at: "2026-12-01T11:01:00.000Z",
        actual_tokens: 12000,
        api_usd: 0.12,
      }),
      makeRow({
        attempt_id: "d2#2",
        decision_id: "d2",
        attempt_no: 2,
        effort: "medium",
        outcome: "corrected",
        created_at: "2026-12-01T11:01:30.000Z",
        finished_at: "2026-12-01T11:03:00.000Z",
        actual_tokens: 18000,
        api_usd: 0.23,
      }),
      // Decision 3: medium, blocked attempt (should not count toward non-blocked attempts)
      makeRow({
        attempt_id: "d3#1",
        decision_id: "d3",
        attempt_no: 1,
        effort: "medium",
        outcome: "blocked",
        created_at: "2026-12-01T12:00:00.000Z",
        finished_at: "2026-12-01T12:00:10.000Z",
        actual_tokens: null,
        api_usd: 0,
      }),
      // Unrelated model should be ignored
      makeRow({
        attempt_id: "d4#1",
        decision_id: "d4",
        attempt_no: 1,
        model_key: "claude-sonnet-4-6",
        model: "claude-sonnet-4-6",
        effort: "low",
        outcome: "success",
      }),
    ];

    const report = buildAstraCostReport(rows, "/tmp/test.db", 100);

    assert.equal(report.by_effort.low.attempts_total, 2);
    assert.equal(report.by_effort.low.attempts_non_blocked, 2);
    assert.equal(report.by_effort.low.decisions_started, 2);
    assert.equal(report.by_effort.low.decisions_accepted, 2);
    assert.equal(report.by_effort.low.first_attempt_success_rate, 0.5);
    assert.equal(report.by_effort.low.avg_retries_to_accepted, 0.5);
    assert.equal(report.by_effort.low.avg_effort_escalations_to_accepted, 0.5);
    assert.equal(report.by_effort.low.median_time_to_accepted_sec, 120);
    assert.equal(report.by_effort.low.total_tokens_to_accepted, 40000);
    assert.equal(report.by_effort.low.total_api_usd_to_accepted, 0.45);
    assert.equal(report.by_effort.low.sufficient_data, false);
    assert.equal(report.by_effort.low.verdict, "insufficient data");

    assert.equal(report.by_effort.medium.attempts_total, 2);
    assert.equal(report.by_effort.medium.attempts_non_blocked, 1);
    assert.equal(report.by_effort.medium.decisions_started, 1);
    assert.equal(report.by_effort.medium.decisions_accepted, 0);
    assert.equal(report.by_effort.medium.sufficient_data, false);

    assert.equal(report.combined.sufficient_data, false);
    assert.match(report.conclusion, /Insufficient data/i);
  });

  it("marks sufficient data when both efforts meet threshold", () => {
    const rows: RawAttemptRow[] = [
      makeRow({ attempt_id: "d1#1", decision_id: "d1", effort: "low", outcome: "success" }),
      makeRow({ attempt_id: "d2#1", decision_id: "d2", effort: "medium", outcome: "success" }),
    ];
    const report = buildAstraCostReport(rows, "/tmp/test.db", 1);
    assert.equal(report.by_effort.low.sufficient_data, true);
    assert.equal(report.by_effort.medium.sufficient_data, true);
    assert.equal(report.combined.sufficient_data, true);
    assert.equal(report.combined.verdict, "sufficient data");
  });
});
