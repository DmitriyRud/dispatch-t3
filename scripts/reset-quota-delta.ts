// Clears `quota_delta` of closed attempts whose observed quota drop is not their own (e.g. it covers other usage
// of the same subscription), so it no longer feeds pool budget calibration. No other field is changed.
// Usage: npm run reset-quota-delta -- --attempt <id> [--attempt <id> ...] [--apply] [--dry-run] [--state-dir <dir>]
// <id> is an attempt id (`<decision_id>#<n>`) or the decision id of a decision with a single executor attempt.
// Dry-run is the default and opens the database read-only; pass `--apply` to write changes.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig, resolvePaths } from "../src/config.ts";
import { calibratePoolBudgets, type ForecastAttemptRow } from "../src/forecast.ts";

const USAGE =
  "Usage: npm run reset-quota-delta -- --attempt <id> [--attempt <id> ...] [--apply] [--dry-run] [--state-dir <dir>]";

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const ids: string[] = [];
let stateDirArg: string | undefined;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--attempt" || a === "--state-dir") {
    const value = args[++i];
    if (!value || value.startsWith("-")) fail(`Missing value for ${a}\n${USAGE}`, 2);
    if (a === "--attempt") ids.push(value);
    else stateDirArg = value;
    continue;
  }
  if (a !== "--apply" && a !== "--dry-run") fail(`Unknown option: ${a}\n${USAGE}`, 2);
}
if (!ids.length) fail(`Pass at least one --attempt <id>\n${USAGE}`, 2);

const apply = args.includes("--apply") && !args.includes("--dry-run");
const dbPath = join(stateDirArg ?? resolvePaths().stateDir, "dispatch.db");
if (!existsSync(dbPath)) fail(`No database at ${dbPath}`);

interface Row extends ForecastAttemptRow {
  attempt_id: string;
  decision_id: string;
  role: string;
  model_key: string;
  outcome: string | null;
}

const cfg = await loadConfig();
// Not `Store`: opening it runs migrations and writes, which a dry-run must not do.
const db = new DatabaseSync(dbPath, { readOnly: !apply, timeout: 5000 });
const readRows = () =>
  db
    .prepare(
      `SELECT attempt_id, decision_id, role, model_key, effort, pool, created_at, finished_at, outcome,
              api_usd, actual_tokens, quota_delta, NULL AS size
       FROM attempts`,
    )
    .all() as unknown as Row[];

function resolve(rows: Row[], id: string): Row {
  const exact = rows.find((r) => r.attempt_id === id);
  const matches = exact ? [exact] : rows.filter((r) => r.decision_id === id && r.role === "executor");
  if (!matches.length) fail(`Attempt not found: ${id}`);
  if (matches.length > 1) {
    fail(`${id} has several attempts, pass one of: ${matches.map((r) => r.attempt_id).join(", ")}`);
  }
  const [row] = matches;
  if (row.outcome === null) fail(`Attempt is not closed: ${row.attempt_id}`);
  return row;
}

/** Budgets over the same rows as `Store.forecastAttempts`: finished executor attempts. */
const budgets = (rows: Row[]) =>
  calibratePoolBudgets(
    cfg,
    rows.filter((r) => r.role === "executor" && r.outcome !== null),
  );

try {
  // The write lock is taken before reading, so the printed values are the ones being replaced.
  if (apply) db.exec("BEGIN IMMEDIATE");
  const rows = readRows();
  const targets = new Map(ids.map((id) => resolve(rows, id)).map((r) => [r.attempt_id, r]));

  console.log(`state: ${dbPath}\n\nCurrent values:`);
  for (const r of targets.values()) {
    console.log(
      `  ${r.attempt_id} ${r.model_key}@${r.effort} pool=${r.pool} outcome=${r.outcome} ` +
        `api_usd=${r.api_usd} quota_delta=${r.quota_delta} -> null`,
    );
  }

  const before = budgets(rows);
  const after = budgets(rows.map((r) => (targets.has(r.attempt_id) ? { ...r, quota_delta: null } : r)));
  console.log("\nPool budgets (USD), current -> after reset:");
  for (const [pool, b] of Object.entries(before)) {
    const a = after[pool];
    console.log(
      `  ${pool}: effective ${b.effective_usd} -> ${a.effective_usd}, observed ${b.observed_usd} -> ${a.observed_usd}, ` +
        `samples ${b.samples} -> ${a.samples}, config ${b.config_usd}`,
    );
  }

  if (apply) {
    const update = db.prepare("UPDATE attempts SET quota_delta = NULL WHERE attempt_id = ? AND outcome IS NOT NULL");
    let updated = 0;
    for (const id of targets.keys()) updated += Number(update.run(id).changes);
    db.exec("COMMIT");
    console.log(`\napplied: updated ${updated} attempt(s)`);
  } else {
    console.log("\ndry-run (no changes written; pass --apply to execute)");
  }
} finally {
  // Closing rolls back a transaction that was not committed.
  db.close();
}
