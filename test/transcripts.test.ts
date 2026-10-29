import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  aggregate, claudeDir, findTranscripts, formatTranscriptReport, parseSince, projectSlug, readTranscript, recordsFromEntry, transcriptReport,
} from "../src/transcripts.js";

const root = join(__dirname, "fixtures", "claude");
const guard = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.mjs"';
// The fixture projects are POSIX paths; on Windows resolve() gives them a drive letter, so their slugs differ.
const posix = process.platform !== "win32";

describe("paths", () => {
  it.runIf(posix)("slugs project dirs like Claude Code", () => {
    expect(projectSlug("/home/dev/my.app_2")).toBe("-home-dev-my-app-2");
  });
  it.runIf(!posix)("slugs Windows project dirs like Claude Code", () => {
    expect(projectSlug("C:\\Users\\dev\\my.app_2")).toBe("C--Users-dev-my-app-2");
  });
  it("honours CLAUDE_CONFIG_DIR", () => {
    expect(claudeDir({ CLAUDE_CONFIG_DIR: "/x/y" })).toBe(resolve("/x/y"));
    expect(claudeDir({})).toMatch(/\.claude$/);
  });
  it("finds transcripts recursively, per project, and handles a missing root", () => {
    const all = findTranscripts({ root });
    expect(all.map((f) => f.slice(root.length).replace(/\\/g, "/"))).toEqual([
      "/projects/-home-dev-app/s1.jsonl", "/projects/-home-dev-app/s1/subagents/agent-a1.jsonl", "/projects/-home-dev-app/s2.jsonl", "/projects/-home-dev-other/s0.jsonl",
    ]);
    if (posix) expect(findTranscripts({ root, project: "/home/dev/other" })).toHaveLength(1);
    expect(findTranscripts({ root, project: "/nope" })).toEqual([]);
    expect(findTranscripts({ root: "/definitely/missing" })).toEqual([]);
    expect(findTranscripts({ root, sinceMs: Date.now() + 86400e3 })).toEqual([]);
  });
});

describe("recordsFromEntry", () => {
  it("reads hook_success attachments", () => {
    const r = recordsFromEntry({ sessionId: "s", timestamp: "t", attachment: { type: "hook_success", hookName: "PreToolUse:Bash", hookEvent: "PreToolUse", command: "x", durationMs: 12, exitCode: 2 } });
    expect(r).toEqual([{ session: "s", file: "", timestamp: "t", event: "PreToolUse", name: "PreToolUse:Bash", command: "x", durationMs: 12, exitCode: 2 }]);
  });
  it("derives the event from hookName and tolerates a missing command", () => {
    const [r] = recordsFromEntry({ attachment: { hookName: "PostToolUse:Write", durationMs: 3 } }, "f", "fallback");
    expect(r).toMatchObject({ event: "PostToolUse", command: "(unknown)", session: "fallback", file: "f" });
  });
  it("reads stop_hook_summary hookInfos", () => {
    const r = recordsFromEntry({ type: "system", subtype: "stop_hook_summary", hookInfos: [{ command: "a", durationMs: 5 }, { command: "b" }, null] });
    expect(r).toEqual([expect.objectContaining({ event: "Stop", command: "a", durationMs: 5 })]);
  });
  it.each([null, 42, "x", {}, { attachment: { type: "file" } }, { attachment: { hookEvent: "Stop", durationMs: "5" } }, { attachment: { hookEvent: "Stop", durationMs: -1 } }, { attachment: { durationMs: 5 } }])(
    "ignores %j", (e) => {
      expect(recordsFromEntry(e)).toEqual([]);
    },
  );
});

describe("readTranscript", () => {
  it("skips junk lines, handles CRLF and de-duplicates resumed entries", async () => {
    const seen = new Set<string>();
    const a = await readTranscript(join(root, "projects/-home-dev-app/s1.jsonl"), seen);
    expect(a.map((r) => r.durationMs)).toEqual([12, 180, 140, 900, 4200]);
    const b = await readTranscript(join(root, "projects/-home-dev-app/s2.jsonl"), seen);
    expect(b.map((r) => r.durationMs)).toEqual([160]);
    expect(b[0]!.session).toBe("s2");
  });
});

describe("aggregate / report", () => {
  it("groups by event + command, sorted by total time", async () => {
    const rep = await transcriptReport({ root, budgetMs: 170 });
    expect(rep).toMatchObject({ files: 4, records: 8, sessions: 3 });
    expect(rep.totalMs).toBe(12 + 180 + 140 + 900 + 4200 + 160 + 150 + 30);
    expect(rep.stats.map((s) => s.command)).toEqual(["npm test --silent", 'npx prettier --write "$FILE"', guard, "./inject.sh", "cat .claude/context.md"]);
    const g = rep.stats.find((s) => s.command === guard)!;
    expect(g).toMatchObject({ event: "PreToolUse", names: ["PreToolUse:Bash", "PreToolUse:Edit", "PreToolUse:Read"], totalMs: 630, sessions: 2, failures: 0 });
    expect(g.timing).toMatchObject({ n: 4, p50: 150, p95: 180, max: 180 });
    expect(rep.stats.find((s) => s.event === "PostToolUse")!.failures).toBe(1);
    expect(rep.overBudget.map((s) => s.event)).toEqual(["Stop", "PostToolUse", "PreToolUse"]);
  });
  it("filters by entry timestamp and project", async () => {
    const rep = await transcriptReport({ root, since: new Date("2026-10-21T00:00:00Z") });
    expect(rep.records).toBe(1);
    expect(rep.stats[0]!.timing.p50).toBe(160);
    if (!posix) return;
    const other = await transcriptReport({ root, project: "/home/dev/other" });
    expect(other.stats.map((s) => s.event)).toEqual(["UserPromptSubmit"]);
  });
  it("formats", async () => {
    const text = formatTranscriptReport(await transcriptReport({ root, budgetMs: 1000 }), { top: 2 });
    expect(text).toMatch(/^hooktime: 8 hook runs in 3 session\(s\), 5\.77s spent in hooks/);
    expect(text).toMatch(/Stop\s+npm test --silent\s+1\s+4\.20s/);
    expect(text).toMatch(/1 non-zero exit/);
    expect(text).toMatch(/\.\.\. 3 more/);
    expect(text).toMatch(/Biggest cost: npm test --silent on Stop/);
    expect(text).toMatch(/✗ 1 hook\(s\) over the 1\.00s p95 budget/);
    expect(text).not.toMatch(/\x1b/);
  });
  it("explains an empty result", async () => {
    const text = formatTranscriptReport(await transcriptReport({ root: "/missing" }));
    expect(text).toMatch(/no hook timings found in 0 transcript/);
  });
  it("aggregate of nothing is empty", () => {
    expect(aggregate([])).toEqual([]);
  });
});

describe("parseSince", () => {
  const now = Date.parse("2026-10-29T00:00:00Z");
  it.each([["7d", "2026-10-22"], ["2w", "2026-10-15"], ["24h", "2026-10-28"], ["2026-01-31", "2026-01-31"]])("%s", (s, day) => {
    expect(parseSince(s, now)!.toISOString().slice(0, 10)).toBe(day);
  });
  it("rejects junk", () => {
    expect(parseSince("soon", now)).toBeUndefined();
  });
});
