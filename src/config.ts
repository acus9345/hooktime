import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface HookHandler {
  type: "command" | "http" | "mcp_tool" | "prompt" | "agent" | string;
  command?: string;
  args?: string[];
  if?: string;
  timeout?: number;
  async?: boolean;
  asyncRewake?: boolean;
  shell?: string;
  onFailure?: "continue" | "block";
  [key: string]: unknown;
}

export interface MatcherGroup {
  matcher?: string;
  hooks: HookHandler[];
}

export type HooksConfig = Record<string, MatcherGroup[]>;

export interface HookSource {
  /** File the hooks came from (or "inline"). */
  file: string;
  /** user | project | local | plugin | file | inline */
  scope: string;
  /** Plugin root when the file is a plugin's hooks/hooks.json. */
  pluginRoot?: string;
  hooks: HooksConfig;
}

export interface LoadOptions {
  /** Project root (CLAUDE_PROJECT_DIR). Default: process.cwd(). */
  projectDir?: string;
  /** Explicit settings / hooks.json files. When given, discovery is skipped. */
  files?: string[];
  /** Also include ~/.claude/settings.json (or the one in $CLAUDE_CONFIG_DIR). Default false (tests should be hermetic). */
  includeUser?: boolean;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

function readJson(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new ConfigError(`cannot read ${file}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new ConfigError(`${file} is not valid JSON: ${(e as Error).message}`);
  }
}

/** Validate and normalize a `hooks` object. Throws ConfigError on structural problems. */
export function normalizeHooks(raw: unknown, where: string): HooksConfig {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(`${where}: "hooks" must be an object keyed by event name`);
  const out: HooksConfig = {};
  for (const [event, groups] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(groups)) throw new ConfigError(`${where}: hooks.${event} must be an array of matcher groups`);
    out[event] = groups.map((g, i) => {
      if (!g || typeof g !== "object") throw new ConfigError(`${where}: hooks.${event}[${i}] must be an object`);
      const grp = g as { matcher?: unknown; hooks?: unknown };
      if (grp.matcher !== undefined && typeof grp.matcher !== "string") throw new ConfigError(`${where}: hooks.${event}[${i}].matcher must be a string`);
      if (!Array.isArray(grp.hooks)) throw new ConfigError(`${where}: hooks.${event}[${i}].hooks must be an array`);
      const hooks = grp.hooks.map((h, j) => {
        if (!h || typeof h !== "object" || typeof (h as HookHandler).type !== "string") {
          throw new ConfigError(`${where}: hooks.${event}[${i}].hooks[${j}] needs a "type"`);
        }
        return h as HookHandler;
      });
      return grp.matcher === undefined ? { hooks } : { matcher: grp.matcher, hooks };
    });
  }
  return out;
}

export function loadFile(file: string, scope = "file"): HookSource {
  const abs = resolve(file);
  const json = readJson(abs) as { hooks?: unknown } | null;
  if (!json || typeof json !== "object") throw new ConfigError(`${abs}: expected a JSON object`);
  const hooks = normalizeHooks(json.hooks, abs);
  // plugin layout: <root>/hooks/hooks.json
  const isPlugin = abs.endsWith(join("hooks", "hooks.json"));
  const src: HookSource = { file: abs, scope: isPlugin ? "plugin" : scope, hooks };
  if (isPlugin) src.pluginRoot = dirname(dirname(abs));
  return src;
}

/** Discover hook sources the way Claude Code layers them (user → project → local). */
export function loadHooks(opts: LoadOptions = {}): HookSource[] {
  const projectDir = resolve(opts.projectDir ?? process.cwd());
  if (opts.files && opts.files.length > 0) return opts.files.map((f) => loadFile(resolve(projectDir, f)));
  const candidates: [string, string][] = [];
  if (opts.includeUser) candidates.push([join(process.env.CLAUDE_CONFIG_DIR ? resolve(process.env.CLAUDE_CONFIG_DIR) : join(homedir(), ".claude"), "settings.json"), "user"]);
  candidates.push([join(projectDir, ".claude", "settings.json"), "project"]);
  candidates.push([join(projectDir, ".claude", "settings.local.json"), "local"]);
  const plugin = join(projectDir, "hooks", "hooks.json");
  if (existsSync(join(projectDir, ".claude-plugin"))) candidates.push([plugin, "plugin"]);
  return candidates.filter(([f]) => existsSync(f)).map(([f, scope]) => loadFile(f, scope));
}
