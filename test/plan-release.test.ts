import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { ROOT } from "../src/config.ts";

type Commit = { sha: string; subject: string; body?: string; changelogAdded?: boolean };
type Plan = {
  bump: string;
  suggestedVersion: string;
  tag: string;
  lastTag: string | null;
  ignoredPrereleaseTags: string[];
  changelogAdded: string[];
  commitsByType: Record<string, unknown[]>;
};
const { planRelease, unreleasedAdded, addsUnreleasedEntry } = (await import(
  pathToFileURL(join(ROOT, "scripts/release/plan-release.mjs")).href
)) as {
  planRelease: (a: {
    packageVersion: string;
    tags: string[];
    commits: Commit[];
    from: string;
    changelog?: string;
  }) => Plan;
  unreleasedAdded: (markdown: string) => string[];
  addsUnreleasedEntry: (before: string, after: string) => boolean;
};

const plan = (subjects: Array<string | [string, string]>, tags = ["v0.2.1"], packageVersion = "0.2.1") =>
  planRelease({
    packageVersion,
    tags,
    from: "origin/main",
    commits: subjects.map((s, i) => ({
      sha: `sha${i}`,
      subject: typeof s === "string" ? s : s[0],
      body: typeof s === "string" ? "" : s[1],
    })),
  });

describe("plan-release", () => {
  it("only fix/chore/docs/test commits -> patch", () => {
    const p = plan(["fix: a", "chore(deps): b", "docs: c", "test: d"]);
    assert.equal(p.bump, "patch");
    assert.equal(p.suggestedVersion, "0.2.2");
    assert.equal(p.tag, "v0.2.2");
  });

  it("a feat commit -> minor", () => {
    const p = plan(["fix: a", "feat(card): b"]);
    assert.equal(p.bump, "minor");
    assert.equal(p.suggestedVersion, "0.3.0");
  });

  it("BREAKING CHANGE in body or `!:` in subject -> major", () => {
    assert.equal(plan(["feat: a", ["fix: b", "Details\n\nBREAKING CHANGE: removed x"]]).suggestedVersion, "1.0.0");
    const p = plan(["feat!: drop old config"]);
    assert.equal(p.bump, "major");
    assert.equal(p.suggestedVersion, "1.0.0");
    assert.ok(p.commitsByType.breaking);
  });

  it("prerelease tags are ignored and never suggested", () => {
    const p = plan(["fix: a"], ["v0.2.1", "v0.3.0-rc.1", "v0.3.0-alpha.2"]);
    assert.equal(p.lastTag, "v0.2.1");
    assert.deepEqual(p.ignoredPrereleaseTags.sort(), ["v0.3.0-alpha.2", "v0.3.0-rc.1"]);
    assert.equal(p.suggestedVersion, "0.2.2");
    assert.doesNotMatch(p.tag, /-/);
  });

  it("package.json version is not a prerelease; non-conventional commits count as patch", () => {
    assert.equal(plan(["Add something"]).bump, "patch");
    assert.throws(() => plan(["fix: a"], ["v0.2.1"], "0.3.0-rc.1"));
  });

  describe("Unreleased `Added` entries", () => {
    const released = "## 0.2.1 — 2026-12-13\n\n### Added\n- Old feature\n";
    const fixedOnly = `# Changelog\n\n## Unreleased\n\n### Fixed\n- A bug\n\n${released}`;
    const withAdded = `# Changelog\n\n## Unreleased\n\n### Added\n- New feature\n  - detail\n\n### Fixed\n- A bug\n\n${released}`;
    const planWith = (changelog: string, commits: Commit[]) =>
      planRelease({ packageVersion: "0.2.1", tags: ["v0.2.1"], from: "origin/main", commits, changelog });

    it("raise the bump to minor when no commit is a feat", () => {
      const p = planWith(withAdded, [
        { sha: "a", subject: "Allow something" },
        { sha: "b", subject: "fix: c" },
      ]);
      assert.equal(p.bump, "minor");
      assert.equal(p.suggestedVersion, "0.3.0");
      assert.deepEqual(p.changelogAdded, ["- New feature"]);
    });

    it("do not lower a breaking change, and released or empty sections do not count", () => {
      assert.equal(planWith(withAdded, [{ sha: "a", subject: "feat!: drop x" }]).bump, "major");
      assert.equal(planWith(fixedOnly, [{ sha: "a", subject: "Fix it" }]).bump, "patch");
      assert.equal(planWith(`## Unreleased\n\n### Added\n\n${released}`, [{ sha: "a", subject: "x" }]).bump, "patch");
    });

    it("move the commit that added them from `other` to `added`", () => {
      const p = planWith(withAdded, [
        { sha: "a", subject: "Allow something (#1)", changelogAdded: true },
        { sha: "b", subject: "Tidy up" },
        { sha: "c", subject: "fix: c", changelogAdded: true },
      ]);
      assert.deepEqual(p.commitsByType.added, [{ sha: "a", subject: "Allow something (#1)" }]);
      assert.deepEqual(p.commitsByType.other, [{ sha: "b", subject: "Tidy up" }]);
      assert.equal(p.commitsByType.fix?.length, 1);
    });

    it("are detected by comparing the changelog before and after a commit", () => {
      assert.equal(addsUnreleasedEntry(fixedOnly, withAdded), true);
      assert.equal(addsUnreleasedEntry("", withAdded), true);
      assert.equal(addsUnreleasedEntry(withAdded, withAdded.replace("New feature", "Reworded")), false);
      assert.equal(addsUnreleasedEntry(withAdded, fixedOnly), false);
      assert.deepEqual(unreleasedAdded(withAdded.replaceAll("\n", "\r\n")), ["- New feature"]);
    });
  });

  it("CLI prints JSON for the current repository", () => {
    const out = execFileSync(process.execPath, [join(ROOT, "scripts/release/plan-release.mjs"), "--from", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const p = JSON.parse(out) as Plan;
    assert.match(p.suggestedVersion, /^\d+\.\d+\.\d+$/);
    assert.equal(p.tag, `v${p.suggestedVersion}`);
  });
});
