import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateReleaseManifest } from "./manifest.mjs";

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function parseSha256Sums(sumsPath) {
  const map = new Map();
  const lines = readFileSync(sumsPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const match = /^([0-9a-f]{64})\s{2}(.+)$/.exec(line);
    if (!match) throw new Error(`Malformed SHA256SUMS line: ${line}`);
    map.set(match[2], match[1]);
  }
  return map;
}

export function expectedReleaseFiles(dir) {
  const dirAbs = resolve(dir);
  const manifestPath = join(dirAbs, "release-manifest.json");
  const sumsPath = join(dirAbs, "SHA256SUMS");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const validation = validateReleaseManifest(manifest);
  if (!validation.valid) {
    throw new Error(`Invalid release-manifest.json: ${validation.errors.join("; ")}`);
  }
  const sums = parseSha256Sums(sumsPath);

  const fileNames = [
    ...manifest.assets.map((a) => a.name),
    manifest.integrity.sbom,
    "release-manifest.json",
    manifest.integrity.checksums,
  ];

  const files = fileNames.map((name) => {
    const fullPath = join(dirAbs, name);
    if (!existsSync(fullPath)) {
      throw new Error(`Expected release file missing locally: ${name}`);
    }
    const size = statSync(fullPath).size;
    const sha256 = sha256File(fullPath);
    if (name !== "SHA256SUMS") {
      if (sums.get(name) !== sha256) {
        throw new Error(`SHA256SUMS mismatch for ${name}`);
      }
    }
    const manifestAsset = manifest.assets.find((a) => a.name === name);
    if (manifestAsset) {
      if (manifestAsset.size !== size) {
        throw new Error(`Manifest size mismatch for ${name}: expected ${manifestAsset.size}, got ${size}`);
      }
      if (manifestAsset.sha256 !== sha256) {
        throw new Error(`Manifest sha256 mismatch for ${name}`);
      }
    }
    return { name, path: fullPath, size, sha256 };
  });

  return { manifest, files };
}

/**
 * Compares local expected release files with GitHub Release assets JSON (`gh release view --json assets`).
 * Returns { toUpload, alreadyUploaded, complete }.
 * Throws on any size or digest conflict so existing assets are never silently overwritten.
 */
export function compareWithGitHubAssets(dir, githubAssets) {
  const { manifest, files } = expectedReleaseFiles(dir);
  const remoteByName = new Map();
  for (const a of githubAssets ?? []) {
    remoteByName.set(a.name, a);
  }

  const toUpload = [];
  const alreadyUploaded = [];

  for (const file of files) {
    const remote = remoteByName.get(file.name);
    if (!remote) {
      toUpload.push(file);
      continue;
    }
    if (typeof remote.size === "number" && remote.size !== file.size) {
      throw new Error(
        `Conflicting remote asset "${file.name}": remote size ${remote.size} != local size ${file.size}. Refusing to overwrite.`,
      );
    }
    if (typeof remote.digest === "string" && remote.digest.startsWith("sha256:")) {
      const remoteHex = remote.digest.slice("sha256:".length);
      if (remoteHex !== file.sha256) {
        throw new Error(
          `Conflicting remote asset "${file.name}": remote digest ${remoteHex} != local sha256 ${file.sha256}. Refusing to overwrite.`,
        );
      }
    }
    alreadyUploaded.push(file);
  }

  const expectedNames = new Set(files.map((f) => f.name));
  const unexpectedRemote = [...remoteByName.keys()].filter((name) => !expectedNames.has(name));

  return {
    manifest,
    files,
    toUpload,
    alreadyUploaded,
    unexpectedRemote,
    complete: toUpload.length === 0 && unexpectedRemote.length === 0,
  };
}

function parseArgs(argv) {
  const opts = { dir: "dist-release", githubAssetsJson: null, planUploads: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir") opts.dir = argv[++i];
    else if (arg === "--github-assets-json") opts.githubAssetsJson = argv[++i];
    else if (arg === "--plan-uploads") opts.planUploads = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.githubAssetsJson) {
    const { files } = expectedReleaseFiles(opts.dir);
    process.stdout.write(
      `${JSON.stringify({ ok: true, files: files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })) }, null, 2)}\n`,
    );
    process.exit(0);
  }

  const raw = JSON.parse(readFileSync(opts.githubAssetsJson, "utf8"));
  const assets = Array.isArray(raw) ? raw : raw.assets;
  const result = compareWithGitHubAssets(opts.dir, assets);

  if (opts.planUploads) {
    for (const f of result.toUpload) {
      process.stdout.write(`${f.path}\n`);
    }
    process.exit(0);
  }

  if (!result.complete) {
    console.error(
      `Release asset verification failed. Missing: [${result.toUpload.map((f) => f.name).join(", ")}], unexpected: [${result.unexpectedRemote.join(", ")}]`,
    );
    process.exit(1);
  }
  console.log(`Verified ${result.files.length} GitHub release assets against release-manifest.json and SHA256SUMS.`);
}
