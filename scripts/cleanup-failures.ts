// Reclassifies historical technical/external failures in dispatch.db from `failure` to `blocked`.
// Usage: npm run cleanup-failures [-- --dry-run] [-- --apply] [-- --state-dir <dir>] [-- --jsonl <file>] [-- --json]
// Dry-run is the default; pass `--apply` to write changes.
import { appendFileSync, writeFileSync } from "node:fs";
import { resolvePaths } from "../src/config.ts";
import { cleanupTechnicalFailures } from "../src/learning.ts";
import { Store } from "../src/store.ts";

const args = process.argv.slice(2);
const USAGE =
  "Usage: npm run cleanup-failures [-- --dry-run] [-- --apply] [-- --state-dir <dir>] [-- --jsonl <file>] [-- --json]";

if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const VALUE_FLAGS = new Set(["--state-dir", "--jsonl"]);
const BOOL_FLAGS = new Set(["--dry-run", "--apply", "--json"]);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (VALUE_FLAGS.has(a)) {
    if (!args[i + 1] || args[i + 1].startsWith("-")) {
      console.error(`Missing value for ${a}\n${USAGE}`);
      process.exit(2);
    }
    i++;
    continue;
  }
  if (BOOL_FLAGS.has(a)) continue;
  console.error(`Unknown option: ${a}\n${USAGE}`);
  process.exit(2);
}

const apply = args.includes("--apply") && !args.includes("--dry-run");
const asJson = args.includes("--json");
const stateDir = args.includes("--state-dir") ? args[args.indexOf("--state-dir") + 1] : resolvePaths().stateDir;
const jsonlPath = args.includes("--jsonl") ? args[args.indexOf("--jsonl") + 1] : undefined;

if (jsonlPath) writeFileSync(jsonlPath, "", "utf8");

const store = new Store(stateDir);
try {
  const report = cleanupTechnicalFailures(store, {
    dryRun: !apply,
    onItem(item) {
      if (jsonlPath) appendFileSync(jsonlPath, JSON.stringify(item) + "\n", "utf8");
      if (!asJson) {
        console.log(
          `${apply ? "[reclassified]" : "[match]"} ${item.attempt_id} ${item.created_at.slice(0, 10)} ` +
            `${item.model_key}@${item.effort} (${item.task_type}/${item.risk}) -> blocked [${item.category}]`,
        );
      }
    },
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `\nstate: ${store.dbPath}\n` +
        `mode:  ${report.dry_run ? "dry-run (no changes written; pass --apply to execute)" : "applied"}\n` +
        `scanned failures: ${report.scanned_failures} · matched technical: ${report.matched_technical} · ` +
        `updated: ${report.updated} · kept as failure: ${report.kept_as_failure}`,
    );
    const cats = Object.entries(report.by_category);
    if (cats.length) {
      console.log("categories: " + cats.map(([k, v]) => `${k}=${v}`).join(", "));
    }
  }
} finally {
  store.close();
}
