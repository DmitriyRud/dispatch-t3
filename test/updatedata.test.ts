// D6: npm run update-data. Leaderboard fixtures keep the real page shapes captured on 2026-11-19
// (Next.js flight payload for tbench.ai and llm-stats.com, datasets-server rows for Arena) with a few real rows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import {
  arenaUrl,
  familyKey,
  llmStatsUrl,
  nextPayload,
  parseArena,
  parseLlmStats,
  parseTbench,
  rowKey,
  TBENCH_URL,
} from "../src/benchdata.ts";
import { buildConfig, validateConfig } from "../src/config.ts";
import { LITELLM_URL, OPENROUTER_URL } from "../src/refresh.ts";
import { hasChanges, reportMarkdown, updateData, type UpdateDeps } from "../src/updatedata.ts";

// A frozen copy of config/*.yaml (2026-11-19): the real files change with every merged data PR.
const FIXTURE = join(import.meta.dirname, "fixtures", "config");
const ROUTER = readFileSync(join(FIXTURE, "router.yaml"), "utf8");
const BENCH = readFileSync(join(FIXTURE, "benchmarks.yaml"), "utf8");
const NOW = new Date("2026-11-23T06:00:00Z");

/** Wraps a payload the way Next.js streams it: self.__next_f.push([1,"<JSON string body>"]) in script tags, split in two. */
function nextPage(payload: string): string {
  const half = Math.floor(payload.length / 2);
  const push = (s: string) => `<script>self.__next_f.push([1,${JSON.stringify(s)}])</script>`;
  return `<html><body><div>table</div>${push(payload.slice(0, half))}${push(payload.slice(half))}</body></html>`;
}

const tbRow = (
  id: string,
  board: string,
  label: string,
  org: string,
  effort: string,
  agent: string,
  accuracy: number,
  date: string,
  status = "display",
) =>
  JSON.stringify({
    id,
    leaderboard_id: board,
    rank: 1,
    metadata: {
      date,
      agent_org: { label: org },
      model_org: { label: org },
      agent_display: { label: agent },
      model_display: { label },
      reasoning_effort: effort,
    },
    metrics: { accuracy, n_trials: 330 },
    status,
  });
const BOARD = "947c0b13-1d0f-43e0-bd7b-7e5d8c16187a";
const tbenchHtml = (title: string) =>
  nextPage(
    `1d:["$","$L1e",null,{"state":{"queries":[{"state":{"data":{"leaderboard":{"id":"${BOARD}","package_id":"3b8b0bb8-dba3-4e0d-af49-ddd07651c1a4","package":"terminal-bench/terminal-bench","name":"4-1-0","title":"${title}"},"entries":[` +
      [
        tbRow(
          "24f711aa-b0cc-4f09-8627-b5f70a27b73b",
          BOARD,
          "Opus 5.5",
          "Anthropic",
          "max",
          "Claude Code",
          65.76,
          "2026-09-22",
        ),
        tbRow(
          "a8c62ada-1715-4553-bd4b-87cbf2527290",
          BOARD,
          "Copilot Fusion",
          "GitHub",
          "max",
          "GitHub Copilot",
          71.21,
          "2026-11-17",
        ),
        tbRow(
          "0e9c1b7a-0000-4000-8000-000000000001",
          BOARD,
          "GPT-6.2 Astra",
          "OpenAI",
          "max",
          "Codex",
          62.12,
          "2026-11-17",
        ),
        tbRow(
          "0e9c1b7a-0000-4000-8000-000000000002",
          BOARD,
          "GPT-6.2 Astra",
          "OpenAI",
          "high",
          "Codex",
          60.0,
          "2026-11-17",
        ),
        tbRow(
          "0e9c1b7a-0000-4000-8000-000000000003",
          BOARD,
          "Opus 5.5",
          "Anthropic",
          "max",
          "Claude Code",
          99,
          "2026-11-20",
          "hidden",
        ),
      ].join(",") +
      `]}}}]}}]`,
  );

const llmRow = (
  rank: number,
  id: string,
  name: string,
  score: number,
  date: string,
  verified = false,
  org = "Anthropic",
) =>
  JSON.stringify({
    rank,
    model_id: id,
    model_name: name,
    organization_name: org,
    score,
    self_reported: !verified,
    self_reported_source: "https://www.anthropic.com/claude-opus-5-5-system-card",
    verified,
    verification_date: verified ? date : null,
    announcement_date: date,
  });
const LLM_STATS_HTML = nextPage(
  `22:{"rows":[${[
    llmRow(1, "claude-fable-5-2", "Claude Fable 5.2", 0.93, "2026-11-09"),
    llmRow(2, "claude-opus-5-5", "Claude Opus 5.5", 0.899, "2026-09-22"),
    llmRow(3, "claude-sonnet-5-5", "Claude Sonnet 5.5", 0.821, "2026-11-20"),
    llmRow(4, "gemini-3.8-flash", "Gemini 3.8 Flash", 0.6, "2026-11-21", true, "Google"),
    llmRow(2, "claude-opus-5-5", "Claude Opus 5.5", 0.5, "2026-01-01"),
  ].join(",")}]}`,
);

const arenaRow = (model_name: string, organization: string, rating: number, category = "overall") => ({
  row: { model_name, organization, rating, rank: 1, category, leaderboard_publish_date: "2026-11-22" },
});
const ARENA = {
  rows: [
    arenaRow("Claude Fable 5.2 (xHigh)", "anthropic", 1823.83),
    arenaRow("Claude Opus 5.5 (Max)", "anthropic", 1830.2),
    arenaRow("Claude Opus 5.5 (High)", "anthropic", 1790),
    arenaRow("GPT-6.2 Sol (Max)", "openai", 1756.71),
    arenaRow("Gemini 4 Neon (High)", "google", 1763.9),
    arenaRow("GPT-6.2 Sol (Max)", "openai", 1900, "coding"),
  ],
};

const or = (id: string, inUsd: number, outUsd: number) => ({
  id,
  pricing: { prompt: String(inUsd / 1e6), completion: String(outUsd / 1e6) },
});
const ll = (inUsd: number, outUsd: number) => ({
  input_cost_per_token: inUsd / 1e6,
  output_cost_per_token: outUsd / 1e6,
  mode: "chat",
});
const LITELLM = {
  "gpt-6.2-sol": ll(2, 10),
  "gemini/gemini-4-carbon": ll(2, 10),
  "gemini/gemini-4-argon": ll(2, 10),
  "claude-haiku-5-5": ll(0.1, 0.5),
};
const OPENROUTER = { data: [or("openai/gpt-6.2-astra", 9, 45), or("anthropic/claude-sonnet-5.5", 2, 10)] };

function deps(
  over: Record<string, unknown | Error> = {},
  tbTitle = "Terminal-Bench 4.0",
): UpdateDeps & { calls: string[] } {
  const calls: string[] = [];
  const responses: Record<string, unknown> = {
    [LITELLM_URL]: LITELLM,
    [OPENROUTER_URL]: OPENROUTER,
    [TBENCH_URL]: tbenchHtml(tbTitle),
    [llmStatsUrl("swe-bench-pro")]: LLM_STATS_HTML,
    [arenaUrl("webdev", 0)]: ARENA,
    ...over,
  };
  return {
    calls,
    now: () => NOW,
    timeoutMs: 1000,
    fetch: (async (url: string) => {
      calls.push(url);
      const r = responses[url];
      if (r instanceof Error) throw r;
      if (r === undefined) return new Response("", { status: 404 });
      return new Response(typeof r === "string" ? r : JSON.stringify(r), { status: 200 });
    }) as typeof fetch,
  };
}

describe("D6: leaderboard parsers", () => {
  it("tbench.ai: board title and displayed rows with harness and effort", () => {
    const b = parseTbench(tbenchHtml("Terminal-Bench 4.1"));
    assert.equal(b.title, "Terminal-Bench 4.1");
    assert.equal(b.rows.length, 4); // the hidden row is skipped
    assert.deepEqual(b.rows[0], {
      name: "Opus 5.5",
      org: "Anthropic",
      effort: "max",
      harness: "Claude Code",
      score: 65.76,
      kind: "independent",
      date: "2026-09-22",
      via: "tbench.ai",
    });
    assert.equal(rowKey(b.rows[0]), "claude-opus-5-5");
    assert.equal(rowKey(b.rows[2]), familyKey("gpt-6.2-astra"));
  });

  it("llm-stats.com: percent scores, self-reported = vendor, verified = independent, first row per model", () => {
    const b = parseLlmStats(LLM_STATS_HTML, "swe-bench-pro");
    assert.equal(b.rows.length, 4);
    assert.deepEqual(b.rows[0], {
      name: "Claude Fable 5.2",
      id: "claude-fable-5-2",
      org: "Anthropic",
      score: 93,
      kind: "vendor",
      date: "2026-11-09",
      via: "llm-stats.com, self-reported (anthropic.com)",
    });
    assert.equal(b.rows[3].kind, "independent");
    assert.equal(b.rows[3].via, "llm-stats.com, verified");
  });

  it("Arena: overall rows only, the effort suffix is split off", () => {
    const b = parseArena([ARENA], "webdev");
    assert.equal(b.rows.length, 5);
    assert.deepEqual(b.rows[1], {
      name: "Claude Opus 5.5",
      org: "anthropic",
      effort: "Max",
      score: 1830,
      kind: "independent",
      date: "2026-11-22",
      via: "Arena (lmarena-ai/leaderboard-dataset)",
    });
  });

  it("a changed page layout is a readable error", () => {
    assert.throws(() => nextPayload("<html></html>"), /no Next.js data/);
    assert.throws(() => parseTbench(nextPage(`{"nothing":1}`)), /leaderboard metadata not found/);
    assert.throws(() => parseLlmStats(nextPage(`{"nothing":1}`), "swe-bench-pro"), /no leaderboard rows/);
    assert.throws(() => parseArena([{ rows: [] }], "webdev"), /no rows/);
  });
});

describe("D6: update-data", () => {
  it("proposes prices, scores and references, with source and kind, as a minimal in-place diff", async () => {
    const r = await updateData(ROUTER, BENCH, deps());
    // Prices: LiteLLM before OpenRouter; the Argon promo price and unchanged prices are left alone.
    assert.deepEqual(
      r.prices.map((p) => [p.model, `${p.from.input}/${p.from.output}`, `${p.to.input}/${p.to.output}`, p.source]),
      [
        ["gpt-6.2-astra", "8/40", "9/45", "openrouter"],
        ["gemini-4-carbon", "4/20", "2/10", "litellm"],
      ],
    );
    assert.match(r.router, /model: gemini-4-carbon[\s\S]*?price: \{ input: 2\.0, output: 10\.0 \}/);
    // Only the changed lines differ.
    const changedLines = (a: string, b: string) => {
      const x = a.split("\n");
      const y = b.split("\n");
      return y.filter((l, i) => l !== x[i]).length;
    };
    assert.equal(r.router.split("\n").length, ROUTER.split("\n").length);
    assert.equal(changedLines(ROUTER, r.router), 2);

    const bench = parse(r.benchmarks);
    // SWE-bench Pro (vendor aggregate): Sonnet's vendor number changed, Fable added, reference follows the leader.
    assert.deepEqual(bench.scores["claude-sonnet-5-5"].swe_bench_pro, {
      value: 82.1,
      kind: "vendor",
      date: "2026-11-20",
      note: "llm-stats.com, self-reported (anthropic.com)",
    });
    assert.equal(bench.scores["claude-fable-5-2"].swe_bench_pro.value, 93);
    assert.equal(bench.benchmarks.swe_bench_pro.reference, 93);
    assert.equal(String(bench.benchmarks.swe_bench_pro.as_of), "2026-11-23");
    // A verified number replaces a vendor one.
    assert.deepEqual(bench.scores["gemini-3.8-flash"].swe_bench_pro, {
      value: 60,
      kind: "independent",
      date: "2026-11-21",
      note: "llm-stats.com, verified",
    });
    // Arena: the best row per family; a new line aligned with its siblings.
    assert.equal(bench.scores["claude-opus-5-5"].webdev_arena.value, 1830);
    assert.match(
      r.benchmarks,
      /\n {4}terminal_bench_science: \{ value: 68\.0[^\n]*\n {4}webdev_arena: {11}\{ value: 1757, kind: independent, date: 2026-11-22, note: "Arena \(lmarena-ai\/leaderboard-dataset\), Max effort" \}/,
    );
    assert.equal(bench.benchmarks.webdev_arena.reference, 1830);
    // Terminal-Bench 4.0 is still tracked: the 4.0 board's values update the independent scores.
    assert.equal(bench.scores["claude-opus-5-5"].terminal_bench_4.value, 65.76);
    assert.equal(bench.scores["gpt-6.2-astra"].terminal_bench_4.note, "tbench.ai, Codex harness, max effort");
    assert.equal(String(bench.as_of), "2026-11-23");
    // Comments survive.
    assert.match(r.benchmarks, /# a new board version is reported, never mixed in/);
    // The result is a valid config.
    assert.deepEqual(validateConfig(buildConfig(parse(r.router), bench)), []);

    const report = reportMarkdown(r);
    assert.match(
      report,
      /\| swe_bench_pro \| `claude-fable-5-2` \| — \| 93 \| vendor \| 2026-11-09 \| llm-stats\.com, self-reported \(anthropic\.com\) \|/,
    );
    assert.match(report, /\| `gemini-4-carbon` \| gemini-4-carbon \| 4 \/ 20 \| 2 \/ 10 \| litellm \|/);
    assert.ok(hasChanges(r));
  });

  it("is idempotent: a second run on its own output changes nothing", async () => {
    const first = await updateData(ROUTER, BENCH, deps());
    const second = await updateData(first.router, first.benchmarks, deps());
    assert.equal(second.router, first.router);
    assert.equal(second.benchmarks, first.benchmarks);
    assert.equal(hasChanges(second), false);
  });

  it("a new board version is a notice with the new values, never mixed into the old benchmark", async () => {
    const r = await updateData(ROUTER, BENCH, deps({}, "Terminal-Bench 4.1"));
    assert.ok(!r.scores.some((s) => s.benchmark === "terminal_bench_4"));
    assert.equal(parse(r.benchmarks).benchmarks.terminal_bench_4.reference, 65.7);
    assert.ok(
      r.notices.some((n) =>
        /terminal_bench_4: tbench\.ai now shows "Terminal-Bench 4\.1".*claude-opus-5-5 65\.76 \(max\)/.test(n),
      ),
    );
    assert.match(reportMarkdown(r), /### Needs a decision/);
  });

  it("an independent score is not replaced by a vendor one; pinned prices are only reported", async () => {
    const bench = BENCH.replace(
      "swe_bench_pro:    { value: 81.3, kind: vendor, date: 2026-09-28 }",
      "swe_bench_pro:    { value: 70.0, kind: independent, date: 2026-09-28 }",
    );
    const router = ROUTER.replace(
      /    family: gemini-4-carbon(\r?\n)/,
      "    family: gemini-4-carbon$1    pinned: [price]$1",
    );
    const r = await updateData(router, bench, deps());
    assert.equal(parse(r.benchmarks).scores["claude-sonnet-5-5"].swe_bench_pro.value, 70);
    assert.ok(r.notices.some((n) => /claude-sonnet-5-5\.swe_bench_pro: .*keeps its independent 70/.test(n)));
    assert.ok(!r.prices.some((p) => p.model === "gemini-4-carbon"));
    assert.ok(
      r.notices.some((n) =>
        /gemini-4-carbon: litellm lists 2 \/ 10, config has 4 \/ 20 \(pinned, not changed\)/.test(n),
      ),
    );
  });

  it("a failing source is reported and the others still update", async () => {
    const r = await updateData(
      ROUTER,
      BENCH,
      deps({
        [TBENCH_URL]: "<html>new layout</html>",
        [arenaUrl("webdev", 0)]: new Error("network down"),
        [LITELLM_URL]: new Error("timeout"),
      }),
    );
    assert.deepEqual(r.errors.sort(), [
      "litellm: timeout",
      "terminal_bench_4 (tbench): no Next.js data in the page (layout changed?)",
      "webdev_arena (arena): network down",
    ]);
    assert.ok(r.scores.some((s) => s.benchmark === "swe_bench_pro"));
    // OpenRouter is used when LiteLLM fails.
    assert.ok(r.prices.some((p) => p.model === "gpt-6.2-astra" && p.source === "openrouter"));
    assert.match(reportMarkdown(r), /### Sources that failed[\s\S]*network down/);
  });

  it("retries a 5xx once (Hugging Face datasets-server)", async () => {
    let n = 0;
    const d = deps();
    const inner = d.fetch;
    d.fetch = (async (url: string, init?: RequestInit) => {
      if (url === arenaUrl("webdev", 0) && n++ === 0) return new Response("", { status: 502 });
      return inner(url, init);
    }) as typeof fetch;
    const r = await updateData(ROUTER, BENCH, d);
    assert.equal(r.sources.find((s) => s.source === "webdev_arena (arena)")?.status, "ok");
  });
});

describe("D6: update-data edge cases", () => {
  it("fills a family key left without scores instead of adding a duplicate", async () => {
    // Hydrogen's only score removed: `gemini-4-hydrogen:` stays as an empty key.
    const bench = BENCH.replace(/\n {4}terminal_bench_4: \{ value: 55\.1[^\n]*/, "");
    const r = await updateData(
      ROUTER,
      bench,
      deps({
        [TBENCH_URL]: tbenchHtml("Terminal-Bench 4.0")
          .replace("GPT-6.2 Astra", "Gemini 4 Hydrogen")
          .replaceAll("OpenAI", "Google"),
      }),
    );
    assert.equal(parse(r.benchmarks).scores["gemini-4-hydrogen"].terminal_bench_4.value, 62.12);
    assert.equal(r.benchmarks.match(/\n {2}gemini-4-hydrogen:/g)?.length, 1);
  });
});

describe("D6: reference policy", () => {
  it("reference: configured follows the best configured model, not a board leader you cannot run", async () => {
    const bench = BENCH.replace(
      "sync: { source: tbench, board: Terminal-Bench 4.0 }",
      "sync: { source: tbench, board: Terminal-Bench 4.0, reference: configured }",
    );
    const r = await updateData(ROUTER, bench, deps());
    // Copilot Fusion (71.21) leads the board; Opus 5.5 (65.76) is the best configured model.
    assert.equal(parse(r.benchmarks).benchmarks.terminal_bench_4.reference, 65.76);
    const leader = await updateData(ROUTER, BENCH, deps());
    assert.equal(parse(leader.benchmarks).benchmarks.terminal_bench_4.reference, 71.21);
  });
});

it("promotes reviewed disabled seed models without importing local provider configuration", async () => {
  const { promoteModels } = await import("../src/updatedata.ts");
  const fragment = {
    models: {
      sample: {
        provider: "codex",
        model: "sample",
        family: "sample",
        pool: "chatgpt-plus",
        enabled: false,
        efforts: ["medium"],
        capabilities: [],
        prior: 0.8,
        price: { input: 1, output: 2 },
        notes: "private note",
      },
    },
  };
  const updated = promoteModels(ROUTER, BENCH, JSON.stringify(fragment));
  assert.equal(parse(updated).models.sample.enabled, false);
  assert.ok(!updated.includes("private note"));
  assert.throws(() => promoteModels(updated, BENCH, JSON.stringify(fragment)));
  assert.throws(() => promoteModels(ROUTER, BENCH, JSON.stringify({ ...fragment, providers: {} })));
});
