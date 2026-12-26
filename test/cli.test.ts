import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const cli = join(root, "dist", "cli.js");
const example = join(root, "examples", "slow-project");
const fixtures = join(root, "test", "fixtures", "claude");
const run = (args: string[], cwd = root) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
const settings = (hooks: unknown) => {
  const d = mkdtempSync(join(tmpdir(), "hooktime-cli-"));
  const f = join(d, "settings.json");
  writeFileSync(f, JSON.stringify({ hooks }));
  return { d, f };
};

beforeAll(() => {
  execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });
});

describe("cli", () => {
  it("benches the example and fails the budget", () => {
    const r = run(["bench", "-n", "2", "--budget", "120ms"], example);
    expect(r.stdout).toMatch(/PreToolUse Bash\s+2\s/);
    expect(r.stdout).toMatch(/slow-guard\.sh/);
    expect(r.stdout).toMatch(/Slowest: PreToolUse Bash/);
    expect(r.stdout).toMatch(/over the 120ms p95 budget/);
    expect(r.status).toBe(1);
  }, 30_000); // spawns every example hook twice: slow on Windows runners
  it("passes a generous budget, with JSON output", () => {
    const r = run(["bench", "-n", "1", "-b", "5s", "--json", "-t", "Bash,Edit"], example);
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout) as { results: { label: string; hooks: { command: string; p50: number }[] }[]; overBudget: string[]; budgetMs: number };
    expect(j.budgetMs).toBe(5000);
    expect(j.overBudget).toEqual([]);
    expect(j.results.map((x) => x.label).sort()).toEqual(["PostToolUse Edit", "PreToolUse Bash", "PreToolUse Edit", "UserPromptSubmit"]);
    expect(j.results.find((x) => x.label === "PreToolUse Bash")!.hooks[0]!.p50).toBeGreaterThan(100);
  });
  it("runs hooks with Git Bash when no usable bash is on PATH", () => {
    if (process.platform !== "win32") return;
    const git = execFileSync("where.exe", ["git"], { encoding: "utf8" }).split(/\r?\n/)[0]!;
    const { f } = settings({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo no >&2; exit 2" }] }] });
    const r = spawnSync(process.execPath, [cli, "run", "Bash", "ls", "-s", f], {
      encoding: "utf8", env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, ProgramFiles: process.env.ProgramFiles, PATH: join(git, "..") },
    });
    expect(r.stdout).toMatch(/→ deny/);
  }, 30_000);
  it("reports on a transcript file without the report command", () => {
    const file = join(fixtures, "projects", "-home-dev-app", "s1.jsonl");
    expect(run([file]).stdout).toBe(run(["report", file]).stdout);
    expect(run([file]).status).toBe(0);
  });
  it("--user reads settings from CLAUDE_CONFIG_DIR", () => {
    const { d, f } = settings({ Stop: [{ hooks: [{ type: "command", command: "echo from-config-dir" }] }] });
    const r = spawnSync(process.execPath, [cli, "list", "--user"], { cwd: d, encoding: "utf8", env: { ...process.env, CLAUDE_CONFIG_DIR: d } });
    expect(r.stdout).toContain(f);
    expect(r.stdout).toContain("from-config-dir");
  });
  it("--event limits events", () => {
    const r = run(["bench", "-n", "1", "-e", "UserPromptSubmit", "--json"], example);
    expect((JSON.parse(r.stdout) as { results: unknown[] }).results).toHaveLength(1);
  });
  it("--all-events includes Stop hooks", () => {
    const { f } = settings({ Stop: [{ hooks: [{ type: "command", command: "true" }] }] });
    expect(run(["bench", "-s", f, "-n", "1"]).stdout).toMatch(/zero added latency/);
    expect(run(["bench", "-s", f, "-n", "1", "--all-events"]).stdout).toMatch(/^Stop\s+1/m);
  });
  it("run times a single call", () => {
    const r = run(["run", "Bash", "npm test"], example);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^PreToolUse Bash: 2 hook\(s\), waits \d+ms/);
    const p = run(["run", "UserPromptSubmit", "hi", "--json"], example);
    expect(JSON.parse(p.stdout)).toMatchObject({ event: "UserPromptSubmit", input: { prompt: "hi" } });
    const e = run(["run", "Edit", "src/a.ts", "-e", "PostToolUse", "--json"], example);
    expect(JSON.parse(e.stdout)).toMatchObject({ event: "PostToolUse", input: { tool_input: { file_path: join(example, "src/a.ts") } } });
  });
  it("lint reports perf findings and exits 1 on errors", () => {
    const { f } = settings({ PreToolUse: [{ hooks: [{ type: "command", command: "npx -y my-guard" }] }], PreToolUser: [] });
    const r = run(["lint", "-s", f]);
    expect(r.stdout).toMatch(/npx-per-call/);
    expect(r.stdout).toMatch(/catch-all/);
    expect(r.stdout).toMatch(/unknown-event[\s\S]*did you mean "PreToolUse"/);
    expect(r.status).toBe(1);
  });
  it("lists hooks", () => {
    const r = run(["list"], example);
    expect(r.stdout).toMatch(/PreToolUse\s+Bash\s+sh/);
  });
  it("handles no config", () => {
    const d = mkdtempSync(join(tmpdir(), "hooktime-empty-"));
    const r = run(["bench", "-p", d]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/no hook configuration found/);
  });
  it.each([
    [["--runs", "0"], /--runs must be/],
    [["--budget", "soon"], /invalid duration/],
    [["-e", "PreToolUser"], /unknown event/],
    [["frobnicate"], /unknown command/],
    [["--wat"], /unknown option/],
    [["run"], /usage: hooktime run/],
    [["bench", "-s", "/nonexistent/settings.json"], /./],
    [["--since", "soon"], /invalid --since/],
    [["--top", "0"], /--top must be/],
    [["--timeout", "0"], /--timeout must be/],
    [["report", "/nonexistent/transcript.jsonl"], /transcript file not found/],
    [["run", "PreToolUse", "null"], /JSON input must be an object/],
    [["run", "PreToolUse", "[]"], /JSON input must be an object/],
  ])("usage error %j", (args, re) => {
    const r = run(args, example);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(re);
  });
  it("report reads transcripts (default command) and gates on budget", () => {
    const r = run(["--claude-dir", fixtures, "--since", "all", "--budget", "1s"]);
    expect(r.stdout).toMatch(/8 hook runs in 3 session/);
    expect(r.status).toBe(1);
    const ok = run(["report", "--claude-dir", fixtures, "--since", "all", "-b", "5s", "--json"]);
    expect(ok.status).toBe(0);
    const j = JSON.parse(ok.stdout) as { records: number; stats: { command: string; p95: number }[] };
    expect(j.records).toBe(8);
    expect(j.stats[0]).toMatchObject({ command: "npm test --silent", p95: 4200 });
  });
  it("report defaults to the last 30 days and accepts explicit files", () => {
    expect(run(["--claude-dir", fixtures]).stdout).toMatch(/no hook timings found|hook runs/);
    const f = join(fixtures, "projects", "-home-dev-other", "s0.jsonl");
    expect(run(["report", f]).stdout).toMatch(/1 hook runs in 1 session/);
    if (process.platform === "win32") return; // the fixture project is a POSIX path
    expect(run(["--claude-dir", fixtures, "--since", "all", "--here", "-p", "/home/dev/other"]).stdout).toMatch(/UserPromptSubmit\s+\.\/inject\.sh/);
  });
  it("help and version", () => {
    expect(run(["--help"]).stdout).toMatch(/hooktime run <Tool\|Event>/);
    expect(run(["-v"]).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("regression (second audit): README CI line works in a repo with no hooks", () => {
  it("every README `hooktime bench --budget` CI line passes with no hook config", () => {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const ci = [...readme.matchAll(/^- run: npx (hooktime bench [^#\n]*)/gm)].map((m) => m[1]!.trim());
    expect(ci.length).toBeGreaterThan(0);
    const dir = mkdtempSync(join(tmpdir(), "hooktime-nohooks-"));
    for (const line of ci) {
      expect(line).toContain("--allow-empty");
      const r = run(line.split(/\s+/).slice(1), dir);
      expect(r.status, `${line}: ${r.stderr}`).toBe(0);
    }
  });
});

describe("regressions (fresh-install audit)", () => {
  const empty = () => mkdtempSync(join(tmpdir(), "hooktime-empty-"));
  it("--budget with no transcripts fails with a clear message; --allow-empty opts out", () => {
    const dir = empty();
    const r = run(["--claude-dir", dir, "--budget", "50ms"], dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--budget was given but no hook runs were found.*--allow-empty/);
    expect(run(["--claude-dir", dir, "--budget", "50ms", "--allow-empty"], dir).status).toBe(0);
    expect(run(["--claude-dir", dir], dir).status).toBe(0); // no budget: just informative
    expect(run(["--claude-dir", fixtures, "--since", "1d", "--budget", "50ms"]).status).toBe(1); // data exists but none recent
  });
  it("bench --budget with no hook config, or no matching hooks, fails unless --allow-empty", () => {
    const dir = empty();
    const a = run(["bench", "--budget", "50ms"], dir);
    expect(a.status).toBe(1);
    expect(a.stderr).toMatch(/no hook configuration was found/);
    expect(run(["bench", "--budget", "50ms", "--allow-empty"], dir).status).toBe(0);
    const { f } = settings({ Stop: [{ hooks: [{ type: "command", command: "true" }] }] });
    const b = run(["bench", "-s", f, "-n", "1", "--budget", "50ms"], dir);
    expect(b.status).toBe(1);
    expect(b.stderr).toMatch(/no configured hook matched/);
    expect(run(["bench", "-s", f, "-n", "1", "--budget", "50ms", "--allow-empty"], dir).status).toBe(0);
  });
  it("demo works from any directory using the sample shipped in the package", () => {
    const dir = empty();
    const r = run(["demo"], dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/8 hook runs in 3 session\(s\)/);
    expect(r.stdout).toMatch(/npm test --silent/);
    expect(run(["demo", "--budget", "1s"], dir).status).toBe(1);
    expect(JSON.parse(run(["demo", "--json"], dir).stdout)).toMatchObject({ records: 8 });
    expect(run(["demo", "x.jsonl"], dir).status).toBe(2);
  });
  it("package.json ships the demo data", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] };
    expect(pkg.files).toContain("demo");
  });
});
