// D6: benchmark leaderboards for `npm run update-data`. Every source is parsed defensively: leaderboard pages change
// without notice, so a parser returns rows or throws with a readable reason, and the caller carries on without it.
//   tbench    — tbench.ai leaderboard page; the rows are embedded as JSON in the Next.js payload (self.__next_f).
//   llm-stats — llm-stats.com/benchmarks/<page>; same embedding, rows carry `model_id`, `self_reported`, `verified`.
//   arena     — Arena (arena.ai) blocks scripted access; its leaderboard is published as the Hugging Face dataset
//               lmarena-ai/leaderboard-dataset, read as JSON through datasets-server.huggingface.co.
import type { ScoreKind } from "./types.ts";

export const TBENCH_URL = "https://www.tbench.ai/leaderboard";
export const llmStatsUrl = (page: string) => `https://llm-stats.com/benchmarks/${page}`;
export const arenaUrl = (category: string, offset = 0) =>
  `https://datasets-server.huggingface.co/rows?dataset=lmarena-ai/leaderboard-dataset&config=${encodeURIComponent(category)}&split=latest&offset=${offset}&length=100`;

/** One leaderboard row, already in the benchmark's own scale (percent or Elo). */
export interface BoardRow {
  /** Name as the leaderboard shows it, without the effort suffix. */
  name: string;
  /** Model id when the source has one (llm-stats). */
  id?: string;
  org?: string;
  effort?: string;
  harness?: string;
  score: number;
  kind: ScoreKind;
  /** Date of the result (YYYY-MM-DD). */
  date: string;
  /** Where the number comes from, for the note. */
  via: string;
}

export interface Board {
  /** Leaderboard title as the source states it (version check). */
  title: string;
  rows: BoardRow[];
  otherTitles?: string[];
}

/** Concatenated Next.js flight payload of a page (`self.__next_f.push([1,"…"])`). */
export function nextPayload(html: string): string {
  let out = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) {
    try {
      out += JSON.parse(`"${m[1]}"`);
    } catch {
      /* a chunk that is not a plain string */
    }
  }
  if (!out) throw new Error("no Next.js data in the page (layout changed?)");
  return out;
}

/** Every JSON object in `text` that starts with `prefix` (a regex source matching the object's first characters). */
function objectsAt(text: string, prefix: RegExp): any[] {
  const out: any[] = [];
  for (const m of text.matchAll(new RegExp(prefix.source, "g"))) {
    const obj = decodeAt(text, m.index!);
    if (obj !== undefined) out.push(obj);
  }
  return out;
}

/** Decodes the JSON object starting at `start` (balanced braces, strings respected). */
function decodeAt(text: string, start: number): any {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const isoDay = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : undefined);

/** tbench.ai: the current official Terminal-Bench leaderboard (title includes the version). */
export function parseTbench(html: string): Board {
  const text = nextPayload(html);
  const boards = objectsAt(text, /\{"id":"[0-9a-f-]{36}","package_id"/).filter((o) => typeof o?.title === "string");
  const board = boards[0];
  if (!board) throw new Error("tbench.ai: leaderboard metadata not found (layout changed?)");
  const rows: BoardRow[] = [];
  for (const o of objectsAt(text, /\{"id":"[0-9a-f-]{36}","leaderboard_id"/)) {
    if (o.leaderboard_id !== board.id || o.status !== "display") continue;
    const md = o.metadata ?? {};
    const name = md.model_display?.label;
    const score = o.metrics?.accuracy;
    const date = isoDay(md.date);
    if (typeof name !== "string" || typeof score !== "number" || !date) continue;
    const effort = typeof md.reasoning_effort === "string" ? md.reasoning_effort : undefined;
    const harness = md.agent_display?.label;
    rows.push({ name, org: md.model_org?.label, effort, harness, score, kind: "independent", date, via: "tbench.ai" });
  }
  if (!rows.length) throw new Error("tbench.ai: no leaderboard rows (layout changed?)");
  const otherTitles = [...new Set<string>(boards.map((o) => o.title))].filter((t) => t !== board.title);
  return { title: board.title, rows, ...(otherTitles.length ? { otherTitles } : {}) };
}

/** llm-stats.com benchmark page; scores are fractions there and percent here. */
export function parseLlmStats(html: string, page: string): Board {
  const text = nextPayload(html);
  const rows: BoardRow[] = [];
  const seen = new Set<string>();
  for (const o of objectsAt(text, /\{"rank":\d+,"model_id":"/)) {
    if (typeof o.model_id !== "string" || typeof o.score !== "number" || seen.has(o.model_id)) continue;
    seen.add(o.model_id);
    const date = isoDay(o.verification_date) ?? isoDay(o.announcement_date);
    if (!date) continue;
    const kind: ScoreKind = o.verified === true ? "independent" : "vendor";
    let host = "";
    try {
      host = o.self_reported_source ? new URL(o.self_reported_source).host.replace(/^www\./, "") : "";
    } catch {
      /* not a URL */
    }
    rows.push({
      name: o.model_name ?? o.model_id,
      id: o.model_id,
      org: o.organization_name,
      score: Math.round(o.score * 1000) / 10,
      kind,
      date,
      via: `llm-stats.com${kind === "vendor" ? `, self-reported${host ? ` (${host})` : ""}` : ", verified"}`,
    });
  }
  if (!rows.length) throw new Error(`llm-stats.com/${page}: no leaderboard rows (layout changed?)`);
  return { title: page, rows };
}

/** Arena rows from datasets-server (`category: overall` only); the effort is the "(Max)" suffix of the name. */
export function parseArena(pages: any[], category: string): Board {
  const rows: BoardRow[] = [];
  for (const body of pages) {
    for (const r of Array.isArray(body?.rows) ? body.rows : []) {
      const row = r?.row;
      if (!row || row.category !== "overall" || typeof row.model_name !== "string" || typeof row.rating !== "number")
        continue;
      const date = isoDay(row.leaderboard_publish_date);
      if (!date) continue;
      const m = /^(.*?)\s*\((minimal|low|medium|high|xhigh|max|ultra)\)\s*$/i.exec(row.model_name);
      rows.push({
        name: m ? m[1] : row.model_name,
        org: row.organization,
        effort: m?.[2],
        score: Math.round(row.rating),
        kind: "independent",
        date,
        via: "Arena (lmarena-ai/leaderboard-dataset)",
      });
    }
  }
  if (!rows.length) throw new Error(`Arena ${category}: no rows in the dataset (format changed?)`);
  return { title: category, rows };
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** Family id a leaderboard row stands for: `Opus 5.5` by Anthropic → claude-opus-5-5, `GPT-6.2 Astra` → gpt-6-2-astra. */
export function rowKey(row: Pick<BoardRow, "name" | "id" | "org">): string {
  const s = slug(row.id ?? row.name);
  return /anthropic/i.test(row.org ?? "") && !s.startsWith("claude-") ? `claude-${s}` : s;
}

/** Family ids in the same form (`gpt-6.2-astra` → gpt-6-2-astra). */
export const familyKey = (family: string) => slug(family);

export interface SyncSpec {
  source: "tbench" | "llm-stats" | "arena";
  /** tbench: leaderboard title the config tracks, e.g. "Terminal-Bench 4.0" (a version change is not applied). */
  board?: string;
  /** llm-stats: page slug. */
  page?: string;
  /** arena: dataset config (webdev, text, …). */
  category?: string;
  /**
   * What `reference` follows: `leader` (default) — the top row of the board; `configured` — the best row among the
   * families in config/router.yaml, for boards topped by systems that are not a model you can run (Copilot Fusion).
   */
  reference?: "leader" | "configured";
}

export async function readBoard(spec: SyncSpec, request: (url: string) => Promise<Response>): Promise<Board> {
  if (spec.source === "tbench") return parseTbench(await (await request(TBENCH_URL)).text());
  if (spec.source === "llm-stats") {
    if (!spec.page) throw new Error("sync.page is required for llm-stats");
    return parseLlmStats(await (await request(llmStatsUrl(spec.page))).text(), spec.page);
  }
  if (spec.source === "arena") {
    const category = spec.category ?? "webdev";
    const pages: any[] = [];
    // The leaderboard is sorted by rating; the first pages hold every model worth tracking.
    for (let offset = 0; offset < 300; offset += 100) {
      const body: any = await (await request(arenaUrl(category, offset))).json();
      pages.push(body);
      if (!Array.isArray(body?.rows) || body.rows.length < 100) break;
    }
    return parseArena(pages, category);
  }
  throw new Error(`unknown sync.source '${(spec as any).source}'`);
}

export const noteOf = (r: BoardRow) =>
  [r.via, r.harness ? `${r.harness} harness` : "", r.effort ? `${r.effort} effort` : ""].filter(Boolean).join(", ");

/** Best row per family among the configured families. */
export function bestRows(board: Board, families: string[]): Map<string, BoardRow> {
  const out = new Map<string, BoardRow>();
  const byKey = new Map<string, string | null>();
  for (const f of new Set(families)) {
    const key = familyKey(f);
    byKey.set(key, byKey.has(key) ? null : f);
  }
  for (const r of board.rows) {
    const family = byKey.get(rowKey(r));
    if (!family) continue;
    const prev = out.get(family);
    if (!prev || r.score > prev.score) out.set(family, r);
  }
  return out;
}
