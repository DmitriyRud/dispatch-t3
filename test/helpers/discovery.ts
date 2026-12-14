import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { readCatalog } from "../../src/catalog.ts";
import { buildConfig } from "../../src/config.ts";
import { LITELLM_URL, OPENROUTER_URL, type RefreshDeps } from "../../src/refresh.ts";
import { TBENCH_URL, llmStatsUrl } from "../../src/benchdata.ts";

export const sample = (model = "sample", providerInstanceId = "unit") => ({
  providerInstanceId,
  driverKind: "novel",
  model,
  effortOptionId: "depth",
  efforts: ["medium" as const],
});

export function scenario() {
  const home = mkdtempSync(join(tmpdir(), "dispatch-runtime-"));
  const path = join(home, "catalog.json");
  const fixture = (file: string) =>
    parse(readFileSync(join(import.meta.dirname, "../fixtures/config", file + ".yaml"), "utf8"));
  const raw = fixture("router");
  const bench = fixture("benchmarks");
  let now = new Date("2026-12-01T00:00:00Z");
  const calls: string[] = [];
  const board = "a".repeat(36);
  const flight = (payload: unknown) =>
    new Response("self.__next_f.push([1," + JSON.stringify(JSON.stringify(payload)) + "])", {
      headers: { etag: "test-v1" },
    });
  const settings = { title: "Terminal-Bench 4.0", score: 0.78 };
  const deps: RefreshDeps = {
    home,
    env: {},
    now: () => now,
    fetch: async (input) => {
      const url = String(input);
      calls.push(url);
      const models = ["sample", "sample-2", "sample-3"];
      if (url === LITELLM_URL)
        return Response.json(
          Object.fromEntries(models.map((m) => [m, { input_cost_per_token: 1e-6, output_cost_per_token: 3e-6 }])),
        );
      if (url === OPENROUTER_URL)
        return Response.json({
          data: [{ id: "vendor/sample", pricing: { prompt: "0.000001", completion: "0.000003" } }],
        });
      if (url === TBENCH_URL)
        return flight([
          { id: board, package_id: "board", title: settings.title },
          {
            id: "b".repeat(36),
            leaderboard_id: board,
            status: "display",
            metrics: { accuracy: 51 },
            metadata: { model_display: { label: "Sample" }, date: "2026-11-25" },
          },
        ]);
      if (url === llmStatsUrl("swe-bench-pro"))
        return flight(
          models.slice(0, 2).map((model_id, rank) => ({
            rank,
            model_id,
            score: settings.score,
            verified: true,
            verification_date: "2026-11-25",
          })),
        );
      if (url.startsWith("https://datasets-server.huggingface.co/"))
        return Response.json({
          rows: [
            {
              row: {
                category: "overall",
                model_name: "Sample (High)",
                rating: 1610,
                leaderboard_publish_date: "2026-11-25",
              },
            },
          ],
        });
      throw new Error("unexpected URL");
    },
  };
  return {
    home,
    path,
    raw,
    bench,
    deps,
    calls,
    settings,
    load: () => buildConfig(raw, bench, readCatalog(path), now),
    advance: (hours: number) => {
      now = new Date(now.getTime() + hours * 3600000);
    },
  };
}
