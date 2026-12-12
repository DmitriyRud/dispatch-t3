// Prints recommendations for a few sample tasks using the repository config (no MCP needed).
// By default runs in isolated mode with no dependency on ~/.dispatch-t3.
// Honors DISPATCH_STATE_DIR (or ROUTER_STATE_DIR) when set; pass --local-state to read ~/.dispatch-t3.
// Usage: npm run demo [-- --local-state]
//        DISPATCH_STATE_DIR=$(mktemp -d) npm run demo
import { loadConfig } from "../src/config.ts";
import { recommend } from "../src/router.ts";
import { poolStatuses } from "../src/store.ts";
import type { TaskInput } from "../src/types.ts";

const args = process.argv.slice(2);
const USAGE = "Usage: npm run demo [-- --local-state]";

if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

for (const a of args) {
  if (a === "--local-state") continue;
  console.error(`Unknown option: ${a}\n${USAGE}`);
  process.exit(2);
}

const useLocalState = args.includes("--local-state");
const explicitStateDir = process.env.DISPATCH_STATE_DIR ?? process.env.ROUTER_STATE_DIR;
const cfg = await loadConfig(explicitStateDir || useLocalState ? {} : { catalog: null });
const now = new Date();
const pools = poolStatuses(cfg, { pools: {} }, now);

const modeLabel = explicitStateDir
  ? `isolated via DISPATCH_STATE_DIR (${explicitStateDir})`
  : useLocalState
    ? "local state (~/.dispatch-t3)"
    : "isolated (no ~/.dispatch-t3 dependency)";
console.log(`Dispatch demo — mode: ${modeLabel}`);

const samples: TaskInput[] = [
  { task_summary: "Fix typo in README", task_type: "docs", size: "small", risk: "low" },
  { task_summary: "Fix off-by-one in pagination", task_type: "bugfix", size: "small", risk: "normal" },
  { task_summary: "Add OAuth login flow", task_type: "feature", size: "medium", risk: "high" },
  {
    task_summary: "Redesign dashboard UI from screenshot",
    task_type: "ui",
    size: "medium",
    risk: "normal",
    needs: ["vision"],
  },
  { task_summary: "Fix flaky CI docker build", task_type: "devops", size: "medium", risk: "normal" },
  { task_summary: "Plan module split of the monolith", task_type: "architecture", size: "large", risk: "normal" },
];

for (const t of samples) {
  const rec = recommend(cfg, t, { now, pools, stats: {} });
  console.log(`\n=== ${t.task_summary}`);
  console.log(rec.card_markdown);
}
