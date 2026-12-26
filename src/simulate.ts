import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HookHandler, HookSource } from "./config.js";
import {
  BLOCKING_EVENTS, FEEDBACK_EVENTS, KNOWN_EVENTS, STDOUT_CONTEXT_EVENTS, TOOL_EVENTS, matchValueFor, matcherMatches,
} from "./events.js";
import { evaluateIf } from "./rules.js";

export type Decision = "allow" | "deny" | "ask" | "defer" | "block";
export type Outcome = "success" | "blocking" | "error" | "timeout" | "skipped";

export interface HandlerRun {
  /** Short label, e.g. the command line. */
  label: string;
  source: string;
  scope: string;
  matcher: string | undefined;
  handler: HookHandler;
  outcome: Outcome;
  /** Why the handler was skipped (matcher/if/type), when outcome is "skipped". */
  skipped?: string;
  ifWhy?: string;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  durationMs?: number;
  json?: Record<string, unknown>;
  jsonError?: string;
  decision?: Decision;
  reason?: string;
  context?: string;
  systemMessage?: string;
  continue?: boolean;
  stopReason?: string;
  updatedInput?: Record<string, unknown>;
  updatedToolOutput?: unknown;
  notes: string[];
}

export interface SimulationResult {
  event: string;
  input: Record<string, unknown>;
  runs: HandlerRun[];
  /** Handlers that actually executed. */
  executed: HandlerRun[];
  /** Final decision after precedence (deny > defer > ask > allow; block for other events). */
  decision: Decision | undefined;
  /** True when the action would be prevented (tool call denied, prompt rejected, Claude kept working…). */
  blocked: boolean;
  reason: string | undefined;
  context: string[];
  systemMessages: string[];
  /** `continue: false` from any hook. */
  stop: boolean;
  stopReason: string | undefined;
  updatedInput: Record<string, unknown> | undefined;
  /** Non-blocking errors: crashes, bad JSON, timeouts, failed spawns. */
  errors: HandlerRun[];
  durationMs: number;
}

export interface SimulateOptions {
  event: string;
  /** Event-specific input (merged over the common fields). For tool events include tool_name/tool_input. */
  input?: Record<string, unknown>;
  sources: HookSource[];
  projectDir?: string;
  cwd?: string;
  env?: Record<string, string>;
  /** Upper bound for any single handler, in ms (default 60000). Handler `timeout` still applies if lower. */
  maxTimeoutMs?: number;
}

const PRECEDENCE: Decision[] = ["deny", "block", "defer", "ask", "allow"];

/**
 * Git Bash, which Claude Code runs hooks with on Windows. Git for Windows doesn't add it to PATH,
 * and a `bash` that is on PATH is usually the WSL launcher.
 */
function gitBash(): string | undefined {
  const execPath = spawnSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).stdout?.trim();
  return [
    process.env.CLAUDE_CODE_GIT_BASH_PATH,
    execPath && resolve(execPath, "../../../bin/bash.exe"), // <git>/mingw64/libexec/git-core
    process.env.ProgramFiles && join(process.env.ProgramFiles, "Git", "bin", "bash.exe"),
  ].find((p) => p && existsSync(p)) || undefined;
}

let bashPath: string | null | undefined;
function defaultShell(): string {
  if (bashPath === undefined && process.platform === "win32") bashPath = gitBash();
  if (bashPath === undefined) {
    const r = spawnSync("bash", ["-c", "true"], { stdio: "ignore" });
    bashPath = r.status === 0 ? "bash" : null;
  }
  return bashPath ?? "sh";
}

function defaultTimeoutSec(event: string, type: string): number {
  if (type === "prompt") return 30;
  if (type === "agent") return 60;
  if (event === "UserPromptSubmit" || event === "PreModelSwitch" || event === "PostModelSwitch") return 30;
  if (event === "MessageDisplay") return 10;
  if (event === "SessionEnd") return 1.5;
  return 600;
}

export function handlerLabel(h: HookHandler): string {
  if (h.type === "command") return [h.command ?? "", ...(h.args ?? [])].join(" ").trim();
  if (h.type === "http") return `http ${String(h.url ?? "")}`;
  if (h.type === "mcp_tool") return `mcp_tool ${String(h.server ?? "")}/${String(h.tool ?? "")}`;
  return `${h.type} hook`;
}

/** Build the stdin payload Claude Code would send. */
export function buildPayload(event: string, input: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const base: Record<string, unknown> = {
    session_id: "hooktime-session",
    transcript_path: join(tmpdir(), "hooktime-transcript.jsonl"),
    cwd,
    permission_mode: "default",
    hook_event_name: event,
  };
  if (TOOL_EVENTS.has(event)) {
    base.tool_name = "Bash";
    base.tool_input = {};
    base.tool_use_id = "toolu_hooktime_01";
    if (event === "PostToolUse") base.tool_response = {};
    if (event === "PostToolUseFailure") base.error = "simulated failure";
  }
  if (event === "UserPromptSubmit") base.prompt = "";
  if (event === "Stop" || event === "SubagentStop") base.stop_hook_active = false;
  if (event === "SessionStart") base.source = "startup";
  if (event === "SessionEnd") base.reason = "other";
  if (event === "PreCompact" || event === "PostCompact") base.trigger = "manual";
  return { ...base, ...input, hook_event_name: event };
}

function substitute(s: string, vars: Record<string, string>): string {
  return s.replace(/\$\{(CLAUDE_PROJECT_DIR|CLAUDE_PLUGIN_ROOT|CLAUDE_PLUGIN_DATA)\}/g, (m, k: string) => vars[k] ?? m);
}

interface Exec {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
  durationMs: number;
}

function execute(h: HookHandler, stdin: string, cwd: string, env: Record<string, string>, timeoutMs: number): Promise<Exec> {
  const started = Date.now();
  return new Promise((done) => {
    const vars = env;
    let file: string;
    let argv: string[];
    if (Array.isArray(h.args)) {
      file = substitute(h.command ?? "", vars);
      argv = h.args.map((a) => substitute(String(a), vars));
    } else if (h.shell === "powershell") {
      file = process.platform === "win32" ? "powershell.exe" : "pwsh";
      argv = ["-NoProfile", "-Command", h.command ?? ""];
    } else {
      file = defaultShell();
      argv = ["-c", h.command ?? ""];
    }
    const child = spawn(file, argv, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (r: Omit<Exec, "durationMs">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ ...r, durationMs: Date.now() - started });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        // Windows has no process groups: killing bash alone leaves its children holding the pipes open
        else if (child.pid !== undefined) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      // if a grandchild escaped the kill and still holds stdout, report the timeout anyway
      setTimeout(() => finish({ exitCode: null, stdout, stderr, timedOut: true }), 1000).unref();
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => finish({ exitCode: null, stdout, stderr, timedOut: false, spawnError: e.message }));
    child.on("close", (code) => finish({ exitCode: code, stdout, stderr, timedOut }));
    child.stdin.on("error", () => undefined); // hook may exit without reading stdin
    child.stdin.end(stdin);
  });
}

const PERMISSION_DECISIONS = new Set(["allow", "deny", "ask", "defer"]);

/** Parse stdout the way Claude Code does: one JSON object with only whitespace around it. */
export function parseHookStdout(stdout: string): { json?: Record<string, unknown>; error?: string } {
  const t = stdout.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return {};
  try {
    const v = JSON.parse(t) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return { json: v as Record<string, unknown> };
    return {};
  } catch (e) {
    // several JSON lines → plain text unless one of them sets fields
    const lines = t.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length > 1 && lines.every((l) => { try { JSON.parse(l); return true; } catch { return false; } })) return {};
    return { error: `stdout is not valid JSON: ${(e as Error).message}` };
  }
}

/** Light schema validation of hook JSON output for an event. */
export function validateOutput(event: string, json: Record<string, unknown>): string | undefined {
  const hso = json.hookSpecificOutput;
  if (hso !== undefined) {
    if (!hso || typeof hso !== "object" || Array.isArray(hso)) return "hookSpecificOutput must be an object";
    const name = (hso as Record<string, unknown>).hookEventName;
    if (name !== event) return `hookSpecificOutput.hookEventName must be "${event}" (got ${JSON.stringify(name)})`;
    const pd = (hso as Record<string, unknown>).permissionDecision;
    if (pd !== undefined && !(typeof pd === "string" && PERMISSION_DECISIONS.has(pd))) return `invalid permissionDecision ${JSON.stringify(pd)}`;
  }
  const d = json.decision;
  if (d !== undefined && d !== "block" && !(event === "PreToolUse" && d === "approve")) return `invalid top-level decision ${JSON.stringify(d)} (only "block")`;
  if (json.continue !== undefined && typeof json.continue !== "boolean") return "continue must be a boolean";
  return undefined;
}

function applyJson(event: string, json: Record<string, unknown>, run: HandlerRun): void {
  if (json.continue === false) {
    run.continue = false;
    if (typeof json.stopReason === "string") run.stopReason = json.stopReason;
  }
  if (typeof json.systemMessage === "string") run.systemMessage = json.systemMessage;
  const hso = (json.hookSpecificOutput ?? {}) as Record<string, unknown>;
  if (typeof hso.additionalContext === "string") run.context = hso.additionalContext;

  if (event === "PreToolUse" || event === "PreModelSwitch") {
    if (typeof hso.permissionDecision === "string") {
      run.decision = hso.permissionDecision as Decision;
      if (typeof hso.permissionDecisionReason === "string") run.reason = hso.permissionDecisionReason;
    } else if (json.decision === "approve" || json.decision === "block") {
      // legacy PreToolUse output
      run.decision = json.decision === "approve" ? "allow" : "deny";
      if (typeof json.reason === "string") run.reason = json.reason;
      run.notes.push('legacy top-level "decision" on PreToolUse; prefer hookSpecificOutput.permissionDecision');
    }
    if (hso.updatedInput && typeof hso.updatedInput === "object") run.updatedInput = hso.updatedInput as Record<string, unknown>;
    if (event === "PreModelSwitch" && json.decision === "block") run.decision = "deny";
    return;
  }
  if (event === "PermissionRequest") {
    const d = hso.decision as Record<string, unknown> | undefined;
    if (d && (d.behavior === "allow" || d.behavior === "deny")) {
      run.decision = d.behavior;
      if (typeof d.message === "string") run.reason = d.message;
      if (d.updatedInput && typeof d.updatedInput === "object") run.updatedInput = d.updatedInput as Record<string, unknown>;
    }
    return;
  }
  if (json.decision === "block") {
    run.decision = "block";
    if (typeof json.reason === "string") run.reason = json.reason;
  }
  if (event === "PostToolUse" && hso.updatedToolOutput !== undefined) run.updatedToolOutput = hso.updatedToolOutput;
}

function interpret(event: string, h: HookHandler, ex: Exec, run: HandlerRun): void {
  run.exitCode = ex.exitCode;
  run.stdout = ex.stdout;
  run.stderr = ex.stderr;
  run.durationMs = ex.durationMs;
  const blockOnFailure = h.onFailure === "block" && !h.async && !h.asyncRewake &&
    !["Stop", "SubagentStop", "TaskCompleted", "TeammateIdle"].includes(event);
  const failure = (outcome: Outcome, why: string) => {
    run.notes.push(why);
    if (blockOnFailure) {
      run.outcome = "blocking";
      run.decision = event === "PreToolUse" || event === "PermissionRequest" ? "deny" : "block";
      run.reason = `${why}; blocking because onFailure is "block"`;
    } else run.outcome = outcome;
  };

  if (ex.spawnError) return failure("error", `failed to start: ${ex.spawnError}`);
  if (ex.timedOut) return failure("timeout", `timed out after ${ex.durationMs}ms`);
  if (ex.exitCode === 127 || ex.exitCode === 126) {
    return failure("error", `command not found or not executable (exit ${ex.exitCode}): ${ex.stderr.trim().split("\n")[0] ?? ""}`);
  }

  const parsed = parseHookStdout(ex.stdout);
  if (parsed.json) {
    const invalid = validateOutput(event, parsed.json);
    if (invalid) parsed.error = invalid;
    else run.json = parsed.json;
  }
  if (parsed.error) run.jsonError = parsed.error;

  if (ex.exitCode === 2) {
    if (run.json) applyJson(event, run.json, run);
    if (BLOCKING_EVENTS.has(event)) {
      run.outcome = "blocking";
      const jsonReason = run.decision === "deny" || run.decision === "block" ? run.reason : undefined;
      run.decision = event === "PreToolUse" || event === "PreModelSwitch" ? "deny" : "block";
      run.reason = jsonReason ?? ex.stderr.trim();
      return;
    }
    if (FEEDBACK_EVENTS.has(event)) {
      run.outcome = "success";
      run.decision = "block";
      run.reason = ex.stderr.trim();
      run.notes.push("exit 2 after the tool ran: stderr is shown to Claude as feedback");
      return;
    }
    run.outcome = "success";
    run.notes.push(event === "PermissionRequest" ? "exit 2 is not honored on PermissionRequest; deny via hookSpecificOutput.decision" : `exit 2 cannot block ${event}`);
    return;
  }

  if (run.jsonError) return failure("error", run.jsonError);
  if (run.json) {
    if (ex.exitCode !== 0) {
      if (blockOnFailure) return failure("error", `exit ${ex.exitCode}`);
      run.notes.push(`exit ${ex.exitCode} ignored because stdout is valid JSON`);
    }
    run.outcome = "success";
    applyJson(event, run.json, run);
    return;
  }
  if (ex.exitCode !== 0) {
    return failure("error", `non-blocking status code ${ex.exitCode}: ${ex.stderr.trim().split("\n")[0] ?? ""}`);
  }
  run.outcome = "success";
  if (STDOUT_CONTEXT_EVENTS.has(event) && ex.stdout.trim()) run.context = ex.stdout.trim();
}

/** Fire one simulated event at the configured hooks and report what Claude Code would do. */
export async function simulate(opts: SimulateOptions): Promise<SimulationResult> {
  const started = Date.now();
  const event = opts.event;
  if (!KNOWN_EVENTS.has(event)) throw new Error(`unknown hook event "${event}"`);
  const projectDir = resolve(opts.projectDir ?? process.cwd());
  const cwd = resolve(projectDir, opts.cwd ?? ".");
  const input = buildPayload(event, opts.input ?? {}, cwd);
  const value = matchValueFor(event, input);
  const maxTimeoutMs = opts.maxTimeoutMs ?? 60_000;
  const stdin = JSON.stringify(input);
  const runs: HandlerRun[] = [];
  const pending: Promise<void>[] = [];
  const seen = new Set<string>();
  let pluginData: string | undefined;

  for (const src of opts.sources) {
    for (const group of src.hooks[event] ?? []) {
      const matched = matcherMatches(event, group.matcher, value);
      for (const h of group.hooks) {
        const run: HandlerRun = {
          label: handlerLabel(h), source: src.file, scope: src.scope, matcher: group.matcher, handler: h, outcome: "skipped", notes: [],
        };
        runs.push(run);
        if (!matched) {
          run.skipped = `matcher ${JSON.stringify(group.matcher)} does not match ${JSON.stringify(value ?? "")}`;
          continue;
        }
        if (h.if !== undefined) {
          if (!TOOL_EVENTS.has(event)) {
            run.skipped = `"if" is only evaluated on tool events; on ${event} this handler never runs`;
            continue;
          }
          const r = evaluateIf(h.if, String(input.tool_name), (input.tool_input ?? {}) as Record<string, unknown>, { cwd, projectDir });
          run.ifWhy = r.why;
          if (!r.run) {
            run.skipped = r.why;
            continue;
          }
        }
        if (h.type !== "command") {
          run.skipped = `type "${h.type}" handlers are not executed by hooktime`;
          continue;
        }
        const key = `${src.scope === "plugin" ? src.file : ""}\u0000${run.label}\u0000${h.if ?? ""}`;
        if (seen.has(key)) {
          run.skipped = "duplicate handler (Claude Code runs identical handlers once)";
          continue;
        }
        seen.add(key);
        const env: Record<string, string> = { CLAUDE_PROJECT_DIR: projectDir, ...(opts.env ?? {}) };
        if (src.pluginRoot) {
          env.CLAUDE_PLUGIN_ROOT = src.pluginRoot;
          pluginData ??= mkdtempSync(join(tmpdir(), "hooktime-plugin-data-"));
          env.CLAUDE_PLUGIN_DATA = pluginData;
        }
        const timeoutMs = Math.min(maxTimeoutMs, (typeof h.timeout === "number" && h.timeout > 0 ? h.timeout : defaultTimeoutSec(event, h.type)) * 1000);
        pending.push(
          execute(h, stdin, cwd, env, timeoutMs).then((ex) => {
            interpret(event, h, ex, run);
            if (h.async || h.asyncRewake) {
              run.notes.push(`async hook: Claude Code does not wait for it${h.asyncRewake ? " (exit 2 re-wakes Claude)" : ""}; its decision is ignored`);
              delete run.decision;
              if (run.outcome === "blocking") run.outcome = "success";
            }
          }),
        );
      }
    }
  }
  await Promise.all(pending);

  const executed = runs.filter((r) => r.outcome !== "skipped");
  let decision: Decision | undefined;
  for (const d of PRECEDENCE) {
    if (executed.some((r) => r.decision === d)) {
      decision = d;
      break;
    }
  }
  const winner = executed.find((r) => r.decision === decision);
  const stopRun = executed.find((r) => r.continue === false);
  const canBlock = BLOCKING_EVENTS.has(event) || event === "PermissionRequest";
  const blocked = canBlock && (decision === "deny" || decision === "block") || stopRun !== undefined;
  const updated = executed.find((r) => r.updatedInput && (r.decision === "allow" || r.decision === "ask" || r.decision === undefined));
  return {
    event,
    input,
    runs,
    executed,
    decision,
    blocked,
    reason: winner?.reason,
    context: executed.map((r) => r.context).filter((c): c is string => typeof c === "string"),
    systemMessages: executed.map((r) => r.systemMessage).filter((c): c is string => typeof c === "string"),
    stop: stopRun !== undefined,
    stopReason: stopRun?.stopReason,
    updatedInput: updated?.updatedInput,
    errors: executed.filter((r) => r.outcome === "error" || r.outcome === "timeout"),
    durationMs: Date.now() - started,
  };
}
