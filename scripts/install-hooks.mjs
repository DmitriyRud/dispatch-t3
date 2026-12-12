import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeWarning, supportsHooks } from "../hooks/lib/node-version.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const claudeTemplate = "claude/settings.json";

function findNode() {
  const preferred = join(homedir(), ".nvm/versions/node/v22.18.0/bin/node");
  try {
    const version = execFileSync(preferred, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (supportsHooks(version.trim())) {
      return preferred;
    }
  } catch {
    // A missing or unusable nvm installation falls back to the running executable.
  }
  if (supportsHooks(process.versions.node)) return process.execPath;
  throw new Error(nodeWarning);
}

function shellQuote(path) {
  return "'" + path.replaceAll("'", "'\\''") + "'";
}

function renderTemplate(name, node) {
  const source = readFileSync(join(root, "templates", name), "utf8");
  return source.replace(/\/PATH\/TO\/NODE22(?:\/bin\/node)?|\/ABSOLUTE\/PATH\/TO\/dispatch-t3/g, (placeholder) => {
    const path = placeholder.startsWith("/PATH/") ? node : root;
    // Claude executes a shell command. Codex and Antigravity take literal argument strings.
    const value = name === claudeTemplate ? shellQuote(path) : path;
    return JSON.stringify(value).slice(1, -1);
  });
}

// Match this checkout's installed commands even if the selected Node executable changes.
function sameHook(existing, wanted) {
  if (existing.type !== wanted.type || typeof existing.command !== "string") return false;
  if (existing.command === wanted.command) return true;
  const hookStart = wanted.command.indexOf(" " + shellQuote(root) + "/hooks/");
  if (hookStart !== -1) {
    const suffix = wanted.command.slice(hookStart);
    if (existing.command.endsWith(suffix) && /^'(?:[^']|'\\'')+'$/.test(existing.command.slice(0, -suffix.length)))
      return true;
  }
  // Older templates used a plain Node invocation without a diagnostic fallback.
  const file = wanted.command.match(/\/hooks\/([\w-]+\.mjs) \|\| /)?.[1];
  const previous = existing.command.match(/^(?:node|\/[^\s;&|]*\/node) (.+)$/)?.[1];
  return file && (previous === join(root, "hooks", file) || previous === "/ABSOLUTE/PATH/TO/dispatch-t3/hooks/" + file);
}

function installClaude(rendered) {
  const destination = join(homedir(), ".claude", "settings.json");
  const existing = existsSync(destination);
  const target = existing ? realpathSync(destination) : destination;
  const settings = existing ? JSON.parse(readFileSync(target, "utf8")) : {};
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Invalid settings");
  settings.hooks ??= {};
  if (typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) throw new Error("Invalid hooks");
  for (const [event, groups] of Object.entries(JSON.parse(rendered).hooks)) {
    const current = (settings.hooks[event] ??= []);
    if (!Array.isArray(current)) throw new Error("Invalid hook event");
    for (const group of groups) {
      const missing = [];
      for (const hook of group.hooks) {
        const existingHook = current
          .filter((g) => g.matcher === group.matcher)
          .flatMap((g) => g.hooks ?? [])
          .find((h) => sameHook(h, hook));
        if (existingHook) existingHook.command = hook.command;
        else missing.push(hook);
      }
      if (missing.length) current.push({ ...group, hooks: missing });
    }
  }
  mkdirSync(dirname(target), { recursive: true });
  const temporary = target + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", {
      flag: "wx",
      mode: existing ? statSync(target).mode & 0o777 : 0o600,
    });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 1 && args[0] === "--write")) {
    throw new Error("Usage: node scripts/install-hooks.mjs [--write]");
  }
  const node = findNode();
  const names = [claudeTemplate, "codex/config.toml", "antigravity/mcp_config.json"];
  const rendered = names.map((name) => renderTemplate(name, node));
  if (args.includes("--write")) installClaude(rendered[0]);
  names.forEach((name, i) => process.stdout.write(`--- ${name} ---\n${rendered[i]}\n`));
} catch (error) {
  // Parser errors can include fragments of the user's global settings.
  const message = error.message;
  console.error(
    message === nodeWarning || message.startsWith("Usage:")
      ? message
      : "Dispatch hook installer could not read the templates or update Claude settings. Check the paths, permissions and JSON format.",
  );
  process.exitCode = 1;
}
