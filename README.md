# hooktime

**Find the Claude Code hooks that slow down every tool call.** Unlike [clooks](https://www.npmjs.com/package/@mauribadnights/clooks), a daemon that makes hooks faster without measuring them, hooktime measures each hook's real latency and gates CI on it.

Every `PreToolUse` hook runs, and is waited on, before *every* matching tool call. A guard that runs `node` costs 50 to 100 ms of interpreter startup. A formatter run through `npx` costs 300 ms to 1 s. Across a session of 500 tool calls that adds up to minutes of an agent sitting idle. `hooktime` shows you where the time goes:

Here is the output on the sample transcripts that ship with the package (`hooktime demo`). Run it with no arguments to read your own `~/.claude`:

```console
$ npx hooktime demo
(demo: sample transcripts bundled with the hooktime package)

hooktime: 8 hook runs in 3 session(s), 5.77s spent in hooks

event              hook                                              runs    p50    p95    max   total
Stop               npm test --silent                                    1  4.20s  4.20s  4.20s   4.20s
PostToolUse        npx prettier --write "$FILE"                         1  900ms  900ms  900ms   900ms  1 non-zero exit
PreToolUse         node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard...     4  150ms  180ms  180ms   630ms
UserPromptSubmit   ./inject.sh                                          1   30ms   30ms   30ms    30ms
SessionStart       cat .claude/context.md                               1   12ms   12ms   12ms    12ms

Biggest cost: npm test --silent on Stop: 4.20s over 1 runs (4.20s median).
```

## Why it's new

Claude Code already writes a `durationMs` for every hook run into your session transcripts (`~/.claude/projects/*/*.jsonl`). Nothing reads it back. People who notice the slowdown end up timing hooks by hand with `time echo '{…}' | ./hook.sh`, or rewrite their hooks around a daemon. `hooktime` gives you three views:

| | |
|---|---|
| `hooktime` (report) | **Zero config.** Real per-hook p50/p95/max/total from your transcripts. Covers every project, the last 30 days and subagent transcripts, and skips the entries that resumed sessions copy over. |
| `hooktime bench` | Runs **your current hook config** against sample tool calls (Bash, Read, Edit, Write, Grep, Glob, WebFetch, Agent, MCP tools named in matchers…). It honours matchers, `if` rules, `async`, plugin hooks and deduplication, and reports what each call waits for (the slowest synchronous hook, since hooks run in parallel). It also measures your machine's node/python startup cost so you can see how much of a hook's time is interpreter startup. |
| `hooktime lint` | Config mistakes that silently disable hooks, plus slow patterns: `npx` / `pnpm dlx` / `bunx` on every call, and synchronous catch-all `PreToolUse` / `PostToolUse` hooks with no matcher or `if`. |

`hooktime` (report) and `bench` support `--budget 50ms` (exit 1 when any p95 is over it), and every command supports `--json`, so a repo can gate on it in CI:

```yaml
- run: npx hooktime bench --budget 100ms --allow-empty   # fail the PR that adds a slow hook; --allow-empty: pass while the repo has no hooks yet
```

Without `--allow-empty`, a gate with nothing to check fails: `--budget` exits 1 with a message when there are no transcripts/hook runs (report) or no configured hooks that match (bench), so a misconfigured CI job can't pass silently. The CI line above keeps `--allow-empty` so it also passes in a repo with no hooks yet. Drop it if your repo should always have hooks.

## Install

```sh
npm i -g hooktime     # or: npx hooktime
```

Node ≥ 18. Zero runtime dependencies.

## Usage

```sh
hooktime                              # report from transcripts, last 30 days, all projects
hooktime --here --since 7d            # just this project, last week
hooktime report path/to/session.jsonl # specific transcripts
hooktime --budget 200ms               # exit 1 if any hook's p95 is over budget (or if there is no data)
hooktime --budget 200ms --allow-empty # ...but pass when there are no transcripts yet
hooktime demo                         # the report on bundled sample transcripts

hooktime bench                        # benchmark .claude/settings*.json (+ plugins) in this repo
hooktime bench --user -n 20           # include ~/.claude/settings.json, 20 runs per call
hooktime bench -t Bash,Edit -e PreToolUse --budget 50ms
hooktime bench --all-events           # also Stop, SessionStart... (these hooks may have side effects)

hooktime run Bash "npm test"          # time one simulated call, per hook
hooktime run Edit src/app.ts -e PostToolUse
hooktime lint                         # config problems + perf lints
hooktime list                         # the hooks that would run
```

`bench` and `run` **really execute your hooks**, the same way Claude Code does: JSON payload on stdin, `CLAUDE_PROJECT_DIR` set, and the same timeouts and matcher semantics. The sample Bash call is `git status`, and the sample file paths point at `<project>/.hooktime-sample/example.ts`, which is never created. If one of your hooks has side effects on every call (for example it posts to a webhook), it will do that here too.

### Library

```ts
import { transcriptReport, bench, loadHooks } from "hooktime";

const rep = await transcriptReport({ since: new Date(Date.now() - 7 * 864e5), budgetMs: 100 });
for (const s of rep.stats) console.log(s.event, s.command, s.timing.p95);

const b = await bench({ sources: loadHooks({ projectDir: "." }), projectDir: ".", runs: 5 });
```

## Compared to

| | what it does | how hooktime differs |
|---|---|---|
| Timing by hand (`time ./hook.sh < payload.json`) | one hook, one payload | every hook, the real payload shape, matchers/`if` applied, p50/p95 |
| [clooks](https://www.npmjs.com/package/@mauribadnights/clooks) | a persistent daemon that runs hooks to avoid spawn cost ([anthropics/claude-code#39391](https://github.com/anthropics/claude-code/issues/39391)) | hooktime *measures*; it tells you whether you need something like clooks, and which hook to fix first. They complement each other. |
| [waitdeadai/hookbench](https://github.com/waitdeadai/hookbench) | benchmarks safety hooks for catch rate / false positives | hooktime measures latency, not correctness |
| `claude --debug` | logs individual hook runs as they happen | hooktime aggregates across sessions and projects, and gates CI |

## How it works

* **report** streams each transcript line by line and only JSON-parses lines that mention `durationMs`. It reads `attachment` entries that carry `hookEvent`/`hookName`/`command`/`durationMs`/`exitCode` (for example `hook_success`) and `system`/`stop_hook_summary` entries (`hookInfos[].durationMs`). It groups by event and command. Lines it does not recognise are skipped, never fatal.
* **bench** uses a faithful re-implementation of Claude Code's hook dispatch. That covers exact-list vs. regex matchers, `if` permission rules (with Bash compound commands split), shell vs. exec form, default timeouts and `async`. It runs one warm-up run and N measured runs per call type, then merges call types that ran the identical set of hooks into one row.

## Limitations

* The transcript format is undocumented. hooktime parses the shapes seen in Claude Code 2.1.x transcripts, and a future version could rename fields. Hooks that never record a duration (for example some blocking-error entries) are not counted.
* Codex and other agents are not read yet. `report` covers Claude Code transcripts only.
* `bench` times only `command` hooks. `http`, `prompt`, `agent` and `mcp_tool` hooks are skipped, though they appear in the transcript report. Timings include hooktime's own spawn of `bash`. The baseline line shows that cost (typically 2 to 5 ms).
* Sample inputs are generic. A hook whose cost depends on the input (for example a type check of the edited file) can be faster on the non-existent sample path than on real edits. The transcript report shows the real numbers.

## License

MIT © acus9345
