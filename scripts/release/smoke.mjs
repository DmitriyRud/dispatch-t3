import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateReleaseManifest } from "./manifest.mjs";
import { FORBIDDEN_PATHS } from "./package.mjs";

const REQUIRED_PATHS = [
  "src/index.ts",
  "config/router.yaml",
  "config/benchmarks.yaml",
  "hooks/user-prompt-submit.mjs",
  "hooks/pre-delegate-guard.mjs",
  "hooks/pre-tool-action-guard.mjs",
  "templates/claude/settings.json",
  "templates/codex/config.toml",
  "templates/antigravity/mcp_config.json",
  "skills/dispatch/SKILL.md",
  "scripts/install-hooks.mjs",
  "scripts/validate-config.ts",
  "scripts/refresh-catalog.ts",
  "scripts/demo.ts",
  "package.json",
  "package-lock.json",
  "node_modules",
  "LICENSE",
  "README.md",
  "README.ru.md",
  "CHANGELOG.md",
  "SECURITY.md",
  "THIRD_PARTY_LICENSES.txt",
];

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function verifyChecksums(dir) {
  const sumsPath = join(dir, "SHA256SUMS");
  assert.ok(existsSync(sumsPath), "SHA256SUMS must exist");
  const lines = readFileSync(sumsPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  assert.ok(lines.length > 0, "SHA256SUMS must not be empty");
  for (const line of lines) {
    const match = /^([0-9a-f]{64})\s{2}(.+)$/.exec(line);
    assert.ok(match, `Malformed SHA256SUMS line: ${line}`);
    const [, expectedHash, fileName] = match;
    const target = join(dir, fileName);
    assert.ok(existsSync(target), `Missing file listed in SHA256SUMS: ${fileName}`);
    const actualHash = sha256File(target);
    assert.equal(actualHash, expectedHash, `SHA-256 mismatch for ${fileName}`);
  }
}

/**
 * Builds the tar extraction call. On win32 the archive is passed by basename
 * with cwd set to its directory, so a drive-letter path (D:\...) is never
 * parsed as a remote host:path. The destination stays absolute via -C.
 */
export function buildTarExtractArgs(archivePath, format, destDir, platform = process.platform) {
  if (format !== "tar.gz" && format !== "zip") {
    throw new Error(`Unsupported format: ${format}`);
  }
  const modeFlag = format === "tar.gz" ? "-xzf" : "-xf";
  if (platform === "win32") {
    return {
      args: [modeFlag, win32.basename(archivePath), "-C", destDir],
      cwd: win32.dirname(archivePath),
    };
  }
  return { args: [modeFlag, archivePath, "-C", destDir], cwd: undefined };
}

function runTarExtract(archivePath, format, destDir, platform) {
  const { args, cwd } = buildTarExtractArgs(archivePath, format, destDir, platform);
  execFileSync("tar", args, cwd === undefined ? { stdio: "pipe" } : { stdio: "pipe", cwd });
}

/**
 * Picks the extraction tool for an archive format on a platform.
 * - "tar": tar.gz on every platform (see buildTarExtractArgs).
 * - "powershell": zip on win32. The runner's bsdtar-based tar.exe rejects zip
 *   archives ("This does not look like a tar archive"), and Expand-Archive
 *   calls a 3-arg ExtractToDirectory overload missing on the runner's .NET, so
 *   ZipFile::ExtractToDirectory(source, dest) is invoked directly.
 * - "unzip-or-tar": zip on macOS/Linux, unzip with a tar fallback.
 */
export function selectExtractor(format, platform = process.platform) {
  if (format === "tar.gz") return "tar";
  if (format === "zip") return platform === "win32" ? "powershell" : "unzip-or-tar";
  throw new Error(`Unsupported format: ${format}`);
}

/**
 * Builds the PowerShell ZipFile.ExtractToDirectory call for a win32 zip. Paths
 * go through environment variables, so the script text never contains them and
 * no quoting is needed. Run without a shell.
 */
export function buildExpandArchiveCommand(archivePath, destDir) {
  return {
    command: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; " +
        "Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
        "[System.IO.Compression.ZipFile]::ExtractToDirectory($env:SMOKE_ARCHIVE, $env:SMOKE_DEST)",
    ],
    env: { SMOKE_ARCHIVE: archivePath, SMOKE_DEST: destDir },
  };
}

function runExpandArchive(archivePath, destDir) {
  const { command, args, env } = buildExpandArchiveCommand(archivePath, destDir);
  execFileSync(command, args, { stdio: "pipe", env: { ...process.env, ...env } });
}

function extractArchive(archivePath, format, destDir, platform = process.platform) {
  const extractor = selectExtractor(format, platform);
  if (extractor === "tar") {
    runTarExtract(archivePath, format, destDir, platform);
  } else if (extractor === "powershell") {
    runExpandArchive(archivePath, destDir);
  } else {
    try {
      execFileSync("unzip", ["-q", archivePath, "-d", destDir], { stdio: "pipe" });
    } catch {
      runTarExtract(archivePath, format, destDir, platform);
    }
  }
}

function assertNoNativeBinaries(rootDir) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name.endsWith(".node") || entry.name === "binding.gyp") {
        throw new Error(`Unexpected native addon file in unpacked archive: ${full}`);
      }
    }
  }
}

function runMcpHandshake(bundleDir, env, expectedVersion) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [join(bundleDir, "src", "index.ts")], {
      cwd: bundleDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    const responses = new Map();
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`MCP smoke handshake timed out.\nstderr:\n${stderrBuf}`));
    }, 15000);

    const finish = (err, result) => {
      clearTimeout(timer);
      child.kill("SIGTERM");
      if (err) rejectPromise(err);
      else resolvePromise(result);
    };

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.on("error", (err) => finish(err));

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let idx = stdoutBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined) {
              responses.set(msg.id, msg);
            }
          } catch {
            // Ignore non-JSON lines if any
          }
        }
        idx = stdoutBuf.indexOf("\n");
      }

      if (responses.has(1) && !responses.has("__sent_list")) {
        responses.set("__sent_list", true);
        const initRes = responses.get(1);
        try {
          assert.ok(initRes.result, `initialize failed: ${JSON.stringify(initRes)}`);
          assert.equal(initRes.result.serverInfo?.name, "dispatch-t3");
          if (expectedVersion) {
            assert.equal(initRes.result.serverInfo?.version, expectedVersion);
          }
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
        } catch (err) {
          finish(err);
        }
      }

      if (responses.has(2)) {
        const listRes = responses.get(2);
        try {
          const tools = listRes.result?.tools;
          assert.ok(Array.isArray(tools), `tools/list failed: ${JSON.stringify(listRes)}`);
          assert.equal(tools.length, 10, `Expected 10 MCP tools, got ${tools.length}`);
          const names = new Set(tools.map((t) => t.name));
          for (const requiredTool of [
            "recommend_executor",
            "approve_executor",
            "log_outcome",
            "router_status",
            "get_stats",
            "refresh_catalog",
          ]) {
            assert.ok(names.has(requiredTool), `Missing expected MCP tool: ${requiredTool}`);
          }
          finish(null, {
            serverInfo: responses.get(1).result.serverInfo,
            toolCount: tools.length,
          });
        } catch (err) {
          finish(err);
        }
      }
    });

    const initReq = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "dispatch-release-smoke", version: "1.0.0" },
      },
    };
    child.stdin.write(`${JSON.stringify(initReq)}\n`);
  });
}

export async function runSmokeTest({ dir, format = "tar.gz", expectedVersion = null }) {
  const dirAbs = resolve(dir);
  verifyChecksums(dirAbs);

  const manifestPath = join(dirAbs, "release-manifest.json");
  assert.ok(existsSync(manifestPath), "release-manifest.json must exist");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const validation = validateReleaseManifest(manifest);
  assert.equal(validation.valid, true, `Invalid manifest: ${validation.errors.join("; ")}`);

  const asset = manifest.assets.find((a) => a.format === format);
  assert.ok(asset, `Manifest has no asset for format "${format}"`);
  const archivePath = join(dirAbs, asset.name);
  assert.equal(statSync(archivePath).size, asset.size, "Archive size mismatch vs manifest");
  assert.equal(sha256File(archivePath), asset.sha256, "Archive SHA-256 mismatch vs manifest");

  const tempWork = mkdtempSync(join(tmpdir(), "dispatch-smoke-"));
  try {
    extractArchive(archivePath, format, tempWork);
    const bundleDir = join(tempWork, `dispatch-t3-${manifest.release.version}`);
    assert.ok(existsSync(bundleDir), `Expected top-level bundle directory dispatch-t3-${manifest.release.version}`);

    for (const reqPath of REQUIRED_PATHS) {
      assert.ok(existsSync(join(bundleDir, reqPath)), `Missing required file in bundle: ${reqPath}`);
    }
    for (const forbidden of FORBIDDEN_PATHS) {
      assert.equal(
        existsSync(join(bundleDir, forbidden)),
        false,
        `Forbidden path must not exist in bundle: ${forbidden}`,
      );
    }
    assertNoNativeBinaries(bundleDir);

    // Prepare isolated config with quota_sync and catalog_refresh disabled.
    const yamlUrl = pathToFileURL(join(bundleDir, "node_modules", "yaml", "dist", "index.js")).href;
    const { parse, stringify } = await import(yamlUrl);
    const routerYaml = parse(readFileSync(join(bundleDir, "config", "router.yaml"), "utf8"));
    routerYaml.quota_sync = { ...(routerYaml.quota_sync ?? {}), enabled: false };
    routerYaml.catalog_refresh = { ...(routerYaml.catalog_refresh ?? {}), enabled: false };
    const isolatedConfigPath = join(tempWork, "router.yaml");
    writeFileSync(isolatedConfigPath, stringify(routerYaml), "utf8");
    const stateDir = join(tempWork, "state");

    const cleanEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith("DISPATCH_") && !k.startsWith("ROUTER_")) {
        cleanEnv[k] = v;
      }
    }
    const smokeEnv = {
      ...cleanEnv,
      DISPATCH_STATE_DIR: stateDir,
      DISPATCH_CONFIG: isolatedConfigPath,
      DISPATCH_BENCHMARKS: join(bundleDir, "config", "benchmarks.yaml"),
    };

    // Validate config script inside bundle.
    execFileSync(process.execPath, [join(bundleDir, "scripts", "validate-config.ts")], {
      cwd: bundleDir,
      env: smokeEnv,
      stdio: "pipe",
    });

    // Run install-hooks.mjs without --write.
    const hookOut = execFileSync(process.execPath, [join(bundleDir, "scripts", "install-hooks.mjs")], {
      cwd: bundleDir,
      env: smokeEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.ok(hookOut.includes("claude/settings.json"), "install-hooks.mjs output missing claude template");
    assert.ok(hookOut.includes("codex/config.toml"), "install-hooks.mjs output missing codex template");

    // Check bundled package.json version vs expectedVersion (note: in dry-run with synthetic tag, server reads package.json).
    const bundlePkg = JSON.parse(readFileSync(join(bundleDir, "package.json"), "utf8"));
    const handshakeVersion = expectedVersion ?? bundlePkg.version;
    const handshake = await runMcpHandshake(bundleDir, smokeEnv, handshakeVersion);

    return {
      format,
      archive: asset.name,
      serverInfo: handshake.serverInfo,
      toolCount: handshake.toolCount,
    };
  } finally {
    // Uninstall = remove directory.
    rmSync(tempWork, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = { dir: "dist-release", format: "tar.gz", version: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir") opts.dir = argv[++i];
    else if (arg === "--format") opts.format = argv[++i];
    else if (arg === "--version") opts.version = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const result = await runSmokeTest({
    dir: opts.dir,
    format: opts.format,
    expectedVersion: opts.version,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
