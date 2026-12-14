// Run directly with Node. Timings cover the local reconciliation pass and effective
// config rebuild, excluding network and quota sync. Remote responses are synthetic.
import { statSync } from "node:fs";
import { maybeRefreshCatalog, refreshStatePath } from "../src/autorefresh.ts";
import { benchmarkPath } from "../src/benchcache.ts";
import { reconcileLocal } from "../src/refresh.ts";
import { sample, scenario } from "./helpers/discovery.ts";

const t = scenario();
const results = [];
let previous = 0;
for (const [phase, models] of [
  ["cold", [sample()]],
  ["unchanged", [sample()]],
  ["incremental", [sample(), sample("sample-2")]],
] as const) {
  const start = performance.now();
  const cfg = t.load();
  const local = reconcileLocal(cfg, t.path, [...models], t.deps);
  const effective = local.changed ? t.load() : cfg;
  const elapsed = performance.now() - start;
  const synchronous = t.calls.length;
  await maybeRefreshCatalog(effective, t.path, t.deps).done;
  const bytes = [t.path, benchmarkPath(t.path), refreshStatePath(t.path)].reduce((n, p) => n + statSync(p).size, 0);
  results.push({
    phase,
    local_ms: Number(elapsed.toFixed(2)),
    synchronous_http: synchronous,
    background_http: t.calls.splice(0).length - synchronous,
    catalog_bytes: statSync(t.path).size,
    total_json_bytes: bytes,
    growth_bytes: bytes - previous,
  });
  previous = bytes;
}
console.table(results);
