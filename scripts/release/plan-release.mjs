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

/** The entries (top-level bullets) under `## Unreleased` -> `### Added` in CHANGELOG.md text. */
export function unreleasedAdded(markdown) {
  const entries = [];
  let inUnreleased = false;
  let inAdded = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^##\s/.test(line)) {
      inUnreleased = /^##\s+Unreleased\b/i.test(line);
      inAdded = false;
    } else if (/^###\s/.test(line)) {
      inAdded = inUnreleased && /^###\s+Added\s*$/i.test(line);
    } else if (inAdded && /^[-*]\s+\S/.test(line)) {
      entries.push(line.trim());
    }
  }
  return entries;
}

/** True when `after` has more Unreleased "Added" entries than `before` (rewording is not an addition). */
export function addsUnreleasedEntry(before, after) {
  return unreleasedAdded(after).length > unreleasedAdded(before).length;
}

/**
 * The group a commit is listed under. A commit without a conventional type that adds an
 * Unreleased "Added" entry (`changelogAdded`) goes to "added" instead of "other".
 */
function commitGroup(c) {
  const { type, breaking } = classifyCommit(c.subject, c.body);
  if (breaking) return "breaking";
  return type === "other" && c.changelogAdded ? "added" : type;
}

/**
 * The bump level: major | minor | patch. Any "Added" entry in the Unreleased changelog
 * section raises the level to at least minor, whatever the commit subjects say.
 */
export function suggestBump(commits, changelog = "") {
  let level = unreleasedAdded(changelog).length > 0 ? "minor" : "patch";
  for (const c of commits) {
    const group = commitGroup(c);
    if (group === "breaking") return "major";
    if (group === "feat" || group === "added") level = "minor";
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
export function planRelease({ packageVersion, tags, commits, from, changelog = "" }) {
  const stable = tags.filter((t) => STABLE_TAG.test(t));
  const ignoredTags = tags.filter((t) => t.startsWith("v") && !STABLE_TAG.test(t));
  const latest = stable
    .map((t) => ({ tag: t, v: parseVersion(t.slice(1)) }))
    .sort((a, b) => compareVersions(b.v, a.v))[0];
  const pkg = parseVersion(packageVersion);
  if (!pkg) throw new Error(`package.json version is not plain X.Y.Z: ${packageVersion}`);
  const base = latest && compareVersions(latest.v, pkg) > 0 ? latest.v : pkg;
  const bump = suggestBump(commits, changelog);
  const next = bumpVersion(base, bump).join(".");
  const byType = {};
  for (const c of commits) {
    const key = commitGroup(c);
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
    changelogAdded: unreleasedAdded(changelog),
    suggestedVersion: next,
    tag: `v${next}`,
    commitsByType: byType,
  };
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

/** CHANGELOG.md at `ref`, or "" when the ref or the file does not exist there. */
function changelogAt(ref, cwd) {
  try {
    return execFileSync("git", ["show", `${ref}:CHANGELOG.md`], {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

/** Reads package version, tags, changelog and commits from the repository at `cwd`, for the ref `from`. */
export function readRepoState({ cwd, from }) {
  const packageVersion = JSON.parse(git(["show", `${from}:package.json`], cwd)).version;
  const tags = git(["tag", "--list", "v*", "--merged", from], cwd).split("\n").filter(Boolean);
  const stable = tags
    .filter((t) => STABLE_TAG.test(t))
    .sort((a, b) => compareVersions(parseVersion(b.slice(1)), parseVersion(a.slice(1))));
  const range = stable[0] ? `${stable[0]}..${from}` : from;
  const raw = git(["log", range, "--format=%H%x1f%s%x1f%b%x1e"], cwd);
  const changelogShas = new Set(
    git(["log", range, "--no-merges", "--format=%H", "--", "CHANGELOG.md"], cwd).split("\n").filter(Boolean),
  );
  const commits = raw
    .split("\x1e")
    .map((r) => r.replace(/^\n/, ""))
    .filter((r) => r.trim() !== "")
    .map((r) => {
      const [sha, subject, body] = r.split("\x1f");
      const changelogAdded =
        changelogShas.has(sha) && addsUnreleasedEntry(changelogAt(`${sha}^`, cwd), changelogAt(sha, cwd));
      return { sha: sha.slice(0, 12), subject, body: body ?? "", changelogAdded };
    });
  return { packageVersion, tags, commits, changelog: changelogAt(from, cwd) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--from");
  const from = i >= 0 && argv[i + 1] ? argv[i + 1] : "origin/main";
  const cwd = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const plan = planRelease({ ...readRepoState({ cwd, from }), from });
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
}
