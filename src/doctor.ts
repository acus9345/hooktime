import { accessSync, constants, existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { HookHandler, HookSource } from "./config.js";
import { KNOWN_EVENTS, NO_MATCHER_EVENTS, TOOL_EVENTS, classifyMatcher, matcherMatches } from "./events.js";
import { parseRule } from "./rules.js";

export type Severity = "error" | "warning" | "info";

export interface Finding {
  severity: Severity;
  code: string;
  message: string;
  file: string;
  /** JSON-ish location, e.g. hooks.PreToolUse[0].hooks[1] */
  at: string;
}

export const BUILTIN_TOOLS = [
  "Bash", "PowerShell", "Edit", "MultiEdit", "Write", "Read", "NotebookEdit", "Glob", "Grep", "LS", "Agent", "Task",
  "Workflow", "WebFetch", "WebSearch", "AskUserQuestion", "ExitPlanMode", "TodoWrite", "Skill", "BashOutput", "KillShell",
];

const HANDLER_TYPES = new Set(["command", "http", "mcp_tool", "prompt", "agent"]);

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

export function suggest(word: string, options: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestD = Infinity;
  for (const o of options) {
    const d = o.toLowerCase() === word.toLowerCase() ? 0 : levenshtein(word.toLowerCase(), o.toLowerCase());
    if (d < bestD) {
      bestD = d;
      best = o;
    }
  }
  return bestD <= Math.max(2, Math.floor(word.length / 4)) ? best : undefined;
}

const INTERPRETERS = /^(bash|sh|zsh|node|python3?|bun|deno|pwsh|ruby|perl)$/;

/** The script a command hook runs, if we can tell statically. `viaInterpreter` = no exec bit needed. */
export function scriptPath(h: HookHandler, vars: Record<string, string>): { path: string; viaInterpreter: boolean } | undefined {
  let words: string[];
  if (Array.isArray(h.args)) words = [h.command ?? "", ...h.args.map(String)];
  else {
    words = [];
    // One word may join quoted and plain parts: "$CLAUDE_PROJECT_DIR"/.claude/hooks/x.sh
    const re = /\s*((?:"[^"]*"|'[^']*'|[^\s"';|&<>()])+)/y;
    const cmd = h.command ?? "";
    let m: RegExpExecArray | null;
    while (words.length < 2 && (m = re.exec(cmd))) words.push(m[1]!.replace(/"([^"]*)"|'([^']*)'/g, (_, d?: string, s?: string) => d ?? s ?? ""));
  }
  let first = words[0];
  let viaInterpreter = false;
  if (first && INTERPRETERS.test(first)) {
    first = words[1];
    viaInterpreter = true;
    if (!first || first.startsWith("-")) return undefined;
  }
  if (!first) return undefined;
  const sub = first.replace(/\$\{?(CLAUDE_PROJECT_DIR|CLAUDE_PLUGIN_ROOT)\}?/g, (m0, k: string) => vars[k] ?? m0);
  if (sub.includes("$") || sub.includes("~")) return undefined;
  if (!sub.includes("/") && !viaInterpreter) return undefined; // bare command on PATH
  return { path: sub, viaInterpreter };
}

const hasUnquotedClaudeVar = (cmd: string): boolean => {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (ch === "\\" && !inSingle) { i++; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (ch === "$" && !inDouble && /^\$\{?CLAUDE_(?:PLUGIN_ROOT|PROJECT_DIR)\}?(?![A-Za-z0-9_])/.test(cmd.slice(i))) {
      return true;
    }
  }
  return false;
};

export function doctor(sources: HookSource[], projectDir = process.cwd()): Finding[] {
  const out: Finding[] = [];
  const seen = new Map<string, string>();
  for (const src of sources) {
    const vars: Record<string, string> = { CLAUDE_PROJECT_DIR: resolve(projectDir) };
    if (src.pluginRoot) vars.CLAUDE_PLUGIN_ROOT = src.pluginRoot;
    const add = (severity: Severity, code: string, at: string, message: string) => out.push({ severity, code, message, file: src.file, at });
    for (const [event, groups] of Object.entries(src.hooks)) {
      if (!KNOWN_EVENTS.has(event)) {
        const s = suggest(event, KNOWN_EVENTS);
        add("error", "unknown-event", `hooks.${event}`, `unknown event "${event}"; these hooks never run${s ? ` (did you mean "${s}"?)` : ""}`);
        continue;
      }
      groups.forEach((g, gi) => {
        const at = `hooks.${event}[${gi}]`;
        const m = g.matcher;
        if (m !== undefined && m !== "" && m !== "*" && NO_MATCHER_EVENTS.has(event)) {
          add("warning", "matcher-ignored", at, `${event} does not support matchers; "${m}" is silently ignored and the hooks run on every ${event}`);
        } else if (m !== undefined) {
          const kind = classifyMatcher(event, m);
          if (kind === "invalid") add("error", "invalid-regex", at, `matcher "${m}" is not a valid regular expression (hooktime treats it as matching nothing)`);
          if (TOOL_EVENTS.has(event) || event === "PermissionRequest" || event === "PermissionDenied") {
            if (kind === "exact") {
              for (const name of m.split(/[|,]/).map((s) => s.trim()).filter(Boolean)) {
                if (/^mcp__[^_].*[^_]$/.test(name) && !name.slice(5).includes("__")) {
                  add("error", "mcp-server-exact", at, `"${name}" is an exact matcher and matches no tool; use "${name}__.*" to match every tool of that server`);
                } else if (!name.startsWith("mcp__") && !BUILTIN_TOOLS.includes(name)) {
                  const s = suggest(name, BUILTIN_TOOLS);
                  if (s) add("warning", "unknown-tool", at, `matcher "${name}" is not a built-in tool name (matching is case-sensitive)${s !== name ? `; did you mean "${s}"?` : ""}`);
                }
              }
            } else if (kind === "regex") {
              const hits = BUILTIN_TOOLS.filter((t) => matcherMatches(event, m, t));
              const unanchored = !m.startsWith("^") || !m.endsWith("$");
              if (hits.length === 0 && !/mcp__/.test(m)) add("warning", "matches-nothing", at, `regex matcher "${m}" matches no built-in tool`);
              else if (unanchored && hits.length > 1) add("info", "regex-reach", at, `regex matcher "${m}" is unanchored and matches: ${hits.join(", ")}`);
            }
          }
        }
        g.hooks.forEach((h, hi) => {
          const hat = `${at}.hooks[${hi}]`;
          const label = h.command ?? h.type;
          const key = JSON.stringify([event, m ?? "", h.type, h.command, h.url, h.args, h.if, src.scope === "plugin" ? src.file : ""]);
          const prev = seen.get(key);
          if (prev) add("info", "duplicate", hat, `same handler as ${prev}; Claude Code runs it once`);
          else seen.set(key, `${src.file} ${hat}`);
          if (!HANDLER_TYPES.has(h.type)) add("error", "unknown-type", hat, `unknown hook type "${h.type}"`);
          if (h.type === "command") {
            if (typeof h.command !== "string" || !h.command.trim()) add("error", "missing-command", hat, `command hook without a "command"`);
            if (Array.isArray(h.args) && typeof h.command === "string" && /\s/.test(h.command.trim())) {
              add("error", "exec-form-spaces", hat, `"args" is set so "command" is run as an executable path with no shell, but it contains spaces: "${h.command}"`);
            }
            if (!Array.isArray(h.args) && typeof h.command === "string" && hasUnquotedClaudeVar(h.command)) {
              add("warning", "unquoted-path", hat, `unquoted path variable in shell-form command; paths with spaces will break — quote it or use "args"`);
            }
            if (typeof h.command === "string" && /(^|[\s;&|(])(npx|pnpm dlx|bunx|yarn dlx)\s/.test(h.command)) {
              add("warning", "npx-per-call", hat, `"${h.command.trim().split(/\s+/).slice(0, 3).join(" ")}" resolves a package on every call (often 200ms-1s); install it and call the binary directly`);
            }
            if ((event === "PreToolUse" || event === "PostToolUse") && classifyMatcher(event, m) === "all" && h.if === undefined && !h.async) {
              add("info", "catch-all", hat, `runs synchronously on every tool call (no matcher, no "if"); narrow it, or set "async": true if it only logs`);
            }
            const sp = scriptPath(h, vars);
            if (sp) {
              const abs = isAbsolute(sp.path) ? sp.path : resolve(projectDir, sp.path);
              if (!existsSync(abs)) add("error", "missing-script", hat, `script not found: ${abs}`);
              else if (!sp.viaInterpreter && statSync(abs).isFile() && process.platform !== "win32") {
                try {
                  accessSync(abs, constants.X_OK);
                } catch {
                  add("error", "not-executable", hat, `script is not executable (chmod +x ${sp.path})`);
                }
              }
            }
          }
          if (h.if !== undefined) {
            if (!TOOL_EVENTS.has(event)) add("error", "if-non-tool", hat, `"if" is only evaluated on tool events; on ${event} this handler never runs`);
            else if (typeof h.if !== "string" || !parseRule(h.if)) add("error", "bad-if", hat, `"if" must be a permission rule like "Bash(git *)"`);
          }
          if (h.timeout !== undefined && (typeof h.timeout !== "number" || !Number.isFinite(h.timeout) || h.timeout <= 0)) add("error", "bad-timeout", hat, `timeout must be a positive number of seconds`);
          if (typeof h.timeout === "number" && h.timeout > 1000) add("info", "timeout-ms", hat, `timeout is in seconds; ${h.timeout}s is over 16 minutes (did you mean ms?)`);
          if (h.onFailure !== undefined && h.onFailure !== "block" && h.onFailure !== "continue") add("error", "bad-onfailure", hat, `onFailure must be "block" or "continue"`);
          if (h.once !== undefined && src.scope !== "inline") add("warning", "once-ignored", hat, `"once" is only honored in skill frontmatter; ignored in settings files`);
          if (h.async && (event === "PreToolUse" || event === "PermissionRequest")) add("warning", "async-decision", hat, `async hooks cannot return decisions; ${label} will never block`);
          if (event === "PermissionRequest" && h.type === "agent") add("warning", "agent-permission", hat, `agent hooks are skipped on PermissionRequest`);
        });
      });
    }
  }
  return out;
}
