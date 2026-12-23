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
2. Run `node scripts/release/plan-release.mjs --from <commit-or-origin/main>`. It prints JSON: current version, last stable tag, suggested version, tag name, the `## Unreleased` → `### Added` changelog entries (`changelogAdded`) and the commits grouped by type.
3. Show the user: the suggested version, why (commits grouped by type), and the tag `vX.Y.Z`.
4. Any entry in `changelogAdded` makes the version at least minor. Commits without a `feat:`/`fix:` prefix are listed under `added` if they added such an entry, otherwise under `other` and treated as patch. Read the `other` commits and say if one of them looks like a feature or a breaking change.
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
4. Get the merge commit of this PR: `gh pr view <pr> --json mergeCommit --jq .mergeCommit.oid`. Do not use `origin/main`: another PR may have been merged since. If the result is empty, stop and report. Then run `git fetch origin` so the commit exists locally.

## 5. Tag — only after an explicit "yes"

Before tagging, show again:
- version `X.Y.Z`;
- tag `vX.Y.Z`;
- commit (full SHA) the tag will point to;
- that the tag starts `release.yml` in `publish` mode and needs approval of the `release` environment in GitHub.

Wait for an explicit "yes" for this exact version and commit. Any other answer means stop. Only then create an annotated tag on that commit and push it (`git tag -a vX.Y.Z -m "Release vX.Y.Z" <sha>`, `git push origin vX.Y.Z`). The tag must be annotated: `release.yml` rejects lightweight tags.

## 6. After the tag

1. Find the run: `gh run list --branch vX.Y.Z` and print its full URL.
2. Tell the user to approve the `release` environment in GitHub (Review deployments). Do not approve it yourself.
3. Read the run status once and report:
   - whether the release was created (yes/no) and the release page;
   - the website result, from the "Website status" section of the run summary. The site jobs never fail the run, so a green run does not prove the site was updated;
   - the published version, confirmed.
   If the run is still waiting for approval, say so and stop.

## Recovering a failed release

The `recover` mode of `release.yml` (manual `workflow_dispatch`) rebuilds and verifies the draft release for an existing tag. It does not publish the release and **does not notify the website**: the site jobs run only in `publish` mode. If a release was completed through `recover`, tell the user that the draft still has to be published and the site rebuild has to be started by the owner. Do not do either yourself.
