import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const PATCH_TYPES = new Set(["fix", "chore", "docs", "test"]);

/** Parses "X.Y.Z" (no prerelease suffix) into numbers, or returns null. */
export function parseVersion(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * Classifies one commit by its message.
 * Returns { type, breaking }. type is the conventional-commit type, or "other" when the
 * subject does not follow the convention.
 */
export function classifyCommit(subject, body = "") {
  const m = /^(\w+)(\([^)]*\))?(!)?:\s/.exec(subject);
  const type = m ? m[1].toLowerCase() : "other";
  const breaking = Boolean(m?.[3]) || /^BREAKING[ -]CHANGE:/m.test(body);
  return { type, breaking };
}

/** The bump level for a list of { subject, body } commits: major | minor | patch. */
export function suggestBump(commits) {
  let level = "patch";
  for (const c of commits) {
    const { type, breaking } = classifyCommit(c.subject, c.body);
    if (breaking) return "major";
    if (type === "feat") level = "minor";
  }
  return level;
}

export function bumpVersion(version, level) {
  const [major, minor, patch] = version;
  if (level === "major") return [major + 1, 0, 0];
  if (level === "minor") return [major, minor + 1, 0];
  return [major, minor, patch + 1];
}

/**
 * Builds the release plan. Pure: all git/package data comes in as arguments.
 * Prerelease tags (-rc, -alpha, -beta) are ignored: the plan is always a stable version.
 * Base version = the larger of the package.json version and the latest stable tag.
 */
export function planRelease({ packageVersion, tags, commits, from }) {
  const stable = tags.filter((t) => STABLE_TAG.test(t));
  const ignoredTags = tags.filter((t) => t.startsWith("v") && !STABLE_TAG.test(t));
  const latest = stable
    .map((t) => ({ tag: t, v: parseVersion(t.slice(1)) }))
    .sort((a, b) => compareVersions(b.v, a.v))[0];
  const pkg = parseVersion(packageVersion);
  if (!pkg) throw new Error(`package.json version is not plain X.Y.Z: ${packageVersion}`);
  const base = latest && compareVersions(latest.v, pkg) > 0 ? latest.v : pkg;
  const bump = suggestBump(commits);
  const next = bumpVersion(base, bump).join(".");
  const byType = {};
  for (const c of commits) {
    const { type, breaking } = classifyCommit(c.subject, c.body);
    const key = breaking ? "breaking" : type;
    byType[key] ??= [];
    byType[key].push({ sha: c.sha, subject: c.subject });
  }
  return {
    from,
    currentVersion: packageVersion,
    lastTag: latest?.tag ?? null,
    ignoredPrereleaseTags: ignoredTags,
    commitCount: commits.length,
    bump,
    suggestedVersion: next,
    tag: `v${next}`,
    commitsByType: byType,
  };
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

/** Reads package version, tags and commits from the repository at `cwd`, for the ref `from`. */
export function readRepoState({ cwd, from }) {
  const packageVersion = JSON.parse(git(["show", `${from}:package.json`], cwd)).version;
  const tags = git(["tag", "--list", "v*", "--merged", from], cwd).split("\n").filter(Boolean);
  const stable = tags
    .filter((t) => STABLE_TAG.test(t))
    .sort((a, b) => compareVersions(parseVersion(b.slice(1)), parseVersion(a.slice(1))));
  const range = stable[0] ? `${stable[0]}..${from}` : from;
  const raw = git(["log", range, "--format=%H%x1f%s%x1f%b%x1e"], cwd);
  const commits = raw
    .split("\x1e")
    .map((r) => r.replace(/^\n/, ""))
    .filter((r) => r.trim() !== "")
    .map((r) => {
      const [sha, subject, body] = r.split("\x1f");
      return { sha: sha.slice(0, 12), subject, body: body ?? "" };
    });
  return { packageVersion, tags, commits };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--from");
  const from = i >= 0 && argv[i + 1] ? argv[i + 1] : "origin/main";
  const cwd = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const plan = planRelease({ ...readRepoState({ cwd, from }), from });
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
}
