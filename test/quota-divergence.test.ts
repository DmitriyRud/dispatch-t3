// Warning when the direct API reading and the T3 Code snapshot disagree on a window (D3: 97 % vs 3 %).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { UsageWindow } from "../src/store.ts";
import { windowDivergence } from "../src/usage.ts";

const API: UsageWindow[] = [
  { name: "5h", used: 0.07, resets_at: "2026-11-19T19:00:00Z" },
  { name: "weekly", used: 0.97, resets_at: "2026-11-21T18:00:00Z" },
];

describe("windowDivergence", () => {
  it("reports a window that differs by more than the threshold", () => {
    const snap: UsageWindow[] = [
      { name: "5h", used: 0.1 },
      { name: "weekly", used: 0.03 },
    ];
    assert.deepEqual(windowDivergence(API, snap, 10), ["weekly: API 97% used vs T3 Code snapshot 3%"]);
  });
  it("stays silent within the threshold", () => {
    assert.deepEqual(
      windowDivergence(
        API,
        [
          { name: "5h", used: 0.15 },
          { name: "weekly", used: 0.9 },
        ],
        10,
      ),
      [],
    );
  });
  it("stays silent without snapshot windows", () => {
    assert.deepEqual(windowDivergence(API, [], 10), []);
  });
});
