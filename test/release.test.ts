import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { ROOT } from "../src/config.ts";
const PKG_VERSION = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

function runNode(scriptRelPath: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync(process.execPath, [join(ROOT, scriptRelPath), ...args], {
    cwd: ROOT,
    env: env ?? process.env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

describe("release tooling", () => {
  it("resolve-mode: prerelease tags on push run dry-run, stable tags publish, dispatch is unchanged", async () => {
    const { resolveMode } = (await import(pathToFileURL(join(ROOT, "scripts/release/resolve-mode.mjs")).href)) as {
      resolveMode: (a: { eventName: string; tag: string; inputMode: string }) => string;
    };
    const push = (tag: string) => resolveMode({ eventName: "push", tag, inputMode: "" });
    assert.equal(push("v0.3.0"), "publish");
    assert.equal(push("v0.2.1"), "publish");
    assert.equal(push("v0.3.0-rc.1"), "dry-run");
    assert.equal(push("v0.3.0-alpha.2"), "dry-run");
    assert.equal(push("v0.3.0-beta.1"), "dry-run");
    // not a valid tag per validate-tag: fails closed instead of publishing
    assert.throws(() => push("v0.3.0-rcx"));
    assert.throws(() => push("v0.3.0-rc"));
    for (const mode of ["publish", "dry-run", "recover", "backfill"]) {
      assert.equal(resolveMode({ eventName: "workflow_dispatch", tag: "v0.3.0-rc.1", inputMode: mode }), mode);
    }
    const cli = (env: Record<string, string>) =>
      runNode("scripts/release/resolve-mode.mjs", [], { ...process.env, ...env }).trim();
    assert.equal(cli({ EVENT_NAME: "push", REF_NAME: "v0.3.0-rc.1", INPUT_MODE: "" }), "dry-run");
    assert.equal(cli({ EVENT_NAME: "push", REF_NAME: "v0.3.0", INPUT_MODE: "" }), "publish");
    assert.equal(cli({ EVENT_NAME: "workflow_dispatch", REF_NAME: "main", INPUT_MODE: "recover" }), "recover");
  });

  it("package.json files manifest excludes scripts/update-data.ts and forbidden dev files", async () => {
    const { FORBIDDEN_PATHS } = (await import(pathToFileURL(join(ROOT, "scripts/release/package.mjs")).href)) as {
      FORBIDDEN_PATHS: string[];
    };
    assert.ok(FORBIDDEN_PATHS.includes("scripts/cleanup-failures.ts"));
    assert.ok(FORBIDDEN_PATHS.includes("scripts/reset-quota-delta.ts"));
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      files?: string[];
    };
    assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, "package.json must declare files allowlist");
    assert.equal(pkg.files.includes("scripts/update-data.ts"), false);
    assert.equal(pkg.files.includes("scripts/reset-quota-delta.ts"), false);
    assert.equal(pkg.files.includes("scripts"), false);
    assert.equal(pkg.files.includes("test"), false);
    assert.equal(pkg.files.includes(".github"), false);
    assert.equal(pkg.files.includes("AGENTS.md"), false);
    assert.ok(pkg.files.includes("scripts/install-hooks.mjs"));
    assert.ok(pkg.files.includes("scripts/validate-config.ts"));
    assert.ok(pkg.files.includes("src"));
    assert.ok(pkg.files.includes("config"));
  });

  it("validates strict SemVer release tags and extracts CHANGELOG sections", () => {
    const stable = JSON.parse(runNode("scripts/release/changelog-notes.mjs", ["--validate-tag", "v0.2.1"])) as {
      version: string;
      channel: string;
      prerelease: boolean;
    };
    assert.equal(stable.version, "0.2.1");
    assert.equal(stable.channel, "stable");
    assert.equal(stable.prerelease, false);

    const beta = JSON.parse(runNode("scripts/release/changelog-notes.mjs", ["--validate-tag", "v0.3.0-beta.1"])) as {
      version: string;
      channel: string;
      prerelease: boolean;
    };
    assert.equal(beta.version, "0.3.0-beta.1");
    assert.equal(beta.channel, "beta");
    assert.equal(beta.prerelease, true);

    assert.throws(() => runNode("scripts/release/changelog-notes.mjs", ["--validate-tag", "0.2.1"]));
    assert.throws(() => runNode("scripts/release/changelog-notes.mjs", ["--validate-tag", "v0.2.1-dev.1"]));
    assert.throws(() => runNode("scripts/release/changelog-notes.mjs", ["--validate-tag", "v0.2.1;rm -rf /"]));

    const notes = runNode("scripts/release/changelog-notes.mjs", ["--version", "0.2.0"]);
    assert.match(notes, /Engineering Hardening/);
    assert.throws(() => runNode("scripts/release/changelog-notes.mjs", ["--version", "9.9.9"]));
    const fallback = runNode("scripts/release/changelog-notes.mjs", ["--version", "9.9.9", "--allow-unreleased"]);
    assert.ok(fallback.trim().length > 0);
  });

  it("resolveNpmCli locates npm-cli.js across npm_execpath, POSIX prefix/lib, and Windows execDir", () => {
    const pkgUrl = pathToFileURL(join(ROOT, "scripts/release/package.mjs")).href;
    const script = `
      import assert from "node:assert/strict";
      import { resolveNpmCli } from ${JSON.stringify(pkgUrl)};

      // 1. Live resolution without npm_execpath works against the local Node install.
      const live = resolveNpmCli({ env: {} });
      assert.match(live, /npm-cli\\.[cm]?js$/);

      // 2. npm_execpath takes precedence when it matches npm-cli.[cm]?js and exists.
      assert.equal(
        resolveNpmCli({
          env: { npm_execpath: "/custom/npm/bin/npm-cli.mjs" },
          execPath: "/opt/hostedtoolcache/node/22.18.0/x64/bin/node",
          platform: "linux",
          exists: (p) => p === "/custom/npm/bin/npm-cli.mjs",
        }),
        "/custom/npm/bin/npm-cli.mjs",
      );

      // 3. Hosted Linux runner layout (<prefix>/lib/node_modules/npm/bin/npm-cli.js).
      assert.equal(
        resolveNpmCli({
          env: {},
          execPath: "/opt/hostedtoolcache/node/22.18.0/x64/bin/node",
          platform: "linux",
          exists: (p) => p === "/opt/hostedtoolcache/node/22.18.0/x64/lib/node_modules/npm/bin/npm-cli.js",
        }),
        "/opt/hostedtoolcache/node/22.18.0/x64/lib/node_modules/npm/bin/npm-cli.js",
      );

      // 4. Windows layout (<execDir>/node_modules/npm/bin/npm-cli.js).
      assert.equal(
        resolveNpmCli({
          env: {},
          execPath: "C:\\\\hostedtoolcache\\\\windows\\\\node\\\\22.18.0\\\\x64\\\\node.exe",
          platform: "win32",
          exists: (p) => p === "C:\\\\hostedtoolcache\\\\windows\\\\node\\\\22.18.0\\\\x64\\\\node_modules\\\\npm\\\\bin\\\\npm-cli.js",
        }),
        "C:\\\\hostedtoolcache\\\\windows\\\\node\\\\22.18.0\\\\x64\\\\node_modules\\\\npm\\\\bin\\\\npm-cli.js",
      );

      // 5. Missing everywhere throws an error listing all checked candidates.
      assert.throws(
        () =>
          resolveNpmCli({
            env: { npm_execpath: "/missing/npm-cli.js" },
            execPath: "/opt/hostedtoolcache/node/22.18.0/x64/bin/node",
            platform: "linux",
            exists: () => false,
          }),
        (err) =>
          err instanceof Error &&
          err.message.includes("/missing/npm-cli.js") &&
          err.message.includes("/opt/hostedtoolcache/node/22.18.0/x64/lib/node_modules/npm/bin/npm-cli.js") &&
          err.message.includes("/opt/hostedtoolcache/node/22.18.0/x64/bin/node_modules/npm/bin/npm-cli.js"),
      );
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, stdio: "pipe" });
  });

  it("buildTarExtractArgs runs win32 tar from the archive directory without --force-local, preserves POSIX arguments, and win32 zip selects PowerShell ZipFile.ExtractToDirectory", () => {
    const smokeUrl = pathToFileURL(join(ROOT, "scripts/release/smoke.mjs")).href;
    const script = `
      import assert from "node:assert/strict";
      import { buildTarExtractArgs, selectExtractor, buildExpandArchiveCommand } from ${JSON.stringify(smokeUrl)};

      const winArchive = "D:\\\\a\\\\dispatch-t3\\\\dispatch-t3\\\\dist-release\\\\dispatch-t3-0.2.0.zip";
      const winDest = "C:\\\\Users\\\\RUNNER~1\\\\AppData\\\\Local\\\\Temp\\\\dispatch-smoke-e2nX8o";

      const winZip = buildTarExtractArgs(winArchive, "zip", winDest, "win32");
      assert.deepEqual(winZip, {
        args: ["-xf", "dispatch-t3-0.2.0.zip", "-C", winDest],
        cwd: "D:\\\\a\\\\dispatch-t3\\\\dispatch-t3\\\\dist-release",
      });
      assert.deepEqual(
        buildTarExtractArgs("D:\\\\a\\\\dispatch-t3-0.2.0.tar.gz", "tar.gz", winDest, "win32"),
        { args: ["-xzf", "dispatch-t3-0.2.0.tar.gz", "-C", winDest], cwd: "D:\\\\a" },
      );
      assert.deepEqual(
        buildTarExtractArgs("/tmp/dispatch-t3-0.2.0.zip", "zip", "/tmp/out", "darwin"),
        { args: ["-xf", "/tmp/dispatch-t3-0.2.0.zip", "-C", "/tmp/out"], cwd: undefined },
      );
      assert.deepEqual(
        buildTarExtractArgs("/tmp/dispatch-t3-0.2.0.tar.gz", "tar.gz", "/tmp/out", "linux"),
        { args: ["-xzf", "/tmp/dispatch-t3-0.2.0.tar.gz", "-C", "/tmp/out"], cwd: undefined },
      );
      for (const platform of ["win32", "darwin", "linux"]) {
        for (const format of ["zip", "tar.gz"]) {
          const archive = platform === "win32" ? winArchive : "/tmp/dispatch-t3-0.2.0.zip";
          const { args } = buildTarExtractArgs(archive, format, winDest, platform);
          assert.ok(!args.includes("--force-local"), \`--force-local must not be passed on \${platform}\`);
        }
      }
      assert.throws(() => buildTarExtractArgs("/tmp/a.7z", "7z", "/tmp/out", "linux"), /Unsupported format: 7z/);

      // Extractor selection: win32 zip uses PowerShell ZipFile.ExtractToDirectory; tar.gz stays on tar everywhere.
      assert.equal(selectExtractor("zip", "win32"), "powershell");
      assert.equal(selectExtractor("tar.gz", "win32"), "tar");
      assert.equal(selectExtractor("zip", "darwin"), "unzip-or-tar");
      assert.equal(selectExtractor("zip", "linux"), "unzip-or-tar");
      assert.equal(selectExtractor("tar.gz", "darwin"), "tar");
      assert.equal(selectExtractor("tar.gz", "linux"), "tar");
      assert.throws(() => selectExtractor("7z", "win32"), /Unsupported format: 7z/);

      const ps = buildExpandArchiveCommand(winArchive, winDest);
      assert.equal(ps.command, "powershell.exe");
      assert.deepEqual(ps.args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
      assert.equal(ps.args.length, 4);
      const psScript = ps.args[3];
      assert.ok(psScript.includes("$" + "ErrorActionPreference = 'Stop'"), psScript);
      assert.ok(psScript.includes("Add-Type -AssemblyName System.IO.Compression.FileSystem"), psScript);
      assert.ok(
        psScript.includes(
          "[System.IO.Compression.ZipFile]::ExtractToDirectory(" + "$" + "env:SMOKE_ARCHIVE, " + "$" + "env:SMOKE_DEST)",
        ),
        psScript,
      );
      assert.ok(!psScript.includes("Expand-Archive"), psScript);
      assert.ok(!psScript.includes("-Force"), psScript);
      assert.ok(!psScript.includes(winArchive) && !psScript.includes(winDest), "paths must not be inlined in the script");
      assert.deepEqual(ps.env, { SMOKE_ARCHIVE: winArchive, SMOKE_DEST: winDest });
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, stdio: "pipe" });
  });

  it("produces deterministic tar.gz and zip bundles, valid manifest, and passes smoke tests", () => {
    const work = mkdtempSync(join(tmpdir(), "dispatch-release-test-"));
    const out1 = join(work, "run1");
    const out2 = join(work, "run2");
    try {
      const envWithoutNpmExecpath = { ...process.env };
      delete envWithoutNpmExecpath.npm_execpath;
      const res1 = JSON.parse(
        runNode(
          "scripts/release/package.mjs",
          ["--ref", "HEAD", "--version", PKG_VERSION, "--out-dir", out1],
          envWithoutNpmExecpath,
        ),
      ) as {
        commit: string;
        commitIso: string;
        files: {
          tarGz: { name: string; sha256: string };
          zip: { name: string; sha256: string };
          sbom: { name: string; sha256: string };
        };
      };
      const res2 = JSON.parse(
        runNode("scripts/release/package.mjs", ["--ref", "HEAD", "--version", PKG_VERSION, "--out-dir", out2]),
      ) as typeof res1;

      // Determinism: two independent builds from the same commit produce identical SHA-256 digests.
      assert.equal(res1.files.tarGz.sha256, res2.files.tarGz.sha256, "tar.gz must be deterministic");
      assert.equal(res1.files.zip.sha256, res2.files.zip.sha256, "zip must be deterministic");
      assert.equal(res1.files.sbom.sha256, res2.files.sbom.sha256, "CycloneDX SBOM must be deterministic");

      // Generate release-manifest.json with macOS/Linux verified and Windows unverified.
      const notesPath = join(work, "notes.md");
      runNode("scripts/release/changelog-notes.mjs", ["--version", "0.2.0", "--out", notesPath]);
      const manifestRaw = runNode("scripts/release/manifest.mjs", [
        "--generate",
        "--dir",
        out1,
        "--tag",
        `v${PKG_VERSION}`,
        "--commit",
        res1.commit,
        "--date",
        res1.commitIso,
        "--notes-file",
        notesPath,
        "--linux-verified",
        "--macos-verified",
      ]);
      const manifest = JSON.parse(manifestRaw) as {
        runtime: { minVersion: string };
        platforms: Array<{ os: string; status: string }>;
        assets: Array<{ name: string; size: number; sha256: string }>;
      };

      assert.equal(manifest.runtime.minVersion, "22.18.0");
      assert.equal(manifest.platforms.find((p) => p.os === "macos")?.status, "verified");
      assert.equal(manifest.platforms.find((p) => p.os === "linux")?.status, "verified");
      assert.equal(manifest.platforms.find((p) => p.os === "windows")?.status, "unverified");
      assert.ok(existsSync(join(out1, "release-manifest.json")));

      // Validate manifest and local release directory.
      runNode("scripts/release/manifest.mjs", ["--validate", join(out1, "release-manifest.json")]);
      runNode("scripts/release/verify-release.mjs", ["--dir", out1]);

      // Verify GitHub assets comparison (missing -> plan upload, conflicting size -> abort, complete -> pass).
      const emptyAssetsPath = join(work, "gh-empty.json");
      writeFileSync(emptyAssetsPath, JSON.stringify({ assets: [] }));
      const plan = runNode("scripts/release/verify-release.mjs", [
        "--dir",
        out1,
        "--github-assets-json",
        emptyAssetsPath,
        "--plan-uploads",
      ])
        .trim()
        .split("\n");
      assert.equal(plan.length, 5, "Should plan 5 release files (tar.gz, zip, sbom, manifest, SHA256SUMS)");

      const conflictAssetsPath = join(work, "gh-conflict.json");
      writeFileSync(
        conflictAssetsPath,
        JSON.stringify({ assets: [{ name: manifest.assets[0].name, size: manifest.assets[0].size + 1 }] }),
      );
      assert.throws(() =>
        runNode("scripts/release/verify-release.mjs", [
          "--dir",
          out1,
          "--github-assets-json",
          conflictAssetsPath,
          "--plan-uploads",
        ]),
      );

      // Run full package smoke test against both .tar.gz and .zip archives.
      const smokeTar = JSON.parse(
        runNode("scripts/release/smoke.mjs", ["--dir", out1, "--format", "tar.gz", "--version", PKG_VERSION]),
      ) as { toolCount: number; serverInfo: { name: string; version: string } };
      assert.equal(smokeTar.toolCount, 10);
      assert.equal(smokeTar.serverInfo.name, "dispatch-t3");
      assert.equal(smokeTar.serverInfo.version, PKG_VERSION);

      const smokeZip = JSON.parse(
        runNode("scripts/release/smoke.mjs", ["--dir", out1, "--format", "zip", "--version", PKG_VERSION]),
      ) as { toolCount: number; serverInfo: { name: string; version: string } };
      assert.equal(smokeZip.toolCount, 10);
      assert.equal(smokeZip.serverInfo.version, PKG_VERSION);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("has valid workflow and dependabot YAML with least-privilege permissions and SHA-pinned actions", () => {
    for (const file of [
      ".github/workflows/ci.yml",
      ".github/workflows/update-data.yml",
      ".github/workflows/release.yml",
    ]) {
      const raw = readFileSync(join(ROOT, file), "utf8");
      const doc = parseYaml(raw) as {
        permissions?: Record<string, unknown>;
        jobs?: Record<string, { steps?: Array<{ uses?: string }> }>;
      };
      assert.deepEqual(doc.permissions, {}, `Top-level permissions in ${file} must be empty`);
      assert.ok(doc.jobs && Object.keys(doc.jobs).length > 0, `${file} must define jobs`);
      for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.uses) {
            assert.match(
              step.uses,
              /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/,
              `Action "${step.uses}" in ${file} job "${jobName}" must be pinned to a 40-char commit SHA`,
            );
          }
        }
      }
    }

    const dependabot = parseYaml(readFileSync(join(ROOT, ".github/dependabot.yml"), "utf8")) as {
      version?: number;
      updates?: Array<{ "package-ecosystem"?: string }>;
    };
    assert.equal(dependabot.version, 2);
    const ecosystems = new Set((dependabot.updates ?? []).map((u) => u["package-ecosystem"]));
    assert.ok(ecosystems.has("npm"), "dependabot.yml must configure npm updates");
    assert.ok(ecosystems.has("github-actions"), "dependabot.yml must configure github-actions updates");
  });

  // These run the real workflow scripts with stubbed `curl` and `sleep`: no network access.
  describe("website jobs in release.yml", { skip: process.platform === "win32" && "bash steps run on ubuntu" }, () => {
    type Job = { steps: Array<{ run?: string; env?: Record<string, string> }> };
    const jobs = (
      parseYaml(readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8")) as { jobs: Record<string, Job> }
    ).jobs;

    function runJob(name: string, env: Record<string, string>, opts: { page?: string; curlExit?: number } = {}) {
      const work = mkdtempSync(join(tmpdir(), "dispatch-site-job-"));
      try {
        const step = jobs[name]?.steps[0];
        assert.ok(step?.run, `job ${name} must have a run step`);
        const page = join(work, "page.html");
        const summary = join(work, "summary.md");
        const output = join(work, "output.txt");
        for (const [file, text] of [
          [page, opts.page ?? ""],
          [summary, ""],
          [output, ""],
        ] as const)
          writeFileSync(file, text);
        const stubs = `sleep() { :; }
curl() {
  [ "$CURL_EXIT" -eq 0 ] || return "$CURL_EXIT"
  while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then cp "$PAGE_FIXTURE" "$2"; fi; shift; done
}
`;
        const res = spawnSync("bash", ["-c", stubs + step.run], {
          encoding: "utf8",
          env: {
            PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
            RUNNER_TEMP: work,
            GITHUB_STEP_SUMMARY: summary,
            GITHUB_OUTPUT: output,
            PAGE_FIXTURE: page,
            CURL_EXIT: String(opts.curlExit ?? 0),
            ...env,
          },
        });
        return {
          status: res.status,
          stdout: res.stdout,
          summary: readFileSync(summary, "utf8"),
          output: readFileSync(output, "utf8"),
        };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }

    const section = (id: string, version: string) =>
      `<section class="product-download" data-product-download="${id}" data-x><span>v${version} · cached</span></section>`;
    const productId = jobs["confirm-site"]?.steps[0]?.env?.PRODUCT_ID ?? "";
    const confirm = (page: string, curlExit = 0) =>
      runJob("confirm-site", { PRODUCT_ID: productId, VERSION: "0.4.0", DEPLOY_HOOK_URL: "" }, { page, curlExit });

    it("confirm-site accepts the version only inside this product's block", () => {
      assert.equal(productId, "dispatch-t3");
      const ok = confirm(section("other", "9.9.9") + section("dispatch-t3", "0.4.0"));
      assert.equal(ok.status, 0);
      assert.match(ok.output, /^confirmed=true$/m);

      for (const [page, reason] of [
        [section("dispatch-t3", "0.3.0") + section("other", "0.4.0"), /does not show v0\.4\.0/],
        [section("dispatch-t3", "0.4.01"), /does not show v0\.4\.0/],
        [section("dispatch-t3", "0.4.0-rc.1"), /does not show v0\.4\.0/],
        [`${section("other", "0.4.0")}<p>v0.4.0</p>`, /not found on the page/],
      ] as const) {
        const res = confirm(page);
        assert.equal(res.status, 1);
        assert.equal(res.output, "");
        assert.match(res.summary, reason);
      }
      const down = confirm("", 22);
      assert.equal(down.status, 1);
      assert.match(down.summary, /could not be fetched/);
    });

    it("notify-site reports a missing secret, and a failing hook sets no output", () => {
      const missing = runJob("notify-site", { DEPLOY_HOOK_URL: "" });
      assert.equal(missing.status, 0);
      assert.match(missing.output, /^notified=false$/m);
      assert.match(missing.stdout, /::warning::/);
      const failing = runJob("notify-site", { DEPLOY_HOOK_URL: "https://hook.invalid" }, { curlExit: 22 });
      assert.notEqual(failing.status, 0);
      assert.equal(failing.output, "");
    });

    it("site-status writes every website outcome to the job summary", () => {
      const status = (NOTIFIED: string, CONFIRMED: string) =>
        runJob("site-status", { VERSION: "0.4.0", NOTIFIED, CONFIRMED });
      for (const [notified, confirmed, text] of [
        ["false", "", /Not notified:.*CLOUDFLARE_DEPLOY_HOOK_URL/],
        ["", "", /Deploy Hook failed/],
        ["true", "", /Not confirmed/],
      ] as const) {
        const res = status(notified, confirmed);
        assert.equal(res.status, 0);
        assert.match(res.summary, text);
        assert.match(res.stdout, /::warning /);
      }
      const ok = status("true", "true");
      assert.match(ok.summary, /is live/);
      assert.doesNotMatch(ok.stdout, /::warning/);
    });
  });
});

it("runs discovery from the working tree release allowlist with a read-only installation", async () => {
  const { cpSync, mkdirSync, symlinkSync } = await import("node:fs");
  const work = mkdtempSync(join(tmpdir(), "dispatch-distribution-"));
  const pkg = join(work, "package");
  const state = join(work, "state");
  try {
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    for (const file of manifest.files) {
      if (file === "config") continue;
      cpSync(join(ROOT, file), join(pkg, file), { recursive: true });
    }
    cpSync(join(ROOT, "test/fixtures/config"), join(pkg, "config"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(pkg, "node_modules"), "junction");
    mkdirSync(state);
    assert.equal(existsSync(join(pkg, "scripts/update-data.ts")), false);
    const script = `
      import assert from "node:assert/strict";
      import {loadConfig,resolvePaths} from "./src/config.ts";
      import {reconcileLocal} from "./src/refresh.ts";
      import {runRefresh} from "./src/autorefresh.ts";
      const path=resolvePaths().catalog;
      const deps={env:{},home:resolvePaths().stateDir,now:()=>new Date("2026-12-02T00:00:00Z"),
        fetch:async url=>String(url).includes("litellm") ?
          Response.json({"demo-unit":{input_cost_per_token:1e-6,output_cost_per_token:2e-6}}) : Response.error()};
      reconcileLocal(await loadConfig(),path,[{providerInstanceId:"provider",driverKind:"unknown",model:"demo-unit",
        effortOptionId:"reasoning",efforts:["low"]}],deps);
      await runRefresh(await loadConfig(),path,"manual",deps,true);
      const cfg=await loadConfig();
      assert.ok(cfg.models.find(m=>m.model==="demo-unit"));
      assert.ok(cfg.catalog.benchmark_sources.swe_bench_pro.error);
    `;
    execFileSync(
      process.execPath,
      ["--permission", "--allow-fs-read=*", "--allow-fs-write=" + state, "--input-type=module", "-e", script],
      {
        cwd: pkg,
        stdio: "pipe",
        env: {
          ...process.env,
          DISPATCH_CONFIG: join(pkg, "config/router.yaml"),
          DISPATCH_BENCHMARKS: join(pkg, "config/benchmarks.yaml"),
          DISPATCH_STATE_DIR: state,
          DISPATCH_CATALOG: join(state, "catalog.json"),
        },
      },
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

describe("release scripts invoked via symlink", () => {
  it("changelog-notes.mjs runs CLI entrypoint through a symlink and rejects invalid tags with non-zero exit", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-release-symlink-"));
    try {
      const linkPath = join(dir, "changelog-notes-link.mjs");
      symlinkSync(join(ROOT, "scripts/release/changelog-notes.mjs"), linkPath);

      const ok = spawnSync(process.execPath, [linkPath, "--validate-tag", "v1.2.3-rc.1"], {
        encoding: "utf8",
      });
      assert.equal(ok.status, 0, `expected exit 0, got ${ok.status}: ${ok.stderr}`);
      const parsed = JSON.parse(ok.stdout) as { tag: string; version: string; prerelease: boolean };
      assert.equal(parsed.tag, "v1.2.3-rc.1");
      assert.equal(parsed.version, "1.2.3-rc.1");
      assert.equal(parsed.prerelease, true);

      const bad = spawnSync(process.execPath, [linkPath, "--validate-tag", "not-a-tag"], {
        encoding: "utf8",
      });
      assert.notEqual(bad.status, 0, "invalid tag via symlink must exit non-zero");
      assert.match(bad.stderr, /Invalid release tag/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
