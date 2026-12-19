// Shared types and enumerations. Keep this file free of runtime logic beyond constants
// so it stays compatible with Node's built-in type stripping (no enums, no namespaces).

// `ultra` (Codex): maximum reasoning with automatic task delegation; above `policy.max_effort: max` by default.
export const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type Effort = (typeof EFFORTS)[number];

export const TASK_TYPES = [
  "bugfix",
  "feature",
  "refactor",
  "tests",
  "ui",
  "devops",
  "review",
  "research",
  "docs",
  "architecture",
  "data_science",
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const SIZES = ["small", "medium", "large"] as const;
export type Size = (typeof SIZES)[number];

export const RISKS = ["low", "normal", "high"] as const;
export type Risk = (typeof RISKS)[number];

export const NEEDS = ["vision", "long_context", "terminal"] as const;
export type Need = (typeof NEEDS)[number];

export const PROFILES = ["economy", "balanced", "quality"] as const;
export type Profile = (typeof PROFILES)[number];

export const CARD_LANGUAGES = ["en", "ru"] as const;
export type CardLanguage = (typeof CARD_LANGUAGES)[number];

export const LANGUAGES = ["en", "ru", "auto"] as const;
export type LanguageSetting = (typeof LANGUAGES)[number];

export const OUTCOMES = ["success", "corrected", "failure", "escalated", "blocked"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Side-effect action classes gated by the PreToolUse action guard until explicitly approved for the current step. */
export const ACTION_CLASSES = ["start_process", "browser_check", "publish", "push", "deploy"] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

export type ScoreKind = "independent" | "vendor" | "derived";

export interface BayesianConfig {
  /** Prior probability of clean success when fit == threshold (default 0.85). */
  prior_at_threshold: number;
  /** Logistic slope mapping (fit - threshold) to prior p_success (default 8.0). */
  prior_slope: number;
  /** Weight of leave-cell-out sibling outcomes in the same (instance, model, task_type) for p_success (default 0.35). */
  sibling_weight: number;
  /** Cap on sibling pseudo-count so model×task_type refines the prior without overriding exact-cell evidence (default 5). */
  sibling_max_n: number;
  /** Scale translating Bayesian p_success residual (posterior - prior) into a fit adjustment in active mode (default 0.75). */
  fit_adjustment_scale: number;
  /** Exponential recency half-life in days for outcome weighting; 0 disables decay (default 60). */
  decay_half_life_days: number;
}

export interface ActivationCriteria {
  /** Minimum non-blocked finished executor attempts required before activating learning (default 100). */
  min_finished_attempts: number;
  /** Minimum distinct exact cells reaching min_outcomes_for_learning (default 5). */
  min_learned_cells: number;
  /** Maximum allowed drop in user-choice agreement rate vs baseline (default 0.02). */
  max_agreement_drop: number;
  /** Maximum allowed share of harmful shifts among all shifts (default 0.25). */
  max_harmful_shift_rate: number;
  /** Maximum allowed ratio of learning top-1 estimated cost to baseline (default 1.10). */
  max_cost_ratio: number;
  /** Require zero uncleaned technical failures in dispatch.db before activation (default true). */
  require_clean_failures: boolean;
}

export interface BayesianEstimate {
  prior_p: number;
  posterior_p: number;
  alpha: number;
  beta: number;
  sd: number;
  ci_low: number;
  ci_high: number;
  cell_n: number;
  cell_eff_n: number;
  sibling_n: number;
}

export const LEARNING_MODES = ["shadow", "active"] as const;
export type LearningMode = (typeof LEARNING_MODES)[number];

export const EXPECTED_COST_MODES = ["off", "shadow", "active"] as const;
export type ExpectedCostMode = (typeof EXPECTED_COST_MODES)[number];

/**
 * Where a pool's remaining quota is read from automatically.
 * t3_snapshot = usage windows in T3 Code's provider snapshot (~/.t3/caches/<instanceId>.json), D9.
 * antigravity_hub = per-model quotas from the local Antigravity 2.0 hub (`agy --hub`, ~/.gemini/antigravity/daemon/hub_*.json).
 */
export const USAGE_SOURCES = ["claude_code", "codex", "t3_snapshot", "antigravity_hub", "none"] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

export interface ProviderConfig {
  key: string;
  label: string;
  /** Instance id as reported by T3 Code `orchestrator_capabilities`. */
  providerInstanceId: string;
  /** T3 Code driver kind: codex | claudeAgent | antigravity | ... */
  driver_kind: string;
  /** Name of the model option that carries reasoning effort in delegate_task.target.options. */
  effort_option_id: string;
  /** Canonical effort -> provider-specific option value. */
  effort_values: Partial<Record<Effort, string>>;
  /** Whether a thread on this provider can act as orchestrator (call delegate_task). */
  can_orchestrate: boolean;
  /**
   * When true and this provider is omitted from a non-empty `available` list, infer its runnable
   * models from the local T3 Code snapshot, live hub quota, or T3 Code settings.json (unverified).
   */
  availability_fallback?: boolean;
  /** Added from a T3 Code snapshot (not in YAML): a copy of the YAML provider with the same driver_kind. */
  auto_instance?: boolean;
}

export interface PoolConfig {
  key: string;
  label: string;
  windows: string;
  /** Fraction of the pool kept for risk=high tasks. */
  reserve: number;
  /** Rough API-equivalent USD that one usage window can absorb. Calibrate from your own usage. */
  window_budget_usd: number;
  /** First automatic usage source (local Claude Code / Codex CLI login, T3 Code snapshot); "none" = manual update_quota only. */
  usage_source: UsageSource;
  /** All usage sources in order (`usage_source` may be a list in YAML); the first fresh reading wins. */
  usage_sources: UsageSource[];
  /** t3_snapshot: instance whose snapshot to read; default = the only instance among the pool's models. */
  usage_instance?: string;
  /**
   * t3_snapshot: window ids that measure the whole pool, as glob patterns (`gemini-argon-*`); `!pattern` excludes.
   * Default: every window that is not limited to some models (`modelIds` / `providerIds`).
   */
  usage_windows?: string[];
  /**
   * antigravity_hub: model labels that draw on this pool, as glob patterns (`Gemini 4 Argon*`); `!pattern` excludes.
   * Antigravity reports a quota per model; models of one bucket share the same remaining fraction and reset time.
   */
  usage_models?: string[];
}

/** Where a model field's effective value came from (see src/catalog.ts). */
export interface FieldOrigin {
  /** yaml = from config/router.yaml; catalog:<source> = catalog overlay; default = neither. */
  source: string;
  /** The YAML value is pinned (`pinned:` in the model) and always wins over the catalog. */
  pinned?: boolean;
  /** YAML seed value that the catalog value replaced. */
  seed?: unknown;
  /** Date of the catalog value. */
  date?: string;
  expires?: string;
  note?: string;
  /** Catalog value not applied (pinned YAML value, change above catalog_sync.max_price_change, temporary price). */
  shadowed?: { value: unknown; source: string; date?: string; expires?: string };
}

export const PINNABLE_FIELDS = ["price", "efforts", "label"] as const;
export type PinnableField = (typeof PINNABLE_FIELDS)[number];

export const PRICE_SOURCES = ["litellm", "openrouter"] as const;
export type PriceSource = (typeof PRICE_SOURCES)[number];

export interface ModelConfig {
  key: string;
  provider: string;
  model: string;
  label: string;
  /** Same underlying model served by different providers shares a family (and benchmark scores). */
  family: string;
  pool: string;
  enabled: boolean;
  /** Subjective tier prior in 0..1, used when a benchmark score is missing. */
  prior: number;
  efforts: Effort[];
  price: { input: number; output: number };
  capabilities: Need[];
  effort_curve?: Partial<Record<Effort, number>>;
  /** Only used when no other provider can run the same family (e.g. Claude via Antigravity). */
  fallback_only: boolean;
  notes?: string;
  /** Origin of the fields the catalog may supply: price.input, price.output, efforts, label. */
  origin?: Record<string, FieldOrigin>;
  /** YAML fields that always win over the catalog: price | efforts | label. Other YAML values are seeds. */
  pinned: PinnableField[];
  /** Known temporary price: a source price equal to it is stored with `expires: until` and never becomes permanent. */
  promo?: { price: { input: number; output: number }; until: string };
  /** Ids of this model in price sources; null disables a source. Defaults: see sourceIds() in src/refresh.ts. */
  source_ids?: { openrouter?: string | null; litellm?: string | null };
  /** Effort chosen by model slug instead of an option (from the catalog): effort → slug passed as `model`. */
  effort_slugs?: Partial<Record<Effort, string>>;
  /** Instance id when the model was added from a T3 Code snapshot as a copy of a YAML model (`<key>@<instanceId>`). */
  auto_instance?: string;
  effort_option_id?: string;
  provisional?: boolean;
}

export interface BenchmarkDef {
  sync?: import("./benchdata.ts").SyncSpec;
  key: string;
  label: string;
  scale: "percent" | "elo";
  /** Best known score on the leaderboard at `as_of` (used for normalisation). */
  reference: number;
  url: string;
  as_of: string;
  note?: string;
}

export interface ScoreEntry {
  value: number;
  kind: ScoreKind;
  date: string;
  note?: string;
}

export interface ProfileWeights {
  quality: number;
  cost: number;
  quota: number;
}

export interface RouterConfig {
  language: LanguageSetting;
  profile: Profile;
  options_format: "array" | "object";
  data_stale_after_days: number;
  /** Automatic quota reading for pools with a usage_source. */
  quota_sync: {
    enabled: boolean;
    max_age_minutes: number;
    timeout_ms: number;
    quota_source_divergence_pp: number;
    antigravity_daemon_dir?: string;
  };
  /** D5: background catalog refresh from recommend_executor / router_status (see src/autorefresh.ts). */
  catalog_refresh: {
    enabled: boolean;
    interval_hours: number;
    /** Wait after a run in which every source failed. */
    retry_after_error_hours: number;
    /** Warn when no run has refreshed anything for this long. */
    stale_after_days: number;
  };
  /** Catalog refresh: price sources in priority order, Codex models cache, max automatic price change. */
  catalog_sync: {
    provisional_prior: number;
    timeout_ms: number;
    price_sources: PriceSource[];
    /** Path to Codex CLI's models cache; default $CODEX_HOME/models_cache.json or ~/.codex/models_cache.json. */
    codex_models_cache?: string;
    /** A catalog price that differs from the YAML seed by more than this share is not applied, only warned about. */
    max_price_change: number;
    /** D8: read T3 Code provider snapshots (<t3 home>/caches/<instanceId>.json). */
    t3_snapshots: boolean;
    /** T3 Code base dir; default $T3CODE_HOME or ~/.t3. */
    t3_home?: string;
    /** Snapshots checked longer ago than this are not applied, only warned about. */
    t3_snapshot_max_age_days: number;
    /** Add instances found in snapshots but missing in YAML (second accounts) as copies of the YAML provider. */
    auto_instances: boolean;
    /** D4: model ids (globs) never reported as new, e.g. image or audio models. */
    ignore_models: string[];
    /** D4: a model first seen within this many days is shown in recommendation warnings. */
    new_model_days: number;
  };
  profiles: Record<Profile, ProfileWeights>;
  thresholds: Record<Risk, number>;
  size_threshold_shift: Record<Size, number>;
  task_threshold_shift: Partial<Record<TaskType, number>>;
  est_tokens: Record<Size, number>;
  effort_token_multiplier: Record<Effort, number>;
  input_share: number;
  default_effort_curve: Record<Effort, number>;
  policy: {
    max_effort: Effort;
    high_risk_min_prior: number;
    imputed_penalty: number;
    headroom_scale: number;
    uncertainty_penalty: number;
    cost_log_span: number;
    weak_prior_below: number;
    weak_max_effort: Effort;
    unknown_quota_assumption: number;
    source_weight: Record<ScoreKind, number>;
    learning_prior_weight: number;
    min_outcomes_for_learning: number;
    /**
     * Safety margin (share of a window) subtracted on top of the task's estimated share before comparing
     * with the pool reserve. Wider when the quota estimate is less reliable: manual reports and old values.
     */
    quota_margin: { auto: number; manual: number; per_hour: number; max: number };
  };
  /** How own outcome history and expected cost take part in the choice (shadow = computed and logged only). */
  learning: {
    mode: LearningMode;
    expected_cost: ExpectedCostMode;
    bayesian?: BayesianConfig;
    activation?: ActivationCriteria;
  };
  /** Phase 6: burn-rate forecast, dynamic reserve release, and automatic window_budget_usd calibration. */
  quota_forecast: {
    lookback_hours: number;
    min_span_hours: number;
    burn_pressure_multiplier: number;
    reserve_release_hours: number;
    auto_budget: boolean;
    min_budget_samples: number;
    budget_prior_weight: number;
  };
  task_benchmarks: Record<TaskType, Record<string, number>>;
  providers: Record<string, ProviderConfig>;
  pools: Record<string, PoolConfig>;
  models: ModelConfig[];
  benchmarks: Record<string, BenchmarkDef>;
  /** family -> benchmark key -> score */
  scores: Record<string, Record<string, ScoreEntry>>;
  benchmarks_as_of: string;
  /**
   * D7: version of the data behind every choice, stored with each decision. `id` changes when any part changes;
   * the parts tell which: config/router.yaml, config/benchmarks.yaml, or the catalog overlay (prices, efforts, instances).
   */
  data_version: DataVersion;
  /** Catalog overlay that was applied (path, last update, entry count) and problems found while applying it. */
  catalog: {
    path: string | null;
    updated_at?: string;
    models: number;
    /** T3 Code instances known from snapshots; `auto` = added from the snapshot, not in YAML. */
    instances: Array<{
      id: string;
      driver: string;
      status: string;
      checked_at: string;
      source: string;
      models: string[];
      selection?: import("./catalog.ts").CatalogInstance["selection"];
      provider: string | null;
      auto: boolean;
    }>;
    /** D4: models in the sources but not in the config (with a YAML draft), and configured models the sources no longer list. */
    benchmark_sources?: import("./benchcache.ts").BenchmarkStatus;
    inventory?: import("./catalog.ts").Catalog["inventory"];
    questions: import("./questions.ts").DiscoveryQuestion[];
    discovery: import("./runtime.ts").DiscoveryEntry[];
    model_changes: import("./changes.ts").ModelChanges;
    warnings: string[];
  };
}

export interface DataVersion {
  /** Short hash of all parts. */
  id: string;
  /** Short hash of config/router.yaml as parsed (formatting and comments do not count). */
  config: string;
  /** Short hash of config/benchmarks.yaml as parsed, and its as_of. */
  benchmarks: string;
  benchmarks_as_of: string;
  /** Short hash of the catalog data that can change a choice (model values and instances), and its last update. */
  catalog: string;
  catalog_updated_at?: string;
}

export type AvailabilityState = "verified" | "inferred" | "unverified";

export interface AvailableModel {
  providerInstanceId: string;
  model: string;
  driverKind?: string;
  canRunChildTask?: boolean;
  effortOptionId?: string;
  efforts?: Effort[];
  capabilities?: Need[];
  /** Default is "verified" (from orchestrator_capabilities); augmented entries may be "inferred" or "unverified". */
  availability?: AvailabilityState;
  availabilitySource?: "t3_snapshot" | "live_hub" | "settings_fallback";
}

/** Executor explicitly named by the user in their request (both model and effort are required). */
export interface UserNamedExecutor {
  /** Config model key (e.g. "gemini-4-neon"), or omit and pass `model` (+ optional `providerInstanceId`). */
  model_key?: string;
  /** Provider instance id (e.g. "antigravity", "codex", "claudeAgent") to select or disambiguate `model`. */
  providerInstanceId?: string;
  /** Raw model id (e.g. "gemini-4-neon" or an effort slug) when `model_key` is omitted. */
  model?: string;
  /** Reasoning effort explicitly named by the user (required). */
  effort: Effort;
  /** Side-effect action classes explicitly covered by the user's request (default empty). */
  allow_actions?: ActionClass[];
  /** Confirm `current` when `current_check` is `unverified` (ignored on `mismatch`). */
  confirm_current?: boolean;
}

export interface TaskInput {
  task_summary: string;
  task_type: TaskType;
  size: Size;
  risk: Risk;
  needs?: Need[];
  profile?: Profile;
  /** Models the orchestrator can actually run (from orchestrator_capabilities). Optional. */
  available?: AvailableModel[];
  exclude_providers?: string[];
  /** Card language override ('ru' | 'en' | 'auto'); 'auto' or omitted uses config/router.yaml (fallback 'en'). */
  language?: LanguageSetting;
  /** Provider instance, model and effort of the current thread, if known. */
  current?: { providerInstanceId?: string; model?: string; effort?: Effort };
  /** What `t3_thread_read` reported for this thread (instance, model, effort). Used only to verify `current`. */
  thread_state?: { providerInstanceId?: string; model?: string; effort?: Effort };
  /** Result of checking `current` against `thread_state`; set by the router. */
  current_check?: CurrentCheck;
  /** Explicit model and effort named by the user in their request (auto-approved on recommend_executor). */
  user_named?: UserNamedExecutor;
}

export type CurrentField = "providerInstanceId" | "model" | "effort";

/** verified: thread data matches `current`; mismatch: it differs; unverified: no thread data to compare with. */
export interface CurrentCheck {
  status: "verified" | "mismatch" | "unverified";
  mismatches: Array<{ field: CurrentField; current: string; actual: string }>;
}

export interface PoolStatus {
  key: string;
  label: string;
  remaining: number;
  known: boolean;
  rate_limited: boolean;
  rate_limited_until?: string;
  resets_at?: string;
  /** Where the known value came from: manual (update_quota), claude-api, codex-api, codex-sessions. */
  source?: string;
  reported_at?: string;
  sync_error?: string;
  /** Phase 6: burn-rate forecast and dynamic reserve for this pool. */
  forecast?: PoolForecast;
}

export interface BudgetCalibration {
  pool: string;
  config_usd: number;
  observed_usd: number | null;
  median_usd: number | null;
  effective_usd: number;
  samples: number;
  applied: boolean;
}

export interface PoolForecast {
  effective_budget_usd: number;
  recent_attempts: number;
  recent_usd: number;
  usd_per_hour: number;
  share_per_hour: number;
  hours_to_exhaustion: number | null;
  hours_to_reset: number | null;
  will_exhaust_before_reset: boolean;
  base_reserve: number;
  effective_reserve: number;
  pressure_multiplier: number;
}

export interface DelegateTarget {
  providerInstanceId: string;
  model: string;
  options: Array<{ id: string; value: string }> | Record<string, string>;
}

export interface Candidate {
  rank: number;
  model_key: string;
  label: string;
  provider: string;
  family: string;
  effort: Effort;
  target: DelegateTarget;
  fit: number;
  threshold: number;
  below_threshold: boolean;
  est_tokens: number;
  est_api_usd: number;
  /** Expected API-equivalent USD including a possible escalation: est + (1 − p_success) × escalation cost. */
  exp_api_usd: number;
  /** Bayesian posterior probability of success (Beta-Binomial over exact cell + model×task_type prior). */
  p_success: number;
  utility: number;
  /** `margin` is the safety margin used in the reserve check (0 for unknown pools). */
  pool: { key: string; label: string; remaining: number; known: boolean; remaining_after: number; margin: number };
  evidence: {
    measured: string[];
    derived?: string[];
    availability_source?: string;
    price_sources?: string[];
    pending?: boolean;
    provisional_prior?: number;
    imputed: string[];
    /** Measured scores older than data_stale_after_days (or undated), as "benchmark (date)". */
    stale: string[];
    learned?: { n: number; score: number };
    bayesian?: BayesianEstimate;
  };
  reasons: string[];
  /** True only when instance, model and effort of the current thread are all known and match. */
  same_as_current: boolean;
  /** verified: confirmed by orchestrator_capabilities; inferred: from local snapshot/hub; unverified: not checked. */
  availability: AvailabilityState;
}

export interface Recommendation {
  decision_id: string;
  task: TaskInput;
  profile: Profile;
  threshold: number;
  candidates: Candidate[];
  excluded: Array<{ model_key: string; reason: string }>;
  warnings: string[];
  card_markdown: string;
  /** Alternative choices computed in shadow mode, stored in the decision journal only. */
  shadow?: ShadowInfo;
}

/** Top of an alternative (shadow) ranking compared with the real one. */
export interface ShadowVariant {
  top: { model_key: string; effort: Effort } | null;
  /** True when the variant's first candidate (model or effort) differs from the real one. */
  changed: boolean;
  /** Candidates whose fit was adjusted by own history (learning variant only). */
  learned_cells: number;
  candidates: Array<{
    rank: number;
    model_key: string;
    effort: Effort;
    fit: number;
    est_api_usd: number;
    exp_api_usd: number;
    utility: number;
  }>;
}

export interface ShadowInfo {
  learning_mode: LearningMode;
  expected_cost_mode: ExpectedCostMode;
  variants: { learning?: ShadowVariant; expected_cost?: ShadowVariant };
}
