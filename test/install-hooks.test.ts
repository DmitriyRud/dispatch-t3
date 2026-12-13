import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { removeTmpDir } from "./helpers/tmp.ts";

const repo = resolve(import.meta.dirname, "..");
const warning = "Dispatch hook: Node 22.18+ required";
// The installer writes paths into TOML/JSON strings, so Windows backslashes appear escaped.
const escaped = (value: string) => JSON.stringify(value).slice(1, -1);

it("renders templates with executable paths, installs only on request and preserves other Claude settings", (t) => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "dispatch-install-"));
  t.after(() => removeTmpDir(dir));
  const project = join(dir, "developer's project");
  const home = join(dir, "test home");
  const installer = join(project, "scripts/install-hooks.mjs");
  mkdirSync(dirname(installer), { recursive: true });
  copyFileSync(join(repo, "scripts/install-hooks.mjs"), installer);
  cpSync(join(repo, "templates"), join(project, "templates"), { recursive: true });
  cpSync(join(repo, "hooks"), join(project, "hooks"), { recursive: true });
  const mockToml = 'command = "/PATH/TO/NODE22/bin/node"\nargs = ["/ABSOLUTE/PATH/TO/dispatch-t3/test.ts"]\n';
  writeFileSync(join(project, "templates/codex/config.toml"), mockToml);

  const run = (...args: string[]) =>
    execFileSync(process.execPath, [installer, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: "utf8",
    });
  const destination = join(home, ".claude/settings.json");
  const dry = run();
  assert.ok(dry.includes(`command = "${escaped(process.execPath)}"\nargs = ["${escaped(project)}/test.ts"]`));
  assert.equal(existsSync(destination), false);
  if (process.platform === "win32") {
    // The rest relies on POSIX behaviour: an extensionless symlinked `node`, and `sh -c` to run the hook command.
    t.skip("nvm symlink and sh-based hook execution are POSIX-only");
    return;
  }

  const preferredNode = join(home, ".nvm/versions/node/v22.18.0/bin/node");
  mkdirSync(dirname(preferredNode), { recursive: true });
  symlinkSync(process.execPath, preferredNode);
  mkdirSync(dirname(destination), { recursive: true });
  const original = {
    theme: "light",
    hooks: {
      UserPromptSubmit: [
        { hooks: [{ type: "command", command: "true" }] },
        { hooks: [{ type: "command", command: "node " + join(project, "hooks/user-prompt-submit.mjs") }] },
      ],
    },
  };
  writeFileSync(destination, JSON.stringify(original));
  const dryPreferred = run();
  assert.ok(dryPreferred.includes(`command = "${escaped(preferredNode)}"`));
  assert.doesNotMatch(dryPreferred, /\/ABSOLUTE\/PATH|\/PATH\/TO\/NODE22/);
  assert.equal(readFileSync(destination, "utf8"), JSON.stringify(original));
  run("--write");
  const installed = readFileSync(destination, "utf8");
  run("--write");
  assert.equal(readFileSync(destination, "utf8"), installed);
  const settings = JSON.parse(installed);
  assert.equal(settings.theme, original.theme);
  assert.deepEqual(settings.hooks.UserPromptSubmit[0], original.hooks.UserPromptSubmit[0]);
  assert.equal(settings.hooks.UserPromptSubmit.length, 2);
  const command = settings.hooks.UserPromptSubmit[1].hooks[0].command;
  const execute = () =>
    spawnSync("sh", ["-c", command], {
      env: { ...process.env, HOME: home, DISPATCH_HOOK_LOG: "0" },
      input: '{"prompt":"new task"}',
      encoding: "utf8",
    });
  const ok = execute();
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /recommend_executor/);
  rmSync(preferredNode);
  const broken = execute();
  assert.equal(broken.status, 0);
  assert.ok(broken.stderr.includes(warning));
  run("--write");
  const updated = JSON.parse(readFileSync(destination, "utf8")).hooks.UserPromptSubmit;
  assert.equal(updated.length, 2);
  assert.ok(updated[1].hooks[0].command.includes(process.execPath));

  writeFileSync(destination, "{invalid JSON");
  const invalid = spawnSync(process.execPath, [installer, "--write"], { env: { ...process.env, HOME: home } });
  assert.equal(invalid.status, 1);
  assert.equal(readFileSync(destination, "utf8"), "{invalid JSON");
});

it("all hooks warn and exit successfully on an unsupported Node version", () => {
  for (const hook of ["user-prompt-submit", "pre-delegate-guard", "pre-tool-action-guard"]) {
    const preload = 'Object.defineProperty(process.versions, "node", { value: "22.17.1" })';
    const result = spawnSync(
      process.execPath,
      ["--import", "data:text/javascript," + encodeURIComponent(preload), join(repo, "hooks", hook + ".mjs")],
      { encoding: "utf8", input: "{}" },
    );
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), warning);
  }
});

it("action guard reports a failed database check and allows the call", (t) => {
  const state = mkdtempSync(join(tmpdir(), "dispatch-broken-guard-"));
  t.after(() => removeTmpDir(state));
  writeFileSync(join(state, "dispatch.db"), "invalid SQLite fixture");
  const result = spawnSync(process.execPath, [join(repo, "hooks/pre-tool-action-guard.mjs")], {
    env: { ...process.env, DISPATCH_STATE_DIR: state, DISPATCH_ACTION_GUARD_MODE: "enforce" },
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm run dev" } }),
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Dispatch hook: action guard could not complete its check/);
});
