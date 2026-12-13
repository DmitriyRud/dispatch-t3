import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTag } from "./changelog-notes.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const NODE_MIN_RE = /^\d+\.\d+\.\d+$/;
const CHANNELS = new Set(["stable", "beta", "alpha", "rc"]);
const OS_VALUES = new Set(["macos", "windows", "linux"]);
const ARCH_VALUES = new Set(["any", "arm64", "x64"]);
const STATUS_VALUES = new Set(["verified", "unverified"]);
const FORMAT_VALUES = new Set(["tar.gz", "zip"]);
const SIGNING_VALUES = new Set(["unsigned", "signed"]);
const NOTARIZATION_VALUES = new Set(["not-applicable", "notarized", "unnotarized"]);

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function extractMinNodeVersion(enginesNode) {
  const match = /(\d+\.\d+\.\d+)/.exec(String(enginesNode ?? ""));
  if (!match) {
    throw new Error(`Unable to parse minimum Node.js version from package.json engines.node: "${enginesNode}"`);
  }
  return match[1];
}

export function validateReleaseManifest(manifest) {
  const errors = [];
  const check = (cond, msg) => {
    if (!cond) errors.push(msg);
  };

  check(manifest && typeof manifest === "object" && !Array.isArray(manifest), "Manifest must be an object");
  if (errors.length > 0) return { valid: false, errors };

  check(manifest.schemaVersion === "1.0.0", 'schemaVersion must be "1.0.0"');

  // product
  const p = manifest.product;
  check(p && typeof p === "object", "product must be an object");
  if (p && typeof p === "object") {
    check(typeof p.id === "string" && /^[a-z0-9-]+$/.test(p.id), "product.id invalid");
    check(typeof p.name === "string" && p.name.length > 0, "product.name must be non-empty");
    check(typeof p.repository === "string" && REPO_RE.test(p.repository), "product.repository invalid");
  }

  // release
  const r = manifest.release;
  check(r && typeof r === "object", "release must be an object");
  if (r && typeof r === "object") {
    check(typeof r.version === "string" && SEMVER_RE.test(r.version), "release.version invalid");
    check(typeof r.tag === "string" && r.tag === `v${r.version}`, "release.tag must equal v<release.version>");
    check(typeof r.commit === "string" && COMMIT_RE.test(r.commit), "release.commit must be 40-char hex");
    check(CHANNELS.has(r.channel), "release.channel invalid");
    check(typeof r.date === "string" && !Number.isNaN(Date.parse(r.date)), "release.date must be ISO-8601");
    if (p?.repository && r.tag) {
      check(
        r.releaseUrl === `https://github.com/${p.repository}/releases/tag/${r.tag}`,
        "release.releaseUrl must match repository and tag",
      );
    }
    check(typeof r.notes === "string", "release.notes must be a string");
  }

  // runtime
  const rt = manifest.runtime;
  check(rt && typeof rt === "object", "runtime must be an object");
  if (rt && typeof rt === "object") {
    check(rt.kind === "node", 'runtime.kind must be "node"');
    check(typeof rt.minVersion === "string" && NODE_MIN_RE.test(rt.minVersion), "runtime.minVersion invalid");
  }

  // platforms
  check(Array.isArray(manifest.platforms) && manifest.platforms.length > 0, "platforms must be a non-empty array");
  if (Array.isArray(manifest.platforms)) {
    for (const [i, plat] of manifest.platforms.entries()) {
      check(OS_VALUES.has(plat?.os), `platforms[${i}].os invalid`);
      check(ARCH_VALUES.has(plat?.arch), `platforms[${i}].arch invalid`);
      check(
        plat?.minOsVersion === null || typeof plat?.minOsVersion === "string",
        `platforms[${i}].minOsVersion invalid`,
      );
      check(STATUS_VALUES.has(plat?.status), `platforms[${i}].status invalid`);
      check(
        Array.isArray(plat?.verifiedOn) && plat.verifiedOn.every((v) => typeof v === "string" && v.length > 0),
        `platforms[${i}].verifiedOn must be string[]`,
      );
      if (plat?.status === "verified") {
        check(plat.verifiedOn.length > 0, `platforms[${i}] marked verified must have non-empty verifiedOn`);
      }
    }
  }

  // assets
  check(Array.isArray(manifest.assets) && manifest.assets.length > 0, "assets must be a non-empty array");
  if (Array.isArray(manifest.assets)) {
    const downloadPrefix =
      p?.repository && r?.tag ? `https://github.com/${p.repository}/releases/download/${r.tag}/` : null;
    for (const [i, a] of manifest.assets.entries()) {
      check(typeof a?.name === "string" && /^[A-Za-z0-9._-]+$/.test(a.name), `assets[${i}].name invalid`);
      check(a?.type === "portable-archive", `assets[${i}].type must be "portable-archive"`);
      check(FORMAT_VALUES.has(a?.format), `assets[${i}].format invalid`);
      check(Array.isArray(a?.os) && a.os.length > 0 && a.os.every((o) => OS_VALUES.has(o)), `assets[${i}].os invalid`);
      check(
        Array.isArray(a?.arch) && a.arch.length > 0 && a.arch.every((ar) => ARCH_VALUES.has(ar)),
        `assets[${i}].arch invalid`,
      );
      check(Number.isInteger(a?.size) && a.size > 0, `assets[${i}].size must be positive integer`);
      check(typeof a?.sha256 === "string" && SHA256_RE.test(a.sha256), `assets[${i}].sha256 invalid`);
      if (downloadPrefix && a?.name) {
        check(a.url === `${downloadPrefix}${a.name}`, `assets[${i}].url must match ${downloadPrefix}${a.name}`);
      }
      check(SIGNING_VALUES.has(a?.signing), `assets[${i}].signing invalid`);
      check(NOTARIZATION_VALUES.has(a?.notarization), `assets[${i}].notarization invalid`);
    }
  }

  // integrity
  const ig = manifest.integrity;
  check(ig && typeof ig === "object", "integrity must be an object");
  if (ig && typeof ig === "object") {
    check(ig.checksums === "SHA256SUMS", 'integrity.checksums must be "SHA256SUMS"');
    check(typeof ig.sbom === "string" && /^[A-Za-z0-9._-]+\.cdx\.json$/.test(ig.sbom), "integrity.sbom invalid");
    check(ig.sbomFormat === "CycloneDX", 'integrity.sbomFormat must be "CycloneDX"');
    check(
      ig.provenance === "github-artifact-attestation",
      'integrity.provenance must be "github-artifact-attestation"',
    );
    check(typeof ig.verifyCommand === "string" && ig.verifyCommand.length > 0, "integrity.verifyCommand required");
  }

  // install
  const inst = manifest.install;
  check(inst && typeof inst === "object", "install must be an object");
  if (inst && typeof inst === "object") {
    check(
      typeof inst.docsUrl === "string" && inst.docsUrl.startsWith(`https://github.com/${p?.repository ?? ""}`),
      "install.docsUrl must point to GitHub repository",
    );
  }

  return { valid: errors.length === 0, errors };
}

export function generateReleaseManifest({
  dir,
  tag,
  commit,
  date,
  notes,
  repository = "DmitriyRud/dispatch-t3",
  linuxVerified = false,
  macosVerified = false,
  windowsVerified = false,
  linuxVerifiedOn = [],
  macosVerifiedOn = [],
  windowsVerifiedOn = [],
  packageJsonPath = join(REPO_ROOT, "package.json"),
}) {
  const parsedTag = parseTag(tag);
  const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const minNodeVersion = extractMinNodeVersion(pkg.engines?.node);
  const dirAbs = resolve(dir);

  const tarGzName = `dispatch-t3-${parsedTag.version}.tar.gz`;
  const zipName = `dispatch-t3-${parsedTag.version}.zip`;
  const sbomName = `dispatch-t3-${parsedTag.version}.cdx.json`;

  const assetSpecs = [
    { name: tarGzName, format: "tar.gz" },
    { name: zipName, format: "zip" },
  ];

  const assets = assetSpecs.map(({ name, format }) => {
    const filePath = join(dirAbs, name);
    const size = statSync(filePath).size;
    const sha256 = sha256File(filePath);
    return {
      name,
      type: "portable-archive",
      format,
      os: ["linux", "macos", "windows"],
      arch: ["any"],
      size,
      sha256,
      url: `https://github.com/${repository}/releases/download/${parsedTag.tag}/${name}`,
      signing: "unsigned",
      notarization: "not-applicable",
    };
  });

  const platforms = [
    {
      os: "macos",
      arch: "any",
      minOsVersion: null,
      status: macosVerified ? "verified" : "unverified",
      verifiedOn: macosVerified
        ? macosVerifiedOn.length
          ? macosVerifiedOn
          : ["macos-latest / Node 22.18.0, 24.x"]
        : [],
    },
    {
      os: "linux",
      arch: "any",
      minOsVersion: null,
      status: linuxVerified ? "verified" : "unverified",
      verifiedOn: linuxVerified
        ? linuxVerifiedOn.length
          ? linuxVerifiedOn
          : ["ubuntu-latest / Node 22.18.0, 24.x"]
        : [],
    },
    {
      os: "windows",
      arch: "any",
      minOsVersion: null,
      status: windowsVerified ? "verified" : "unverified",
      verifiedOn: windowsVerified ? windowsVerifiedOn : [],
      ...(windowsVerified
        ? {}
        : {
            note: "Not yet confirmed: requires passing Windows CI test-matrix, package-smoke, and manual verification.",
          }),
    },
  ];

  const manifest = {
    schemaVersion: "1.0.0",
    product: {
      id: "dispatch-t3",
      name: "Dispatch for T3 Code",
      repository,
    },
    release: {
      version: parsedTag.version,
      tag: parsedTag.tag,
      commit,
      channel: parsedTag.channel,
      date,
      releaseUrl: `https://github.com/${repository}/releases/tag/${parsedTag.tag}`,
      notes: notes.trim(),
    },
    runtime: {
      kind: "node",
      minVersion: minNodeVersion,
    },
    platforms,
    assets,
    integrity: {
      checksums: "SHA256SUMS",
      sbom: sbomName,
      sbomFormat: "CycloneDX",
      provenance: "github-artifact-attestation",
      verifyCommand: `gh attestation verify <file> -R ${repository}`,
    },
    install: {
      docsUrl: `https://github.com/${repository}#installation`,
    },
  };

  const validation = validateReleaseManifest(manifest);
  if (!validation.valid) {
    throw new Error(`Generated release-manifest.json failed validation:\n- ${validation.errors.join("\n- ")}`);
  }

  const manifestPath = join(dirAbs, "release-manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  // Recompute SHA256SUMS to cover archives, SBOM, and release-manifest.json.
  const checksumFiles = [tarGzName, zipName, sbomName, "release-manifest.json"];
  const lines = checksumFiles.map((name) => `${sha256File(join(dirAbs, name))}  ${name}`);
  writeFileSync(join(dirAbs, "SHA256SUMS"), `${lines.join("\n")}\n`, "utf8");

  return manifest;
}

function parseArgs(argv) {
  const opts = {
    mode: null,
    validatePath: null,
    dir: "dist-release",
    tag: null,
    commit: null,
    date: null,
    notesFile: null,
    repository: "DmitriyRud/dispatch-t3",
    linuxVerified: false,
    macosVerified: false,
    windowsVerified: false,
    linuxVerifiedOn: [],
    macosVerifiedOn: [],
    windowsVerifiedOn: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--generate") opts.mode = "generate";
    else if (arg === "--validate") {
      opts.mode = "validate";
      opts.validatePath = argv[++i];
    } else if (arg === "--dir") opts.dir = argv[++i];
    else if (arg === "--tag") opts.tag = argv[++i];
    else if (arg === "--commit") opts.commit = argv[++i];
    else if (arg === "--date") opts.date = argv[++i];
    else if (arg === "--notes-file") opts.notesFile = argv[++i];
    else if (arg === "--repo") opts.repository = argv[++i];
    else if (arg === "--linux-verified") opts.linuxVerified = true;
    else if (arg === "--macos-verified") opts.macosVerified = true;
    else if (arg === "--windows-verified") opts.windowsVerified = true;
    else if (arg === "--linux-verified-on") opts.linuxVerifiedOn.push(argv[++i]);
    else if (arg === "--macos-verified-on") opts.macosVerifiedOn.push(argv[++i]);
    else if (arg === "--windows-verified-on") opts.windowsVerifiedOn.push(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === "validate") {
    const manifest = JSON.parse(readFileSync(opts.validatePath, "utf8"));
    const res = validateReleaseManifest(manifest);
    if (!res.valid) {
      console.error(`Manifest validation failed:\n- ${res.errors.join("\n- ")}`);
      process.exit(1);
    }
    console.log("release-manifest.json OK");
    process.exit(0);
  }
  if (opts.mode === "generate") {
    if (!opts.tag || !opts.commit || !opts.date || !opts.notesFile) {
      console.error(
        "Usage: node scripts/release/manifest.mjs --generate --dir <dir> --tag <vX.Y.Z> --commit <sha> --date <iso> --notes-file <path>",
      );
      process.exit(1);
    }
    const notes = readFileSync(opts.notesFile, "utf8");
    const manifest = generateReleaseManifest({
      dir: opts.dir,
      tag: opts.tag,
      commit: opts.commit,
      date: opts.date,
      notes,
      repository: opts.repository,
      linuxVerified: opts.linuxVerified,
      macosVerified: opts.macosVerified,
      windowsVerified: opts.windowsVerified,
      linuxVerifiedOn: opts.linuxVerifiedOn,
      macosVerifiedOn: opts.macosVerifiedOn,
      windowsVerifiedOn: opts.windowsVerifiedOn,
    });
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    process.exit(0);
  }
  console.error("Specify --generate or --validate <path>");
  process.exit(1);
}
