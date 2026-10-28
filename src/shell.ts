/**
 * A small, dependency-free Bash command splitter, good enough to evaluate
 * permission-rule style `if` conditions the way Claude Code describes them:
 * every subcommand of `&&`, `||`, `;`, `|`, `&` and newlines is checked,
 * commands inside `$()` and backticks are checked too, and leading
 * `VAR=value` assignments are stripped.
 */
export interface SplitResult {
  /** Normalized simple commands (whitespace collapsed, assignments stripped). */
  commands: string[];
  /** True when the input contains `$()`, backticks or `$VAR` expansions. */
  dynamic: boolean;
}

/** Returns undefined when the command cannot be parsed (e.g. an unterminated quote). */
export function splitBash(input: string): SplitResult | undefined {
  const commands: string[] = [];
  let dynamic = false;

  const parse = (src: string): boolean => {
    let words: string[] = [];
    let word = "";
    let inWord = false;
    const endWord = () => {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    };
    const endCommand = () => {
      endWord();
      while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift();
      if (words.length > 0) commands.push(words.join(" "));
      words = [];
    };
    let i = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (c === "\\" && i + 1 < src.length) {
        word += c + src[i + 1];
        inWord = true;
        i += 2;
        continue;
      }
      if (c === "'") {
        const end = src.indexOf("'", i + 1);
        if (end < 0) return false;
        word += src.slice(i, end + 1);
        inWord = true;
        i = end + 1;
        continue;
      }
      if (c === '"') {
        let j = i + 1;
        let buf = '"';
        while (j < src.length && src[j] !== '"') {
          if (src[j] === "\\" && j + 1 < src.length) {
            buf += src[j]! + src[j + 1]!;
            j += 2;
            continue;
          }
          if (src[j] === "$" && src[j + 1] === "(") {
            const close = findClose(src, j + 1);
            if (close < 0) return false;
            dynamic = true;
            if (!parse(src.slice(j + 2, close))) return false;
            buf += src.slice(j, close + 1);
            j = close + 1;
            continue;
          }
          if (src[j] === "`") {
            const close = src.indexOf("`", j + 1);
            if (close < 0) return false;
            dynamic = true;
            if (!parse(src.slice(j + 1, close))) return false;
            buf += src.slice(j, close + 1);
            j = close + 1;
            continue;
          }
          if (src[j] === "$" && /[A-Za-z_{]/.test(src[j + 1] ?? "")) dynamic = true;
          buf += src[j]!;
          j++;
        }
        if (j >= src.length) return false;
        word += buf + '"';
        inWord = true;
        i = j + 1;
        continue;
      }
      if (c === "$" && src[i + 1] === "(") {
        const close = findClose(src, i + 1);
        if (close < 0) return false;
        dynamic = true;
        if (!parse(src.slice(i + 2, close))) return false;
        word += src.slice(i, close + 1);
        inWord = true;
        i = close + 1;
        continue;
      }
      if (c === "`") {
        const close = src.indexOf("`", i + 1);
        if (close < 0) return false;
        dynamic = true;
        if (!parse(src.slice(i + 1, close))) return false;
        word += src.slice(i, close + 1);
        inWord = true;
        i = close + 1;
        continue;
      }
      if (c === "$" && /[A-Za-z_{]/.test(src[i + 1] ?? "")) dynamic = true;
      if (c === "&" || c === "|" || c === ";" || c === "\n") {
        // `2>&1` / `>&` redirections are not separators
        if ((c === "&" && (src[i - 1] === ">" || src[i - 1] === "<" || src[i + 1] === ">")) || (c === "|" && src[i - 1] === ">")) {
          word += c;
          inWord = true;
          i++;
          continue;
        }
        endCommand();
        i += (c === "&" || c === "|") && src[i + 1] === c ? 2 : 1;
        continue;
      }
      // subshell delimiters: an unquoted `)` always ends a command; `(` only when it starts one
      if (c === ")" || (c === "(" && !inWord)) {
        endCommand();
        i++;
        continue;
      }
      if (c === " " || c === "\t" || c === "\r") {
        endWord();
        i++;
        continue;
      }
      if (c === "#" && !inWord) {
        // comment until end of line
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      word += c;
      inWord = true;
      i++;
    }
    endCommand();
    return true;
  };

  return parse(input) ? { commands, dynamic } : undefined;
}

/** Index of the `)` closing the `(` at `open`, honoring nesting and quotes. */
function findClose(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}
