import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bench, fmtMs, formatReport, interpreterOf, mcpToolsFromMatchers, mergeResults, parseDuration, sampleToolInput, scenarios, summarize,
} from "../src/bench.js";
import type { HookHandler, HookSource } from "../src/config.js";
import { doctor } from "../src/doctor.js";

const cmd = (command: string, extra: Partial<HookHandler> = {}): HookHandler => ({ type: "command", command, ...extra });
const src = (hooks: HookSource["hooks"], file = "settings.json"): HookSource => ({ file, scope: "project", hooks });
const proj = mkdtempSync(join(tmpdir(), "hooktime-proj-"));

describe("summarize", () => {
  it("handles empty input", () => {
    expect(summarize([])).toEqual({ n: 0, min: 0, p50: 0, p95: 0, max: 0, mean: 0 });
  });
  it("uses nearest-rank percentiles and does not mutate input", () => {
    const xs = [5, 1, 4, 2, 3];
    const s = summarize(xs);
    expect(s).toMatchObject({ n: 5, min: 1, p50: 3, p95: 5, max: 5, mean: 3 });
    expect(xs).toEqual([5, 1, 4, 2, 3]);
  });
  it("p95 of 20 samples is the 19th", () => {
    const s = summarize(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(s.p95).toBe(19);
    expect(s.p50).toBe(10);
  });
  it("single sample", () => {
    expect(summarize([7])).toMatchObject({ p50: 7, p95: 7, min: 7, max: 7 });
  });
});

describe("parseDuration / fmtMs", () => {
  it.each([["50", 50], ["50ms", 50], ["0.5s", 500], [" 2S ", 2000], ["1.5", 1.5]])("%s", (a, b) => {
    expect(parseDuration(a)).toBe(b);
  });
  it.each(["", "fast", "-5", "5m", "ms"])("rejects %j", (a) => {
    expect(parseDuration(a)).toBeUndefined();
  });
  it("formats", () => {
    expect(fmtMs(3.4)).toBe("3ms");
    expect(fmtMs(1234)).toBe("1.23s");
    expect(fmtMs(12_345)).toBe("12.3s");
  });
});

describe("interpreterOf", () => {
  it.each([
    ["node a.mjs", "node"], ["npx -y prettier", "npx"], ["python3 x.py", "python"], ["exec bun run x", "bun"],
    ["  uvx ruff", "uvx"], ["./hook.sh", undefined], ["nodemon", undefined], ["echo node", undefined],
  ])("%s", (c, want) => {
    expect(interpreterOf(c)).toBe(want);
  });
});

describe("scenarios", () => {
  it("only includes configured hot events", () => {
    const sc = scenarios({ sources: [src({ PreToolUse: [{ hooks: [cmd("true")] }], Stop: [{ hooks: [cmd("true")] }] })], projectDir: proj });
    expect(new Set(sc.map((s) => s.event))).toEqual(new Set(["PreToolUse"]));
    expect(sc.find((s) => s.tool === "Bash")?.input).toMatchObject({ tool_name: "Bash", tool_input: { command: "git status" } });
  });
  it("adds tool_response for PostToolUse and a prompt for UserPromptSubmit", () => {
    const sc = scenarios({ sources: [src({ PostToolUse: [{ hooks: [cmd("true")] }], UserPromptSubmit: [{ hooks: [cmd("true")] }] })], projectDir: proj, tools: ["Write"] });
    expect(sc).toHaveLength(2);
    expect(sc[0]!.input.tool_response).toBeDefined();
    expect(sc[1]!.input.prompt).toBeTypeOf("string");
  });
  it("benchmarks explicitly requested non-hot events", () => {
    const sc = scenarios({ sources: [src({ Stop: [{ hooks: [cmd("true")] }] })], projectDir: proj, events: ["Stop"] });
    expect(sc.map((s) => s.label)).toEqual(["Stop"]);
  });
  it("derives MCP tool names from matchers", () => {
    const s = src({ PreToolUse: [{ matcher: "mcp__github__.*", hooks: [] }, { matcher: "mcp__db__query|Bash", hooks: [] }] });
    expect(mcpToolsFromMatchers([s]).sort()).toEqual(["mcp__db__query", "mcp__github__example"]);
    expect(scenarios({ sources: [s], projectDir: proj }).some((x) => x.tool === "mcp__github__example")).toBe(true);
  });
  it("sample file paths never point at real project files", () => {
    for (const t of ["Edit", "Write", "Read", "MultiEdit"]) {
      expect(String(sampleToolInput(t, proj).input.file_path)).toContain(".hooktime-sample");
    }
    expect(sampleToolInput("Unknown", proj).input).toEqual({});
  });
});

describe("bench", () => {
  it("measures the slowest synchronous hook as the call's wait", async () => {
    const sources = [src({
      PreToolUse: [
        { matcher: "Bash", hooks: [cmd("sleep 0.12"), cmd("true")] },
        { matcher: "Read", hooks: [cmd("true")] },
      ],
    })];
    const rep = await bench({ sources, projectDir: proj, runs: 2, tools: ["Bash", "Read", "Grep"] });
    expect(rep.runs).toBe(2);
    const bashRow = rep.results.find((r) => r.tools.includes("Bash"))!;
    expect(bashRow.wall.n).toBe(2);
    expect(bashRow.wall.p50).toBeGreaterThanOrEqual(110);
    expect(bashRow.handlers[0]!.label).toBe("sleep 0.12"); // sorted slowest first
    expect(rep.results[0]).toBe(bashRow); // slowest row first
    expect(rep.untouched.PreToolUse).toEqual(["Grep"]);
    expect(rep.baseline.shell).toBeGreaterThan(0);
    expect(rep.baseline.node).toBeUndefined(); // no node hooks configured
  });
  it("does not count async hooks toward the wait", async () => {
    const sources = [src({ PostToolUse: [{ matcher: "Write", hooks: [cmd("sleep 0.15", { async: true }), cmd("true")] }] })];
    const rep = await bench({ sources, projectDir: proj, runs: 1, tools: ["Write"] });
    const row = rep.results[0]!;
    expect(row.wall.p50).toBeLessThan(100);
    expect(row.handlers.find((h) => h.async)?.timing.p50).toBeGreaterThanOrEqual(140);
  });
  it("respects if-conditions (hook skipped for the sample call)", async () => {
    const sources = [src({ PreToolUse: [{ matcher: "Bash", hooks: [cmd("sleep 1", { if: "Bash(npm publish *)" })] }] })];
    const rep = await bench({ sources, projectDir: proj, runs: 1, tools: ["Bash"] });
    expect(rep.results).toHaveLength(0);
    expect(rep.untouched.PreToolUse).toEqual(["Bash"]);
  });
  it("applies the budget to p95 and counts errors", async () => {
    // budget well above a bare shell spawn: Git Bash on Windows runners takes 50-150ms just to run `true`
    const sources = [src({ PreToolUse: [{ matcher: "Bash", hooks: [cmd("sleep 0.8; exit 1")] }], UserPromptSubmit: [{ hooks: [cmd("true")] }] })];
    const rep = await bench({ sources, projectDir: proj, runs: 2, tools: ["Bash"], budgetMs: 400 });
    expect(rep.overBudget.map((r) => r.label)).toEqual(["PreToolUse Bash"]);
    expect(rep.results.find((r) => r.label === "UserPromptSubmit")?.overBudget).toBe(false);
    expect(rep.results[0]!.handlers[0]!.errors).toBe(2);
    expect(formatReport(rep)).toMatch(/1 call type\(s\) over the 400ms p95 budget/);
  }, 20_000);
  it("merges tools that ran the same hooks", async () => {
    const sources = [src({ PreToolUse: [{ hooks: [cmd("true")] }] })];
    const rep = await bench({ sources, projectDir: proj, runs: 1, tools: ["Read", "Edit", "Write", "Grep", "Glob"] });
    expect(rep.results).toHaveLength(1);
    expect(rep.results[0]!.tools).toEqual(["Read", "Edit", "Write", "Grep", "Glob"]);
    expect(rep.results[0]!.label).toBe("PreToolUse Read|Edit|Write|+2 more");
    expect(rep.results[0]!.wall.n).toBe(5);
    expect(rep.results[0]!.handlers[0]!.samples).toHaveLength(5);
  });
  it("reports zero latency when nothing is hooked", async () => {
    const rep = await bench({ sources: [src({ Stop: [{ hooks: [cmd("true")] }] })], projectDir: proj, runs: 1 });
    expect(rep.results).toEqual([]);
    expect(formatReport(rep)).toMatch(/zero added latency/);
  });
  it("calls onScenario and measures node startup when node hooks exist", async () => {
    const seen: string[] = [];
    const sources = [src({ UserPromptSubmit: [{ hooks: [cmd("node -e 0")] }] })];
    const rep = await bench({ sources, projectDir: proj, runs: 1, onScenario: (r) => seen.push(r.label) });
    expect(seen).toEqual(["UserPromptSubmit"]);
    expect(rep.baseline.node).toBeGreaterThan(0);
    const text = formatReport(rep, { color: false });
    expect(text).toMatch(/node startup \d+ms/);
    expect(text).toMatch(/% node startup/);
    expect(text).not.toMatch(/\x1b\[/);
    expect(formatReport(rep, { color: true })).toMatch(/\x1b\[/);
  });
});

describe("mergeResults", () => {
  it("keeps different hook sets apart", () => {
    const h = (label: string) => ({ label, scope: "p", source: "s", matcher: undefined, timing: summarize([1]), samples: [1], errors: 0, async: false });
    const row = (tool: string, label: string) => ({
      scenario: { event: "PreToolUse", tool, label: `PreToolUse ${tool}`, input: {} }, label: `PreToolUse ${tool}`, tools: [tool],
      handlers: [h(label)], wall: summarize([1]), samples: [1], overBudget: false,
    });
    expect(mergeResults([row("A", "x"), row("B", "y"), row("C", "x")]).map((r) => r.label)).toEqual(["PreToolUse A|C", "PreToolUse B"]);
  });
});

describe("perf lints", () => {
  it("flags npx and catch-all synchronous tool hooks", () => {
    const f = doctor([src({
      PreToolUse: [{ hooks: [cmd("npx -y some-guard")] }, { matcher: "Bash", hooks: [cmd("pnpm dlx x")] }],
      PostToolUse: [{ matcher: "*", hooks: [cmd("./log.sh", { async: true })] }, { hooks: [cmd("./scoped.sh", { if: "Edit(*.ts)" })] }],
    })], proj);
    const codes = f.map((x) => `${x.code}@${x.at}`);
    expect(codes).toContain("npx-per-call@hooks.PreToolUse[0].hooks[0]");
    expect(codes).toContain("npx-per-call@hooks.PreToolUse[1].hooks[0]");
    expect(codes).toContain("catch-all@hooks.PreToolUse[0].hooks[0]");
    expect(codes.filter((c) => c.startsWith("catch-all"))).toHaveLength(1); // async + if-scoped are fine
  });
  it("does not flag npx-like words", () => {
    const f = doctor([src({ PreToolUse: [{ matcher: "Bash", hooks: [cmd("echo npxed; ./unnpx run")] }] })], proj);
    expect(f.filter((x) => x.code === "npx-per-call")).toEqual([]);
  });
});
