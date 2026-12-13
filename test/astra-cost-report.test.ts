import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildAstraCostReport,
  formatReportText,
  MODEL_MIN_FINISHED_ATTEMPTS,
  type RawAttemptRow,
} from "../scripts/astra-cost-report.ts";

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
    assert.equal(report.combined.router_sufficient_data, false);
    assert.equal(report.threshold.model_min_finished_attempts, MODEL_MIN_FINISHED_ATTEMPTS);
    assert.equal(report.threshold.min_finished_attempts, 100);
    assert.match(report.model_conclusion, /Insufficient data/i);
    assert.match(report.router_conclusion, /Insufficient data/i);
    assert.match(report.conclusion, /Insufficient data/i);
  });

  it("marks model sufficient separately from router threshold", () => {
    const rows: RawAttemptRow[] = [
      makeRow({ attempt_id: "d1#1", decision_id: "d1", effort: "low", outcome: "success" }),
      makeRow({ attempt_id: "d2#1", decision_id: "d2", effort: "medium", outcome: "success" }),
    ];
    const report = buildAstraCostReport(rows, "/tmp/test.db", 100, 1);
    assert.equal(report.by_effort.low.sufficient_data, true);
    assert.equal(report.by_effort.medium.sufficient_data, true);
    assert.equal(report.combined.sufficient_data, true);
    assert.equal(report.combined.verdict, "sufficient data");
    assert.equal(report.combined.router_sufficient_data, false);
    assert.equal(report.combined.router_verdict, "insufficient data");
    assert.match(report.model_conclusion, /Sufficient data/i);
    assert.match(report.router_conclusion, /Insufficient data/i);
  });

  it("reports open attempts and 3-model comparison table", () => {
    const rows: RawAttemptRow[] = [
      makeRow({
        attempt_id: "d1#1",
        decision_id: "d1",
        model_key: "gpt-6.3-astra",
        model: "gpt-6.3-astra",
        effort: "low",
        outcome: "success",
        api_usd: 0.2,
      }),
      makeRow({
        attempt_id: "d2#1",
        decision_id: "d2",
        model_key: "gpt-6.3-astra",
        model: "gpt-6.3-astra",
        effort: "medium",
        outcome: null,
        finished_at: null,
        created_at: "2026-12-11T22:01:48.341Z",
      }),
      makeRow({
        attempt_id: "d3#1",
        decision_id: "d3",
        model_key: "gpt-6.2-astra",
        model: "gpt-6.2-astra",
        effort: "low",
        outcome: "success",
        api_usd: 0.15,
      }),
      makeRow({
        attempt_id: "d4#1",
        decision_id: "d4",
        model_key: "gpt-6.2-sol",
        model: "gpt-6.2-sol",
        effort: "medium",
        outcome: "success",
        api_usd: 0.1,
      }),
      // Unrelated model open attempt should not appear in comparison open_attempts
      makeRow({
        attempt_id: "d5#1",
        decision_id: "d5",
        model_key: "claude-sonnet-4-6",
        model: "claude-sonnet-4-6",
        effort: "low",
        outcome: null,
        finished_at: null,
      }),
    ];

    const report = buildAstraCostReport(rows, "/tmp/test.db", 100);
    assert.equal(report.open_attempts.length, 1);
    assert.deepEqual(report.open_attempts[0], {
      attempt_id: "d2#1",
      decision_id: "d2",
      model: "gpt-6.3-astra",
      effort: "medium",
      created_at: "2026-12-11T22:01:48.341Z",
    });

    assert.equal(report.comparison.length, 6);
    const astra62Low = report.comparison.find((c) => c.model === "gpt-6.2-astra" && c.effort === "low");
    const sol62Med = report.comparison.find((c) => c.model === "gpt-6.2-sol" && c.effort === "medium");
    assert.equal(astra62Low?.attempts_total, 1);
    assert.equal(astra62Low?.total_api_usd_to_accepted, 0.15);
    assert.equal(sol62Med?.attempts_total, 1);
    assert.equal(sol62Med?.total_api_usd_to_accepted, 0.1);

    const text = formatReportText(report);
    assert.match(text, /Open attempts \(no outcome\): 1/);
    assert.match(text, /decision_id=d2 model=gpt-6\.3-astra effort=medium/);
    assert.match(text, /MODEL VERDICT:/);
    assert.match(text, /ROUTER VERDICT:/);
    assert.match(text, /Comparison \(gpt-6\.3-astra vs gpt-6\.2-astra vs gpt-6\.2-sol\):/);
  });
});
