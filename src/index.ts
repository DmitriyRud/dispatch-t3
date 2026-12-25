#!/usr/bin/env node
import pkg from "../package.json" with { type: "json" };
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig, resolvePaths } from "./config.ts";
import { approve, approveUserNamed, estimateAttemptUsd, planEscalation, resolveUserNamed } from "./approval.ts";
import { round, routeTask } from "./router.ts";
import { Store, aggregateTaskCosts, buildStats, poolStatuses } from "./store.ts";
import { syncPools, type SyncResult } from "./usage.ts";
import { maybeRefreshCatalog, refreshStatus, runRefresh } from "./autorefresh.ts";
import { reconcileLocal } from "./refresh.ts";
import { answerDiscovery } from "./questions.ts";
import { choiceSchema, runnableSchema, readCatalog } from "./catalog.ts";
import { unknownAvailable } from "./changes.ts";
import { augmentAvailable } from "./availability.ts";
import { readPromptCoverage } from "./coverage.ts";
import { evaluateHistory } from "./eval.ts";
import { attachForecasts, buildTokenHistory, calibratePoolBudgets, computePoolForecasts } from "./forecast.ts";
import { bayesianConfig, buildBayesianStats } from "./learning.ts";
import type { DecisionRecord } from "./store.ts";
import { captureTokens, t3StatePath, type TokenCapture } from "./t3tokens.ts";
import {
  ACTION_CLASSES,
  EFFORTS,
  LANGUAGES,
  NEEDS,
  OUTCOMES,
  PROFILES,
  RISKS,
  SIZES,
  TASK_TYPES,
  type RouterConfig,
  type AvailableModel,
} from "./types.ts";

const VERSION: string = pkg.version;
const paths = resolvePaths();
const store = new Store(paths.stateDir);

/** Config is re-read on every call so edits to router.yaml / benchmarks.yaml apply without restart. */
async function cfg(): Promise<RouterConfig> {
  return loadConfig();
}

async function sessionConfig(available?: AvailableModel[]) {
  const seed = await cfg();
  try {
    if (reconcileLocal(seed, paths.catalog, available).changed) return await cfg();
  } catch {
    seed.catalog.warnings.push("Local inventory unavailable");
  }
  return seed;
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
  results.flatMap((r) => [
    ...(r.status === "error" ? [`Quota sync for ${r.pool} (${r.source}) failed: ${r.error}`] : []),
    ...(r.warning ? [r.warning] : []),
  ]);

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
      "If the user explicitly named BOTH model and effort in their request, pass `user_named` to record and approve it immediately " +
      "(attempt 1 is planned in dispatch.db so delegate_task passes the PreToolUse guard on the first attempt without a separate approve_executor call). " +
      "Optionally pass runnable models from orchestrator_capabilities as `available` " +
      "(an empty list means nothing is runnable; omitting it uses local evidence). " +
      "After the user answers a card, call approve_executor.",
    inputSchema: {
      task_summary: z.string().describe("One-sentence summary of the user's task"),
      task_type: z.enum(TASK_TYPES),
      size: z.enum(SIZES).describe("small: 1-2 files; medium: up to ~10 files; large: more, or unclear scope"),
      risk: z.enum(RISKS).describe("high: security, auth, payments, migrations, prod config, irreversible ops"),
      needs: z.array(z.enum(NEEDS)).optional().describe("Required capabilities"),
      profile: z.enum(PROFILES).optional().describe("Override the configured cost/quality profile"),
      available: z
        .array(runnableSchema)
        .optional()
        .describe(
          "Runnable models from orchestrator_capabilities (only instances with canRunChildTask=true). [] = nothing runnable; omit for local inference",
        ),
      exclude_providers: z.array(z.string()).optional().describe("Provider keys to skip (codex, claude, antigravity)"),
      language: z
        .enum(LANGUAGES)
        .optional()
        .describe(
          "Card language: 'ru' or 'en' overrides config; 'auto' or omitted uses config/router.yaml (falling back to 'en' when config is 'auto'). Pass 'ru' for Russian user messages, 'en' otherwise",
        ),
      current: z
        .object({
          providerInstanceId: z.string().optional(),
          model: z.string().optional(),
          effort: z.enum(EFFORTS).optional(),
        })
        .optional()
        .describe(
          "Provider instance, model and reasoning effort of the current thread. same_as_current is true only when all three are given and match. Dispatch trusts this value only after comparing it with thread_state",
        ),
      thread_state: z
        .object({
          providerInstanceId: z.string().optional(),
          model: z.string().optional(),
          effort: z.enum(EFFORTS).optional(),
        })
        .optional()
        .describe(
          "Instance, model and effort of this thread as reported by t3_thread_read (this server cannot call it). Pass it whenever `current` is passed: on a mismatch same_as_current is disabled and the card warns; without it the card warns that `current` is not verified",
        ),
      user_named: z
        .object({
          model_key: z
            .string()
            .optional()
            .describe(
              "Config model key (see router_status), or omit and pass `model` (+ optional `providerInstanceId`)",
            ),
          providerInstanceId: z
            .string()
            .optional()
            .describe("Provider instance id (e.g. antigravity, codex, claudeAgent) to select or disambiguate `model`"),
          model: z.string().optional().describe("Raw model id (e.g. gemini-4-neon) when `model_key` is omitted"),
          effort: z.enum(EFFORTS).describe("Reasoning effort explicitly named by the user (required)"),
          allow_actions: z
            .array(z.enum(ACTION_CLASSES))
            .optional()
            .describe("Side-effect action classes explicitly covered by the user's request (default empty)"),
          confirm_current: z
            .boolean()
            .optional()
            .describe(
              "Set true only after the user confirmed this thread runs `current` (needed when current_check is `unverified`; ignored on `mismatch`)",
            ),
        })
        .refine((u) => Boolean(u.model_key || u.model), {
          message: "user_named requires model_key or model",
        })
        .optional()
        .describe(
          "Pass ONLY when the user explicitly named BOTH model and effort in their prompt. Records the decision and immediately approves + plans attempt 1 so delegate_task passes the PreToolUse guard on the first attempt without calling approve_executor",
        ),
    },
  },
  async (input) => {
    try {
      input.available = input.available?.filter((a) => a.canRunChildTask !== false);
      const c = await sessionConfig(input.available);
      const synced = await autoSync(c);
      maybeRefreshCatalog(c, paths.catalog); // D5: background, applies from the next call
      const now = new Date();
      const forecastAttempts = store.forecastAttempts();
      const rawPools = poolStatuses(c, store.readState(), now);
      const budgets = calibratePoolBudgets(c, forecastAttempts);
      const pools = attachForecasts(rawPools, computePoolForecasts(c, rawPools, forecastAttempts, budgets, now));
      const augmented = augmentAvailable(c, input.available, { pools, now, language: input.language });
      const bcfg = bayesianConfig(c);
      const rec = routeTask(
        c,
        { ...input, available: augmented.available },
        {
          now,
          pools,
          stats: buildStats(store.outcomeRows()),
          bayesian: buildBayesianStats(store.outcomeRowsDetailed(), { now, halfLifeDays: bcfg.decay_half_life_days }),
          tokenHistory: buildTokenHistory(forecastAttempts),
        },
      );
      rec.warnings.push(
        ...augmented.warnings,
        ...syncWarnings(synced),
        ...c.catalog.warnings,
        ...refreshStatus(c, paths.catalog, now).warnings,
      );
      // D4: a model T3 Code can run that neither the config nor the last refresh_catalog knows.
      const unknown = unknownAvailable(
        input.available,
        c.providers,
        c.models,
        readCatalog(paths.catalog).catalog,
        c.catalog_sync.ignore_models,
      );
      if (unknown.length)
        rec.warnings.push(
          `orchestrator_capabilities offers models unknown to the config and the catalog: ${unknown.join(", ")}. Local discovery will retry when metadata changes.`,
        );
      if (input.user_named) {
        const checked = resolveUserNamed(c, rec, input.user_named);
        if ("error" in checked) return fail(checked.error);
        const approved = store.tx(() => {
          store.recordDecision(rec, c, now);
          return approveUserNamed(c, store, store.getDecision(rec.decision_id)!, input.user_named!, now);
        });
        if ("error" in approved) return fail(approved.error);
        return text({
          decision_id: rec.decision_id,
          user_named: true,
          approved,
          ...(approved.same_as_current ? {} : { delegate_prefix: "[dispatch:delegated]" }),
          card_markdown: rec.card_markdown,
          discovery_questions: c.catalog.questions,
          ...(c.catalog.questions.length
            ? {
                discovery_instructions:
                  "Only for an explicit discovery answer, call answer_discovery with id and choice. Never delay executor approval or treat a rank as a discovery answer.",
              }
            : {}),
          candidates: rec.candidates.map((x) => ({
            rank: x.rank,
            model_key: x.model_key,
            label: x.label,
            effort: x.effort,
            target: x.target,
            fit: round(x.fit),
            p_success: round(x.p_success),
            est_api_usd: round(x.est_api_usd),
            below_threshold: x.below_threshold,
            same_as_current: x.same_as_current,
            availability: x.availability,
            evidence: x.evidence,
          })),
          warnings: rec.warnings,
          ...(rec.task.current_check ? { current_check: rec.task.current_check } : {}),
          next_steps: approved.same_as_current
            ? "User-named executor recorded and approved (attempt 1; no approve_executor call needed). Execute the task in this thread, then call log_outcome(decision_id, outcome) BEFORE your final reply."
            : "User-named executor recorded and approved (attempt 1; no approve_executor call needed). Prefix the delegate_task prompt with '[dispatch:delegated]', pass approved.target verbatim, and call log_outcome(decision_id, outcome) BEFORE sending the final result to the user.",
        });
      }
      store.recordDecision(rec, c, now);
      return text({
        decision_id: rec.decision_id,
        card_markdown: rec.card_markdown,
        discovery_questions: c.catalog.questions,
        ...(c.catalog.questions.length
          ? {
              discovery_instructions:
                "Only for an explicit discovery answer, call answer_discovery with id and choice. Never delay executor approval or treat a rank as a discovery answer.",
            }
          : {}),
        candidates: rec.candidates.map((x) => ({
          rank: x.rank,
          model_key: x.model_key,
          label: x.label,
          effort: x.effort,
          target: x.target,
          fit: round(x.fit),
          p_success: round(x.p_success),
          est_api_usd: round(x.est_api_usd),
          below_threshold: x.below_threshold,
          same_as_current: x.same_as_current,
          availability: x.availability,
          evidence: x.evidence,
        })),
        warnings: rec.warnings,
        ...(rec.task.current_check ? { current_check: rec.task.current_check } : {}),
        next_steps: rec.candidates.length
          ? "1) Show card_markdown to the user verbatim and wait. " +
            '2) Call approve_executor with this decision_id and the user\'s answer: "ok" = rank 1, a number = that rank, ' +
            "own choice = model_key + effort, refusal = declined. " +
            "3) Run the returned target: same_as_current=true → work in this thread (same_as_current is false while current_check is not verified: read the thread with t3_thread_read and pass thread_state, or ask the user and call approve_executor with confirm_current=true); otherwise delegate_task with `target` exactly as returned. " +
            "4) After the task, call log_outcome with this decision_id."
          : "Show card_markdown verbatim. If the user names a model and effort, call approve_executor with model_key + effort; otherwise approve_executor with declined=true.",
      });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "answer_discovery",
  {
    title: "Save a discovery choice",
    description:
      "Record the user's explicit choice from discovery_questions or router_status.catalog.questions. Independent of executor approval. Applies on subsequent recommendations.",
    inputSchema: { id: z.string().regex(/^[a-f0-9]{24}$/), choice: choiceSchema },
  },
  async ({ id, choice }) => {
    try {
      return text(await answerDiscovery(paths.catalog, cfg, id, choice));
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "approve_executor",
  {
    title: "Record the user's choice of executor",
    description:
      'Call right after the user answers the recommend_executor card. "ok" = rank 1; a number = that rank; ' +
      "the user's own model = model_key + effort; refusal = declined=true. Returns the `target` to run and `same_as_current` (for an unverified `current` it is true only with confirm_current=true after the user confirmed the thread). " +
      "Can be called again before log_outcome if the user changes their mind. " +
      "Pass `allow_actions` only for side-effect action classes explicitly covered by the user's approval for this step (default empty: nothing allowed beyond model selection). " +
      "To escalate after a failed attempt (only with the user's approval), call it again with the new rank or model_key + effort: " +
      "it plans the next attempt and keeps the original choice for statistics.",
    inputSchema: {
      decision_id: z.string(),
      rank: z.number().int().min(1).max(3).optional().describe("Number of the chosen option as shown in the card"),
      model_key: z
        .string()
        .optional()
        .describe("Config model key (see router_status) when the user picked their own model"),
      effort: z
        .enum(EFFORTS)
        .optional()
        .describe("Effort for model_key (defaults to the candidate's effort if the model is in the card)"),
      declined: z.boolean().optional().describe("The user refused routing / the task"),
      confirm_current: z
        .boolean()
        .optional()
        .describe(
          "Set true only after the user confirmed that this thread really runs `current` (needed when current_check is `unverified`; ignored on `mismatch`). Without it same_as_current stays false for an unverified `current`",
        ),
      allow_actions: z
        .array(z.enum(ACTION_CLASSES))
        .optional()
        .describe(
          "Side-effect action classes explicitly covered by the user's approval for this step (start_process, browser_check, publish, push, deploy). Defaults to empty",
        ),
    },
  },
  async (input) => {
    try {
      const c = await cfg();
      const decision = store.getDecision(input.decision_id);
      if (!decision) return fail(`decision_id ${input.decision_id} not found`);
      // Fresh quota for the "before" snapshot of the planned attempt.
      await autoSync(c);
      const result = store.attempts(input.decision_id).some((a) => a.outcome)
        ? planEscalation(c, store, decision, input, new Date())
        : approve(c, store, decision, input, new Date());
      if ("error" in result) return fail(result.error);
      if (result.choice === "declined") return text(result);
      return text({
        ...result,
        ...(result.same_as_current ? {} : { delegate_prefix: "[dispatch:delegated]" }),
        next_step: result.same_as_current
          ? "Execute the task in this thread, then call log_outcome(decision_id, outcome) BEFORE your final reply."
          : "Prefix the delegate_task prompt with '[dispatch:delegated]' (so the child skips routing), pass target verbatim, and call log_outcome(decision_id, outcome) BEFORE sending the final result to the user.",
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
      "Call once after an approved attempt finishes (or is abandoned). Charges the pool's local quota estimate and feeds success statistics. " +
      "Idempotent: repeating the call for the same attempt returns the stored record and charges nothing. " +
      "outcome: success = accepted as is; corrected = needed user corrections; escalated = had to switch to a stronger model/effort; " +
      "failure = model failed to solve the task; blocked = external blocker (missing access, env, backend data, tool unavailable — tracked for cost, excluded from model quality stats). " +
      "`attempt` defaults to the latest planned attempt of the decision.",
    inputSchema: {
      decision_id: z.string(),
      outcome: z.enum(OUTCOMES),
      attempt: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Attempt number (1 = first run, 2+ = escalations). Default: latest attempt"),
      model_key: z
        .string()
        .optional()
        .describe("Only if approve_executor was not called: config model key that actually ran"),
      effort: z.enum(EFFORTS).optional().describe("Only if approve_executor was not called: effort that actually ran"),
      rank: z
        .number()
        .int()
        .min(1)
        .max(3)
        .optional()
        .describe("Only if approve_executor was not called: rank of the candidate that ran"),
      actual_tokens: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Total tokens used by the executor attempt, if known"),
      orchestrator_tokens: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Tokens used by THIS (orchestrating) thread for routing and coordination, if known. Recorded once per decision; skip when the work ran in this thread",
        ),
      note: z.string().optional(),
    },
  },
  async (input) => {
    try {
      const c = await cfg();
      const decision = store.getDecision(input.decision_id);
      if (!decision) return fail(`decision_id ${input.decision_id} not found`);
      if (store.getApproval(input.decision_id)?.choice === "declined")
        return fail("this decision was declined by the user; there is no attempt to log");
      const now = new Date();
      const warnings: string[] = [];
      let attempts = store.attempts(input.decision_id);
      let n = input.attempt ?? attempts.at(-1)?.attempt_no ?? 1;
      if (n > attempts.length + 1)
        return fail(`attempt ${n} does not exist; this decision has ${attempts.length} attempt(s)`);

      if (!store.getAttempt(input.decision_id, n)) {
        // No planned attempt: approve_executor was skipped (first attempt) or the escalation was not registered.
        const choice = {
          decision_id: input.decision_id,
          rank: input.rank,
          model_key: input.model_key,
          effort: input.effort,
        };
        const planned =
          n === 1
            ? approve(c, store, decision, choice.model_key || choice.rank ? choice : { ...choice, rank: 1 }, now)
            : planEscalation(c, store, decision, choice, now);
        if ("error" in planned) return fail(planned.error);
        warnings.push(
          "approve_executor was not called for this attempt; the approval was recorded from log_outcome arguments.",
        );
        attempts = store.attempts(input.decision_id);
        n = planned.attempt;
      }

      // Fresh quota for the "after" snapshot (observed quota change of the attempt).
      await autoSync(c);
      const planned = store.getAttempt(input.decision_id, n)!;
      const model = c.models.find((m) => m.key === planned.model_key);
      let usd = planned.outcome ? (planned.api_usd ?? 0) : estimateAttemptUsd(c, decision, planned);
      // Agents never learn the child's usage, so it is read from T3 Code unless the caller passed it.
      const ranHere = store.getApproval(input.decision_id)?.same_as_current ?? false;
      const capture: TokenCapture | undefined =
        planned.outcome || ranHere
          ? undefined
          : captureTokens(t3StatePath(c), {
              decision_created_at: decision.created_at,
              attempt_created_at: planned.created_at,
              target: planned.target,
              other_attempts_at: store.otherAttemptTimes(planned),
              now,
            });
      const actualTokens = input.actual_tokens ?? capture?.actual_tokens;
      if (actualTokens && model) {
        const perM = c.input_share * model.price.input + (1 - c.input_share) * model.price.output;
        usd = (actualTokens / 1e6) * perM;
      }
      const { attempt, duplicate } = store.finishAttempt(
        input.decision_id,
        n,
        { outcome: input.outcome, api_usd: usd, actual_tokens: actualTokens, note: input.note },
        now,
      );
      if (duplicate)
        warnings.push(`attempt ${n} was already logged as ${attempt.outcome}; nothing was changed or charged.`);
      const orchestrator = input.orchestrator_tokens
        ? logOrchestrator(c, decision, input.orchestrator_tokens, now, warnings)
        : capture?.orchestrator
          ? logOrchestrator(c, decision, capture.orchestrator.tokens, now, warnings, capture.orchestrator)
          : undefined;
      return text({
        ok: true,
        duplicate,
        attempt_id: attempt.attempt_id,
        attempt: attempt.attempt_no,
        model_key: attempt.model_key,
        effort: attempt.effort,
        outcome: attempt.outcome,
        pool: attempt.pool,
        spent_usd_added: duplicate ? 0 : round(attempt.api_usd ?? 0),
        quota_delta: attempt.quota_delta,
        actual_tokens: attempt.actual_tokens,
        ...(capture ? { token_capture: capture.status } : {}),
        orchestrator,
        warnings,
      });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

/**
 * Records the orchestrating thread's usage (attempt 0) when its model is known and differs from the executor.
 * `observed` is the thread's model as T3 Code recorded it; it needs no `current` check, unlike the caller's claim.
 */
function logOrchestrator(
  c: RouterConfig,
  decision: DecisionRecord,
  tokens: number,
  now: Date,
  warnings: string[],
  observed?: NonNullable<TokenCapture["orchestrator"]>,
) {
  const cur = observed ? { ...observed, effort: EFFORTS.find((e) => e === observed.effort) } : decision.task.current;
  const check = decision.task.current_check;
  if (store.getApproval(decision.decision_id)?.same_as_current) {
    warnings.push("orchestrator_tokens ignored: the work ran in this thread, so it is already the executor attempt.");
    return undefined;
  }
  if (!observed && check && check.status !== "verified") {
    warnings.push("orchestrator_tokens ignored: current not verified");
    return undefined;
  }
  const p = Object.values(c.providers).find((x) => x.providerInstanceId === cur?.providerInstanceId);
  const m = p && c.models.find((x) => x.provider === p.key && x.model === cur?.model);
  if (!m || !cur?.providerInstanceId) {
    warnings.push(
      "orchestrator_tokens ignored: pass `current` (providerInstanceId and model of this thread) to recommend_executor so its pool and price are known.",
    );
    return undefined;
  }
  const usd = (tokens / 1e6) * (c.input_share * m.price.input + (1 - c.input_share) * m.price.output);
  const { attempt, duplicate } = store.recordOrchestrator(
    decision.decision_id,
    {
      model_key: m.key,
      family: m.family,
      pool: m.pool,
      providerInstanceId: cur.providerInstanceId,
      model: m.model,
      effort: cur.effort ?? "medium",
      task_type: decision.task.task_type ?? "unknown",
      risk: decision.task.risk ?? "unknown",
      target: null,
    },
    { api_usd: usd, actual_tokens: tokens },
    now,
  );
  if (duplicate)
    warnings.push("orchestrator usage was already logged for this decision; nothing was changed or charged.");
  return { model_key: attempt.model_key, pool: attempt.pool, api_usd: round(attempt.api_usd ?? 0), duplicate };
}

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
      "Re-reads remaining subscription quota now for pools with a usage_source (Claude Pro via the local Claude Code login, ChatGPT Plus via the local Codex login, " +
      "Antigravity via the local Antigravity hub (agy --hub) while it runs, extra accounts via T3 Code's provider snapshots, which are also the fallback for Claude, Codex and Antigravity). " +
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
    description:
      "Call when a provider returns a usage/rate limit error. The pool is excluded from recommendations until the limit expires.",
    inputSchema: {
      pool: z.string(),
      minutes: z
        .number()
        .int()
        .positive()
        .describe("Minutes until the limit resets (from the error message, or a safe guess)"),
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
    description:
      "Shows quota pools, enabled models, data freshness, file locations and the catalog overlay. " +
      "Each model lists where its price, efforts and label come from: yaml (seed, or pinned = manual), catalog:<source> (automatic, with date) or default; " +
      "`shadowed` is a catalog value that was not applied and why. " +
      "`catalog.model_changes` lists models the sources have but the config does not (with optional maintainer drafts) " +
      "and configured models the sources no longer list.",
    inputSchema: {},
  },
  async () => {
    try {
      const c = await sessionConfig();
      await autoSync(c);
      const auto = maybeRefreshCatalog(c, paths.catalog);
      const now = new Date();
      const { warnings: refreshWarnings, ...refresh } = refreshStatus(c, paths.catalog, now);
      const forecastAttempts = store.forecastAttempts();
      const rawPools = poolStatuses(c, store.readState(), now);
      const budgets = calibratePoolBudgets(c, forecastAttempts);
      const pools = attachForecasts(rawPools, computePoolForecasts(c, rawPools, forecastAttempts, budgets, now));
      return text({
        version: VERSION,
        data_version: c.data_version,
        profile: c.profile,
        benchmarks_as_of: c.benchmarks_as_of,
        learning: c.learning,
        quota_forecast: c.quota_forecast,
        paths,
        catalog: {
          ...c.catalog,
          warnings: [...c.catalog.warnings, ...refreshWarnings],
          refresh: { ...refresh, ...(auto.status === "started" ? { started_now: true } : {}) },
        },
        pools,
        providers: c.providers,
        budget_calibration: budgets,
        models: c.models.map((m) => ({
          key: m.key,
          enabled: m.enabled,
          provider: m.provider,
          model: m.model,
          label: m.label,
          pool: m.pool,
          family: m.family,
          capabilities: m.capabilities,
          effort_option_id: m.effort_option_id,
          effort_slugs: m.effort_slugs,
          efforts: m.efforts,
          price: m.price,
          origin: m.origin,
        })),
      });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "refresh_catalog",
  {
    title: "Refresh the model catalog",
    description:
      "Re-reads API prices (LiteLLM, OpenRouter), models, labels and effort levels of every T3 Code provider instance " +
      "(snapshots in ~/.t3/caches, extra accounts included) and Codex models (~/.codex/models_cache.json, fallback) " +
      "into the catalog overlay. Never edits config/*.yaml. Returns what changed, source errors and price disagreements; " +
      "router_status then shows which values are applied. The catalog also refreshes itself in the background about once a day " +
      "(catalog_refresh); call this when the user asks to update prices or models now.",
    inputSchema: {
      benchmarks: z
        .boolean()
        .optional()
        .describe("Explicitly refresh benchmark measurements for all families (default false)"),
    },
  },
  async ({ benchmarks }) => {
    try {
      const c = await sessionConfig();
      const report = await runRefresh(c, paths.catalog, "manual", undefined, benchmarks);
      // Re-load to report the warnings the new catalog produces (e.g. a price change above max_price_change).
      const after = await cfg();
      return text({ ...report, warnings: [...report.warnings, ...after.catalog.warnings] });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "get_stats",
  {
    title: "Routing statistics",
    description:
      "Decision, approval and attempt counts, user overrides (approvals whose choice is not the first candidate), outcomes, " +
      "pilot coverage counts from the Claude Code hook, " +
      "total API-equivalent spend, cost per task (all attempts + orchestrator, grouped by risk × size, observed quota change separately), " +
      "shadow-mode comparisons, Bayesian p_success posteriors by model × task type, historical walk-forward eval with learning.mode activation readiness, " +
      "and success statistics per instance × model × effort × task type × risk. " +
      "With decision_id: the full cost breakdown of that one task.",
    inputSchema: {
      decision_id: z.string().optional().describe("Show the cost breakdown of this task only"),
    },
  },
  async ({ decision_id }) => {
    try {
      if (decision_id) {
        const [cost] = store.taskCosts(decision_id);
        if (!cost) return fail(`decision_id ${decision_id} not found`);
        return text({
          ...cost,
          approval: store.getApproval(decision_id) ?? null,
          attempts: store.attempts(decision_id),
          orchestrator: store.getAttempt(decision_id, 0) ?? null,
          shadow: store.getDecision(decision_id)?.shadow ?? null,
        });
      }
      const summary = store.summary();
      const a = summary.approvals;
      const c = await cfg();
      const now = new Date();
      const forecastAttempts = store.forecastAttempts();
      const budgets = calibratePoolBudgets(c, forecastAttempts);
      const forecasts = computePoolForecasts(
        c,
        poolStatuses(c, store.readState(), now),
        forecastAttempts,
        budgets,
        now,
      );
      const evalReport = evaluateHistory(c, store, { now, maxExamples: 5 });
      return text({
        ...summary,
        user_overrides: a.alternative + a.custom + a.declined,
        coverage: readPromptCoverage(paths.stateDir, summary.decisions),
        budget_calibration: budgets,
        quota_forecast: forecasts,
        token_history: buildTokenHistory(forecastAttempts),
        task_cost_by_risk_and_size: aggregateTaskCosts(store.taskCosts()),
        shadow: store.shadowSummary(),
        bayesian_p_success: evalReport.bayesian_by_model_task,
        learning_eval: {
          evaluated_at: evalReport.evaluated_at,
          dataset: evalReport.dataset,
          calibration: evalReport.calibration,
          policies: evalReport.policies,
          readiness: evalReport.readiness,
        },
        data_versions: store.dataVersions(),
        recommendation_changes: store.recommendationChanges(20),
        by_executor_and_task: buildStats(store.outcomeRows()),
      });
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

await server.connect(new StdioServerTransport());
void sessionConfig()
  .then((c) => maybeRefreshCatalog(c, paths.catalog))
  .catch(() => console.error("dispatch-t3: discovery initialization failed"));
console.error(`dispatch-t3 ${VERSION} ready`);
