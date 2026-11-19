#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig, resolvePaths } from "./config.ts";
import { recommend } from "./router.ts";
import { Store, buildStats, poolStatuses } from "./store.ts";
import { syncPools, type SyncResult } from "./usage.ts";
import { EFFORTS, NEEDS, OUTCOMES, PROFILES, RISKS, SIZES, TASK_TYPES, type Candidate, type RouterConfig } from "./types.ts";

const VERSION = "0.1.0";
const paths = resolvePaths();
const store = new Store(paths.stateDir);

/** Config is re-read on every call so edits to router.yaml / benchmarks.yaml apply without restart. */
async function cfg(): Promise<RouterConfig> {
  return loadConfig();
}

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (message: string) => ({ ...text({ error: message }), isError: true });

/** Best-effort refresh of auto-synced pools; never fails the calling tool. */
async function autoSync(c: RouterConfig): Promise<SyncResult[]> {
  try {
    return await syncPools(c, store);
  } catch (e) {
    console.error(`dispatch-t3: quota sync failed: ${(e as Error).message}`);
    return [];
  }
}
const syncWarnings = (results: SyncResult[]) =>
  results.filter((r) => r.status === "error").map((r) => `Quota sync for ${r.pool} (${r.source}) failed: ${r.error}`);

const server = new McpServer({ name: "dispatch-t3", version: VERSION });

server.registerTool(
  "recommend_executor",
  {
    title: "Recommend executor (provider, model, minimal effort)",
    description:
      "Call ONCE at the start of every NEW task, before reading code or editing files. " +
      "Classify the task yourself (type, size, risk, needs) without exploring the repo. " +
      "Returns ranked executors with a ready-to-use delegate_task target and a `card_markdown`. " +
      "Show card_markdown to the user VERBATIM and WAIT for approval. Never start the task or escalate the model/effort without approval. " +
      "If you can, first call T3 Code's orchestrator_capabilities and pass the runnable models as `available`.",
    inputSchema: {
      task_summary: z.string().describe("One-sentence summary of the user's task"),
      task_type: z.enum(TASK_TYPES),
      size: z.enum(SIZES).describe("small: 1-2 files; medium: up to ~10 files; large: more, or unclear scope"),
      risk: z.enum(RISKS).describe("high: security, auth, payments, migrations, prod config, irreversible ops"),
      needs: z.array(z.enum(NEEDS)).optional().describe("Required capabilities"),
      profile: z.enum(PROFILES).optional().describe("Override the configured cost/quality profile"),
      available: z
        .array(z.object({ providerInstanceId: z.string(), model: z.string(), driverKind: z.string().optional() }))
        .optional()
        .describe("Runnable models from orchestrator_capabilities (only instances with canRunChildTask=true)"),
      exclude_providers: z.array(z.string()).optional().describe("Provider keys to skip (codex, claude, antigravity)"),
      current: z
        .object({ providerInstanceId: z.string().optional(), model: z.string().optional() })
        .optional()
        .describe("Provider instance and model of the current thread"),
    },
  },
  async (input) => {
    try {
      const c = await cfg();
      const synced = await autoSync(c);
      const now = new Date();
      const rec = recommend(c, input, {
        now,
        pools: poolStatuses(c, store.readState(), now),
        stats: buildStats(store.readLog()),
      });
      store.append({ ts: now.toISOString(), kind: "decision", decision_id: rec.decision_id, task: input, candidates: rec.candidates, warnings: rec.warnings });
      return text({
        decision_id: rec.decision_id,
        card_markdown: rec.card_markdown,
        candidates: rec.candidates.map((x) => ({
          rank: x.rank,
          model_key: x.model_key,
          label: x.label,
          effort: x.effort,
          target: x.target,
          fit: x.fit,
          est_api_usd: x.est_api_usd,
          below_threshold: x.below_threshold,
          same_as_current: x.same_as_current,
        })),
        warnings: [...rec.warnings, ...syncWarnings(synced)],
        next_steps:
          "1) Show card_markdown to the user verbatim and wait. " +
          "2) On approval, call delegate_task with `target` of the chosen candidate exactly as given (always include options). " +
          "If the chosen candidate has same_as_current=true you may do the work in this thread instead. " +
          "3) After the task, call log_outcome with this decision_id and the chosen rank (or model_key if the user picked something else).",
      });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "log_outcome",
  {
    title: "Log task outcome",
    description:
      "Call after a routed task finishes (or is abandoned). Feeds the success statistics used to calibrate future recommendations " +
      "and the local quota estimate. outcome: success = accepted as is; corrected = needed user corrections; escalated = had to switch to a stronger model/effort; failure = gave up.",
    inputSchema: {
      decision_id: z.string(),
      rank: z.number().int().min(1).max(3).optional().describe("Rank of the approved candidate (default 1)"),
      model_key: z.string().optional().describe("Config model key if the user chose a model outside the candidates"),
      effort: z.enum(EFFORTS).optional(),
      outcome: z.enum(OUTCOMES),
      user_override: z.boolean().optional(),
      actual_tokens: z.number().int().positive().optional().describe("Total tokens used, if known"),
      note: z.string().optional(),
    },
  },
  async (input) => {
    try {
      const c = await cfg();
      const decision = store.findDecision(input.decision_id);
      if (!decision) return fail(`decision_id ${input.decision_id} not found`);
      const candidates = (decision.candidates as Candidate[]) ?? [];
      const task = decision.task as { task_type: string };
      const cand = input.model_key ? candidates.find((x) => x.model_key === input.model_key) : candidates.find((x) => x.rank === (input.rank ?? 1));
      const modelKey = input.model_key ?? cand?.model_key;
      const model = c.models.find((m) => m.key === modelKey);
      if (!model) return fail(`unknown model_key ${modelKey}; see router_status for valid keys`);
      let usd = cand?.est_api_usd ?? 0;
      if (input.actual_tokens) {
        const perM = c.input_share * model.price.input + (1 - c.input_share) * model.price.output;
        usd = (input.actual_tokens / 1e6) * perM;
      }
      store.addSpend(model.pool, usd);
      store.append({
        ts: new Date().toISOString(),
        kind: "outcome",
        decision_id: input.decision_id,
        model_key: model.key,
        family: model.family,
        task_type: task.task_type,
        effort: input.effort ?? cand?.effort,
        outcome: input.outcome,
        user_override: input.user_override ?? !cand,
        actual_tokens: input.actual_tokens,
        est_api_usd: Math.round(usd * 100) / 100,
        note: input.note,
      });
      return text({ ok: true, model_key: model.key, pool: model.pool, spent_usd_added: Math.round(usd * 100) / 100 });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "update_quota",
  {
    title: "Update remaining quota of a subscription pool",
    description:
      "Record how much of a subscription usage window is left (as shown in the provider's usage UI, e.g. Codex /status, Claude /usage, Antigravity quota panel). " +
      "Needed mainly for pools without automatic sync (Antigravity); Claude Pro and ChatGPT Plus are read automatically, see sync_quota. " +
      "Resets local spend tracking for that pool.",
    inputSchema: {
      pool: z.string().describe("Pool key from router_status (e.g. chatgpt-plus, claude-pro, google-ai-pro)"),
      remaining_percent: z.number().min(0).max(100),
      resets_in_minutes: z.number().int().positive().optional(),
    },
  },
  async ({ pool, remaining_percent, resets_in_minutes }) => {
    try {
      const c = await cfg();
      if (!c.pools[pool]) return fail(`unknown pool ${pool}. Known: ${Object.keys(c.pools).join(", ")}`);
      const now = new Date();
      const state = store.updatePool(pool, {
        remaining: remaining_percent / 100,
        reported_at: now.toISOString(),
        resets_at: resets_in_minutes ? new Date(now.getTime() + resets_in_minutes * 60_000).toISOString() : undefined,
        spent_usd: 0,
        windows: undefined,
        source: "manual",
      });
      return text({ ok: true, pool, state });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "sync_quota",
  {
    title: "Read remaining quota from local Claude Code / Codex logins",
    description:
      "Re-reads remaining subscription quota now for pools with a usage_source (Claude Pro via the local Claude Code login, ChatGPT Plus via the local Codex login). " +
      "Normally not needed: recommend_executor and router_status refresh values older than quota_sync.max_age_minutes automatically.",
    inputSchema: {
      pool: z.string().optional().describe("Only this pool (default: all auto-synced pools)"),
    },
  },
  async ({ pool }) => {
    try {
      const c = await cfg();
      if (pool && !c.pools[pool]) return fail(`unknown pool ${pool}. Known: ${Object.keys(c.pools).join(", ")}`);
      const results = await syncPools(c, store, { force: true, pools: pool ? [pool] : undefined });
      return text({ results, pools: poolStatuses(c, store.readState(), new Date()) });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "mark_rate_limited",
  {
    title: "Mark a pool as rate-limited",
    description: "Call when a provider returns a usage/rate limit error. The pool is excluded from recommendations until the limit expires.",
    inputSchema: {
      pool: z.string(),
      minutes: z.number().int().positive().describe("Minutes until the limit resets (from the error message, or a safe guess)"),
    },
  },
  async ({ pool, minutes }) => {
    try {
      const c = await cfg();
      if (!c.pools[pool]) return fail(`unknown pool ${pool}. Known: ${Object.keys(c.pools).join(", ")}`);
      const until = new Date(Date.now() + minutes * 60_000).toISOString();
      store.updatePool(pool, { rate_limited_until: until });
      return text({ ok: true, pool, rate_limited_until: until });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "router_status",
  {
    title: "Router status",
    description: "Shows quota pools, enabled models, data freshness and file locations.",
    inputSchema: {},
  },
  async () => {
    try {
      const c = await cfg();
      await autoSync(c);
      const now = new Date();
      return text({
        version: VERSION,
        profile: c.profile,
        benchmarks_as_of: c.benchmarks_as_of,
        paths,
        pools: poolStatuses(c, store.readState(), now),
        models: c.models.map((m) => ({ key: m.key, enabled: m.enabled, provider: m.provider, model: m.model, pool: m.pool, efforts: m.efforts })),
      });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "get_stats",
  {
    title: "Routing statistics",
    description: "Success statistics per model family and task type, plus override and decision counts.",
    inputSchema: {},
  },
  async () => {
    try {
      const log = store.readLog();
      const outcomes = log.filter((e) => e.kind === "outcome");
      return text({
        decisions: log.filter((e) => e.kind === "decision").length,
        outcomes: outcomes.length,
        user_overrides: outcomes.filter((e) => e.user_override).length,
        by_family_and_task: buildStats(log),
      });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

await server.connect(new StdioServerTransport());
console.error(`dispatch-t3 ${VERSION} ready (state: ${paths.stateDir})`);
