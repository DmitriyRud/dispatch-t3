import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PROMPT_EVENTS_FILE = "prompt-events.jsonl";

export interface PromptEvent {
  ts: string;
  source: string;
  routable: boolean;
  session_hash?: string;
  cwd_hash?: string;
}

export interface CoverageSummary {
  source: "claude_hook";
  events_path: string;
  total_prompts: number;
  routable_prompts: number;
  skipped_short_prompts: number;
  routable_sessions: number;
  decisions_total: number;
  /** Rough lower bound: decisions / routable_prompts (denominator includes long follow-ups). */
  decisions_per_routable_prompt: number | null;
  /** Per-session ratio: decisions / routable_sessions. */
  decisions_per_routable_session: number | null;
  first_event_at: string | null;
  last_event_at: string | null;
  malformed_lines: number;
  note: string;
}

const roundRatio = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 1000 : null);

/**
 * Summarizes prompt events logged by hooks/user-prompt-submit.mjs alongside the decision count
 * from the SQLite store to estimate pilot routing coverage for Claude Code.
 */
export function readPromptCoverage(stateDir: string, decisionsTotal: number): CoverageSummary {
  const eventsPath = join(stateDir, PROMPT_EVENTS_FILE);
  const base: CoverageSummary = {
    source: "claude_hook",
    events_path: eventsPath,
    total_prompts: 0,
    routable_prompts: 0,
    skipped_short_prompts: 0,
    routable_sessions: 0,
    decisions_total: decisionsTotal,
    decisions_per_routable_prompt: null,
    decisions_per_routable_session: null,
    first_event_at: null,
    last_event_at: null,
    malformed_lines: 0,
    note: "Claude Code hook counts only; Codex and Antigravity tasks are not counted here.",
  };

  if (!existsSync(eventsPath)) return base;

  const content = readFileSync(eventsPath, "utf8");
  const sessions = new Set<string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      base.malformed_lines += 1;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || typeof (parsed as PromptEvent).routable !== "boolean") {
      base.malformed_lines += 1;
      continue;
    }
    const ev = parsed as PromptEvent;
    base.total_prompts += 1;
    if (ev.routable) {
      base.routable_prompts += 1;
      if (typeof ev.session_hash === "string" && ev.session_hash.length > 0) sessions.add(ev.session_hash);
    } else {
      base.skipped_short_prompts += 1;
    }
    if (typeof ev.ts === "string" && ev.ts.length > 0) {
      if (!base.first_event_at || ev.ts < base.first_event_at) base.first_event_at = ev.ts;
      if (!base.last_event_at || ev.ts > base.last_event_at) base.last_event_at = ev.ts;
    }
  }

  base.routable_sessions = sessions.size;
  base.decisions_per_routable_prompt = roundRatio(decisionsTotal, base.routable_prompts);
  base.decisions_per_routable_session = roundRatio(decisionsTotal, base.routable_sessions);
  return base;
}
