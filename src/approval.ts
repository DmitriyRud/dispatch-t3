// Turns the user's answer to a recommendation card into a stored approval and a planned attempt.
import { currentWarning, resolveLanguage } from "./card.ts";
import { buildTarget, estimateCost, otherInstances, resolveInstance, sameAsCurrent, trustedCurrent } from "./router.ts";
import { attemptId, type Choice, type DecisionRecord, type Store } from "./store.ts";
import { ACTION_CLASSES, type ActionClass, type DelegateTarget, type Effort, type RouterConfig } from "./types.ts";

const VALID_ACTIONS = new Set<string>(ACTION_CLASSES);

/** Deduplicates and validates action classes; defaults to empty (no extra actions allowed). */
export function normaliseActions(actions?: readonly string[]): ActionClass[] {
  if (!actions?.length) return [];
  const seen = new Set<ActionClass>();
  for (const a of actions) {
    if (VALID_ACTIONS.has(a)) seen.add(a as ActionClass);
  }
  return [...seen];
}

export interface ChoiceInput {
  decision_id: string;
  rank?: number;
  model_key?: string;
  effort?: Effort;
  declined?: boolean;
  /** The user confirmed that this thread really runs `current`; only matters when current_check is `unverified`. */
  confirm_current?: boolean;
  /** Side-effect action classes explicitly covered by the user's approval for this step (default: empty). */
  allow_actions?: ActionClass[];
}

export interface Executor {
  choice: Exclude<Choice, "declined">;
  rank: number | null;
  model_key: string;
  family: string;
  pool: string;
  effort: Effort;
  target: DelegateTarget;
  same_as_current: boolean;
  warnings: string[];
}

export interface Approved {
  choice: Choice;
  rank: number | null;
  model_key: string | null;
  effort: Effort | null;
  target: DelegateTarget | null;
  same_as_current: boolean;
  /** Attempt the target belongs to; pass it to log_outcome (0 when declined). */
  attempt: number;
  attempt_id: string | null;
  allowed_actions: ActionClass[];
  warnings: string[];
  next_steps: string;
}

type Result<T> = T | { error: string };

/** Maps rank or model_key + effort onto an executor, classifying the choice against the card. */
export function resolveChoice(cfg: RouterConfig, decision: DecisionRecord, input: ChoiceInput): Result<Executor> {
  const cands = decision.candidates;
  let cand = undefined as (typeof cands)[number] | undefined;
  if (input.rank !== undefined) {
    cand = cands.find((c) => c.rank === input.rank);
    if (!cand) return { error: `rank ${input.rank} is not in the card (it has ${cands.length} option(s))` };
  } else if (input.model_key) {
    cand = cands.find((c) => c.model_key === input.model_key);
  } else {
    return { error: "pass rank, model_key + effort, or declined=true" };
  }
  const modelKey = input.model_key && input.rank === undefined ? input.model_key : cand!.model_key;
  const effort = input.effort ?? cand?.effort;
  if (!effort) return { error: `effort is required for ${modelKey}: it is not one of the card's options` };

  const m = cfg.models.find((x) => x.key === modelKey);
  if (!m) return { error: `unknown model_key ${modelKey}; see router_status for valid keys` };

  if (cand && cand.effort === effort) {
    return {
      choice: cand.rank === 1 ? "first" : "alternative",
      rank: cand.rank,
      model_key: m.key,
      family: m.family,
      pool: m.pool,
      effort,
      target: cand.target,
      // Recomputed: the card flag is false for an unverified `current` until the user confirms it.
      same_as_current: sameAsCurrent(
        trustedCurrent(decision.task, input.confirm_current),
        cand.target.providerInstanceId,
        cand.target.model,
        effort,
      ),
      warnings: [],
    };
  }

  // Own choice: a model outside the card, or a card model at a different effort.
  const warnings: string[] = [];
  if (!m.efforts.includes(effort))
    return { error: `${m.key} does not support effort ${effort} (supported: ${m.efforts.join(", ")})` };
  if (!m.enabled) warnings.push(`${m.key} is disabled in config/router.yaml`);
  const p = cfg.providers[m.provider];
  let instanceId = resolveInstance(m, p, decision.task, otherInstances(cfg, p));
  if (!instanceId) {
    instanceId = p.providerInstanceId;
    warnings.push(`${m.key} was not in orchestrator_capabilities for this task; T3 Code may be unable to run it`);
  }
  return {
    choice: "custom",
    rank: null,
    model_key: m.key,
    family: m.family,
    pool: m.pool,
    effort,
    target: buildTarget(cfg, p, instanceId, m, effort),
    same_as_current: sameAsCurrent(
      trustedCurrent(decision.task, input.confirm_current),
      instanceId,
      m.effort_slugs?.[effort] ?? m.model,
      effort,
    ),
    warnings,
  };
}

/** Adds the "current not verified" / mismatch warning when the answer rests on an unchecked `current`. */
function withCurrentWarning(cfg: RouterConfig, decision: DecisionRecord, ex: Executor, confirmed?: boolean): Executor {
  const check = decision.task.current_check;
  if (!check || check.status === "verified") return ex;
  if (check.status === "unverified") {
    const cur = decision.task.current;
    const matches = sameAsCurrent(cur, ex.target.providerInstanceId, ex.target.model, ex.effort);
    if (confirmed)
      return ex.same_as_current
        ? { ...ex, warnings: [...ex.warnings, "current confirmed by the user, not verified against thread data"] }
        : ex;
    // The target equals the claimed `current`, but nobody checked it: do not say "work here" without confirmation.
    return matches
      ? { ...ex, warnings: [...ex.warnings, "current not verified: confirm the thread before working here"] }
      : ex;
  }
  const w = currentWarning(resolveLanguage(cfg.language, decision.task.language), check);
  return { ...ex, warnings: [...ex.warnings, w] };
}

const runHint = (sameAsCurrent: boolean, n: number) =>
  (sameAsCurrent
    ? "This thread already runs the approved instance, model and effort: do the work here. "
    : "Call delegate_task with `target` exactly as returned (always with options), or ask the user to switch the thread to it manually. ") +
  `When it finishes, call log_outcome with this decision_id (attempt ${n}).`;

/** Saves the user's choice for a decision that has no finished attempt yet, and (re)plans attempt 1. */
export function approve(
  cfg: RouterConfig,
  store: Store,
  decision: DecisionRecord,
  input: ChoiceInput,
  now: Date,
): Result<Approved> {
  const id = decision.decision_id;
  if (store.attempts(id).some((a) => a.outcome))
    return { error: "this decision already has a logged attempt; use approve_executor to escalate" };

  if (input.declined) {
    store.tx(() => {
      store.saveApproval({
        decision_id: id,
        approved_at: now.toISOString(),
        choice: "declined",
        rank: null,
        model_key: null,
        providerInstanceId: null,
        model: null,
        effort: null,
        target: null,
        same_as_current: false,
        allowed_actions: [],
      });
      store.deletePlannedAttempts(id);
    });
    return {
      choice: "declined",
      rank: null,
      model_key: null,
      effort: null,
      target: null,
      same_as_current: false,
      attempt: 0,
      attempt_id: null,
      allowed_actions: [],
      warnings: [],
      next_steps: "Routing declined: do not delegate. Nothing else to log.",
    };
  }

  const ex = resolveChoice(cfg, decision, input);
  if ("error" in ex) return ex;
  const allowedActions = normaliseActions(input.allow_actions);
  store.tx(() => {
    store.saveApproval({
      decision_id: id,
      approved_at: now.toISOString(),
      choice: ex.choice,
      rank: ex.rank,
      model_key: ex.model_key,
      providerInstanceId: ex.target.providerInstanceId,
      model: ex.target.model,
      effort: ex.effort,
      target: ex.target,
      same_as_current: ex.same_as_current,
      allowed_actions: allowedActions,
    });
    store.planAttempt(id, 1, plannedFrom(decision, ex), now);
  });
  return {
    ...pick(withCurrentWarning(cfg, decision, ex, input.confirm_current)),
    attempt: 1,
    attempt_id: attemptId(id, 1),
    allowed_actions: allowedActions,
    next_steps: runHint(ex.same_as_current, 1),
  };
}

/** Plans the next attempt (escalation) after a logged one; the original approval is kept for statistics. */
export function planEscalation(
  cfg: RouterConfig,
  store: Store,
  decision: DecisionRecord,
  input: ChoiceInput,
  now: Date,
): Result<Approved> {
  if (input.declined) return { error: "declined is only valid before the first attempt is logged" };
  const id = decision.decision_id;
  const ex = resolveChoice(cfg, decision, input);
  if ("error" in ex) return ex;
  const attempts = store.attempts(id);
  const last = attempts.at(-1);
  // An unfinished planned attempt is re-planned instead of leaving a gap.
  const n = last && !last.outcome ? last.attempt_no : attempts.length + 1;
  const allowedActions =
    input.allow_actions !== undefined
      ? normaliseActions(input.allow_actions)
      : (store.getApproval(id)?.allowed_actions ?? []);
  store.tx(() => {
    if (input.allow_actions !== undefined) store.updateAllowedActions(id, allowedActions);
    store.planAttempt(id, n, plannedFrom(decision, ex), now);
  });
  return {
    ...pick(withCurrentWarning(cfg, decision, ex, input.confirm_current)),
    attempt: n,
    attempt_id: attemptId(id, n),
    allowed_actions: allowedActions,
    next_steps: runHint(ex.same_as_current, n),
  };
}

/** API-equivalent USD estimate of a planned attempt: the card's estimate if it was a card option, else from config. */
export function estimateAttemptUsd(
  cfg: RouterConfig,
  decision: DecisionRecord,
  a: { model_key: string; effort: Effort },
): number {
  const cand = decision.candidates.find((c) => c.model_key === a.model_key && c.effort === a.effort);
  if (cand) return cand.est_api_usd;
  const m = cfg.models.find((x) => x.key === a.model_key);
  return m ? estimateCost(cfg, m, decision.task.size ?? "medium", a.effort).usd : 0;
}

function plannedFrom(decision: DecisionRecord, ex: Executor) {
  return {
    model_key: ex.model_key,
    family: ex.family,
    pool: ex.pool,
    providerInstanceId: ex.target.providerInstanceId,
    model: ex.target.model,
    effort: ex.effort,
    task_type: decision.task.task_type ?? "unknown",
    risk: decision.task.risk ?? "unknown",
    target: ex.target,
  };
}

const pick = (ex: Executor) => ({
  choice: ex.choice as Choice,
  rank: ex.rank,
  model_key: ex.model_key,
  effort: ex.effort,
  target: ex.target,
  same_as_current: ex.same_as_current,
  warnings: ex.warnings,
});
