import { join } from "node:path";
import type { HookSource } from "./config.js";
import { TOOL_EVENTS } from "./events.js";
import { simulate } from "./simulate.js";

/** Events that fire on (almost) every interaction; benchmarked by default. */
export const HOT_EVENTS = ["PreToolUse", "PostToolUse", "UserPromptSubmit"] as const;

export interface Scenario {
  event: string;
  /** Tool name for tool events. */
  tool?: string;
  label: string;
  input: Record<string, unknown>;
}

export interface Summary {
  n: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
}

export interface HandlerTiming {
  label: string;
  scope: string;
  source: string;
  matcher: string | undefined;
  timing: Summary;
  /** Raw samples (ms). */
  samples: number[];
  /** Runs where the hook crashed, timed out or printed invalid JSON. */
  errors: number;
  /** Interpreter startup share we can attribute (node/python/bun/deno/npx), if measured. */
  interpreter?: string;
  async: boolean;
}

export interface ScenarioResult {
  /** First scenario of the group (calls with the same event and the same hooks are merged). */
  scenario: Scenario;
  /** Display label, e.g. "PreToolUse Bash" or "PreToolUse Read|Edit|Write". */
  label: string;
  /** Tools merged into this row (tool events only). */
  tools: string[];
  /** Handlers that executed for this call. */
  handlers: HandlerTiming[];
  /** Wall-clock time the call waits for hooks (they run in parallel), per run. */
  wall: Summary;
  overBudget: boolean;
  /** Raw wall-time samples (ms). */
  samples: number[];
}

export interface Baseline {
  shell: number;
  node?: number;
  python?: number;
  npx?: number;
}

export interface BenchReport {
  runs: number;
  sources: string[];
  baseline: Baseline;
  results: ScenarioResult[];
  /** Per tool event: sample tools that no hook matched. */
  untouched: Record<string, string[]>;
  budgetMs: number | undefined;
  overBudget: ScenarioResult[];
}

export interface BenchOptions {
  sources: HookSource[];
  projectDir: string;
  /** Measured runs per scenario (default 5). One extra warm-up run is discarded. */
  runs?: number;
  /** Events to benchmark (default: PreToolUse, PostToolUse, UserPromptSubmit). */
  events?: string[];
  /** Only these tools (default: a built-in sample set plus MCP tools named in matchers). */
  tools?: string[];
  /** Fail scenarios whose p95 wall time exceeds this. */
  budgetMs?: number;
  /** Per-hook cap in ms (default 30000). */
  maxTimeoutMs?: number;
  env?: Record<string, string>;
  /** Progress callback. */
  onScenario?: (r: ScenarioResult) => void;
}

export function summarize(xs: number[]): Summary {
  if (xs.length === 0) return { n: 0, min: 0, p50: 0, p95: 0, max: 0, mean: 0 };
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => {
    // nearest-rank percentile
    const i = Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1));
    return s[i]!;
  };
  return { n: s.length, min: s[0]!, p50: q(0.5), p95: q(0.95), max: s[s.length - 1]!, mean: s.reduce((a, b) => a + b, 0) / s.length };
}

/** Representative tool calls. Paths point at a file that does not exist, so formatters have nothing to rewrite. */
export function sampleToolInput(tool: string, projectDir: string): { input: Record<string, unknown>; response: Record<string, unknown> } {
  const file = join(projectDir, ".hooktime-sample", "example.ts");
  switch (tool) {
    case "Bash":
      return { input: { command: "git status", description: "Show working tree status" }, response: { stdout: "", stderr: "", interrupted: false } };
    case "PowerShell":
      return { input: { command: "Get-ChildItem" }, response: { stdout: "", stderr: "" } };
    case "Read":
      return { input: { file_path: file }, response: { type: "text", file: { filePath: file, content: "" } } };
    case "Edit":
    case "MultiEdit":
      return { input: { file_path: file, old_string: "a", new_string: "b" }, response: { filePath: file, success: true } };
    case "Write":
      return { input: { file_path: file, content: "export {};\n" }, response: { filePath: file, success: true } };
    case "NotebookEdit":
      return { input: { notebook_path: file.replace(/\.ts$/, ".ipynb"), new_source: "" }, response: { success: true } };
    case "Grep":
      return { input: { pattern: "TODO", path: projectDir }, response: { numFiles: 0, filenames: [] } };
    case "Glob":
      return { input: { pattern: "**/*.ts", path: projectDir }, response: { numFiles: 0, filenames: [] } };
    case "WebFetch":
      return { input: { url: "https://example.com/", prompt: "Summarize" }, response: { code: 200, result: "" } };
    case "WebSearch":
      return { input: { query: "example" }, response: { results: [] } };
    case "Agent":
    case "Task":
      return { input: { description: "Explore", prompt: "Find the entry point", subagent_type: "general-purpose" }, response: { content: [] } };
    case "TodoWrite":
      return { input: { todos: [] }, response: {} };
    default:
      return { input: {}, response: {} };
  }
}

export const SAMPLE_TOOLS = ["Bash", "Read", "Edit", "Write", "MultiEdit", "Grep", "Glob", "WebFetch", "WebSearch", "Agent", "TodoWrite", "NotebookEdit"];

/** MCP tool names to try, derived from matchers like `mcp__github__.*` or `mcp__db__query`. */
export function mcpToolsFromMatchers(sources: HookSource[]): string[] {
  const out = new Set<string>();
  for (const s of sources) {
    for (const groups of Object.values(s.hooks)) {
      for (const g of groups) {
        for (const m of (g.matcher ?? "").matchAll(/mcp__([A-Za-z0-9_-]+?)__([A-Za-z0-9_-]+)?/g)) {
          out.add(`mcp__${m[1]!}__${m[2] ?? "example"}`);
        }
      }
    }
  }
  return [...out];
}

export function scenarios(opts: Pick<BenchOptions, "sources" | "projectDir" | "events" | "tools">): Scenario[] {
  const configured = new Set(opts.sources.flatMap((s) => Object.keys(s.hooks)));
  const events = (opts.events ?? [...HOT_EVENTS]).filter((e) => configured.has(e));
  const tools = opts.tools ?? [...SAMPLE_TOOLS, ...mcpToolsFromMatchers(opts.sources)];
  const out: Scenario[] = [];
  for (const event of events) {
    if (TOOL_EVENTS.has(event) || event === "PermissionRequest" || event === "PermissionDenied") {
      for (const tool of tools) {
        const { input, response } = sampleToolInput(tool, opts.projectDir);
        const payload: Record<string, unknown> = { tool_name: tool, tool_input: input };
        if (event === "PostToolUse") payload.tool_response = response;
        out.push({ event, tool, label: `${event} ${tool}`, input: payload });
      }
    } else if (event === "UserPromptSubmit") {
      out.push({ event, label: event, input: { prompt: "Add a unit test for the parser" } });
    } else {
      out.push({ event, label: event, input: {} });
    }
  }
  return out;
}

const INTERPRETER = /^\s*(?:exec\s+)?(npx|node|python3?|bun|deno|uvx|uv run)\b/;

export function interpreterOf(label: string): string | undefined {
  const m = INTERPRETER.exec(label);
  if (!m) return undefined;
  const i = m[1]!;
  return i === "python3" ? "python" : i;
}

async function timeCommand(command: string, projectDir: string, runs: number): Promise<number | undefined> {
  const src: HookSource = { file: "(baseline)", scope: "baseline", hooks: { Notification: [{ hooks: [{ type: "command", command }] }] } };
  const xs: number[] = [];
  for (let i = 0; i <= runs; i++) {
    const r = await simulate({ event: "Notification", input: {}, sources: [src], projectDir, maxTimeoutMs: 15_000 });
    const run = r.executed[0];
    if (!run || run.outcome !== "success") return undefined;
    if (i > 0) xs.push(run.durationMs ?? 0);
  }
  return summarize(xs).p50;
}

/** Measure what a no-op process costs on this machine, per interpreter the config uses. */
export async function measureBaseline(sources: HookSource[], projectDir: string, runs = 5): Promise<Baseline> {
  const labels = sources.flatMap((s) => Object.values(s.hooks).flatMap((gs) => gs.flatMap((g) => g.hooks.map((h) => h.command ?? ""))));
  const used = new Set(labels.map(interpreterOf).filter(Boolean));
  const b: Baseline = { shell: (await timeCommand("true", projectDir, runs)) ?? 0 };
  if (used.has("node") || used.has("npx")) {
    const v = await timeCommand("node -e 0", projectDir, runs);
    if (v !== undefined) b.node = v;
  }
  if (used.has("python")) {
    const v = await timeCommand("python3 -c 0", projectDir, runs);
    if (v !== undefined) b.python = v;
  }
  return b;
}

/** Benchmark every hot tool call against the configured hooks. Hooks really run. */
export async function bench(opts: BenchOptions): Promise<BenchReport> {
  const runs = Math.max(1, opts.runs ?? 5);
  const baseline = await measureBaseline(opts.sources, opts.projectDir, Math.min(runs, 5));
  const results: ScenarioResult[] = [];
  const untouched: Record<string, string[]> = {};
  for (const sc of scenarios(opts)) {
    const walls: number[] = [];
    const per = new Map<number, { times: number[]; errors: number }>();
    let first: Awaited<ReturnType<typeof simulate>> | undefined;
    for (let i = 0; i <= runs; i++) {
      const r = await simulate({
        event: sc.event, input: sc.input, sources: opts.sources, projectDir: opts.projectDir,
        maxTimeoutMs: opts.maxTimeoutMs ?? 30_000, ...(opts.env ? { env: opts.env } : {}),
      });
      if (i === 0) {
        first = r;
        if (r.executed.length === 0) break;
        continue; // warm-up (fs cache, JIT, interpreter caches)
      }
      // what the agent waits for: the slowest synchronous hook
      const syncTimes = r.runs.filter((x) => x.outcome !== "skipped" && !x.handler.async && !x.handler.asyncRewake).map((x) => x.durationMs ?? 0);
      walls.push(syncTimes.length ? Math.max(...syncTimes) : 0);
      r.runs.forEach((x, idx) => {
        if (x.outcome === "skipped") return;
        const e = per.get(idx) ?? { times: [], errors: 0 };
        e.times.push(x.durationMs ?? 0);
        if (x.outcome === "error" || x.outcome === "timeout") e.errors++;
        per.set(idx, e);
      });
    }
    if (!first || first.executed.length === 0) {
      if (sc.tool) (untouched[sc.event] ??= []).push(sc.tool);
      continue;
    }
    const handlers: HandlerTiming[] = [...per.entries()].map(([idx, e]) => {
      const run = first.runs[idx]!;
      const interp = interpreterOf(run.label);
      return {
        label: run.label, scope: run.scope, source: run.source, matcher: run.matcher, timing: summarize(e.times), samples: e.times, errors: e.errors,
        async: Boolean(run.handler.async || run.handler.asyncRewake), ...(interp ? { interpreter: interp } : {}),
      };
    }).sort((a, b) => b.timing.p50 - a.timing.p50);
    const wall = summarize(walls);
    const res: ScenarioResult = {
      scenario: sc, label: sc.label, tools: sc.tool ? [sc.tool] : [], handlers, wall, samples: walls,
      overBudget: opts.budgetMs !== undefined && wall.p95 > opts.budgetMs,
    };
    results.push(res);
    opts.onScenario?.(res);
  }
  const merged = mergeResults(results, opts.budgetMs);
  merged.sort((a, b) => b.wall.p50 - a.wall.p50);
  return {
    runs, sources: opts.sources.map((s) => s.file), baseline, results: merged, untouched,
    budgetMs: opts.budgetMs, overBudget: merged.filter((r) => r.overBudget),
  };
}

/** Merge rows of the same event that ran exactly the same hooks (e.g. a catch-all matcher hit by every tool). */
export function mergeResults(results: ScenarioResult[], budgetMs?: number): ScenarioResult[] {
  const groups = new Map<string, ScenarioResult[]>();
  for (const r of results) {
    const key = `${r.scenario.event}\0${r.handlers.map((h) => `${h.source}\0${h.label}\0${h.matcher ?? ""}`).sort().join("\0")}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  return [...groups.values()].map((g) => {
    const first = g[0]!;
    if (g.length === 1) return first;
    const samples = g.flatMap((r) => r.samples);
    const tools = g.flatMap((r) => r.tools);
    const handlers = first.handlers.map((h) => {
      const all = g.flatMap((r) => r.handlers.filter((x) => x.label === h.label && x.source === h.source));
      const xs = all.flatMap((x) => x.samples);
      return { ...h, timing: summarize(xs), samples: xs, errors: all.reduce((a, x) => a + x.errors, 0) };
    });
    const wall = summarize(samples);
    const shown = tools.length > 4 ? `${tools.slice(0, 3).join("|")}|+${tools.length - 3} more` : tools.join("|");
    return {
      scenario: first.scenario, label: `${first.scenario.event} ${shown}`, tools, handlers, wall, samples,
      overBudget: budgetMs !== undefined && wall.p95 > budgetMs,
    };
  });
}

export function fmtMs(ms: number): string {
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export interface FormatOptions {
  color?: boolean;
  /** Width of the bar column (default 20). */
  bar?: number;
}

/** Human-readable report. */
export function formatReport(rep: BenchReport, o: FormatOptions = {}): string {
  const c = (code: string) => (s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const red = c("31"), green = c("32"), yellow = c("33"), dim = c("2"), bold = c("1");
  const lines: string[] = [];
  const base = [`shell spawn ${fmtMs(rep.baseline.shell)}`];
  if (rep.baseline.node !== undefined) base.push(`node startup ${fmtMs(rep.baseline.node)}`);
  if (rep.baseline.python !== undefined) base.push(`python startup ${fmtMs(rep.baseline.python)}`);
  lines.push(bold(`hooktime: ${rep.results.length} hooked call type(s), ${rep.runs} run(s) each`) + dim(` · baseline: ${base.join(", ")}`));
  if (rep.results.length === 0) {
    lines.push(green("No hooks run on PreToolUse / PostToolUse / UserPromptSubmit: zero added latency."));
    return lines.join("\n");
  }
  const maxP50 = Math.max(...rep.results.map((r) => r.wall.p50), 1);
  const barW = o.bar ?? 20;
  const nameW = Math.max(...rep.results.map((r) => r.label.length), 10);
  lines.push("");
  lines.push(dim(`${"call".padEnd(nameW)}  hooks    p50     p95     max`));
  for (const r of rep.results) {
    const bar = "█".repeat(Math.max(1, Math.round((r.wall.p50 / maxP50) * barW)));
    const over = r.overBudget ? red(` over ${fmtMs(rep.budgetMs ?? 0)} budget`) : "";
    const col = rep.budgetMs !== undefined ? (r.overBudget ? red : green) : (r.wall.p50 > 200 ? red : r.wall.p50 > 50 ? yellow : green);
    lines.push(`${r.label.padEnd(nameW)}  ${String(r.handlers.length).padStart(5)}  ${fmtMs(r.wall.p50).padStart(6)}  ${fmtMs(r.wall.p95).padStart(6)}  ${fmtMs(r.wall.max).padStart(6)}  ${col(bar)}${over}`);
    for (const h of r.handlers) {
      const notes: string[] = [];
      if (h.async) notes.push("async, not awaited");
      if (h.errors) notes.push(red(`${h.errors} error(s)`));
      const startup = h.interpreter === "node" || h.interpreter === "npx" ? rep.baseline.node : h.interpreter === "python" ? rep.baseline.python : undefined;
      if (startup !== undefined && h.timing.p50 > 0) notes.push(`~${Math.min(100, Math.round((startup / h.timing.p50) * 100))}% ${h.interpreter === "npx" ? "node" : h.interpreter} startup`);
      if (h.interpreter === "npx") notes.push(yellow("npx resolves the package on every call"));
      const label = h.label.length > 60 ? h.label.slice(0, 57) + "..." : h.label;
      lines.push(dim(`    ${label}`) + `  ${fmtMs(h.timing.p50)} p50${notes.length ? dim(` (${notes.join(", ")})`) : ""}`);
    }
  }
  const slow = rep.results[0]!;
  lines.push("");
  lines.push(`Slowest: ${bold(slow.label)} waits ${bold(fmtMs(slow.wall.p50))} per call → ${fmtMs(slow.wall.p50 * 100)} per 100 calls.`);
  for (const [ev, tools] of Object.entries(rep.untouched)) lines.push(dim(`No ${ev} hooks for: ${tools.join(", ")}`));
  if (rep.budgetMs !== undefined) {
    lines.push(rep.overBudget.length
      ? red(`✗ ${rep.overBudget.length} call type(s) over the ${fmtMs(rep.budgetMs)} p95 budget`)
      : green(`✓ all hooked calls within the ${fmtMs(rep.budgetMs)} p95 budget`));
  }
  return lines.join("\n");
}


/** Parse "50", "50ms", "0.5s". Returns undefined when invalid. */
export function parseDuration(s: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s)?\s*$/i.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]);
  return m[2]?.toLowerCase() === "s" ? n * 1000 : n;
}
