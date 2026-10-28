/** Knowledge about Claude Code hook events (per https://code.claude.com/docs/en/hooks). */

export const TOOL_EVENTS = new Set([
  "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied",
]);

export const KNOWN_EVENTS = new Set([
  "SessionStart", "Setup", "UserPromptSubmit", "UserPromptExpansion", "PreToolUse", "PermissionRequest",
  "PermissionDenied", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "Notification", "MessageDisplay",
  "SubagentStart", "SubagentStop", "TaskCreated", "TaskCompleted", "Stop", "StopFailure", "TeammateIdle",
  "InstructionsLoaded", "ConfigChange", "CwdChanged", "DirectoryAdded", "FileChanged", "WorktreeCreate",
  "WorktreeRemove", "PreCompact", "PostCompact", "PreModelSwitch", "PostModelSwitch", "Elicitation",
  "ElicitationResult", "SessionEnd",
]);

/** Events where a matcher is silently ignored. */
export const NO_MATCHER_EVENTS = new Set([
  "UserPromptSubmit", "PostToolBatch", "Stop", "TeammateIdle", "TaskCreated", "TaskCompleted",
  "WorktreeCreate", "WorktreeRemove", "MessageDisplay", "CwdChanged",
]);

/** Events whose exit code 2 blocks / prevents the action. */
export const BLOCKING_EVENTS = new Set([
  "PreToolUse", "UserPromptSubmit", "UserPromptExpansion", "Stop", "SubagentStop", "TeammateIdle",
  "TaskCreated", "TaskCompleted", "ConfigChange", "PostToolBatch", "PreCompact", "PreModelSwitch",
  "Elicitation", "ElicitationResult", "WorktreeCreate", "WorktreeRemove",
]);

/** Events where exit 2 sends stderr back to Claude as feedback (the action already happened). */
export const FEEDBACK_EVENTS = new Set(["PostToolUse", "PostToolUseFailure"]);

/** Events whose plain-text stdout (exit 0) is added to Claude's context. */
export const STDOUT_CONTEXT_EVENTS = new Set(["UserPromptSubmit", "UserPromptExpansion", "SessionStart", "PostModelSwitch"]);

/** Events that use the stricter exact-match charset (letters, digits, `_`, `|`). */
const NARROW_MATCHER_EVENTS = new Set(["FileChanged", "StopFailure"]);

/** Input field(s) the matcher is evaluated against, first present wins. */
export const MATCH_FIELDS: Record<string, readonly string[]> = {
  SessionStart: ["source"],
  Setup: ["trigger"],
  SessionEnd: ["reason"],
  Notification: ["notification_type"],
  SubagentStart: ["agent_type"],
  SubagentStop: ["agent_type"],
  PreCompact: ["trigger"],
  PostCompact: ["trigger"],
  PreModelSwitch: ["to_model"],
  PostModelSwitch: ["to_model"],
  ConfigChange: ["source"],
  DirectoryAdded: ["source"],
  StopFailure: ["error"],
  InstructionsLoaded: ["load_reason"],
  UserPromptExpansion: ["command_name"],
  Elicitation: ["mcp_server_name"],
  ElicitationResult: ["mcp_server_name"],
  FileChanged: ["file_path"],
};

export function matchValueFor(event: string, input: Record<string, unknown>): string | undefined {
  if (TOOL_EVENTS.has(event)) return typeof input.tool_name === "string" ? input.tool_name : undefined;
  for (const f of MATCH_FIELDS[event] ?? []) {
    const v = input[f];
    if (typeof v === "string") return f === "file_path" ? v.split(/[\\/]/).pop() : v;
  }
  return undefined;
}

const EXACT_CHARS = /^[A-Za-z0-9_\-, |]*$/;
const NARROW_EXACT_CHARS = /^[A-Za-z0-9_|]*$/;

export type MatcherKind = "all" | "exact" | "regex" | "invalid";

export function classifyMatcher(event: string, matcher: string | undefined): MatcherKind {
  if (matcher === undefined || matcher === "" || matcher === "*") return "all";
  const exact = NARROW_MATCHER_EVENTS.has(event) ? NARROW_EXACT_CHARS : EXACT_CHARS;
  if (exact.test(matcher)) return "exact";
  try {
    new RegExp(matcher);
    return "regex";
  } catch {
    return "invalid";
  }
}

/** Evaluate a matcher exactly like Claude Code documents it. */
export function matcherMatches(event: string, matcher: string | undefined, value: string | undefined): boolean {
  if (NO_MATCHER_EVENTS.has(event)) return true;
  const kind = classifyMatcher(event, matcher);
  if (kind === "all") return true;
  if (value === undefined) return false;
  if (kind === "invalid") return false;
  if (kind === "exact") {
    const sep = NARROW_MATCHER_EVENTS.has(event) ? /\|/ : /[|,]/;
    return matcher!.split(sep).map((s) => s.trim()).filter(Boolean).includes(value);
  }
  return new RegExp(matcher!).test(value);
}
