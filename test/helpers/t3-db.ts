// Minimal T3 Code database with the three tables token capture reads.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Selection {
  instanceId: string;
  model: string;
  options: Array<{ id: string; value: string }>;
}

export function createT3Db(t3Home: string) {
  mkdirSync(join(t3Home, "userdata"), { recursive: true });
  const path = join(t3Home, "userdata", "statev2.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_subagents (thread_id TEXT, child_thread_id TEXT, origin TEXT, started_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_turns (thread_id TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT);
  `);
  return {
    path,
    delegate(parent: string, child: string, startedAt: string, modelSelection: Selection) {
      db.prepare("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, 'app_owned', ?, ?)").run(
        parent,
        child,
        startedAt,
        JSON.stringify({ modelSelection }),
      );
    },
    turn(thread: string, startedAt: string, completedAt: string | null, turnTokenUsage?: Record<string, unknown>) {
      db.prepare("INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?)").run(
        thread,
        startedAt,
        completedAt,
        JSON.stringify({ turnTokenUsage }),
      );
    },
    run(thread: string, requestedAt: string, completedAt: string | null, modelSelection: Selection) {
      db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)").run(
        thread,
        requestedAt,
        completedAt,
        JSON.stringify({ modelSelection }),
      );
    },
    close: () => db.close(),
  };
}

export const usage = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
  usageStatus: "complete",
  inputTokens,
  cachedInputTokens,
  outputTokens,
});
