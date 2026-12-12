import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { ACTION_CLASSES, type ActionClass } from "./types.ts";

export type ActionGuardMode = "enforce" | "warn" | "off";

export interface DetectedAction {
  action: ActionClass;
  /** Short human-readable match detail (tool name or matched command segment). */
  detail: string;
  /**
   * Ambiguous match (for example `node app.ts`: the file may or may not be a server).
   * Soft hits never block; they only produce a warning when not covered by the approved step.
   */
  soft?: boolean;
}

export interface ActiveApprovedStepRow {
  attempt_id: string;
  decision_id: string;
  created_at: string;
  approved_at: string;
  providerInstanceId: string;
  model: string;
  effort: string;
  allowed_actions: ActionClass[];
}

export interface ActionGuardDecision {
  allowed: boolean;
  reason: string;
  detected: DetectedAction[];
  missing_actions?: ActionClass[];
  /** Set on an allowed call that matched an ambiguous (soft) action not covered by the approved step. */
  warning?: string;
  matched_attempt_id?: string;
  matched_decision_id?: string;
}

const VALID_ACTIONS = new Set<string>(ACTION_CLASSES);

const BROWSER_TOOL_PATTERNS = [
  /^mcp__Claude_Browser__/i,
  /^mcp__claude-in-chrome__/i,
  /^preview_/,
  /^mcp__t3-code__preview_/,
  /^mcp__(?:playwright|puppeteer|chrome-devtools)__/i,
];

function isBrowserToolName(name: string): boolean {
  return BROWSER_TOOL_PATTERNS.some((re) => re.test(name));
}

function isHelpOrVersion(args: readonly string[]): boolean {
  return args.some((a) => a === "--help" || a === "-h" || a === "--version" || a === "-v" || a === "-V");
}

function hasDryRun(args: readonly string[]): boolean {
  return args.some((a) => a === "--dry-run" || a.startsWith("--dry-run="));
}

const HEREDOC_RE = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"\\]+))/;

interface PendingHeredoc {
  word: string;
  stripTabs: boolean;
}

/**
 * Returns the index of the character after the last terminator line of the pending heredocs, starting at
 * `from` (the first character of the body), or null if a terminator is missing (not a real heredoc body).
 */
function skipHeredocBodies(command: string, from: number, pending: readonly PendingHeredoc[]): number | null {
  let pos = from;
  for (const hd of pending) {
    let found = false;
    while (pos <= command.length) {
      const nl = command.indexOf("\n", pos);
      const lineEnd = nl === -1 ? command.length : nl;
      const raw = command.slice(pos, lineEnd);
      const line = (hd.stripTabs ? raw.replace(/^\t+/, "") : raw).replace(/\r$/, "");
      pos = lineEnd + 1;
      if (line === hd.word) {
        found = true;
        break;
      }
      if (nl === -1) break;
    }
    if (!found) return null;
  }
  return pos;
}

/**
 * Splits a shell command line into segments on unquoted &&, ||, ;, |, newline, and standalone &.
 * Heredoc bodies (`<<WORD`, `<<'WORD'`, `<<-WORD` up to the WORD line) are data, not commands, and are skipped.
 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escape = false;
  let pending: PendingHeredoc[] = [];

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (
      ch === "<" &&
      command[i + 1] === "<" &&
      command[i + 2] !== "<" &&
      command[i - 1] !== "<" &&
      !cur.includes("((")
    ) {
      const m = HEREDOC_RE.exec(command.slice(i));
      if (m) pending.push({ word: m[2] ?? m[3] ?? m[4] ?? "", stripTabs: m[1] === "-" });
    }
    if (ch === "\n" || ch === ";") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      if (ch === "\n" && pending.length) {
        const after = skipHeredocBodies(command, i + 1, pending);
        pending = [];
        if (after !== null) i = after - 1;
      }
      continue;
    }
    if (ch === "|") {
      if (command[i + 1] === "|") i++;
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      const next = command[i + 1] ?? "";
      if (next === "&") {
        i++;
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
      // Keep redirections like `2>&1`, `<&0`, `&>` intact; split on standalone background `&`.
      if (prev !== ">" && prev !== "<" && next !== ">") {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/** Quote-aware shell tokenizer for a single command segment. */
export function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escape) {
      cur += ch;
      hasToken = true;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "#" && !hasToken) break;
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function cmdBase(token: string): string {
  const idx = token.lastIndexOf("/");
  return idx >= 0 ? token.slice(idx + 1) : token;
}

/** Strips leading env assignments and transparent process wrappers (env, nohup, sudo, npx, etc.). */
function unwrapCommand(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (ENV_ASSIGN_RE.test(t)) {
      i++;
      continue;
    }
    const base = cmdBase(t);
    if (base === "nohup" || base === "exec" || base === "time" || base === "command") {
      i++;
      continue;
    }
    if (base === "env") {
      i++;
      while (i < tokens.length) {
        if (tokens[i] === "-u" || tokens[i] === "-C" || tokens[i] === "-S") {
          i += 2;
        } else if (tokens[i].startsWith("-") || ENV_ASSIGN_RE.test(tokens[i])) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    if (base === "sudo") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        if (tokens[i] === "-u" || tokens[i] === "-g" || tokens[i] === "-C" || tokens[i] === "-p") i += 2;
        else i++;
      }
      continue;
    }
    if (base === "timeout") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        if (tokens[i] === "-s" || tokens[i] === "-k" || tokens[i] === "--signal" || tokens[i] === "--kill-after")
          i += 2;
        else i++;
      }
      // Skip duration argument
      if (i < tokens.length) i++;
      continue;
    }
    if (base === "npx" || base === "pnpx" || base === "bunx") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i];
        if (flag === "--") {
          i++;
          break;
        }
        if (flag === "-p" || flag === "--package" || flag === "-c" || flag === "--call") i += 2;
        else i++;
      }
      continue;
    }
    if (
      (base === "npm" || base === "pnpm" || base === "yarn") &&
      (tokens[i + 1] === "exec" || tokens[i + 1] === "dlx")
    ) {
      i += 2;
      if (tokens[i] === "--") i++;
      continue;
    }
    if (
      (base === "bundle" && tokens[i + 1] === "exec") ||
      ((base === "poetry" || base === "uv" || base === "pipenv") && tokens[i + 1] === "run")
    ) {
      i += 2;
      continue;
    }
    if (base === "doppler" && tokens[i + 1] === "run") {
      i += 2;
      while (i < tokens.length && tokens[i] !== "--") i++;
      if (tokens[i] === "--") i++;
      continue;
    }
    if (base === "dotenv") {
      i++;
      while (i < tokens.length && tokens[i] !== "--") i++;
      if (tokens[i] === "--") i++;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function firstPositional(
  args: readonly string[],
  flagsWithValue: ReadonlySet<string> = new Set(),
): { value?: string; rest: string[] } {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      return { value: args[i + 1], rest: args.slice(i + 2) };
    }
    if (a.startsWith("-")) {
      if (flagsWithValue.has(a)) i++;
      continue;
    }
    return { value: a, rest: args.slice(i + 1) };
  }
  return { rest: [] };
}

/** "hard": clearly a server entry point; "soft": ambiguous name (`app.ts`, `serve.js`, `preview.ts`); null: not a server. */
function serverScriptKind(script: string): "hard" | "soft" | null {
  const norm = script.replace(/\\/g, "/").toLowerCase();
  if (/(?:^|\/)(?:server|dev-?server)\/index(?:\.[mc]?[jt]s)?$/.test(norm)) return "hard";
  const base = norm.split("/").pop() ?? norm;
  const stem = base.replace(/\.(?:[mc]?[jt]s|py|rb|php)$/, "");
  if (/^(?:server|dev-?server|http-?server|web-?server)$/.test(stem)) return "hard";
  if (/^(?:app|serve|preview)$/.test(stem)) return "soft";
  return null;
}

const PKG_FLAGS_WITH_VAL = new Set([
  "--prefix",
  "-C",
  "--dir",
  "--cwd",
  "-w",
  "--workspace",
  "--filter",
  "-F",
  "--userconfig",
]);
const GIT_GLOBAL_FLAGS_WITH_VAL = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--exec-path",
  "--config-env",
]);
const NODE_FLAGS_WITH_VAL = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "--env-file",
  "-C",
]);
const NODE_NON_SERVER_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "--test",
  "-c",
  "--check",
  "-v",
  "--version",
  "-h",
  "--help",
]);
const START_SCRIPT_RE = /^(?:dev|start|serve|preview|server|storybook)(?:[:_-].*)?$/i;
const NON_SERVER_SUFFIX_RE = /(?:^|[:_-])(?:build|lint|test|check|docs)(?=$|[:_-])/i;

/** `dev`, `start:prod`, `storybook` start a server; `storybook:build`, `preview-docs`, `dev:lint`, `start:test` do not. */
function isStartScript(name: string): boolean {
  if (/^dev:.+$/i.test(name)) return false;
  if (!START_SCRIPT_RE.test(name)) return false;
  const suffix = name.replace(/^[A-Za-z]+/, "");
  return !NON_SERVER_SUFFIX_RE.test(suffix);
}
const DEPLOY_SCRIPT_RE = /^deploy(?:[:_-].*)?$/i;

function classifySegment(segment: string, depth: number): DetectedAction[] {
  const rawTokens = tokenizeSegment(segment);
  if (!rawTokens.length) return [];
  const tokens = unwrapCommand(rawTokens);
  if (!tokens.length) return [];

  const base = cmdBase(tokens[0]).toLowerCase();
  const args = tokens.slice(1);
  const detail = tokens.slice(0, 4).join(" ");

  // Unwrap `bash -c "..."` / `sh -lc "..."` / `zsh -c "..."` up to 2 levels deep.
  if (depth < 2 && (base === "sh" || base === "bash" || base === "zsh" || base === "dash")) {
    for (let i = 0; i < args.length; i++) {
      if (/^-[a-z]*c[a-z]*$/.test(args[i]) && args[i + 1]) {
        return classifyBashCommand(args[i + 1], depth + 1);
      }
    }
    return [];
  }

  // Package managers: npm, pnpm, yarn, bun
  if (base === "npm" || base === "pnpm" || base === "yarn" || base === "bun") {
    const { value: sub, rest } = firstPositional(args, PKG_FLAGS_WITH_VAL);
    if (!sub) return [];
    const subLower = sub.toLowerCase();
    if (subLower === "publish") {
      if (!hasDryRun(rest) && !isHelpOrVersion(rest)) return [{ action: "publish", detail }];
      return [];
    }
    if (subLower === "start") {
      return isHelpOrVersion(rest) ? [] : [{ action: "start_process", detail }];
    }
    if (subLower === "run" || subLower === "run-script") {
      const { value: script } = firstPositional(rest);
      if (!script) return [];
      if (isStartScript(script)) return [{ action: "start_process", detail }];
      if (DEPLOY_SCRIPT_RE.test(script)) return [{ action: "deploy", detail }];
      return [];
    }
    // pnpm / yarn / bun allow direct script invocation (`pnpm dev`, `yarn deploy`, `bun dev`).
    if (base !== "npm") {
      if (isStartScript(sub)) return [{ action: "start_process", detail }];
      if (DEPLOY_SCRIPT_RE.test(sub)) return [{ action: "deploy", detail }];
    }
    // `bun server.ts`
    if (base === "bun" && !args.some((a) => NODE_NON_SERVER_FLAGS.has(a))) {
      const kind = serverScriptKind(sub);
      if (kind) return [{ action: "start_process", detail, ...(kind === "soft" ? { soft: true } : {}) }];
    }
    return [];
  }

  // JS/TS runtimes
  if (base === "nodemon") {
    return isHelpOrVersion(args) ? [] : [{ action: "start_process", detail }];
  }
  if (base === "deno") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "serve" && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "node" || base === "tsx" || base === "ts-node") {
    if (args.some((a) => NODE_NON_SERVER_FLAGS.has(a))) return [];
    const { value: script } = firstPositional(args, NODE_FLAGS_WITH_VAL);
    const kind = script ? serverScriptKind(script) : null;
    if (kind) return [{ action: "start_process", detail, ...(kind === "soft" ? { soft: true } : {}) }];
    return [];
  }

  // Frontend / dev / static servers
  if (base === "vite") {
    if (isHelpOrVersion(args)) return [];
    const { value: sub } = firstPositional(args);
    if (sub === "build" || sub === "optimize") return [];
    return [{ action: "start_process", detail }];
  }
  if (base === "next") {
    const { value: sub, rest } = firstPositional(args);
    if ((sub === "dev" || sub === "start") && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "nuxt" || base === "nuxi") {
    const { value: sub, rest } = firstPositional(args);
    if ((sub === "dev" || sub === "start" || sub === "preview") && !isHelpOrVersion(rest))
      return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "astro" || base === "svelte-kit") {
    const { value: sub, rest } = firstPositional(args);
    if ((sub === "dev" || sub === "preview") && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "remix") {
    const { value: sub, rest } = firstPositional(args);
    if ((sub === "dev" || sub === "vite:dev") && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "webpack") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "serve" && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "parcel") {
    const { value: sub, rest } = firstPositional(args);
    if ((sub === "serve" || sub === "watch") && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "storybook") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "dev" && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (
    base === "webpack-dev-server" ||
    base === "remix-serve" ||
    base === "start-storybook" ||
    base === "http-server" ||
    base === "live-server" ||
    base === "serve" ||
    base === "browser-sync" ||
    base === "uvicorn" ||
    base === "gunicorn" ||
    base === "hypercorn" ||
    base === "daphne" ||
    base === "waitress-serve" ||
    base === "puma"
  ) {
    return isHelpOrVersion(args) ? [] : [{ action: "start_process", detail }];
  }
  if (base === "caddy") {
    const { value: sub, rest } = firstPositional(args);
    if ((sub === "run" || sub === "start" || sub === "file-server") && !isHelpOrVersion(rest))
      return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "nginx") {
    if (isHelpOrVersion(args) || args.includes("-t") || args.includes("-T")) return [];
    const sIdx = args.indexOf("-s");
    if (sIdx >= 0 && (args[sIdx + 1] === "stop" || args[sIdx + 1] === "quit")) return [];
    return [{ action: "start_process", detail }];
  }
  if (base === "pm2") {
    const { value: sub, rest } = firstPositional(args);
    if ((sub === "start" || sub === "restart") && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }

  // Python / Ruby / PHP servers
  if (base === "flask" || base === "streamlit") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "run" && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "fastapi") {
    const { value: sub, rest } = firstPositional(args);
    if ((sub === "dev" || sub === "run") && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "python" || base === "python3" || base === "py") {
    if (isHelpOrVersion(args)) return [];
    const mIdx = args.indexOf("-m");
    if (mIdx >= 0) {
      const mod = args[mIdx + 1]?.toLowerCase() ?? "";
      const modRest = args.slice(mIdx + 2);
      if (
        mod === "http.server" ||
        mod === "uvicorn" ||
        mod === "gunicorn" ||
        mod === "hypercorn" ||
        mod === "daphne" ||
        mod === "streamlit" ||
        mod === "aiohttp.web"
      ) {
        return [{ action: "start_process", detail }];
      }
      if (mod === "flask" && firstPositional(modRest).value === "run") return [{ action: "start_process", detail }];
      if (mod === "fastapi" && (firstPositional(modRest).value === "dev" || firstPositional(modRest).value === "run")) {
        return [{ action: "start_process", detail }];
      }
    }
    const { value: script, rest } = firstPositional(args);
    if (script && cmdBase(script).toLowerCase() === "manage.py" && firstPositional(rest).value === "runserver") {
      return [{ action: "start_process", detail }];
    }
    return [];
  }
  if (base === "rails") {
    const { value: sub, rest } = firstPositional(args);
    if ((sub === "server" || sub === "s") && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "php") {
    if (isHelpOrVersion(args)) return [];
    if (args.includes("-S")) return [{ action: "start_process", detail }];
    const { value: script, rest } = firstPositional(args);
    if (script && cmdBase(script).toLowerCase() === "artisan" && firstPositional(rest).value === "serve") {
      return [{ action: "start_process", detail }];
    }
    return [];
  }

  // Docker / Podman
  if (base === "docker-compose") {
    const { value: sub, rest } = firstPositional(args, new Set(["-f", "--file", "-p", "--project-name"]));
    if (sub === "up" && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    return [];
  }
  if (base === "docker" || base === "podman") {
    const { value: sub, rest } = firstPositional(args, new Set(["-H", "--host", "--context"]));
    if (sub === "compose") {
      const { value: csub, rest: crest } = firstPositional(rest, new Set(["-f", "--file", "-p", "--project-name"]));
      if (csub === "up" && !isHelpOrVersion(crest)) return [{ action: "start_process", detail }];
    }
    if (sub === "push" && !isHelpOrVersion(rest)) return [{ action: "publish", detail }];
    return [];
  }

  // Push (git / hg / jj)
  if (base === "git") {
    const { value: sub, rest } = firstPositional(args, GIT_GLOBAL_FLAGS_WITH_VAL);
    if (sub === "push" && !hasDryRun(rest) && !rest.includes("-n") && !isHelpOrVersion(rest)) {
      return [{ action: "push", detail }];
    }
    return [];
  }
  if (base === "hg") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "push" && !isHelpOrVersion(rest)) return [{ action: "push", detail }];
    return [];
  }
  if (base === "jj") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "git" && firstPositional(rest).value === "push" && !hasDryRun(rest) && !isHelpOrVersion(rest)) {
      return [{ action: "push", detail }];
    }
    return [];
  }

  // Publish
  if (base === "cargo" || base === "poetry" || base === "uv") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "publish" && !hasDryRun(rest) && !isHelpOrVersion(rest)) return [{ action: "publish", detail }];
    return [];
  }
  if (base === "twine") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "upload" && !isHelpOrVersion(rest)) return [{ action: "publish", detail }];
    return [];
  }
  if (base === "gem") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "push" && !isHelpOrVersion(rest)) return [{ action: "publish", detail }];
    return [];
  }
  if (base === "gh") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "release" && firstPositional(rest).value === "create" && !isHelpOrVersion(rest)) {
      return [{ action: "publish", detail }];
    }
    return [];
  }

  // Deploy
  if (base === "wrangler") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "dev" && !isHelpOrVersion(rest)) return [{ action: "start_process", detail }];
    if ((sub === "deploy" || sub === "publish") && !hasDryRun(rest) && !isHelpOrVersion(rest)) {
      return [{ action: "deploy", detail }];
    }
    if (sub === "pages" && firstPositional(rest).value === "deploy" && !isHelpOrVersion(rest)) {
      return [{ action: "deploy", detail }];
    }
    return [];
  }
  if (base === "vercel") {
    if (isHelpOrVersion(args)) return [];
    const { value: sub } = firstPositional(args);
    if (
      sub === "deploy" ||
      (!sub && args.includes("--prod")) ||
      (sub &&
        args.includes("--prod") &&
        !["ls", "list", "env", "pull", "logs", "inspect", "domains", "whoami"].includes(sub))
    ) {
      return [{ action: "deploy", detail }];
    }
    return [];
  }
  if (
    base === "netlify" ||
    base === "fly" ||
    base === "flyctl" ||
    base === "firebase" ||
    base === "serverless" ||
    base === "sls" ||
    base === "sst" ||
    base === "cdk" ||
    base === "kamal"
  ) {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "deploy" && !isHelpOrVersion(rest)) return [{ action: "deploy", detail }];
    return [];
  }
  if (base === "terraform") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "apply" && !isHelpOrVersion(rest)) return [{ action: "deploy", detail }];
    return [];
  }
  if (base === "kubectl") {
    const { value: sub, rest } = firstPositional(args, new Set(["-n", "--namespace", "--context", "--kubeconfig"]));
    // `rollout status` / `rollout history` only read state; `rollout restart|undo|...` change the cluster.
    if (sub === "rollout" && ["status", "history"].includes(firstPositional(rest).value ?? "")) return [];
    if ((sub === "apply" || sub === "rollout") && !hasDryRun(rest) && !isHelpOrVersion(rest)) {
      return [{ action: "deploy", detail }];
    }
    return [];
  }
  if (base === "helm") {
    const { value: sub, rest } = firstPositional(args, new Set(["-n", "--namespace", "--kube-context"]));
    if ((sub === "install" || sub === "upgrade") && !hasDryRun(rest) && !isHelpOrVersion(rest)) {
      return [{ action: "deploy", detail }];
    }
    return [];
  }
  if (base === "pulumi") {
    const { value: sub, rest } = firstPositional(args);
    if (sub === "up" && !isHelpOrVersion(rest)) return [{ action: "deploy", detail }];
    return [];
  }

  return [];
}

function classifyBashCommand(command: string, depth = 0): DetectedAction[] {
  const out: DetectedAction[] = [];
  const seen = new Set<string>();
  for (const seg of splitShellSegments(command)) {
    for (const hit of classifySegment(seg, depth)) {
      const key = `${hit.action}:${hit.detail}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(hit);
      }
    }
  }
  return out;
}

/**
 * Classifies a PreToolUse tool call into zero or more guarded Dispatch action classes.
 * Checks browser tools (including deferred `tool_call` invocations) and Bash commands.
 */
export function classifyToolAction(toolName: string, toolInput: Record<string, unknown> = {}): DetectedAction[] {
  if (!toolName) return [];

  if (isBrowserToolName(toolName)) {
    return [{ action: "browser_check", detail: toolName }];
  }

  // Deferred T3 Code tool calls: `mcp__t3-code__tool_call({ name: "preview_open", ... })`.
  if (toolName === "tool_call" || toolName.endsWith("__tool_call")) {
    const targetName = typeof toolInput.name === "string" ? toolInput.name : "";
    if (targetName && isBrowserToolName(targetName)) {
      return [{ action: "browser_check", detail: `${toolName}(${targetName})` }];
    }
    return [];
  }

  // Shell commands (Claude Code uses `Bash` with `tool_input.command`).
  if (toolName === "Bash" || toolName === "bash") {
    const cmd = typeof toolInput.command === "string" ? toolInput.command : "";
    return cmd ? classifyBashCommand(cmd) : [];
  }

  return [];
}

/** Match the full dev command and the project directory supplied by the hook host. */
export function isAllowedDevCommand(cwd: unknown, command: unknown, raw: string | undefined): boolean {
  if (!raw || typeof cwd !== "string" || !isAbsolute(cwd) || typeof command !== "string") return false;
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!Array.isArray(entries)) return false;
  // A newline separates shell commands, so only collapse horizontal whitespace.
  const normalize = (s: string) => s.replace(/[ \t]+/g, " ").trim();
  const normalized = normalize(command);
  return entries.some((entry) => {
    if (typeof entry?.cwd !== "string" || !isAbsolute(entry.cwd) || !Array.isArray(entry.commands)) return false;
    const subpath = relative(entry.cwd, cwd);
    if (isAbsolute(subpath) || subpath === ".." || subpath.startsWith(".." + sep)) return false;
    return entry.commands.some((cmd: unknown) => typeof cmd === "string" && normalize(cmd) === normalized);
  });
}

/**
 * Pure verification of a PreToolUse tool call against recent unfinished approved steps
 * from `dispatch.db`. Blocks unapproved side-effect actions within a step.
 */
export function evaluateActionGuard(
  toolName: string,
  toolInput: Record<string, unknown>,
  activeSteps: ActiveApprovedStepRow[],
  opts: { now?: Date; maxAgeMinutes?: number } = {},
): ActionGuardDecision {
  const detected = classifyToolAction(toolName, toolInput);
  // Push belongs to the current session and never needs a routed step.
  const guarded = detected.filter((d) => d.action !== "push");
  if (!guarded.length) {
    return { allowed: true, reason: "No guarded action detected.", detected };
  }

  // Hard hits block when not approved; soft (ambiguous) hits only warn.
  const requiredActions = [...new Set(guarded.filter((d) => !d.soft).map((d) => d.action))];
  const softActions = [...new Set(guarded.filter((d) => d.soft).map((d) => d.action))].filter(
    (a) => !requiredActions.includes(a),
  );
  const summary = guarded.map((d) => `${d.action} (${d.detail})`).join(", ");
  const now = opts.now ?? new Date();
  const maxAgeMs = (opts.maxAgeMinutes ?? 30) * 60_000;

  const warningFor = (actions: ActionClass[]): string | undefined => {
    if (!actions.length) return undefined;
    const softSummary = detected
      .filter((d) => d.soft && actions.includes(d.action))
      .map((d) => `${d.action} (${d.detail})`)
      .join(", ");
    return (
      `${toolName} may trigger ${softSummary}: the script name is ambiguous, so it was not blocked. ` +
      `If it really starts a server or long-running process, it needs an approved step with allow_actions: ${JSON.stringify(actions)}.`
    );
  };

  // The permission lives for maxAge since the step was last updated (approval or re-approval on escalation).
  const lastUpdate = (s: ActiveApprovedStepRow): number => {
    const times = [Date.parse(s.approved_at), Date.parse(s.created_at)].filter((t) => !Number.isNaN(t));
    return times.length ? Math.max(...times) : Number.NaN;
  };
  const fresh = activeSteps
    .filter((s) => {
      const t = lastUpdate(s);
      return !Number.isNaN(t) && now.getTime() - t <= maxAgeMs;
    })
    .sort((a, b) => lastUpdate(b) - lastUpdate(a) || Date.parse(b.created_at) - Date.parse(a.created_at));

  if (!fresh.length) {
    if (!requiredActions.length) {
      return {
        allowed: true,
        detected,
        reason: "Only ambiguous actions detected.",
        warning: warningFor(softActions),
      };
    }
    return {
      allowed: false,
      detected,
      missing_actions: requiredActions,
      reason:
        `Blocked by Dispatch action guard: ${toolName} triggers ${summary}, ` +
        "but no recent active approved step was found in dispatch.db. " +
        "Route this step via recommend_executor, show card_markdown, get user approval, " +
        `and call approve_executor with allow_actions: ${JSON.stringify(requiredActions)} first.`,
    };
  }

  // Use the latest active approved step so older unclosed steps cannot leak permissions into the current one.
  const current = fresh[0];
  const allowedSet = new Set(current.allowed_actions);
  const missing = requiredActions.filter((a) => !allowedSet.has(a));

  if (!missing.length) {
    const warning = warningFor(softActions.filter((a) => !allowedSet.has(a)));
    return {
      allowed: true,
      detected,
      matched_attempt_id: current.attempt_id,
      matched_decision_id: current.decision_id,
      reason: `Allowed by active approved step ${current.attempt_id} (allowed_actions: [${current.allowed_actions.join(", ")}]).`,
      ...(warning ? { warning } : {}),
    };
  }

  return {
    allowed: false,
    detected,
    missing_actions: missing,
    matched_attempt_id: current.attempt_id,
    matched_decision_id: current.decision_id,
    reason:
      `Blocked by Dispatch action guard: ${toolName} triggers ${summary}, ` +
      `which requires [${missing.join(", ")}] not covered by the current approved step ` +
      `(attempt ${current.attempt_id}, allowed_actions: [${current.allowed_actions.join(", ")}]). ` +
      "Starting a server/process, browser check, publish, or deploy is a separate step: " +
      `route it via recommend_executor, get user approval, and call approve_executor with allow_actions: ${JSON.stringify(requiredActions)}.`,
  };
}

function parseAllowedActions(raw: unknown): ActionClass[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is ActionClass => typeof x === "string" && VALID_ACTIONS.has(x));
  } catch {
    return [];
  }
}

/**
 * Reads recent unfinished executor attempts joined with their approvals from `dispatch.db` (read-only).
 * Handles older v1-v4 databases lacking `approvals.allowed_actions` gracefully by treating them as `[]`.
 */
export async function readActiveApprovedActions(stateDir: string): Promise<ActiveApprovedStepRow[]> {
  const dbPath = join(stateDir, "dispatch.db");
  if (!existsSync(dbPath)) return [];

  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const msg = typeof warning === "string" ? warning : warning?.message;
    if (typeof msg === "string" && msg.includes("SQLite")) return;
    return (emitWarning as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  const { DatabaseSync } = await import("node:sqlite");
  process.emitWarning = emitWarning;

  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
  try {
    const cols = db.prepare("PRAGMA table_info(approvals)").all() as Array<{ name?: string }>;
    const hasAllowedCol = cols.some((c) => c.name === "allowed_actions");
    const allowedExpr = hasAllowedCol ? "ap.allowed_actions" : "'[]' AS allowed_actions";
    const rows = db
      .prepare(
        `SELECT a.attempt_id, a.decision_id, a.created_at, ap.approved_at,
                a.providerInstanceId, a.model, a.effort, ${allowedExpr}
         FROM attempts a
         JOIN approvals ap ON ap.decision_id = a.decision_id
         WHERE a.role = 'executor' AND a.outcome IS NULL AND ap.choice != 'declined'
         ORDER BY a.created_at DESC
         LIMIT 20`,
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      attempt_id: String(r.attempt_id),
      decision_id: String(r.decision_id),
      created_at: String(r.created_at),
      approved_at: String(r.approved_at),
      providerInstanceId: String(r.providerInstanceId),
      model: String(r.model),
      effort: String(r.effort),
      allowed_actions: parseAllowedActions(r.allowed_actions),
    }));
  } finally {
    db.close();
  }
}
