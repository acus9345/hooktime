import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { summarize, type Summary } from "./bench.js";

/** One hook execution recorded in a Claude Code session transcript. */
export interface HookRecord {
  /** e.g. "PreToolUse" */
  event: string;
  /** e.g. "PreToolUse:Bash" (Claude Code's hookName: event plus the matched tool/source). */
  name: string;
  command: string;
  durationMs: number;
  exitCode?: number;
  /** ISO timestamp of the transcript entry, when present. */
  timestamp?: string;
  session: string;
  file: string;
}

export interface HookStat {
  event: string;
  command: string;
  /** Distinct hookName values, e.g. ["PreToolUse:Bash", "PreToolUse:Edit"]. */
  names: string[];
  timing: Summary;
  totalMs: number;
  failures: number;
  sessions: number;
  overBudget: boolean;
}

export interface TranscriptReport {
  files: number;
  sessions: number;
  records: number;
  totalMs: number;
  since: string | undefined;
  stats: HookStat[];
  budgetMs: number | undefined;
  overBudget: HookStat[];
}

/** ~/.claude (or $CLAUDE_CONFIG_DIR). */
export function claudeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(homedir(), ".claude");
}

/** Claude Code stores a project's sessions under projects/<path with every non-alphanumeric char replaced by "-">. */
export function projectSlug(dir: string): string {
  return resolve(dir).replace(/[^A-Za-z0-9]/g, "-");
}

export interface FindOptions {
  root?: string;
  /** Only this project directory's sessions. */
  project?: string;
  /** Skip files not modified since this time. */
  sinceMs?: number;
}

/** Transcript files, including subagent transcripts nested in session folders. */
export function findTranscripts(o: FindOptions = {}): string[] {
  const base = join(o.root ?? claudeDir(), "projects");
  if (!existsSync(base)) return [];
  const dirs = o.project ? [join(base, projectSlug(o.project))] : readdirSync(base).map((d) => join(base, d));
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        if (o.sinceMs !== undefined) {
          try {
            if (statSync(p).mtimeMs < o.sinceMs) continue;
          } catch {
            continue;
          }
        }
        out.push(p);
      }
    }
  };
  for (const d of dirs) walk(d, 0);
  return out.sort();
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Extract hook timings from one parsed transcript line. Unknown shapes yield nothing. */
export function recordsFromEntry(entry: unknown, file = "", fallbackSession = ""): HookRecord[] {
  if (!entry || typeof entry !== "object") return [];
  const e = entry as Record<string, unknown>;
  const session = str(e.sessionId) ?? fallbackSession;
  const timestamp = str(e.timestamp);
  const base = { session, file, ...(timestamp ? { timestamp } : {}) };
  const out: HookRecord[] = [];
  // { type: "attachment", attachment: { type: "hook_success", hookName, hookEvent, command, durationMs, exitCode } }
  const a = e.attachment;
  if (a && typeof a === "object") {
    const x = a as Record<string, unknown>;
    const d = num(x.durationMs);
    const name = str(x.hookName);
    const event = str(x.hookEvent) ?? name?.split(":")[0];
    if (d !== undefined && event) {
      const exitCode = num(x.exitCode);
      out.push({ ...base, event, name: name ?? event, command: str(x.command) ?? "(unknown)", durationMs: d, ...(exitCode !== undefined ? { exitCode } : {}) });
    }
  }
  // { type: "system", subtype: "stop_hook_summary", hookInfos: [{ command, durationMs }] }
  if (e.type === "system" && e.subtype === "stop_hook_summary" && Array.isArray(e.hookInfos)) {
    const event = str(e.hookEvent) ?? str(e.hookLabel)?.split(":")[0] ?? "Stop";
    for (const info of e.hookInfos as unknown[]) {
      if (!info || typeof info !== "object") continue;
      const i = info as Record<string, unknown>;
      const d = num(i.durationMs);
      if (d === undefined) continue;
      out.push({ ...base, event, name: event, command: str(i.command) ?? "(unknown)", durationMs: d });
    }
  }
  return out;
}

/** Stream one transcript and collect hook records. Resumed sessions repeat earlier entries; `seen` de-duplicates by uuid. */
export async function readTranscript(file: string, seen: Set<string> = new Set()): Promise<HookRecord[]> {
  const session = file.replace(/^.*[\\/]/, "").replace(/\.jsonl$/, "");
  const out: HookRecord[] = [];
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes("durationMs") || !line.includes("ook")) continue; // cheap prefilter
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const uuid = str((entry as Record<string, unknown>).uuid);
    if (uuid) {
      if (seen.has(uuid)) continue;
      seen.add(uuid);
    }
    out.push(...recordsFromEntry(entry, file, session));
  }
  return out;
}

export function aggregate(records: HookRecord[], budgetMs?: number): HookStat[] {
  const groups = new Map<string, HookRecord[]>();
  for (const r of records) {
    const k = `${r.event}\0${r.command}`;
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  return [...groups.values()].map((g) => {
    const timing = summarize(g.map((r) => r.durationMs));
    return {
      event: g[0]!.event,
      command: g[0]!.command,
      names: [...new Set(g.map((r) => r.name))].sort(),
      timing,
      totalMs: g.reduce((a, r) => a + r.durationMs, 0),
      failures: g.filter((r) => r.exitCode !== undefined && r.exitCode !== 0).length,
      sessions: new Set(g.map((r) => r.session)).size,
      overBudget: budgetMs !== undefined && timing.p95 > budgetMs,
    };
  }).sort((a, b) => b.totalMs - a.totalMs);
}

export interface ReportOptions extends FindOptions {
  /** Explicit transcript files (skips discovery). */
  files?: string[];
  budgetMs?: number;
  /** Only records at/after this time (by entry timestamp, falling back to file mtime filter). */
  since?: Date;
}

export async function transcriptReport(o: ReportOptions = {}): Promise<TranscriptReport> {
  const sinceMs = o.since?.getTime();
  const files = o.files ?? findTranscripts({ ...o, ...(sinceMs !== undefined ? { sinceMs } : {}) });
  const seen = new Set<string>();
  let records: HookRecord[] = [];
  for (const f of files) records.push(...(await readTranscript(f, seen)));
  if (sinceMs !== undefined) records = records.filter((r) => !r.timestamp || Date.parse(r.timestamp) >= sinceMs);
  const stats = aggregate(records, o.budgetMs);
  return {
    files: files.length,
    sessions: new Set(records.map((r) => r.session)).size,
    records: records.length,
    totalMs: records.reduce((a, r) => a + r.durationMs, 0),
    since: o.since?.toISOString(),
    stats,
    budgetMs: o.budgetMs,
    overBudget: stats.filter((s) => s.overBudget),
  };
}

/** "7d", "12h", "30m", or an ISO date. */
export function parseSince(s: string, now = Date.now()): Date | undefined {
  const m = /^(\d+)\s*(d|h|m|w)$/i.exec(s.trim());
  if (m) {
    const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[m[2]!.toLowerCase() as "m" | "h" | "d" | "w"];
    return new Date(now - Number(m[1]) * unit);
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t);
}

export function formatTranscriptReport(rep: TranscriptReport, o: { color?: boolean; top?: number } = {}): string {
  const c = (code: string) => (s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const red = c("31"), green = c("32"), yellow = c("33"), dim = c("2"), bold = c("1");
  const ms = (n: number) => (n >= 60_000 ? `${(n / 60_000).toFixed(1)}m` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 1 : 2)}s` : `${Math.round(n)}ms`);
  const lines: string[] = [];
  const scope = rep.since ? ` since ${rep.since.slice(0, 10)}` : "";
  if (rep.records === 0) {
    lines.push(`hooktime: no hook timings found in ${rep.files} transcript file(s)${scope}.`);
    lines.push(dim("Claude Code records durationMs for each hook run in ~/.claude/projects/*/*.jsonl. Try --since 90d, or `hooktime bench` to measure your current config."));
    return lines.join("\n");
  }
  lines.push(bold(`hooktime: ${rep.records} hook runs in ${rep.sessions} session(s)${scope}, ${ms(rep.totalMs)} spent in hooks`));
  lines.push("");
  const top = rep.stats.slice(0, o.top ?? 15);
  const cmdW = 48;
  lines.push(dim(`${"event".padEnd(18)} ${"hook".padEnd(cmdW)}  runs    p50    p95    max   total`));
  for (const s of top) {
    const cmd = s.command.length > cmdW ? s.command.slice(0, cmdW - 3) + "..." : s.command;
    const col = s.overBudget ? red : rep.budgetMs === undefined && s.timing.p95 > 200 ? red : s.timing.p95 > 50 ? yellow : green;
    const notes: string[] = [];
    if (s.overBudget) notes.push(red(`over ${ms(rep.budgetMs ?? 0)}`));
    if (s.failures) notes.push(yellow(`${s.failures} non-zero exit`));
    lines.push(`${s.event.padEnd(18)} ${cmd.padEnd(cmdW)} ${String(s.timing.n).padStart(5)} ${col(ms(s.timing.p50).padStart(6))} ${col(ms(s.timing.p95).padStart(6))} ${ms(s.timing.max).padStart(6)} ${ms(s.totalMs).padStart(7)}${notes.length ? "  " + notes.join(" ") : ""}`);
  }
  if (rep.stats.length > top.length) lines.push(dim(`... ${rep.stats.length - top.length} more (use --top)`));
  const worst = rep.stats[0]!;
  lines.push("");
  lines.push(`Biggest cost: ${bold(worst.command)} on ${worst.event}: ${ms(worst.totalMs)} over ${worst.timing.n} runs (${ms(worst.timing.p50)} median).`);
  if (rep.budgetMs !== undefined) {
    lines.push(rep.overBudget.length
      ? red(`✗ ${rep.overBudget.length} hook(s) over the ${ms(rep.budgetMs)} p95 budget`)
      : green(`✓ all hooks within the ${ms(rep.budgetMs)} p95 budget`));
  }
  return lines.join("\n");
}
