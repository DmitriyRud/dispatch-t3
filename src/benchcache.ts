import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { stamp } from "./state.ts";
import { z } from "zod";
import { bestRows, readBoard, type Board, type SyncSpec } from "./benchdata.ts";
import { publicGet, SourceError, sourceError } from "./publicdata.ts";
import type { RefreshDeps, RefreshReport } from "./refresh.ts";
import type { RouterConfig, BenchmarkDef, ScoreEntry } from "./types.ts";

const row = z.object({
  name: z.string(),
  id: z.string().optional(),
  org: z.string().optional(),
  score: z.number().nonnegative(),
  date: z.iso.date(),
  kind: z.enum(["vendor", "independent"]),
  via: z.string(),
});
const cached = z.object({
  source: z.string(),
  version: z.string(),
  scale: z.enum(["percent", "elo"]),
  reference: z.number().positive(),
  retrieved_at: z.iso.datetime().optional(),
  etag: z.string().optional(),
  rows: z.array(row),
  matches: z.record(z.string(), row.nullable()),
  error: z.string().optional(),
  retry_at: z.number().optional(),
  definitions_for_review: z.array(z.object({ source: z.string(), version: z.string(), reason: z.string() })).optional(),
  review: z.object({ expected: z.string(), observed: z.string(), reason: z.string() }).optional(),
});
type Cached = z.infer<typeof cached>;
type Cache = Record<string, Cached>;
export type BenchmarkStatus = Record<string, Omit<Cached, "rows" | "etag">>;
export const benchmarkPath = (path: string) => path + ".benchmarks.json";

let lastRead: { path: string; stamp: string; data: Cache } | undefined;
function readCache(path: string): Cache {
  const key = stamp(benchmarkPath(path));
  if (lastRead?.path === path && key && key === lastRead.stamp) return lastRead.data;
  const result: Cache = {};
  try {
    const raw = JSON.parse(readFileSync(benchmarkPath(path), "utf8"));
    if (raw.version === 1)
      for (const [k, v] of Object.entries(raw.boards)) {
        const parsed = cached.safeParse(v);
        if (parsed.success && !(k in Object.prototype)) result[k] = parsed.data;
      }
  } catch {
    /* Missing or interrupted initialization is retryable. */
  }
  lastRead = { path, stamp: key, data: result };
  return result;
}
const version = (s: SyncSpec) => s.board ?? s.page ?? s.category ?? (s.source === "arena" ? "webdev" : "");
const compatible = (c: Cached | undefined, b: BenchmarkDef) =>
  !!c && !!b.sync && c.source === b.sync.source && c.version === version(b.sync) && c.scale === b.scale;
const inRange = (n: number, b: BenchmarkDef) =>
  Number.isFinite(n) && (b.scale === "percent" ? n >= 0 && n <= 100 : n > 0 && n <= 5000);

export function applyBenchmarks(path: string | null, defs: RouterConfig["benchmarks"], scores: RouterConfig["scores"]) {
  const status: BenchmarkStatus = {};
  if (!path) return status;
  for (const [k, c] of Object.entries(readCache(path))) {
    const b = defs[k];
    if (!b || !compatible(c, b)) continue;
    const { rows: _rows, etag: _etag, ...summary } = c;
    status[k] = structuredClone(summary);
    for (const [family, r] of Object.entries(c.matches)) {
      if (
        !r ||
        family in Object.prototype ||
        !inRange(r.score, b) ||
        !bestRows({ title: c.version, rows: [r] }, [family]).has(family)
      )
        continue;
      const existing = scores[family]?.[k];
      if (existing && (existing.date >= r.date || (existing.kind === "independent" && r.kind !== "independent")))
        continue;
      const entry: ScoreEntry = { value: r.score, kind: r.kind, date: r.date, note: c.source + " " + c.version };
      (scores[family] ??= {})[k] = entry;
    }
  }
  return status;
}

export const familiesOf = (cfg: RouterConfig) =>
  [...new Set([...cfg.models.map((m) => m.family), ...cfg.catalog.discovery.map((d) => d.family)])].sort();

function pending(c: Cached | undefined, b: BenchmarkDef, families: string[], now: number) {
  if (!c || !compatible(c, b)) return true;
  if (c.retry_at) return now >= c.retry_at;
  return !c.review && families.some((f) => !Object.hasOwn(c.matches, f));
}
export function benchmarksDue(cfg: RouterConfig, path: string, now: Date) {
  const cache = readCache(path);
  return Object.values(cfg.benchmarks).some((b) => b.sync && pending(cache[b.key], b, familiesOf(cfg), now.getTime()));
}

// Called under the refresh lease. Only new families are matched automatically.
// A negative lookup is durable. Daily price maintenance never expires an existing match.
export async function enrichBenchmarks(
  cfg: RouterConfig,
  path: string,
  deps: RefreshDeps,
  report: RefreshReport,
  manual = false,
) {
  const now = deps.now();
  const cache = structuredClone(readCache(path));
  const families = familiesOf(cfg);
  const batches = new Map<string, Promise<{ board: Board; etag?: string }>>();
  let changed = false;
  for (const b of Object.values(cfg.benchmarks)) {
    const spec = b.sync;
    if (!spec) continue;
    const key = b.key;
    const source = "benchmark:" + key;
    const prev = cache[key];
    if (!manual && !pending(prev, b, families, now.getTime())) continue;
    if (prev?.error === "HTTP 429" && (prev.retry_at ?? 0) > now.getTime()) continue;
    const c: Cached = compatible(prev, b)
      ? prev
      : {
          source: spec.source,
          version: version(spec),
          scale: b.scale,
          reference: b.reference,
          rows: [],
          matches: {},
        };
    cache[key] = c;
    changed = true;
    try {
      const stale =
        !c.retrieved_at || now.getTime() - Date.parse(c.retrieved_at) > cfg.catalog_refresh.stale_after_days * 86400000;
      if (manual || stale || c.error || !c.rows.length) {
        const batchKey = JSON.stringify([spec.source, spec.page, spec.category]);
        if (!batches.has(batchKey))
          batches.set(
            batchKey,
            (async () => {
              let etag: string | undefined;
              const unchanged = new Error("unchanged");
              try {
                const board = await readBoard(spec, async (url) => {
                  const res = await publicGet(
                    url,
                    deps.fetch,
                    now,
                    cfg.catalog_sync.timeout_ms,
                    spec.source === "arena" ? undefined : c.etag,
                  );
                  if (res.status === 304 && c.rows.length) throw unchanged;
                  etag = res.headers.get("etag") ?? undefined;
                  return res;
                });
                return { board, etag };
              } catch (e) {
                if (e === unchanged) return { board: { title: c.version, rows: c.rows }, etag: c.etag };
                throw e;
              }
            })(),
          );
        const { board, etag } = await batches.get(batchKey)!;
        if (board.otherTitles)
          c.definitions_for_review = board.otherTitles
            .filter((title) => !Object.values(cfg.benchmarks).some((d) => d.sync?.board === title))
            .map((version) => ({
              source: spec.source,
              version,
              reason: "Configure normalization and task weights before use",
            }));
        if (
          board.title !== c.version ||
          (b.scale === "elo") !== (spec.source === "arena") ||
          board.rows.some((r) => !inRange(r.score, b))
        ) {
          c.review = {
            expected: c.version,
            observed: board.title,
            reason: "Check version, scale, normalization and task weights",
          };
          delete c.error;
          delete c.retry_at;
          report.warnings.push(source + " requires review");
          continue;
        }
        c.rows = z.array(row).min(1).parse(board.rows);
        c.retrieved_at = now.toISOString();
        c.etag = etag;
        c.reference = b.reference;
        delete c.review;
      }
      const matches = bestRows({ title: c.version, rows: c.rows }, families);
      for (const family of families) {
        if (!manual && Object.hasOwn(c.matches, family)) continue;
        const result = matches.get(family);
        const old = c.matches[family];
        if (
          !old ||
          (result && result.date >= old.date && !(old.kind === "independent" && result.kind !== "independent"))
        )
          c.matches[family] = result ? row.parse(result) : null;
      }
      delete c.retry_at;
      delete c.error;
      report.sources.push({ source, status: "ok", entries: matches.size });
    } catch (e) {
      c.error = sourceError(e);
      c.retry_at = Math.max(
        now.getTime() + cfg.catalog_refresh.retry_after_error_hours * 3600000,
        e instanceof SourceError ? (e.retryAt ?? 0) : 0,
      );
      report.sources.push({ source, status: "error", error: c.error });
    }
  }
  if (changed) {
    const dest = benchmarkPath(path);
    const tmp = dest + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify({ version: 1, boards: cache }), { mode: 0o600 });
    renameSync(tmp, dest);
  }
}
