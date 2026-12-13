---
name: release
description: Prepare and publish a stable release of this repository (version bump, changelog, PR, merge, tag) with explicit user confirmations. Use when the user runs /release or asks to cut a release.
---

# Release

Plain-language steps for releasing this repository. Do them in order. Do not use Dispatch cards inside this skill.

## Hard rules

Never do any of these:
- delete tags or branches;
- change GitHub settings, rulesets or environments;
- read or touch secrets, or call the Deploy Hook;
- merge pull requests that are not the release PR;
- force-push.

Do not approve the `release` environment yourself. Do not touch the website: its rebuild is automatic.

If any step fails, stop, show the exact error, and do not try workarounds.

Pre-releases (`-rc`, `-alpha`, `-beta`) are not published through this skill. If the user asks for one, say it only goes through dry-run and is not published.

## 1. Ask once

Ask exactly one question: "Which release, and from which commit (default `origin/main`)?"
If the user already named a version or a commit, do not ask.

## 2. Plan

1. `git fetch origin`.
2. Run `node scripts/release/plan-release.mjs --from <commit-or-origin/main>`. It prints JSON: current version, last stable tag, suggested version, tag name and the commits grouped by type.
3. Show the user: the suggested version, why (commits grouped by type), and the tag `vX.Y.Z`.
4. Commits listed under `other` do not follow the `feat:`/`fix:` convention, so the script treats them as patch. Read them and say if one of them looks like a feature or a breaking change.
5. Accept a different version if the user gives one. It must be plain `X.Y.Z`, higher than the last tag.

## 3. Release branch

1. Create `release/vX.Y.Z` from the chosen commit (`git switch -c release/vX.Y.Z <sha>`).
2. Set the new version in `package.json` and in every place it is duplicated: the root `package-lock.json` (the top `version` and `packages[""].version`), and `README.md` / `README.ru.md` where they state the version number. Search with `grep -rn "<old version>"` to find all of them, and do not change unrelated numbers.
3. In `CHANGELOG.md` add `## X.Y.Z — YYYY-MM-DD` (today's date) directly under `## Unreleased`, above the previous releases. Leave `## Unreleased` empty. Write the entries from the commit list, using the existing sections (`### Added`, `### Changed`, `### Fixed`).
4. Run `npm run check`. If it fails, stop and show the output.

## 4. Pull request

1. Commit (`Release vX.Y.Z`), push the branch, open a PR into `main` with `gh pr create`.
2. Wait for green checks: poll `gh pr checks <pr>` with a pause between reads (about 30 s). Stop after about 15 minutes in total. Do not loop forever. If checks fail or time out, stop and report.
3. Merge only this PR: `gh pr merge <pr> --squash --match-head-commit <head-sha>`.
4. Find the merge commit SHA on `main` (`git fetch origin && git rev-parse origin/main`).

## 5. Tag — only after an explicit "yes"

Before tagging, show again:
- version `X.Y.Z`;
- tag `vX.Y.Z`;
- commit (full SHA) the tag will point to;
- that the tag starts `release.yml` in `publish` mode and needs approval of the `release` environment in GitHub.

Wait for an explicit "yes" for this exact version and commit. Any other answer means stop. Only then create the tag on that commit and push the tag (`git tag vX.Y.Z <sha>`, `git push origin vX.Y.Z`).

## 6. After the tag

1. Find the run: `gh run list --branch vX.Y.Z` and print its full URL.
2. Tell the user to approve the `release` environment in GitHub (Review deployments). Do not approve it yourself.
3. Read the run status once and report:
   - whether the release was created (yes/no) and the release page;
   - whether the website rebuild job "Trigger Methodgrain site rebuild" ran;
   - the published version, confirmed.
   If the run is still waiting for approval, say so and stop.
