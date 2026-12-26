#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bench, fmtMs, parseDuration as parseDur, formatReport, HOT_EVENTS, sampleToolInput, type BenchReport } from "./bench.js";
import { ConfigError, loadHooks, type HookSource } from "./config.js";
import { doctor, type Finding } from "./doctor.js";
import { KNOWN_EVENTS, TOOL_EVENTS } from "./events.js";
import { simulate } from "./simulate.js";
import { claudeDir, formatTranscriptReport, parseSince, transcriptReport, type TranscriptReport } from "./transcripts.js";

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

const HELP = `hooktime ${VERSION}: find the Claude Code hooks that slow down every tool call

Usage:
  hooktime [report] [file.jsonl]   real hook timings from your Claude Code transcripts (zero config)
  hooktime bench                   run your hooks against sample tool calls, report p50/p95 per call
  hooktime run <Tool|Event> [arg]  time one call, e.g.  hooktime run Bash "npm test"
  hooktime lint                    config mistakes + slow patterns (npx per call, catch-all matchers)
  hooktime list                    show the hooks that would be benchmarked
  hooktime demo                    report on the sample transcripts bundled with the package

Report options:
      --since <when>      7d, 12h, 2w or a date (default 30d; "all" for everything)
      --here              only sessions of the current project (-p)
      --top <n>           rows to show (default 15)
      --claude-dir <dir>  Claude config dir (default $CLAUDE_CONFIG_DIR or ~/.claude)

Options:
  -p, --project <dir>     project root / CLAUDE_PROJECT_DIR (default: cwd)
  -s, --settings <file>   settings.json or hooks.json to use (repeatable; skips discovery)
      --user              also load ~/.claude/settings.json
  -n, --runs <n>          measured runs per call (default 5, plus 1 warm-up)
  -b, --budget <ms>       exit 1 if any hook (report) / call (bench) p95 exceeds this, e.g. 50ms;
                          with no data to judge (no transcripts / no hooks) it also exits 1
      --allow-empty       with --budget: pass when there is no data
  -e, --event <name>      events to bench (repeatable/comma list; default ${HOT_EVENTS.join(",")})
      --all-events        bench every configured event (Stop, SessionStart... hooks may have side effects)
  -t, --tool <name>       only these tools (repeatable/comma list), e.g. -t Bash,Edit,mcp__github__x
      --timeout <ms>      cap each hook's runtime (default 30000)
      --json              machine-readable output
      --no-color
  -h, --help / -v, --version

bench and run really execute your hooks. Sample file paths point at <project>/.hooktime-sample/ (never created).
Exit codes: 0 ok · 1 over budget / lint errors · 2 usage or config error`;

interface Opts {
  cmd: string;
  project: string;
  settings: string[];
  user: boolean;
  runs: number;
  budget?: number;
  allowEmpty: boolean;
  events: string[];
  allEvents: boolean;
  tools: string[];
  timeout: number;
  json: boolean;
  color: boolean;
  rest: string[];
  since?: Date;
  here: boolean;
  sinceAll: boolean;
  top: number;
  claudeDir?: string;
}

class UsageError extends Error {}

function parseDuration(v: string): number {
  const n = parseDur(v);
  if (n === undefined) throw new UsageError(`invalid duration "${v}" (use e.g. 50, 50ms or 0.5s)`);
  return n;
}

function list(v: string): string[] {
  return v.split(",").map((x) => x.trim()).filter(Boolean);
}

function parseArgs(argv: string[]): Opts {
  const o: Opts = {
    cmd: "report", allowEmpty: false, here: false, sinceAll: false, top: 15, project: process.cwd(), settings: [], user: false, runs: 5, events: [], allEvents: false, tools: [],
    timeout: 30_000, json: false, color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR, rest: [],
  };
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i]!;
    let inline: string | undefined;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const val = () => {
      if (inline !== undefined) return inline;
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case "-h": case "--help": o.cmd = "help"; break;
      case "-v": case "--version": o.cmd = "version"; break;
      case "-p": case "--project": o.project = resolve(val()); break;
      case "-s": case "--settings": o.settings.push(val()); break;
      case "--user": o.user = true; break;
      case "-n": case "--runs": {
        const n = Number(val());
        if (!Number.isInteger(n) || n < 1 || n > 1000) throw new UsageError("--runs must be an integer from 1 to 1000");
        o.runs = n;
        break;
      }
      case "-b": case "--budget": o.budget = parseDuration(val()); break;
      case "-e": case "--event": o.events.push(...list(val())); break;
      case "--all-events": o.allEvents = true; break;
      case "-t": case "--tool": o.tools.push(...list(val())); break;
      case "--timeout": {
        const t = parseDuration(val());
        if (t <= 0) throw new UsageError("--timeout must be greater than 0");
        o.timeout = t;
        break;
      }
      case "--json": o.json = true; break;
      case "--since": {
        const v = val();
        if (v === "all") {
          o.sinceAll = true;
          break;
        }
        const d = parseSince(v);
        if (!d) throw new UsageError(`invalid --since "${v}" (use e.g. 7d, 12h, 2w or 2026-01-31)`);
        o.since = d;
        break;
      }
      case "--here": o.here = true; break;
      case "--allow-empty": o.allowEmpty = true; break;
      case "--top": {
        const n = Number(val());
        if (!Number.isInteger(n) || n < 1) throw new UsageError("--top must be a positive integer");
        o.top = n;
        break;
      }
      case "--claude-dir": o.claudeDir = resolve(val()); break;
      case "--no-color": o.color = false; break;
      case "--": pos.push(...argv.slice(i + 1)); i = argv.length; break;
      default:
        if (a.startsWith("-") && a !== "-") throw new UsageError(`unknown option ${a}`);
        pos.push(argv[i]!);
    }
  }
  if (o.cmd !== "help" && o.cmd !== "version" && pos.length) {
    const c = pos[0]!;
    if (["report", "bench", "run", "lint", "list", "demo"].includes(c)) {
      o.cmd = c;
      pos.shift();
    } else if (!c.endsWith(".jsonl")) throw new UsageError(`unknown command "${c}" (try: report, bench, run, lint, list, demo)`);
  }
  for (const e of o.events) {
    if (!KNOWN_EVENTS.has(e)) throw new UsageError(`unknown event "${e}"`);
  }
  o.rest = pos;
  return o;
}

function load(o: Opts): HookSource[] {
  return loadHooks({ projectDir: o.project, ...(o.settings.length ? { files: o.settings.map((f) => resolve(f)) } : {}), includeUser: o.user });
}

function events(o: Opts, sources: HookSource[]): string[] {
  if (o.events.length) return o.events;
  if (o.allEvents) return [...new Set(sources.flatMap((s) => Object.keys(s.hooks)))].filter((e) => KNOWN_EVENTS.has(e));
  return [...HOT_EVENTS];
}

function jsonReport(r: BenchReport): unknown {
  return {
    runs: r.runs, sources: r.sources, baseline: r.baseline, budgetMs: r.budgetMs, overBudget: r.overBudget.map((x) => x.label),
    untouched: r.untouched,
    results: r.results.map((x) => ({
      event: x.scenario.event, tools: x.tools, label: x.label, wall: x.wall, overBudget: x.overBudget,
      hooks: x.handlers.map((h) => ({ command: h.label, source: h.source, scope: h.scope, matcher: h.matcher, async: h.async, errors: h.errors, interpreter: h.interpreter, ...h.timing })),
    })),
  };
}

function jsonTranscript(r: TranscriptReport): unknown {
  return { ...r, overBudget: r.overBudget.map((s) => s.command), stats: r.stats.map((s) => ({ ...s, ...s.timing, timing: undefined })) };
}

/** With --budget, "no data" must not look like "all hooks are fast" to a CI gate. */
function emptyGate(o: Opts, what: string, err: (s: string) => void): number {
  if (o.budget === undefined || o.allowEmpty) return 0;
  err(`hooktime: --budget was given but ${what}, so there is nothing to check; failing. Pass --allow-empty to accept this.`);
  return 1;
}

const DEMO_DIR = fileURLToPath(new URL("../demo/claude", import.meta.url));

async function cmdReport(o: Opts, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const explicit = o.rest.map((f) => resolve(f));
  for (const f of explicit) {
    if (!existsSync(f)) throw new UsageError(`transcript file not found: ${f}`);
  }
  const since = o.since ?? (explicit.length || o.sinceAll ? undefined : new Date(Date.now() - 30 * 86400e3));
  const rep = await transcriptReport({
    root: o.claudeDir ?? claudeDir(),
    ...(explicit.length ? { files: explicit } : {}),
    ...(o.here ? { project: o.project } : {}),
    ...(since ? { since } : {}),
    ...(o.budget !== undefined ? { budgetMs: o.budget } : {}),
  });
  out(o.json ? JSON.stringify(jsonTranscript(rep), null, 2) : formatTranscriptReport(rep, { color: o.color, top: o.top }));
  if (rep.records === 0) return emptyGate(o, "no hook runs were found in the transcripts", err);
  return rep.overBudget.length ? 1 : 0;
}

async function cmdBench(o: Opts, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const sources = load(o);
  if (sources.length === 0) {
    out(o.json ? JSON.stringify({ results: [], sources: [] }) : "hooktime: no hook configuration found (looked for .claude/settings.json, .claude/settings.local.json; use --user or -s)");
    return emptyGate(o, "no hook configuration was found", err);
  }
  if (!o.json && process.stderr.isTTY) process.stderr.write(`hooktime: benchmarking ${sources.length} config file(s), ${o.runs} run(s) per call...\n`);
  const rep = await bench({
    sources, projectDir: o.project, runs: o.runs, events: events(o, sources), maxTimeoutMs: o.timeout,
    ...(o.tools.length ? { tools: o.tools } : {}), ...(o.budget !== undefined ? { budgetMs: o.budget } : {}),
  });
  out(o.json ? JSON.stringify(jsonReport(rep), null, 2) : formatReport(rep, { color: o.color }));
  if (rep.results.length === 0) return emptyGate(o, "no configured hook matched the benchmarked events and tools", err);
  return rep.overBudget.length ? 1 : 0;
}

async function cmdRun(o: Opts, out: (s: string) => void): Promise<number> {
  const [target, arg] = o.rest;
  if (!target) throw new UsageError(`usage: hooktime run <Tool|Event> [arg], e.g. run Bash "git push" · run Edit src/a.ts · run UserPromptSubmit "hi"`);
  const sources = load(o);
  let event = "PreToolUse";
  let input: Record<string, unknown>;
  if (KNOWN_EVENTS.has(target)) {
    event = target;
    if (target === "UserPromptSubmit") {
      input = { prompt: arg ?? "hello" };
    } else if (arg) {
      const parsed: unknown = JSON.parse(arg);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new UsageError(`${target} JSON input must be an object`);
      }
      input = parsed as Record<string, unknown>;
    } else {
      input = {};
    }
    if (TOOL_EVENTS.has(target) && !("tool_name" in input)) throw new UsageError(`${target} needs a JSON input with tool_name, or use: hooktime run <Tool> [arg]`);
  } else {
    const ev = o.events[0];
    if (ev) event = ev;
    const sample = sampleToolInput(target, o.project);
    const ti = { ...sample.input };
    if (arg !== undefined) {
      if (target === "Bash" || target === "PowerShell") ti.command = arg;
      else if ("file_path" in ti) ti.file_path = resolve(o.project, arg);
      else if (arg.startsWith("{")) Object.assign(ti, JSON.parse(arg) as object);
    }
    input = { tool_name: target, tool_input: ti, ...(event === "PostToolUse" ? { tool_response: sample.response } : {}) };
  }
  const r = await simulate({ event, input, sources, projectDir: o.project, maxTimeoutMs: o.timeout });
  if (o.json) {
    out(JSON.stringify({ event, input, durationMs: r.durationMs, decision: r.decision, hooks: r.executed.map((x) => ({ command: x.label, outcome: x.outcome, durationMs: x.durationMs, exitCode: x.exitCode })) }, null, 2));
  } else {
    const wait = Math.max(0, ...r.executed.filter((x) => !x.handler.async && !x.handler.asyncRewake).map((x) => x.durationMs ?? 0));
    out(`${event}${target !== event ? ` ${target}` : ""}: ${r.executed.length} hook(s), waits ${fmtMs(wait)}${r.decision ? ` → ${r.decision}` : ""}`);
    for (const x of [...r.executed].sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))) {
      out(`  ${fmtMs(x.durationMs ?? 0).padStart(6)}  ${x.label}${x.outcome !== "success" ? `  [${x.outcome}${x.exitCode !== undefined && x.exitCode !== null ? ` exit ${x.exitCode}` : ""}]` : ""}`);
    }
    const skipped = r.runs.filter((x) => x.outcome === "skipped").length;
    if (skipped) out(`  (${skipped} hook(s) skipped by matcher / if)`);
  }
  return 0;
}

function cmdLint(o: Opts, out: (s: string) => void): number {
  const sources = load(o);
  const findings: Finding[] = doctor(sources, o.project);
  if (o.json) out(JSON.stringify(findings, null, 2));
  else if (!findings.length) out(`hooktime lint: no problems in ${sources.length} config file(s)`);
  else {
    for (const f of findings) out(`${f.severity.padEnd(7)} ${f.code.padEnd(16)} ${f.file} ${f.at}\n        ${f.message}`);
    const errs = findings.filter((f) => f.severity === "error").length;
    out(`\n${errs} error(s), ${findings.length - errs} other finding(s)`);
  }
  return findings.some((f) => f.severity === "error") ? 1 : 0;
}

function cmdList(o: Opts, out: (s: string) => void): number {
  const sources = load(o);
  if (o.json) {
    out(JSON.stringify(sources, null, 2));
    return 0;
  }
  if (!sources.length) out("hooktime: no hook configuration found");
  for (const s of sources) {
    out(`${s.file} (${s.scope})`);
    for (const [ev, groups] of Object.entries(s.hooks)) {
      for (const g of groups) for (const h of g.hooks) out(`  ${ev.padEnd(18)} ${(g.matcher ?? "*").padEnd(16)} ${h.command ?? h.url ?? h.type}${h.if ? `  if ${h.if}` : ""}${h.async ? "  (async)" : ""}`);
    }
  }
  return 0;
}

async function main(argv: string[], out: (s: string) => void = (s) => console.log(s), err: (s: string) => void = (s) => console.error(s)): Promise<number> {
  try {
    const o = parseArgs(argv);
    switch (o.cmd) {
      case "help": out(HELP); return 0;
      case "version": out(VERSION); return 0;
      case "run": return await cmdRun(o, out);
      case "lint": return cmdLint(o, out);
      case "list": return cmdList(o, out);
      case "bench": return await cmdBench(o, out, err);
      case "demo": {
        if (o.rest.length) throw new UsageError("demo takes no file arguments");
        if (!o.json) out("(demo: sample transcripts bundled with the hooktime package)\n");
        const d: Opts = { ...o, claudeDir: DEMO_DIR, sinceAll: true };
        delete d.since;
        return await cmdReport(d, out, err);
      }
      default: return await cmdReport(o, out, err);
    }
  } catch (e) {
    if (e instanceof UsageError || e instanceof ConfigError || e instanceof SyntaxError) {
      err(`hooktime: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

main(process.argv.slice(2)).then(
  (c) => { process.exitCode = c; },
  (e: unknown) => { console.error(`hooktime: ${(e as Error).message}`); process.exitCode = 2; },
);
