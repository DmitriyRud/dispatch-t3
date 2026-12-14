import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveLanguage } from "./card.ts";
import { snapshotFile, type T3Snapshot } from "./t3snapshot.ts";
import type { AvailableModel, LanguageSetting, PoolStatus, ProviderConfig, RouterConfig } from "./types.ts";

export interface AugmentOptions {
  /** Pool statuses after quota sync (used to detect a live antigravity-hub reading). */
  pools?: Record<string, PoolStatus>;
  /** Override T3 Code home directory (defaults to catalog_sync.t3_home, $T3CODE_HOME, or ~/.t3). */
  t3Home?: string;
  now?: Date;
  language?: LanguageSetting;
}

export interface AugmentResult {
  available: AvailableModel[] | undefined;
  /** Provider keys augmented from local sources, with the method used. */
  augmented: Array<{ provider: string; source: "t3_snapshot" | "live_hub" | "settings_fallback"; models: number }>;
  warnings: string[];
}

const MS_DAY = 86_400_000;

function resolveT3Home(cfg: RouterConfig, override?: string): string {
  return override ?? cfg.catalog_sync.t3_home ?? process.env.T3CODE_HOME ?? join(homedir(), ".t3");
}

/** Reads `providerInstances[instanceId].enabled` from `~/.t3/userdata/settings.json`; returns undefined if unknown. */
function readSettingsEnabled(t3Home: string, instanceId: string): boolean | undefined {
  const path = join(t3Home, "userdata", "settings.json");
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    const entry = raw?.providerInstances?.[instanceId];
    if (entry && typeof entry === "object" && typeof entry.enabled === "boolean") return entry.enabled;
  } catch {
    // Broken settings.json — treat as unknown.
  }
  return undefined;
}

function readInstanceSnapshot(t3Home: string, instanceId: string): T3Snapshot | null {
  const path = join(t3Home, "caches", `${instanceId}.json`);
  if (!existsSync(path)) return null;
  try {
    return snapshotFile(path);
  } catch {
    return null;
  }
}

function hasLiveHubPool(
  cfg: RouterConfig,
  p: ProviderConfig,
  pools: Record<string, PoolStatus> | undefined,
  now: Date,
): boolean {
  if (!pools) return false;
  const maxAgeMs = Math.max(cfg.quota_sync.max_age_minutes, 5) * 60_000 * 6; // up to 30m grace
  const poolKeys = new Set(cfg.models.filter((m) => m.enabled && m.provider === p.key).map((m) => m.pool));
  for (const key of poolKeys) {
    const st = pools[key];
    if (!st?.known || st.source !== "antigravity-hub" || !st.reported_at) continue;
    const age = now.getTime() - Date.parse(st.reported_at);
    if (!Number.isNaN(age) && age <= maxAgeMs) return true;
  }
  return false;
}

/**
 * When the orchestrator passes a non-empty `available` list that omits a provider with
 * `availability_fallback: true` (e.g. Antigravity when T3 Code's probe sleeps or the agent
 * dropped it), recovers its runnable models from local T3 Code state:
 *   1. Fresh T3 Code snapshot (`~/.t3/caches/<id>.json`, status=ready) -> `inferred`
 *   2. Live Antigravity hub quota reading -> configured models (filtered by snapshot if any) as `inferred`
 *   3. Enabled in `~/.t3/userdata/settings.json` -> configured models (filtered by snapshot if any) as `unverified`
 *
 * Preserves P1: `undefined` stays `undefined`, and `[]` (nothing runnable) stays `[]`.
 */
export function augmentAvailable(
  cfg: RouterConfig,
  input: AvailableModel[] | undefined,
  opts: AugmentOptions = {},
): AugmentResult {
  if (input === undefined || input.length === 0) {
    return { available: input, augmented: [], warnings: [] };
  }

  const now = opts.now ?? new Date();
  const t3Home = resolveT3Home(cfg, opts.t3Home);
  const maxAgeMs = cfg.catalog_sync.t3_snapshot_max_age_days * MS_DAY;
  const out: AvailableModel[] = [...input];
  const augmented: AugmentResult["augmented"] = [];
  const warnings: string[] = [];

  for (const p of Object.values(cfg.providers)) {
    if (!p.availability_fallback || !cfg.catalog_sync.t3_snapshots) continue;
    const alreadyPresent = input.some(
      (a) => a.providerInstanceId === p.providerInstanceId || (a.driverKind && a.driverKind === p.driver_kind),
    );
    if (alreadyPresent) continue;

    const settingsEnabled = readSettingsEnabled(t3Home, p.providerInstanceId);
    if (settingsEnabled === false) continue;

    const snap = readInstanceSnapshot(t3Home, p.providerInstanceId);
    if (
      snap &&
      (!snap.enabled ||
        snap.status === "disabled" ||
        snap.driver !== p.driver_kind ||
        snap.instanceId !== p.providerInstanceId)
    )
      continue;

    const snapAge = snap ? now.getTime() - Date.parse(snap.checkedAt) : Infinity;
    const snapFresh =
      !!snap && snap.status === "ready" && snap.models.length > 0 && !Number.isNaN(snapAge) && snapAge <= maxAgeMs;

    if (snapFresh && snap) {
      for (const m of snap.models) {
        out.push({
          providerInstanceId: p.providerInstanceId,
          model: m.slug,
          driverKind: p.driver_kind,
          availabilitySource: "t3_snapshot",
          availability: "inferred",
        });
      }
      augmented.push({ provider: p.key, source: "t3_snapshot", models: snap.models.length });
      continue;
    }

    const configuredSlugs = cfg.models.filter((m) => m.enabled && m.provider === p.key).map((m) => m.model);
    if (!configuredSlugs.length) continue;

    // If an older snapshot exists with models, avoid re-introducing models that were already removed from it.
    const snapSlugs = snap && snap.models.length > 0 ? new Set(snap.models.map((m) => m.slug)) : null;
    const candidateSlugs = snapSlugs ? configuredSlugs.filter((s) => snapSlugs.has(s)) : configuredSlugs;
    const slugs = candidateSlugs.length ? candidateSlugs : configuredSlugs;

    if (hasLiveHubPool(cfg, p, opts.pools, now)) {
      for (const slug of slugs) {
        out.push({
          providerInstanceId: p.providerInstanceId,
          model: slug,
          driverKind: p.driver_kind,
          availabilitySource: "live_hub",
          availability: "inferred",
        });
      }
      augmented.push({ provider: p.key, source: "live_hub", models: slugs.length });
      continue;
    }

    if (settingsEnabled === true) {
      for (const slug of slugs) {
        out.push({
          providerInstanceId: p.providerInstanceId,
          model: slug,
          driverKind: p.driver_kind,
          availabilitySource: "settings_fallback",
          availability: "unverified",
        });
      }
      augmented.push({ provider: p.key, source: "settings_fallback", models: slugs.length });
      warnings.push(
        resolveLanguage(cfg.language, opts.language) === "ru"
          ? `${p.label} не пришёл из orchestrator_capabilities; модели добавлены по конфигу (не проверено, провайдер включён в настройках T3 Code).`
          : `${p.label} was omitted by orchestrator_capabilities; using configured models (unverified, provider is enabled in T3 Code settings).`,
      );
    }
  }

  return { available: out, augmented, warnings };
}
