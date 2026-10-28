import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { splitBash } from "./shell.js";

/** Parsed permission rule such as `Bash(git *)`, `Edit(src/**)` or `mcp__github__create_issue`. */
export interface PermissionRule {
  tool: string;
  content?: string;
}

export function parseRule(rule: string): PermissionRule | undefined {
  const m = /^\s*([A-Za-z0-9_\-.*]+)\s*(?:\((.*)\))?\s*$/s.exec(rule);
  if (!m) return undefined;
  return m[2] === undefined ? { tool: m[1]! } : { tool: m[1]!, content: m[2] };
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** `*` wildcard match over a whole command string. `git *` also matches bare `git`. */
export function bashPatternMatches(pattern: string, command: string): boolean {
  const p = pattern.trim();
  if (p === "*" || p === "") return true;
  if (p.endsWith(":*")) {
    // legacy prefix syntax: `npm run test:*`
    const prefix = p.slice(0, -2).trim();
    return command === prefix || command.startsWith(prefix + " ");
  }
  let src = escapeRe(p).replace(/\*/g, ".*");
  // `cmd *` should match `cmd` with no arguments too
  if (src.endsWith(" .*")) src = src.slice(0, -3) + "(?: .*)?";
  return new RegExp(`^${src}$`, "s").test(command);
}

const FILE_TOOLS: Record<string, readonly string[]> = {
  Read: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  Write: ["file_path"],
  NotebookEdit: ["notebook_path", "file_path"],
  NotebookRead: ["notebook_path"],
  Glob: ["path", "pattern"],
  Grep: ["path"],
  LS: ["path"],
};

/** Convert a gitignore-style glob into a RegExp over a POSIX relative path. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const atSegStart = i === 0 || glob[i - 1] === "/";
        const atSegEnd = glob[i + 2] === "/" || i + 2 === glob.length;
        if (atSegStart && atSegEnd) {
          if (glob[i + 2] === "/") {
            re += "(?:.*/)?";
            i += 2;
          } else {
            re += ".*";
            i += 1;
          }
          continue;
        }
        re += "[^/]*";
        i += 1;
        continue;
      }
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "{") {
      const close = glob.indexOf("}", i);
      if (close > i) {
        re += "(?:" + glob.slice(i + 1, close).split(",").map(escapeRe).join("|") + ")";
        i = close;
      } else re += "\\{";
    } else {
      re += escapeRe(c);
    }
  }
  return new RegExp(`^${re}$`);
}

const toPosix = (p: string) => p.replace(/\\/g, "/");

export interface RuleContext {
  cwd: string;
  projectDir: string;
}

/** Does a file path satisfy a Read/Edit-style rule pattern? */
export function filePatternMatches(pattern: string, filePath: string, ctx: RuleContext): boolean {
  let base: string;
  let pat = pattern;
  if (pat.startsWith("//")) {
    base = "/";
    pat = pat.slice(2);
  } else if (pat.startsWith("~/")) {
    base = homedir();
    pat = pat.slice(2);
  } else if (pat.startsWith("/")) {
    base = ctx.projectDir;
    pat = pat.slice(1);
  } else {
    base = ctx.cwd;
    if (pat.startsWith("./")) pat = pat.slice(2);
  }
  const abs = isAbsolute(filePath) ? filePath : resolve(ctx.cwd, filePath);
  const rel = toPosix(relative(base, abs));
  if (rel.startsWith("../") || rel === "..") return false;
  // gitignore semantics: a pattern without a slash matches the basename at any depth
  if (!pat.includes("/")) return globToRegExp(pat).test(rel.split("/").pop() ?? rel) || globToRegExp(pat).test(rel);
  return globToRegExp(pat).test(rel);
}

export interface IfResult {
  /** Whether the hook handler would spawn. */
  run: boolean;
  /** Human-readable explanation. */
  why: string;
}

/**
 * Evaluate a hook handler's `if` field (one permission rule) against a tool call.
 * Best effort, like Claude Code itself: when the command can't be analyzed, the hook runs.
 */
export function evaluateIf(rule: string, toolName: string, toolInput: Record<string, unknown>, ctx: RuleContext): IfResult {
  const parsed = parseRule(rule);
  if (!parsed) return { run: true, why: `unparseable if rule ${JSON.stringify(rule)}; Claude Code runs the hook` };
  if (parsed.tool !== toolName) {
    const nameRe = parsed.tool.includes("*") ? new RegExp(`^${escapeRe(parsed.tool).replace(/\*/g, ".*")}$`) : null;
    if (!nameRe || !nameRe.test(toolName)) return { run: false, why: `if ${rule}: tool is ${toolName}` };
  }
  const content = parsed.content;
  if (content === undefined || content === "" || content === "*") return { run: true, why: `if ${rule}: tool matches` };

  if (toolName === "Bash" || toolName === "PowerShell") {
    const command = typeof toolInput.command === "string" ? toolInput.command : "";
    const split = splitBash(command);
    if (!split) return { run: true, why: `if ${rule}: command could not be parsed; Claude Code runs the hook` };
    const hit = split.commands.find((c) => bashPatternMatches(content, c));
    if (hit !== undefined) return { run: true, why: `if ${rule}: subcommand ${JSON.stringify(hit)} matches` };
    if (split.dynamic && /\s/.test(content.trim())) {
      return { run: true, why: `if ${rule}: command has $()/backticks/$VAR and the pattern names more than the command, so Claude Code runs the hook` };
    }
    return { run: false, why: `if ${rule}: no subcommand matches` };
  }

  const fields = FILE_TOOLS[toolName];
  if (fields) {
    const value = fields.map((f) => toolInput[f]).find((v): v is string => typeof v === "string");
    if (value === undefined) return { run: true, why: `if ${rule}: no path in input; running` };
    const ok = filePatternMatches(content, value, ctx);
    return { run: ok, why: `if ${rule}: ${value} ${ok ? "matches" : "does not match"}` };
  }

  if (toolName === "WebFetch" && content.startsWith("domain:")) {
    const domain = content.slice(7).trim();
    try {
      const host = new URL(String(toolInput.url)).hostname;
      const ok = host === domain || host.endsWith("." + domain);
      return { run: ok, why: `if ${rule}: host ${host} ${ok ? "matches" : "does not match"}` };
    } catch {
      return { run: true, why: `if ${rule}: url not parseable; running` };
    }
  }

  // Unknown specifier semantics: be conservative like Claude Code and run.
  return { run: true, why: `if ${rule}: specifier not evaluated for ${toolName}; running` };
}
