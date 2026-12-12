// Proposes updates of config/router.yaml (API price seeds) and config/benchmarks.yaml (leaderboard scores) and
// writes a Markdown report with the source and kind of every changed number.
// Usage: npm run update-data [-- --report report.md] [-- --dry-run]
// The weekly GitHub Action (.github/workflows/update-data.yml) runs it and opens a PR with the changes.
import { readFileSync, writeFileSync } from "node:fs";
import { resolvePaths } from "../src/config.ts";
import { hasChanges, reportMarkdown, updateData } from "../src/updatedata.ts";

const args = process.argv.slice(2);
const USAGE = "Usage: npm run update-data [-- --report report.md] [-- --dry-run]";
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
// Unknown flags must not fall through to a real run that rewrites the config files.
const unknown = args.filter(
  (a, i) => a.startsWith("-") && a !== "--dry-run" && a !== "--report" && args[i - 1] !== "--report",
);
if (unknown.length) {
  console.error(`Unknown option: ${unknown.join(" ")}\n${USAGE}`);
  process.exit(2);
}
const reportPath = args.includes("--report") ? args[args.indexOf("--report") + 1] : undefined;
const dryRun = args.includes("--dry-run");

try {
  const paths = resolvePaths();
  const router = readFileSync(paths.config, "utf8");
  const benchmarks = readFileSync(paths.benchmarks, "utf8");
  const result = await updateData(router, benchmarks, {
    fetch: globalThis.fetch,
    now: () => new Date(),
    timeoutMs: 30_000,
  });
  const report = reportMarkdown(result);
  if (!dryRun) {
    if (result.router !== router) writeFileSync(paths.config, result.router);
    if (result.benchmarks !== benchmarks) writeFileSync(paths.benchmarks, result.benchmarks);
  }
  if (reportPath) writeFileSync(reportPath, report);
  console.log(report);
  console.error(
    hasChanges(result)
      ? dryRun
        ? "changes found (dry run, files not written)"
        : "config files updated"
      : "no changes",
  );
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
