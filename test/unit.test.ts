import { describe, expect, it } from "vitest";
import { splitBash } from "../src/shell.js";
import { bashPatternMatches, evaluateIf, filePatternMatches, globToRegExp, parseRule } from "../src/rules.js";
import { classifyMatcher, matchValueFor, matcherMatches } from "../src/events.js";
import { doctor } from "../src/doctor.js";

describe("splitBash", () => {
  it("splits on separators", () => {
    expect(splitBash("a && b || c; d | e & f\ng")?.commands).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
  });
  it("respects quotes and escapes", () => {
    expect(splitBash(`echo "a && b" 'c; d' e\\;f`)?.commands).toEqual([`echo "a && b" 'c; d' e\\;f`]);
  });
  it("does not split redirections", () => {
    expect(splitBash("make 2>&1 | tee log")?.commands).toEqual(["make 2>&1", "tee log"]);
    expect(splitBash("cmd &> out")?.commands).toEqual(["cmd &> out"]);
  });
  it("extracts command substitutions and backticks", () => {
    const r = splitBash("echo $(rm -rf x) `whoami`")!;
    expect(r.commands).toContain("rm -rf x");
    expect(r.commands).toContain("whoami");
    expect(r.dynamic).toBe(true);
  });
  it("flags $VAR as dynamic", () => {
    expect(splitBash("echo $HOME")!.dynamic).toBe(true);
    expect(splitBash("echo '$HOME'")!.dynamic).toBe(false);
  });
  it("strips leading assignments and subshell parens", () => {
    expect(splitBash("FOO=1 BAR='x y' npm test")?.commands).toEqual(["npm test"]);
    expect(splitBash("(cd a && make)")?.commands).toEqual(["cd a", "make"]);
  });
  it("ignores comments", () => {
    expect(splitBash("ls # && rm -rf /")?.commands).toEqual(["ls"]);
  });
  it("returns undefined on unterminated quotes", () => {
    expect(splitBash(`echo "oops`)).toBeUndefined();
  });
});

describe("permission rules", () => {
  it("parses rules", () => {
    expect(parseRule("Bash(git *)")).toEqual({ tool: "Bash", content: "git *" });
    expect(parseRule("Edit")).toEqual({ tool: "Edit" });
    expect(parseRule("not a rule(")).toBeUndefined();
  });
  it("matches bash patterns", () => {
    expect(bashPatternMatches("git *", "git push")).toBe(true);
    expect(bashPatternMatches("git *", "git")).toBe(true);
    expect(bashPatternMatches("git *", "gitk")).toBe(false);
    // legacy `:*` is the same as ` *`
    expect(bashPatternMatches("npm run test:*", "npm run test --watch")).toBe(true);
    expect(bashPatternMatches("npm run test:*", "npm run test")).toBe(true);
    expect(bashPatternMatches("npm run test:*", "npm run testing")).toBe(false);
    expect(bashPatternMatches("npm:*", "npm install")).toBe(true);
    expect(bashPatternMatches("rm", "rm -rf")).toBe(false);
  });
  it("globs", () => {
    expect(globToRegExp("src/**/*.ts").test("src/a/b/c.ts")).toBe(true);
    expect(globToRegExp("src/**/*.ts").test("src/c.ts")).toBe(true);
    expect(globToRegExp("*.{ts,js}").test("a.js")).toBe(true);
    expect(globToRegExp("?.md").test("ab.md")).toBe(false);
  });
  it("matches file patterns relative to cwd, root and home", () => {
    const ctx = { cwd: "/p/sub", projectDir: "/p" };
    expect(filePatternMatches("*.ts", "/p/sub/deep/x.ts", ctx)).toBe(true);
    expect(filePatternMatches("/src/**", "/p/src/a.ts", ctx)).toBe(true);
    expect(filePatternMatches("/src/**", "/elsewhere/src/a.ts", ctx)).toBe(false);
    expect(filePatternMatches("//etc/**", "/etc/hosts", ctx)).toBe(true);
    expect(filePatternMatches("docs/*.md", "docs/a.md", ctx)).toBe(true);
  });
  it("evaluates if against bash compound commands", () => {
    const ctx = { cwd: "/p", projectDir: "/p" };
    expect(evaluateIf("Bash(rm *)", "Bash", { command: "cd x && rm -rf y" }, ctx).run).toBe(true);
    expect(evaluateIf("Bash(rm *)", "Bash", { command: "ls -la" }, ctx).run).toBe(false);
    expect(evaluateIf("Bash(git push *)", "Bash", { command: "FOO=1 git push" }, ctx).run).toBe(true);
    // unparseable → runs
    expect(evaluateIf("Bash(rm *)", "Bash", { command: `echo "unterminated` }, ctx).run).toBe(true);
    // different tool → does not run
    expect(evaluateIf("Bash(rm *)", "Edit", { file_path: "x" }, ctx).run).toBe(false);
    // tool-only rule
    expect(evaluateIf("Edit", "Edit", { file_path: "x" }, ctx).run).toBe(true);
    expect(evaluateIf("Edit(*.ts)", "Edit", { file_path: "/p/a.ts" }, ctx).run).toBe(true);
    expect(evaluateIf("Edit(*.ts)", "Write", { file_path: "/p/a.ts" }, ctx).run).toBe(false);
    expect(evaluateIf("WebFetch(domain:example.com)", "WebFetch", { url: "https://api.example.com/x" }, ctx).run).toBe(true);
    expect(evaluateIf("WebFetch(domain:example.com)", "WebFetch", { url: "https://evil.com/example.com" }, ctx).run).toBe(false);
  });
});

describe("matchers", () => {
  it("classifies", () => {
    expect(classifyMatcher("PreToolUse", undefined)).toBe("all");
    expect(classifyMatcher("PreToolUse", "*")).toBe("all");
    expect(classifyMatcher("PreToolUse", "Edit|Write")).toBe("exact");
    expect(classifyMatcher("PreToolUse", "mcp__.*")).toBe("regex");
    expect(classifyMatcher("PreToolUse", "(")).toBe("invalid");
    expect(classifyMatcher("FileChanged", ".envrc|.env")).toBe("regex");
  });
  it("exact lists are whole-name and comma/pipe separated", () => {
    expect(matcherMatches("PreToolUse", "Edit|Write", "Write")).toBe(true);
    expect(matcherMatches("PreToolUse", "Edit, Write", "Write")).toBe(true);
    expect(matcherMatches("PreToolUse", "Edit", "NotebookEdit")).toBe(false);
    expect(matcherMatches("PreToolUse", "mcp__memory", "mcp__memory__create")).toBe(false);
  });
  it("regex matchers are unanchored", () => {
    expect(matcherMatches("PreToolUse", "Edit.*", "NotebookEdit")).toBe(true);
    expect(matcherMatches("PreToolUse", "^Edit$", "NotebookEdit")).toBe(false);
    expect(matcherMatches("PreToolUse", "mcp__memory__.*", "mcp__memory__create")).toBe(true);
  });
  it("ignores matchers on events without matcher support", () => {
    expect(matcherMatches("UserPromptSubmit", "nope", undefined)).toBe(true);
    expect(matcherMatches("Stop", "anything", undefined)).toBe(true);
  });
  it("finds the value to match per event", () => {
    expect(matchValueFor("PreToolUse", { tool_name: "Bash" })).toBe("Bash");
    expect(matchValueFor("SessionStart", { source: "resume" })).toBe("resume");
    expect(matchValueFor("Notification", { notification_type: "idle_prompt" })).toBe("idle_prompt");
    expect(matcherMatches("SessionStart", "startup|resume", "clear")).toBe(false);
  });
});

describe("doctor", () => {
  it("does not flag http hooks with different URLs as duplicates", () => {
    const findings = doctor([{
      file: "settings.json",
      scope: "project",
      hooks: {
        PostToolUse: [{
          matcher: "Edit",
          hooks: [
            { type: "http", url: "https://a.example.com/hook" } as never,
            { type: "http", url: "https://b.example.com/hook" } as never,
          ],
        }],
      },
    }]);
    expect(findings.some((f) => f.code === "duplicate")).toBe(false);
  });

  it("finds the script behind quoted variables and before shell operators", () => {
    const codes = (command: string) =>
      doctor([{ file: "settings.json", scope: "project", hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } }], process.cwd())
        .filter((f) => f.code === "missing-script").length;
    expect(codes('"$CLAUDE_PROJECT_DIR"/.claude/hooks/missing.sh')).toBe(1);
    expect(codes('node "$CLAUDE_PROJECT_DIR"/missing.mjs --flag')).toBe(1);
    expect(codes('node "$CLAUDE_PROJECT_DIR"/eslint.config.js')).toBe(0);
    expect(codes("node ./eslint.config.js; echo done")).toBe(0);
    expect(codes("node ./eslint.config.js|cat")).toBe(0);
  });

  it("flags non-finite timeouts", () => {
    const findings = doctor([{
      file: "settings.json",
      scope: "project",
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "true", timeout: Infinity }] }],
      },
    }]);
    expect(findings.some((f) => f.code === "bad-timeout")).toBe(true);
  });

  it("detects unquoted or single-quoted CLAUDE_PROJECT_DIR even when another is quoted", () => {
    const mixed = doctor([{
      file: "settings.json",
      scope: "project",
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: 'echo "$CLAUDE_PROJECT_DIR" $CLAUDE_PROJECT_DIR/extra' }] }],
      },
    }]);
    expect(mixed.some((f) => f.code === "unquoted-path")).toBe(true);

    const singleQuoted = doctor([{
      file: "settings.json",
      scope: "project",
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "node '$CLAUDE_PROJECT_DIR/a.js'" }] }],
      },
    }]);
    expect(singleQuoted.some((f) => f.code === "unquoted-path")).toBe(true);

    const properlyQuoted = doctor([{
      file: "settings.json",
      scope: "project",
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: 'echo "$CLAUDE_PROJECT_DIR"' }] }],
      },
    }]);
    expect(properlyQuoted.some((f) => f.code === "unquoted-path")).toBe(false);
  });
});
