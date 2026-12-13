import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/;

export function parseTag(tag) {
  const match = TAG_RE.exec(tag);
  if (!match) {
    throw new Error(`Invalid release tag "${tag}". Expected vMAJOR.MINOR.PATCH[-(alpha|beta|rc).N].`);
  }
  const [, major, minor, patch, preChannel, preNum] = match;
  const version = preChannel ? `${major}.${minor}.${patch}-${preChannel}.${preNum}` : `${major}.${minor}.${patch}`;
  return {
    tag,
    version,
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    channel: preChannel ?? "stable",
    prerelease: Boolean(preChannel),
    preNum: preNum !== undefined ? Number(preNum) : null,
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extracts the markdown body of `## <version>` (optionally `— <date>` / `- <date>`)
 * from CHANGELOG.md.
 */
export function extractChangelogSection(markdown, version, { allowUnreleased = false } = {}) {
  const cleanVersion = version.replace(/^v/, "");
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const versionHeading = new RegExp(`^##\\s+v?${escapeRegExp(cleanVersion)}(?:\\s+(?:—|-|\\().*)?$`);

  const extract = (headingRe) => {
    const startIdx = lines.findIndex((line) => headingRe.test(line.trim()));
    if (startIdx === -1) return null;
    const body = [];
    for (let i = startIdx + 1; i < lines.length; i++) {
      if (/^##\s+/.test(lines[i])) break;
      body.push(lines[i]);
    }
    return body.join("\n").trim();
  };

  const section = extract(versionHeading);
  if (section !== null) {
    if (!section) {
      throw new Error(`CHANGELOG section for ${cleanVersion} is empty.`);
    }
    return section;
  }

  if (allowUnreleased) {
    const unreleased = extract(/^##\s+Unreleased\b/i);
    if (unreleased) return unreleased;
    return `Dry-run / draft release notes for ${cleanVersion} (no CHANGELOG section yet).`;
  }

  throw new Error(`CHANGELOG.md does not contain a "## ${cleanVersion}" section.`);
}

function parseArgs(argv) {
  const opts = {
    changelog: "CHANGELOG.md",
    allowUnreleased: false,
    validateTag: null,
    version: null,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version") opts.version = argv[++i];
    else if (arg === "--validate-tag") opts.validateTag = argv[++i];
    else if (arg === "--changelog") opts.changelog = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--allow-unreleased") opts.allowUnreleased = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.validateTag) {
    const parsed = parseTag(opts.validateTag);
    process.stdout.write(`${JSON.stringify(parsed)}\n`);
    if (!opts.version) process.exit(0);
  }
  if (!opts.version) {
    console.error(
      "Usage: node scripts/release/changelog-notes.mjs --version <X.Y.Z> [--changelog CHANGELOG.md] [--out notes.md] [--allow-unreleased]",
    );
    process.exit(1);
  }
  const markdown = readFileSync(opts.changelog, "utf8");
  const notes = extractChangelogSection(markdown, opts.version, { allowUnreleased: opts.allowUnreleased });
  if (opts.out) {
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, `${notes}\n`, "utf8");
  } else {
    process.stdout.write(`${notes}\n`);
  }
}
