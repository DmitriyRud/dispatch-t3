import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./is-main.mjs";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";

export const ALLOWED_PROD_LICENSES = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "0BSD",
  "CC0-1.0",
  "Unlicense",
]);

export const FORBIDDEN_PATHS = [
  "scripts/update-data.ts",
  "scripts/cleanup-failures.ts",
  "scripts/reset-quota-delta.ts",
  "scripts/eval-learning.ts",
  "scripts/eval-synthetic.ts",
  "scripts/astra-cost-report.ts",
  "scripts/release",
  "test",
  ".github",
  "docs/archive",
  "biome.json",
  "tsconfig.json",
  ".editorconfig",
  ".env",
  ".env.example",
  "AGENTS.md",
  "autopilot.md",
  "audit.md",
  ".claude",
];

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function deterministicUuid(seed) {
  const hex = sha256Buffer(Buffer.from(seed, "utf8")).slice(0, 32);
  // Format as RFC 4122 UUID (version 5 / variant 1 bitmask)
  const b6 = (Number.parseInt(hex.slice(12, 14), 16) & 0x0f) | 0x50;
  const b8 = (Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80;
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `${b6.toString(16).padStart(2, "0")}${hex.slice(14, 16)}`,
    `${b8.toString(16).padStart(2, "0")}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

function git(args, cwd = REPO_ROOT, encoding = "utf8") {
  return execFileSync("git", args, {
    cwd,
    encoding,
    maxBuffer: 128 * 1024 * 1024,
  });
}

function readPackageAllowlist(ref) {
  let pkgText = null;
  if (ref && ref !== "WORKTREE") {
    try {
      pkgText = git(["show", `${ref}:package.json`]);
    } catch {
      pkgText = null;
    }
  }
  const repoPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const refPkg = pkgText ? JSON.parse(pkgText) : repoPkg;
  const files = Array.isArray(refPkg.files) && refPkg.files.length > 0 ? refPkg.files : repoPkg.files;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('package.json must define a non-empty "files" manifest allowlist.');
  }
  for (const entry of files) {
    const normalized = entry.replace(/^\.\//, "").replace(/\/+$/, "");
    if (normalized === "scripts/update-data.ts" || normalized === "scripts") {
      throw new Error(`Forbidden entry "${entry}" in package.json "files" (scripts/update-data.ts must be excluded).`);
    }
    for (const forbidden of FORBIDDEN_PATHS) {
      if (normalized === forbidden || normalized.startsWith(`${forbidden}/`)) {
        throw new Error(`Forbidden path "${entry}" found in package.json "files".`);
      }
    }
  }
  return { files, refPkg };
}

function collectEntries(rootDir, prefix) {
  const entries = [];
  const walk = (absDir, relPosix) => {
    const names = readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const absPath = join(absDir, name);
      const relPath = relPosix ? `${relPosix}/${name}` : name;
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Unexpected symlink in bundle staging directory: ${relPath}`);
      }
      if (st.isDirectory()) {
        entries.push({
          relPath,
          archivePath: `${prefix}/${relPath}`,
          isDir: true,
          mode: 0o755,
          data: Buffer.alloc(0),
        });
        walk(absPath, relPath);
      } else if (st.isFile()) {
        const isExec = (st.mode & 0o111) !== 0;
        entries.push({
          relPath,
          archivePath: `${prefix}/${relPath}`,
          isDir: false,
          mode: isExec ? 0o755 : 0o644,
          data: readFileSync(absPath),
        });
      }
    }
  };
  entries.push({
    relPath: "",
    archivePath: prefix,
    isDir: true,
    mode: 0o755,
    data: Buffer.alloc(0),
  });
  walk(rootDir, "");
  return entries;
}

export function assertNoForbiddenOrNativeFiles(entries) {
  for (const entry of entries) {
    if (!entry.relPath) continue;
    for (const forbidden of FORBIDDEN_PATHS) {
      if (entry.relPath === forbidden || entry.relPath.startsWith(`${forbidden}/`)) {
        throw new Error(`Forbidden path leaked into bundle: ${entry.relPath}`);
      }
    }
    if (entry.relPath.endsWith(".node") || posix.basename(entry.relPath) === "binding.gyp") {
      throw new Error(`Native addon file found in bundle: ${entry.relPath}`);
    }
  }
}

function writeOctal(buf, offset, length, value) {
  const str = value.toString(8).padStart(length - 1, "0");
  buf.write(str.slice(-(length - 1)), offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function createTarHeader({ name, mode, size, mtime, typeflag }) {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, "utf8");
  nameBuf.copy(header, 0, 0, Math.min(nameBuf.length, 100));
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtime);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar", 257, 5, "ascii");
  header[262] = 0;
  header.write("00", 263, 2, "ascii");
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  const chk = sum.toString(8).padStart(6, "0");
  header.write(chk, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function createPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const line = `${len}${body}`;
    const byteLen = Buffer.byteLength(line, "utf8");
    if (byteLen === len) return Buffer.from(line, "utf8");
    len = byteLen;
  }
}

function buildDeterministicTarGz(entries, mtimeEpoch) {
  const chunks = [];
  for (const entry of entries) {
    const pathName = entry.isDir ? `${entry.archivePath}/` : entry.archivePath;
    const pathBytes = Buffer.byteLength(pathName, "utf8");
    if (pathBytes > 100 || /[^\x20-\x7e]/.test(pathName)) {
      const paxData = createPaxRecord("path", pathName);
      const paxName = `PaxHeaders/${posix.basename(entry.archivePath)}`.slice(0, 99);
      chunks.push(
        createTarHeader({
          name: paxName,
          mode: 0o644,
          size: paxData.length,
          mtime: mtimeEpoch,
          typeflag: "x",
        }),
      );
      chunks.push(paxData);
      const pad = (512 - (paxData.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }

    chunks.push(
      createTarHeader({
        name: pathName.slice(0, 100),
        mode: entry.mode,
        size: entry.isDir ? 0 : entry.data.length,
        mtime: mtimeEpoch,
        typeflag: entry.isDir ? "5" : "0",
      }),
    );
    if (!entry.isDir && entry.data.length > 0) {
      chunks.push(entry.data);
      const pad = (512 - (entry.data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(chunks);
  const gz = gzipSync(tarBuf, { level: 9 });
  // Zero gzip header mtime (bytes 4..7) and set OS byte (9) to Unix (3) for determinism.
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 3;
  return gz;
}

function toDosDateTime(epochSec) {
  const d = new Date(epochSec * 1000);
  const year = Math.max(1980, d.getUTCFullYear());
  const dosTime =
    ((d.getUTCHours() & 0x1f) << 11) | ((d.getUTCMinutes() & 0x3f) << 5) | (Math.floor(d.getUTCSeconds() / 2) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getUTCMonth() + 1) & 0x0f) << 5) | (d.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildDeterministicZip(entries, mtimeEpoch) {
  const { dosTime, dosDate } = toDosDateTime(mtimeEpoch);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameStr = entry.isDir ? `${entry.archivePath}/` : entry.archivePath;
    const nameBuf = Buffer.from(nameStr, "utf8");
    const raw = entry.isDir ? Buffer.alloc(0) : entry.data;
    const checksum = raw.length > 0 ? crc32(raw) >>> 0 : 0;

    let method = 0;
    let payload = raw;
    if (!entry.isDir && raw.length > 0) {
      const deflated = deflateRawSync(raw, { level: 9 });
      if (deflated.length < raw.length) {
        method = 8;
        payload = deflated;
      }
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, payload);

    const unixMode = (entry.isDir ? 0o040000 : 0o100000) | entry.mode;
    const extAttrs = ((unixMode << 16) | (entry.isDir ? 0x10 : 0)) >>> 0;

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix, 2.0
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(extAttrs, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// Run npm through node (no shell, no npm.cmd) so it works the same on Windows.
export function resolveNpmCli({
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
  exists = existsSync,
} = {}) {
  const pathMod = platform === "win32" ? win32 : posix;
  const candidates = [];
  const fromEnv = env.npm_execpath;
  if (fromEnv && /npm-cli\.[cm]?js$/.test(fromEnv)) {
    candidates.push(fromEnv);
  }
  const execDir = pathMod.dirname(execPath);
  if (platform !== "win32") {
    candidates.push(pathMod.join(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  }
  candidates.push(pathMod.join(execDir, "node_modules", "npm", "bin", "npm-cli.js"));

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  throw new Error(`Cannot locate npm-cli.js; checked candidates: ${candidates.join(", ")}`);
}

function runNpm(args, opts) {
  return execFileSync(process.execPath, [resolveNpmCli(), ...args], opts);
}

function generateSbomAndLicenses(stageDir, { version, commit, commitIso }) {
  const rawSbom = runNpm(
    ["sbom", "--package-lock-only", "--omit=dev", "--sbom-format", "cyclonedx", "--sbom-type", "application"],
    { cwd: stageDir, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const sbom = JSON.parse(rawSbom);
  sbom.serialNumber = `urn:uuid:${deterministicUuid(`dispatch-t3@${version}@${commit}`)}`;
  if (sbom.metadata) {
    sbom.metadata.timestamp = commitIso;
    if (sbom.metadata.component) {
      sbom.metadata.component.name = "dispatch-t3";
      sbom.metadata.component.version = version;
    }
  }

  const components = Array.isArray(sbom.components) ? sbom.components : [];
  components.sort((a, b) => {
    const ka = `${a.purl ?? a.name ?? ""}@${a.version ?? ""}`;
    const kb = `${b.purl ?? b.name ?? ""}@${b.version ?? ""}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const licenseLines = [
    `Third-Party Licenses for Dispatch for T3 Code (dispatch-t3 ${version})`,
    "Generated from production CycloneDX SBOM.",
    "",
  ];
  for (const comp of components) {
    const lics = (comp.licenses ?? []).map((l) => l.license?.id ?? l.license?.name ?? l.expression).filter(Boolean);
    if (lics.length === 0) {
      throw new Error(`Production dependency "${comp.name}@${comp.version}" has no license declared in SBOM.`);
    }
    for (const lic of lics) {
      if (!ALLOWED_PROD_LICENSES.has(lic)) {
        throw new Error(
          `Disallowed production dependency license "${lic}" on "${comp.name}@${comp.version}". Allowed: ${[...ALLOWED_PROD_LICENSES].join(", ")}.`,
        );
      }
    }
    licenseLines.push(`- ${comp.name}@${comp.version} — ${lics.join(", ")} (${comp.purl ?? ""})`);
  }

  return {
    sbomJson: `${JSON.stringify(sbom, null, 2)}\n`,
    thirdPartyLicenses: `${licenseLines.join("\n")}\n`,
  };
}

export function buildReleasePackage({ ref = "HEAD", version, outDir = "dist-release" }) {
  const commit = git(["rev-parse", `${ref}^{commit}`]).trim();
  const commitEpoch = Number(git(["show", "-s", "--format=%ct", commit]).trim());
  const commitIso = new Date(commitEpoch * 1000).toISOString();

  const { files, refPkg } = readPackageAllowlist(ref);
  const resolvedVersion = (version ?? refPkg.version).replace(/^v/, "");
  const outAbs = resolve(REPO_ROOT, outDir);
  mkdirSync(outAbs, { recursive: true });

  const workTmp = mkdtempSync(join(tmpdir(), "dispatch-pkg-"));
  const bundleDirName = `dispatch-t3-${resolvedVersion}`;
  const stageDir = join(workTmp, bundleDirName);
  mkdirSync(stageDir, { recursive: true });

  try {
    // Extract ONLY allowlisted tracked paths from git ref (zero untracked files possible).
    const tarStream = git(["archive", "--format=tar", ref, "--", ...files], REPO_ROOT, "buffer");
    execFileSync("tar", ["-xf", "-", "-C", stageDir], { input: tarStream });

    // Install production-only dependencies with lifecycle scripts disabled.
    runNpm(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: stageDir,
      stdio: "pipe",
    });

    // Generate CycloneDX SBOM and validate production license allowlist.
    const { sbomJson, thirdPartyLicenses } = generateSbomAndLicenses(stageDir, {
      version: resolvedVersion,
      commit,
      commitIso,
    });

    // Remove node_modules/.bin symlinks (unused at runtime and incompatible with portable Windows zip).
    rmSync(join(stageDir, "node_modules", ".bin"), { recursive: true, force: true });

    // Write THIRD_PARTY_LICENSES.txt inside staged bundle.
    writeFileSync(join(stageDir, "THIRD_PARTY_LICENSES.txt"), thirdPartyLicenses, "utf8");

    const entries = collectEntries(stageDir, bundleDirName);
    assertNoForbiddenOrNativeFiles(entries);

    const tarGzName = `dispatch-t3-${resolvedVersion}.tar.gz`;
    const zipName = `dispatch-t3-${resolvedVersion}.zip`;
    const sbomName = `dispatch-t3-${resolvedVersion}.cdx.json`;

    const tarGzBuf = buildDeterministicTarGz(entries, commitEpoch);
    const zipBuf = buildDeterministicZip(entries, commitEpoch);
    const sbomBuf = Buffer.from(sbomJson, "utf8");

    writeFileSync(join(outAbs, tarGzName), tarGzBuf);
    writeFileSync(join(outAbs, zipName), zipBuf);
    writeFileSync(join(outAbs, sbomName), sbomBuf);

    const checksums = [
      `${sha256Buffer(tarGzBuf)}  ${tarGzName}`,
      `${sha256Buffer(zipBuf)}  ${zipName}`,
      `${sha256Buffer(sbomBuf)}  ${sbomName}`,
    ];
    writeFileSync(join(outAbs, "SHA256SUMS"), `${checksums.join("\n")}\n`, "utf8");

    return {
      version: resolvedVersion,
      commit,
      commitIso,
      outDir: outAbs,
      files: {
        tarGz: { name: tarGzName, size: tarGzBuf.length, sha256: sha256Buffer(tarGzBuf) },
        zip: { name: zipName, size: zipBuf.length, sha256: sha256Buffer(zipBuf) },
        sbom: { name: sbomName, size: sbomBuf.length, sha256: sha256Buffer(sbomBuf) },
      },
    };
  } finally {
    rmSync(workTmp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = { ref: "HEAD", version: null, outDir: "dist-release" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ref") opts.ref = argv[++i];
    else if (arg === "--version") opts.version = argv[++i];
    else if (arg === "--out-dir") opts.outDir = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (isMain(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const result = buildReleasePackage(opts);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
