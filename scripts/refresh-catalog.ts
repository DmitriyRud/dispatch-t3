// Refreshes the catalog overlay (API prices, Codex models and effort levels) and prints what changed.
// Usage: npm run refresh-catalog   (writes DISPATCH_CATALOG or <state dir>/catalog.json; never edits config/*.yaml)
import { loadConfig, resolvePaths } from "../src/config.ts";
import { runRefresh } from "../src/autorefresh.ts";

try {
  const report = await runRefresh(await loadConfig(), resolvePaths().catalog, "manual");
  console.log(`catalog: ${report.catalog}`);
  for (const s of report.sources)
    console.log(`  ${s.source}: ${s.status === "ok" ? `ok (${s.entries})` : `ERROR ${s.error}`}`);
  console.log(report.changed.length ? "changed:" : "no changes");
  for (const c of report.changed)
    console.log(`  ${c.id} ${c.field}: ${JSON.stringify(c.from ?? null)} → ${JSON.stringify(c.to)} (${c.source})`);
  for (const d of report.disagreements)
    console.log(`sources disagree: ${d.model} ${d.field} ${JSON.stringify(d.values)}`);
  for (const m of report.missing) console.log(`not listed: ${m.model} in ${m.source}`);
  const cfg = await loadConfig();
  for (const w of cfg.catalog.warnings) console.warn(`warning: ${w}`);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
