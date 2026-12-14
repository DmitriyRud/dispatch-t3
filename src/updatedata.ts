// D6: `npm run update-data` — proposes changes to config/router.yaml (API price seeds) and config/benchmarks.yaml
// (leaderboard scores, references) for a reviewed PR. Unlike the catalog (D1–D5), this edits the YAML, but only as
// a proposal: the weekly GitHub Action opens a PR and a person merges it.
// Edits are made in place by node position, so the diff shows only the changed numbers and comments survive.
// A failing source is reported in the PR body and never stops the others.
import { stringify, parseDocument, isMap, isPair, type Document } from "yaml";
import { readBoard, noteOf, bestRows, type Board, type SyncSpec } from "./benchdata.ts";
export type { SyncSpec } from "./benchdata.ts";
import { buildConfig, validateConfig } from "./config.ts";
import { readCatalog } from "./catalog.ts";
import { LITELLM_URL, OPENROUTER_URL, parseLiteLLM, parseOpenRouter, sourceIds, type Price } from "./refresh.ts";
import { PRICE_SOURCES, type PriceSource, type ScoreKind } from "./types.ts";

export interface UpdateDeps {
  fetch: typeof fetch;
  now(): Date;
  timeoutMs: number;
}

export interface ScoreChange {
  benchmark: string;
  family: string;
  from?: { value: number; kind: string; date: string };
  to: { value: number; kind: ScoreKind; date: string; note: string };
}

export interface PriceChange {
  model: string;
  keys: string[];
  from: Price;
  to: Price;
  source: PriceSource;
  note?: string;
}

export interface UpdateResult {
  router: string;
  benchmarks: string;
  prices: PriceChange[];
  scores: ScoreChange[];
  references: Array<{ benchmark: string; from: number; to: number; leader: string }>;
  /** Things a person should look at that the script deliberately did not change (version switch, kept scores). */
  notices: string[];
  errors: string[];
  sources: Array<{ source: string; status: "ok" | "error"; rows?: number }>;
}

// ---------- in-place YAML edits ----------

interface Edit {
  start: number;
  end: number;
  text: string;
  /** Among insertions at the same position, lower goes first (a line of the last family before new family blocks). */
  order?: number;
}

/** Applies edits from the end; insertions at the same position go by `order`, then by the order they were made. */
function applyEdits(text: string, edits: Edit[]): string {
  let out = text;
  const order = edits
    .map((e, i) => ({ e, i }))
    .sort((a, b) => b.e.start - a.e.start || (b.e.order ?? 0) - (a.e.order ?? 0) || b.i - a.i);
  for (const { e } of order) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

const num = (n: number) => String(Math.round(n * 1000) / 1000);
const quote = (s: string) => JSON.stringify(s);
/** Prices as the YAML writes them: `2.0`, `0.75`. */
const priceNum = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : num(n));
const flowScore = (s: ScoreChange["to"]) =>
  `{ value: ${num(s.value)}, kind: ${s.kind}, date: ${s.date}, note: ${quote(s.note)} }`;

/** Value node range [start, end) at `path`, or undefined. */
function rangeAt(doc: Document, path: string[]): [number, number] | undefined {
  const node = doc.getIn(path, true) as any;
  return node?.range ? [node.range[0], node.range[1]] : undefined;
}

/** End of the last line of the map at `path` and the indentation of its keys (for inserting a sibling line). */
function lastPairEnd(
  doc: Document,
  path: string[],
  text: string,
): { end: number; indent: string; keyWidth?: number } | undefined {
  const map = doc.getIn(path, true);
  if (!isMap(map) || !map.items.length) return undefined;
  const first = map.items[0];
  const last = map.items[map.items.length - 1];
  if (!isPair(first) || !isPair(last)) return undefined;
  const keyStart = (first.key as any)?.range?.[0];
  const valueEnd = (last.value as any)?.range?.[1];
  if (typeof keyStart !== "number" || typeof valueEnd !== "number") return undefined;
  const lineStart = text.lastIndexOf("\n", keyStart) + 1;
  // Insert after the last line with content (keeping its trailing comment), not after trailing blank lines.
  let p = valueEnd;
  while (p > 0 && /\s/.test(text[p - 1])) p--;
  const lineEnd = text.indexOf("\n", p);
  // Siblings aligned like `swe_bench_pro:    { … }`: width from the first key to its value.
  const valueStart = (first.value as any)?.range?.[0];
  const sameLine = typeof valueStart === "number" && !text.slice(keyStart, valueStart).includes("\n");
  return {
    end: lineEnd === -1 ? text.length : lineEnd,
    indent: text.slice(lineStart, keyStart),
    keyWidth: sameLine ? valueStart - keyStart : undefined,
  };
}

/** End of the line of key `key` (whose value is empty) in the map at `path`, and the key's indentation. */
function emptyKeyEnd(
  doc: Document,
  path: string[],
  key: string,
  text: string,
): { end: number; indent: string } | undefined {
  const map = doc.getIn(path, true);
  if (!isMap(map)) return undefined;
  const pair = map.items.find((p) => isPair(p) && String((p.key as any)?.value) === key);
  const range = (pair?.key as any)?.range;
  if (!range) return undefined;
  const lineStart = text.lastIndexOf("\n", range[0]) + 1;
  const lineEnd = text.indexOf("\n", range[1]);
  return { end: lineEnd === -1 ? text.length : lineEnd, indent: text.slice(lineStart, range[0]) };
}

// ---------- sources ----------

/** GET with one retry on a 5xx answer or a network error (Hugging Face datasets-server returns 502 at times). */
async function get(deps: UpdateDeps, url: string, retries = 1): Promise<Response> {
  try {
    const res = await deps.fetch(url, {
      headers: { "User-Agent": "dispatch-t3 update-data" },
      signal: AbortSignal.timeout(deps.timeoutMs),
    });
    if (res.status >= 500 && retries > 0) return get(deps, url, retries - 1);
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return res;
  } catch (e) {
    if (retries > 0 && !(e as Error).message.startsWith("HTTP ")) return get(deps, url, retries - 1);
    throw e;
  }
}

// ---------- main ----------

export async function updateData(
  routerText: string,
  benchText: string,
  deps: UpdateDeps,
  opts: { priceSources?: PriceSource[] } = {},
): Promise<UpdateResult> {
  const today = deps.now().toISOString().slice(0, 10);
  const routerDoc = parseDocument(routerText);
  const benchDoc = parseDocument(benchText);
  const raw = routerDoc.toJS();
  const bench = benchDoc.toJS();
  const result: UpdateResult = {
    router: routerText,
    benchmarks: benchText,
    prices: [],
    scores: [],
    references: [],
    notices: [],
    errors: [],
    sources: [],
  };
  const routerEdits: Edit[] = [];
  const benchEdits: Edit[] = [];

  // ---- prices (router.yaml seeds) ----
  const priority: PriceSource[] = opts.priceSources ?? raw.catalog_sync?.price_sources ?? [...PRICE_SOURCES];
  const fetched: Partial<Record<PriceSource, Map<string, Price>>> = {};
  await Promise.all(
    priority.map(async (src) => {
      try {
        const url = src === "litellm" ? LITELLM_URL : OPENROUTER_URL;
        const body = await (await get(deps, url)).json();
        const map = src === "litellm" ? parseLiteLLM(body) : parseOpenRouter(body);
        if (!map.size) throw new Error("no prices in the response");
        fetched[src] = map;
        result.sources.push({ source: src, status: "ok", rows: map.size });
      } catch (e) {
        result.sources.push({ source: src, status: "error" });
        result.errors.push(`${src}: ${(e as Error).message}`);
      }
    }),
  );
  const byModel = new Map<string, Array<[string, any]>>();
  for (const [key, m] of Object.entries<any>(raw.models ?? {}))
    byModel.set(m.model, [...(byModel.get(m.model) ?? []), [key, m]]);
  for (const [model, entries] of byModel) {
    const [, first] = entries[0];
    const ids = sourceIds({ model, source_ids: first.source_ids });
    const winner = priority.find((s) => fetched[s] && ids[s] && fetched[s]!.has(ids[s]!));
    if (!winner) continue;
    const price = fetched[winner]!.get(ids[winner]!)!;
    for (const [key, m] of entries) {
      const pinned = Array.isArray(m.pinned) ? m.pinned : m.pinned ? [m.pinned] : [];
      const current = m.price;
      if (!current || typeof current.input !== "number" || typeof current.output !== "number") continue;
      const same = Math.abs(current.input - price.input) < 1e-9 && Math.abs(current.output - price.output) < 1e-9;
      if (same) continue;
      if (pinned.includes("price")) {
        result.notices.push(
          `${key}: ${winner} lists ${price.input} / ${price.output}, config has ${current.input} / ${current.output} (pinned, not changed)`,
        );
        continue;
      }
      const promo = m.promo;
      if (
        promo &&
        String(promo.until) >= today &&
        Math.abs(promo.price?.input - price.input) < 1e-9 &&
        Math.abs(promo.price?.output - price.output) < 1e-9
      )
        continue;
      const range = rangeAt(routerDoc, ["models", key, "price"]);
      if (!range) continue;
      routerEdits.push({
        start: range[0],
        end: range[1],
        text: `{ input: ${priceNum(price.input)}, output: ${priceNum(price.output)} }`,
      });
      const existing = result.prices.find((p) => p.model === model);
      if (existing) existing.keys.push(key);
      else
        result.prices.push({
          model,
          keys: [key],
          from: { input: current.input, output: current.output },
          to: price,
          source: winner,
        });
    }
  }

  // ---- benchmarks ----
  const families = [...new Set(Object.values<any>(raw.models ?? {}).map((m) => String(m.family ?? m.model)))];
  let benchChanged = false;
  // Families without a block in benchmarks.yaml get one; later benchmarks of the same run append to it.
  const pendingFamilies = new Map<string, Edit & { indent: string }>();
  for (const [bkey, b] of Object.entries<any>(bench.benchmarks ?? {})) {
    const spec: SyncSpec | undefined = b?.sync;
    if (!spec) continue;
    const label = `${bkey} (${spec.source})`;
    let board: Board;
    try {
      board = await readBoard(spec, (url) => get(deps, url));
      result.sources.push({ source: label, status: "ok", rows: board.rows.length });
    } catch (e) {
      result.sources.push({ source: label, status: "error" });
      result.errors.push(`${label}: ${(e as Error).message}`);
      continue;
    }
    const best = bestRows(board, families);
    if (spec.board && board.title !== spec.board) {
      const values = [...best].map(([f, r]) => `${f} ${num(r.score)}${r.effort ? ` (${r.effort})` : ""}`).join(", ");
      result.notices.push(
        `${bkey}: tbench.ai now shows "${board.title}", the config tracks "${spec.board}"; scores of different versions are not comparable, so nothing was changed. ` +
          `To switch, add a benchmark for the new version in config/benchmarks.yaml (sync.board: "${board.title}") and reweigh task_benchmarks. ` +
          `Current values for your models: ${values || "none"}.`,
      );
      continue;
    }
    let changed = false;
    for (const [family, row] of best) {
      const cur = bench.scores?.[family]?.[bkey];
      const to = { value: row.score, kind: row.kind, date: row.date, note: noteOf(row) };
      if (cur) {
        const sameValue = Math.abs(Number(cur.value) - row.score) < (b.scale === "elo" ? 0.5 : 0.05);
        if (sameValue && cur.kind === row.kind) continue;
        if (cur.kind === "independent" && row.kind !== "independent") {
          result.notices.push(
            `${family}.${bkey}: ${row.via} has ${num(row.score)} (${row.kind}), the config keeps its independent ${cur.value}`,
          );
          continue;
        }
        const range = rangeAt(benchDoc, ["scores", family, bkey]);
        if (!range) continue;
        benchEdits.push({ start: range[0], end: range[1], text: flowScore(to) });
        result.scores.push({
          benchmark: bkey,
          family,
          from: { value: Number(cur.value), kind: String(cur.kind), date: String(cur.date) },
          to,
        });
      } else if (pendingFamilies.has(family)) {
        const e = pendingFamilies.get(family)!;
        e.text += `\n${e.indent}  ${bkey}: ${flowScore(to)}`;
        result.scores.push({ benchmark: bkey, family, to });
      } else if (bench.scores && family in bench.scores && !bench.scores[family]) {
        // A family key without scores (`gemini-4-hydrogen:` left empty): fill it instead of adding a second one.
        const at = emptyKeyEnd(benchDoc, ["scores"], family, benchText);
        if (!at) continue;
        const e = { start: at.end, end: at.end, text: `\n${at.indent}  ${bkey}: ${flowScore(to)}`, indent: at.indent };
        benchEdits.push(e);
        pendingFamilies.set(family, e);
        result.scores.push({ benchmark: bkey, family, to });
      } else if (bench.scores?.[family]) {
        const at = lastPairEnd(benchDoc, ["scores", family], benchText);
        if (!at) continue;
        const key = at.keyWidth ? `${bkey}:`.padEnd(at.keyWidth - 1) + " " : `${bkey}: `;
        benchEdits.push({ start: at.end, end: at.end, text: `\n${at.indent}${key}${flowScore(to)}` });
        result.scores.push({ benchmark: bkey, family, to });
      } else {
        const at = lastPairEnd(benchDoc, ["scores"], benchText);
        if (!at) continue;
        const e = {
          start: at.end,
          end: at.end,
          text: `\n${at.indent}${family}:\n${at.indent}  ${bkey}: ${flowScore(to)}`,
          indent: at.indent,
          order: 1,
        };
        benchEdits.push(e);
        pendingFamilies.set(family, e);
        result.scores.push({ benchmark: bkey, family, to });
      }
      changed = true;
    }
    const pool = spec.reference === "configured" ? [...best.values()] : board.rows;
    if (!pool.length) {
      result.notices.push(`${bkey}: no configured model on the board; reference left as is`);
      continue;
    }
    const leader = pool.reduce((a, r) => (r.score > a.score ? r : a));
    if (Math.abs(Number(b.reference) - leader.score) >= (b.scale === "elo" ? 0.5 : 0.05)) {
      const range = rangeAt(benchDoc, ["benchmarks", bkey, "reference"]);
      if (range) {
        benchEdits.push({ start: range[0], end: range[1], text: num(leader.score) });
        result.references.push({
          benchmark: bkey,
          from: Number(b.reference),
          to: leader.score,
          leader: `${leader.name}${leader.effort ? ` (${leader.effort})` : ""}`,
        });
        changed = true;
      }
    }
    if (changed) {
      const range = rangeAt(benchDoc, ["benchmarks", bkey, "as_of"]);
      if (range) benchEdits.push({ start: range[0], end: range[1], text: today });
      benchChanged = true;
    }
  }
  if (benchChanged) {
    const range = rangeAt(benchDoc, ["as_of"]);
    if (range) benchEdits.push({ start: range[0], end: range[1], text: today });
  }

  result.router = applyEdits(routerText, routerEdits);
  result.benchmarks = applyEdits(benchText, benchEdits);
  // Never propose a config the router would reject (or YAML that does not parse cleanly, e.g. a duplicate key).
  for (const [name, text] of [
    ["router.yaml", result.router],
    ["benchmarks.yaml", result.benchmarks],
  ] as const) {
    const errs = parseDocument(text).errors;
    if (errs.length) throw new Error(`the updated ${name} is not valid YAML: ${errs.map((e) => e.message).join("; ")}`);
  }
  const check = validateConfig(
    buildConfig(
      parseDocument(result.router).toJS(),
      parseDocument(result.benchmarks).toJS(),
      readCatalog(null),
      deps.now(),
    ),
  );
  if (check.length) throw new Error(`the updated config does not validate:\n- ${check.join("\n- ")}`);
  return result;
}

/** PR body: every changed number with its source and kind, then notices and source errors. */
export function reportMarkdown(r: UpdateResult): string {
  const lines: string[] = [
    "## Weekly data update",
    "",
    "Generated by `npm run update-data`. Review every number before merging; `prior`, effort curves and `task_benchmarks` weights stay manual.",
    "",
  ];
  if (r.prices.length) {
    lines.push(
      "### API prices (config/router.yaml, $/1M tokens)",
      "",
      "| Model | Keys | Was | Now | Source |",
      "|---|---|---|---|---|",
    );
    for (const p of r.prices)
      lines.push(
        `| \`${p.model}\` | ${p.keys.join(", ")} | ${p.from.input} / ${p.from.output} | ${p.to.input} / ${p.to.output} | ${p.source} |`,
      );
    lines.push("");
  }
  if (r.scores.length || r.references.length) {
    lines.push("### Benchmarks (config/benchmarks.yaml)", "");
    if (r.references.length) {
      lines.push("| Benchmark | Reference was | Now | Leader |", "|---|---|---|---|");
      for (const x of r.references) lines.push(`| ${x.benchmark} | ${x.from} | ${num(x.to)} | ${x.leader} |`);
      lines.push("");
    }
    if (r.scores.length) {
      lines.push("| Benchmark | Family | Was | Now | Kind | Date | Source |", "|---|---|---|---|---|---|---|");
      for (const s of r.scores)
        lines.push(
          `| ${s.benchmark} | \`${s.family}\` | ${s.from ? `${s.from.value} (${s.from.kind})` : "—"} | ${num(s.to.value)} | ${s.to.kind} | ${s.to.date} | ${s.to.note} |`,
        );
      lines.push("");
    }
  }
  if (!r.prices.length && !r.scores.length && !r.references.length) lines.push("No changes.", "");
  if (r.notices.length) lines.push("### Needs a decision", "", ...r.notices.map((n) => `- ${n}`), "");
  if (r.errors.length)
    lines.push("### Sources that failed (their data was left as is)", "", ...r.errors.map((e) => `- ${e}`), "");
  lines.push(
    "### Sources",
    "",
    ...r.sources.map((s) => `- ${s.source}: ${s.status}${s.rows !== undefined ? ` (${s.rows} rows)` : ""}`),
    "",
  );
  return lines.join("\n");
}

export const hasChanges = (r: UpdateResult) => r.prices.length + r.scores.length + r.references.length > 0;

// Reviewed public model fragments only. Never read the runtime catalog, import an
// account, enable a model, or replace a seed during promotion.
export function promoteModels(routerText: string, benchText: string, fragment: string): string {
  const router = parseDocument(routerText);
  const doc = parseDocument(fragment);
  const raw = router.toJS();
  const proposal = doc.toJS();
  if (doc.errors.length || !proposal?.models || Object.keys(proposal).some((k) => k !== "models"))
    throw new Error("Expected a reviewed models-only seed fragment");
  const at = lastPairEnd(router, ["models"], routerText);
  if (!at) throw new Error("Missing seed models");
  const entries = Object.entries<any>(proposal.models);
  if (!entries.length) throw new Error("No models to promote");
  const safe = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
  const publicModels: Record<string, unknown> = {};
  for (const [key, m] of entries) {
    if (
      !safe.test(key) ||
      key in raw.models ||
      typeof m?.model !== "string" ||
      !m.model.split("/").every((s: string) => safe.test(s)) ||
      typeof m.family !== "string" ||
      !safe.test(m.family) ||
      !Object.hasOwn(raw.providers, m.provider) ||
      !Object.hasOwn(raw.pools, m.pool) ||
      m.enabled !== false ||
      !(m.price?.input > 0 && m.price?.output > 0) ||
      !Array.isArray(m.efforts) ||
      !Array.isArray(m.capabilities) ||
      typeof m.prior !== "number" ||
      Object.values<any>(raw.models).some((x) => x.provider === m.provider && x.model === m.model)
    )
      throw new Error("Expected a unique disabled public model with explicit metadata and existing provider and pool");
    publicModels[key] = {
      provider: m.provider,
      model: m.model,
      family: m.family,
      pool: m.pool,
      enabled: false,
      prior: m.prior,
      efforts: m.efforts,
      capabilities: m.capabilities,
      price: { input: m.price.input, output: m.price.output },
    };
  }
  const lines = stringify(publicModels)
    .trimEnd()
    .split("\n")
    .map((line) => at.indent + line);
  const next = applyEdits(routerText, [{ start: at.end, end: at.end, text: "\n" + lines.join("\n") }]);
  if (validateConfig(buildConfig(parseDocument(next).toJS(), parseDocument(benchText).toJS())).length)
    throw new Error("Seed validation failed");
  return next;
}
