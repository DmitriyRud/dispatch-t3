// Prints recommendations for a few sample tasks using the real config (no MCP needed).
// Usage: npm run demo
import { loadConfig } from "../src/config.ts";
import { recommend } from "../src/router.ts";
import { poolStatuses } from "../src/store.ts";
import type { TaskInput } from "../src/types.ts";

const cfg = await loadConfig();
const now = new Date();
const pools = poolStatuses(cfg, { pools: {} }, now);

const samples: TaskInput[] = [
  { task_summary: "Fix typo in README", task_type: "docs", size: "small", risk: "low" },
  { task_summary: "Fix off-by-one in pagination", task_type: "bugfix", size: "small", risk: "normal" },
  { task_summary: "Add OAuth login flow", task_type: "feature", size: "medium", risk: "high" },
  { task_summary: "Redesign dashboard UI from screenshot", task_type: "ui", size: "medium", risk: "normal", needs: ["vision"] },
  { task_summary: "Fix flaky CI docker build", task_type: "devops", size: "medium", risk: "normal" },
  { task_summary: "Plan module split of the monolith", task_type: "architecture", size: "large", risk: "normal" },
];

for (const t of samples) {
  const rec = recommend(cfg, t, { now, pools, stats: {} });
  console.log(`\n=== ${t.task_summary}`);
  console.log(rec.card_markdown);
}
