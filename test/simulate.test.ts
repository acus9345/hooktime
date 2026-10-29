import { mkdtempSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HookHandler, HookSource } from "../src/config.js";
import { buildPayload, parseHookStdout, simulate } from "../src/simulate.js";

const dir = mkdtempSync(join(tmpdir(), "hooktime-sim-"));
const cmd = (command: string, extra: Partial<HookHandler> = {}): HookHandler => ({ type: "command", command, ...extra });
const src = (event: string, hooks: HookHandler[], matcher?: string, scope = "project"): HookSource => ({
  file: `/virtual/${scope}.json`, scope, hooks: { [event]: [matcher === undefined ? { hooks } : { matcher, hooks }] },
});
const json = (o: unknown) => `echo '${JSON.stringify(o)}'`;
const pre = (decision: string, reason = decision) => json({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason } });
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const run = (event: string, sources: HookSource[], input: Record<string, unknown> = {}, extra = {}) =>
  simulate({ event, input, sources, projectDir: dir, ...extra });

describe("exit codes", () => {
  it("exit 2 on PreToolUse denies with stderr as the reason", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [cmd("echo nope >&2; exit 2")], "Bash")], bash("ls"));
    expect(r.decision).toBe("deny");
    expect(r.blocked).toBe(true);
    expect(r.reason).toBe("nope");
  });
  it("exit 1 is a non-blocking error", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [cmd("echo boom >&2; exit 1")])], bash("ls"));
    expect(r.blocked).toBe(false);
    expect(r.decision).toBeUndefined();
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]!.notes.join()).toMatch(/status code 1: boom/);
  });
  it("valid JSON still applies on a non-zero, non-2 exit", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [cmd(`${pre("deny", "j")}; exit 1`)])], bash("ls"));
    expect(r.decision).toBe("deny");
    expect(r.errors).toHaveLength(0);
  });
  it("command not found is reported", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [cmd("definitely-not-a-command-xyz")])], bash("ls"));
    expect(r.errors[0]!.notes.join()).toMatch(/not found/);
  });
  it("exit 2 after a tool ran is feedback, not a block", async () => {
    const r = await run("PostToolUse", [src("PostToolUse", [cmd("echo fix lint >&2; exit 2")])], bash("ls"));
    expect(r.decision).toBe("block");
    expect(r.blocked).toBe(false);
    expect(r.reason).toBe("fix lint");
  });
  it("exit 2 cannot block non-blocking events", async () => {
    const r = await run("Notification", [src("Notification", [cmd("exit 2")])], {});
    expect(r.blocked).toBe(false);
    expect(r.executed[0]!.notes.join()).toMatch(/cannot block/);
  });
  it("exit 2 is ignored on PermissionRequest, JSON decision is honored", async () => {
    const ignored = await run("PermissionRequest", [src("PermissionRequest", [cmd("exit 2")])], bash("ls"));
    expect(ignored.blocked).toBe(false);
    const denied = await run("PermissionRequest", [src("PermissionRequest", [cmd(json({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "no" } } }))])], bash("ls"));
    expect(denied.blocked).toBe(true);
    expect(denied.reason).toBe("no");
  });
  it("exit 2 blocks a prompt and Stop", async () => {
    expect((await run("UserPromptSubmit", [src("UserPromptSubmit", [cmd("exit 2")])], { prompt: "x" })).blocked).toBe(true);
    const stop = await run("Stop", [src("Stop", [cmd(json({ decision: "block", reason: "keep going" }))])]);
    expect(stop.decision).toBe("block");
    expect(stop.reason).toBe("keep going");
  });
});

describe("JSON output", () => {
  it("applies precedence deny > defer > ask > allow", async () => {
    const all = (ds: string[]) => run("PreToolUse", [src("PreToolUse", ds.map((d) => cmd(pre(d))))], bash("ls"));
    expect((await all(["allow", "ask"])).decision).toBe("ask");
    expect((await all(["allow", "ask", "defer"])).decision).toBe("defer");
    expect((await all(["allow", "deny", "ask"])).decision).toBe("deny");
    const allow = await all(["allow"]);
    expect(allow.decision).toBe("allow");
    expect(allow.blocked).toBe(false);
  });
  it("rejects malformed JSON as a hook error", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [cmd(`echo '{"hookSpecificOutput": '}`)])], bash("ls"));
    expect(r.errors[0]!.notes.join()).toMatch(/not valid JSON/);
  });
  it("rejects a wrong hookEventName", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [cmd(json({ hookSpecificOutput: { hookEventName: "PostToolUse", permissionDecision: "deny" } }))])], bash("ls"));
    expect(r.decision).toBeUndefined();
    expect(r.errors[0]!.notes.join()).toMatch(/hookEventName/);
  });
  it("honors legacy approve/block on PreToolUse", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [cmd(json({ decision: "block", reason: "old" }))])], bash("ls"));
    expect(r.decision).toBe("deny");
    expect(r.executed[0]!.notes.join()).toMatch(/legacy/);
  });
  it("returns updatedInput, systemMessage and continue:false", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [
      cmd(json({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "ls -la" } } })),
      cmd(json({ continue: false, stopReason: "halt", systemMessage: "hi" })),
    ])], bash("ls"));
    expect(r.updatedInput).toEqual({ command: "ls -la" });
    expect(r.systemMessages).toEqual(["hi"]);
    expect(r.stop).toBe(true);
    expect(r.stopReason).toBe("halt");
    expect(r.blocked).toBe(true);
  });
  it("plain stdout is context only on context events", async () => {
    const p = await run("UserPromptSubmit", [src("UserPromptSubmit", [cmd("echo hello")])], { prompt: "x" });
    expect(p.context).toEqual(["hello"]);
    const t = await run("PreToolUse", [src("PreToolUse", [cmd("echo hello")])], bash("ls"));
    expect(t.context).toEqual([]);
  });
  it("treats several JSON lines as plain text", () => {
    expect(parseHookStdout('{"a":1}\n{"b":2}')).toEqual({});
    expect(parseHookStdout("plain")).toEqual({});
    expect(parseHookStdout(' {"a":1} ').json).toEqual({ a: 1 });
  });
});

describe("execution", () => {
  it("passes the payload on stdin and CLAUDE_PROJECT_DIR in env", async () => {
    const r = await run("UserPromptSubmit", [src("UserPromptSubmit", [cmd(`cat; echo; echo "dir=$CLAUDE_PROJECT_DIR"`)])], { prompt: "hi there" });
    const ctx = r.context[0]!;
    const payload = JSON.parse(ctx.split("\n")[0]!) as Record<string, unknown>;
    expect(payload).toMatchObject({ hook_event_name: "UserPromptSubmit", prompt: "hi there", cwd: dir, session_id: expect.any(String) });
    expect(ctx).toContain(`dir=${dir}`);
  });
  // Windows cannot exec a #!/bin/sh script directly
  it.skipIf(process.platform === "win32")("runs exec form with placeholder substitution and plugin env", async () => {
    const plugin = join(dir, "plug");
    mkdirSync(join(plugin, "hooks"), { recursive: true });
    const script = join(plugin, "hooks", "say.sh");
    writeFileSync(script, '#!/bin/sh\necho "root=$CLAUDE_PLUGIN_ROOT arg=$1 data=${CLAUDE_PLUGIN_DATA:+set}"\n');
    chmodSync(script, 0o755);
    const s: HookSource = { file: join(plugin, "hooks", "hooks.json"), scope: "plugin", pluginRoot: plugin, hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/say.sh", args: ["${CLAUDE_PROJECT_DIR}"] }] }],
    } };
    const r = await run("SessionStart", [s]);
    expect(r.context[0]).toBe(`root=${plugin} arg=${dir} data=set`);
  });
  it("times out and honors onFailure: block", async () => {
    const slow = await run("PreToolUse", [src("PreToolUse", [cmd("sleep 5", { timeout: 0.2 })])], bash("ls"));
    expect(slow.executed[0]!.outcome).toBe("timeout");
    expect(slow.blocked).toBe(false);
    const guarded = await run("PreToolUse", [src("PreToolUse", [cmd("sleep 5", { timeout: 0.2, onFailure: "block" })])], bash("ls"));
    expect(guarded.blocked).toBe(true);
    expect(guarded.reason).toMatch(/onFailure/);
    const crash = await run("PreToolUse", [src("PreToolUse", [cmd("exit 3", { onFailure: "block" })])], bash("ls"));
    expect(crash.decision).toBe("deny");
  }, 10_000);
  it("caps runtime with maxTimeoutMs", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [cmd("sleep 5")])], bash("ls"), { maxTimeoutMs: 200 });
    expect(r.executed[0]!.outcome).toBe("timeout");
  });
  it("dedupes identical handlers across settings files but not plugins", async () => {
    const h = () => cmd("echo x");
    const r = await run("PreToolUse", [src("PreToolUse", [h()], undefined, "project"), src("PreToolUse", [h()], undefined, "local")], bash("ls"));
    expect(r.executed).toHaveLength(1);
    expect(r.runs[1]!.skipped).toMatch(/duplicate/);
    const p = await run("PreToolUse", [src("PreToolUse", [h()], undefined, "project"), { ...src("PreToolUse", [h()], undefined, "plugin"), pluginRoot: dir }], bash("ls"));
    expect(p.executed).toHaveLength(2);
  });
  it("skips non-matching matchers, failing if, and non-command types", async () => {
    const r = await run("PreToolUse", [{ file: "x", scope: "project", hooks: { PreToolUse: [
      { matcher: "Edit", hooks: [cmd("echo a")] },
      { matcher: "Bash", hooks: [cmd("echo b", { if: "Bash(git *)" }), cmd("echo c", { if: "Bash(ls *)" }), { type: "http", url: "http://localhost" }] },
    ] } }], bash("ls -la"));
    expect(r.executed.map((x) => x.label)).toEqual(["echo c"]);
    expect(r.runs.map((x) => x.skipped ?? "ran")).toEqual([
      expect.stringMatching(/matcher/), expect.stringMatching(/no subcommand/), "ran", expect.stringMatching(/not executed/),
    ]);
  });
  it("never runs `if` hooks on non-tool events", async () => {
    const r = await run("UserPromptSubmit", [src("UserPromptSubmit", [cmd("exit 2", { if: "Bash(*)" })])], { prompt: "x" });
    expect(r.executed).toHaveLength(0);
    expect(r.blocked).toBe(false);
  });
  it("ignores decisions from async hooks", async () => {
    const r = await run("PreToolUse", [src("PreToolUse", [cmd("exit 2", { async: true })])], bash("ls"));
    expect(r.blocked).toBe(false);
    expect(r.executed[0]!.notes.join()).toMatch(/async/);
  });
  it("runs hooks in parallel", async () => {
    const t = Date.now();
    await run("PreToolUse", [src("PreToolUse", [cmd("sleep 0.4; echo 1"), cmd("sleep 0.4; echo 2"), cmd("sleep 0.4; echo 3")])], bash("ls"));
    expect(Date.now() - t).toBeLessThan(1100);
  });
  it("rejects unknown events", async () => {
    await expect(run("PreTooluse", [])).rejects.toThrow(/unknown hook event/);
  });
  it("builds realistic payload defaults", () => {
    expect(buildPayload("PostToolUse", { tool_name: "Edit" }, "/x")).toMatchObject({ tool_name: "Edit", tool_response: {}, tool_use_id: expect.any(String), cwd: "/x" });
    expect(buildPayload("Stop", {}, "/x")).toMatchObject({ stop_hook_active: false });
    expect(buildPayload("SessionStart", {}, "/x")).toMatchObject({ source: "startup" });
  });
});
