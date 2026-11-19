// Validates config/router.yaml + config/benchmarks.yaml and prints a model overview.
// Usage: npm run validate
import { loadConfig, resolvePaths } from "../src/config.ts";

try {
  const cfg = await loadConfig();
  const p = resolvePaths();
  console.log(`config:     ${p.config}\nbenchmarks: ${p.benchmarks} (as_of ${cfg.benchmarks_as_of})\nstate:      ${p.stateDir}\n`);
  const rows = cfg.models.map((m) => ({
    key: m.key,
    on: m.enabled ? "yes" : "no",
    provider: `${m.provider} (${cfg.providers[m.provider].providerInstanceId})`,
    pool: m.pool,
    prior: m.prior,
    efforts: m.efforts.join(","),
    data: Object.keys(cfg.scores[m.family] ?? {}).join(",") || "—",
  }));
  console.table(rows);
  console.log("OK");
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
