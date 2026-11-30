import { spawn } from "node:child_process";
import { Utf8Buffer } from "../shared/decode.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DiffResult } from "../workspace/diff.js";
import type { ToolContext, ToolResult, ToolDiff } from "./types.js";
import type { PermissionMode } from "../security/permissions.js";
import { consoleReporter } from "../io/console-reporter.js";

const FORMATTER_TIMEOUT_MS = 30_000;

export function toToolDiff(path: string, diff: DiffResult): ToolDiff | undefined {
  if (!diff.text && !diff.truncated) return undefined;
  return { path, text: diff.text, added: diff.added, removed: diff.removed, truncated: diff.truncated };
}

/** Shared permission/diff gate for file writes. Returns null = approved. */
export async function gateWrite(
  ctx: ToolContext,
  path: string,
  diff: DiffResult,
): Promise<ToolResult | null> {
  const mode: PermissionMode = ctx.permissionMode ?? "auto";

  if (mode === "readonly") {
    if (diff.text) (ctx.reporter ?? consoleReporter).printDiff(diff.text);
    return {
      ok: false,
      output: `ERROR: readonly mode — write to ${path} denied. The diff above is shown for review only; nothing was written.`,
      diff: toToolDiff(path, diff),
    };
  }

  if (mode === "ask" && ctx.permissions) {
    if (diff.text) (ctx.reporter ?? consoleReporter).printDiff(diff.text);
    const allowed = await ctx.permissions.confirmEdit(path, diff.text);
    if (!allowed) {
      return {
        ok: false,
        output: `ERROR: user rejected the write to ${path}. Try a different approach or explain why it is needed.`,
        diff: toToolDiff(path, diff),
      };
    }
  } else if (diff.text && !diff.truncated) {
    (ctx.reporter ?? consoleReporter).printDiff(diff.text);
  } else if (diff.truncated) {
    (ctx.reporter ?? consoleReporter).diffSummary(path, diff.added, diff.removed);
  }

  return null;
}

/**
 * Run the project formatter on a just-written file.
 *
 * P-perf: async (spawn) — `prettier --write` on a cold node_modules takes
 * 0,5–3s; as `spawnSync` it froze the ENTIRE process (TUI paint, SSE, LLM
 * stream parsing) inside the write tool. Same command resolution, same
 * timeout, same notice strings (the old r.error messages were "spawnSync
 * <cmd> …" — normalized back for byte-identical tool output).
 * All callers (write/edit/apply-patch tools) are async and awaited by the
 * tool-executor.
 */
export async function formatFile(ctx: ToolContext, abs: string): Promise<string | null> {
  const fmt = ctx.formatter;
  if (!fmt) return null;
  let cmd: string[];
  if (typeof fmt === "string" && fmt !== "auto") {
    cmd = fmt.startsWith("npm:")
      ? ["npm", "run", fmt.slice(4), "--", abs]
      : [fmt, "--write", abs];
  } else {
    const localBin = (name: string): string | null => {
      const base = join(ctx.workdir, "node_modules", ".bin", name);
      if (process.platform === "win32" && existsSync(`${base}.cmd`)) return `${base}.cmd`;
      if (existsSync(base)) return base;
      return null;
    };
    const prettier = localBin("prettier");
    const biome = localBin("biome");
    const eslint = localBin("eslint");
    if (prettier) cmd = [prettier, "--write", abs];
    else if (biome) cmd = [biome, "format", "--write", abs];
    else if (eslint) cmd = [eslint, "--fix", abs];
    else return null;
  }
  const r = await spawnCapture(cmd[0], cmd.slice(1), {
    cwd: ctx.workdir,
    timeout: FORMATTER_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
  if (r.error) return `formatter notice: ${r.error.split("\n")[0]}`;
  if (r.status !== 0) {
    return `formatter notice: ${cmd[0]} exited ${r.status}\n${(r.stderr ?? r.stdout ?? "").slice(0, 500)}`;
  }
  return null;
}

function spawnCapture(
  file: string,
  args: string[],
  opts: { cwd: string; timeout: number; stdio: ["ignore", "pipe", "pipe"]; shell: boolean },
): Promise<{ status: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((res) => {
    let child;
    try {
      child = spawn(file, args, { ...opts, signal: AbortSignal.timeout(opts.timeout) });
    } catch (err) {
      res({ status: null, stdout: "", stderr: "", error: `spawnSync ${file} ${(err as Error).message}` });
      return;
    }
    // P1-15: decode across chunk boundaries (a formatter printing Vietnamese
    // or emoji used to land U+FFFD when a multi-byte char was split).
    const stdoutBuf = new Utf8Buffer(64_000);
    const stderrBuf = new Utf8Buffer(64_000);
    let spawnError: string | undefined;
    child.stdout?.on("data", (c: Buffer) => {
      stdoutBuf.push(c);
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderrBuf.push(c);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      // Normalize to the sync wording so tool output is byte-identical:
      // AbortSignal.timeout ⇒ AbortError, but spawnSync reported ETIMEDOUT.
      spawnError =
        err.code === "ABORT_ERR"
          ? `spawnSync ${file} ETIMEDOUT`
          : `spawnSync ${file} ${err.message.replace(/^spawn\s/, "spawnSync ")}`;
    });
    child.on("close", (code) => {
      res({ status: code, stdout: stdoutBuf.text, stderr: stderrBuf.text, ...(spawnError ? { error: spawnError } : {}) });
    });
  });
}

/** v2: whitespace-insensitive matching for edit_file fuzzy fallback.
 *
 * P-perf-hang: this used to compile old_string into a regex of `\s+` runs
 * between every char ("\\s+" per whitespace char). Python/JS indentation
 * produces runs of 100+ whitespace chars; on failure V8 explored 2^(run
 * length) whitespace splits per start position and froze the event loop
 * indefinitely (sample() of a live TUI: 5083/5083 main-thread samples inside
 * irregexp RegExp::Exec). The scanner below accepts the SAME language —
 * N consecutive whitespace chars in old_string = `\s+` × N ≡ a run of ≥N ws,
 * literals exact — as a memoized DFS over (token, position) states: distinct
 * states are polynomial, and longest-gap-first iteration reproduces the
 * greedy regex backtracking order, so the matched span is byte-identical.
 */
interface FuzzyToken {
  lit?: string;
  gapMin?: number;
}

function buildFuzzyTokens(oldString: string): FuzzyToken[] {
  const toks: FuzzyToken[] = [];
  let i = 0;
  while (i < oldString.length) {
    if (/\s/.test(oldString[i])) {
      const start = i;
      while (i < oldString.length && /\s/.test(oldString[i])) i++;
      toks.push({ gapMin: i - start }); // `\s+\s+…` (N×) ≡ at least N ws chars
    } else {
      const start = i;
      while (i < oldString.length && !/\s/.test(oldString[i])) i++;
      toks.push({ lit: oldString.slice(start, i) });
    }
  }
  return toks;
}

const isWsAt = (s: string, i: number): boolean => i < s.length && /\s/.test(s[i]);

/** End of the maximal whitespace run starting at i, or i when i is not ws. */
function wsRunEnd(s: string, i: number): number {
  let j = i;
  while (isWsAt(s, j)) j++;
  return j;
}

/**
 * Does the pattern match content from position `start`? Writes the end of the
 * greedy (longest-gap-first, exactly like irregexp backtracking) parse.
 * `memo` must be fresh per call: settled-false states are terminal in the DFS.
 */
function fuzzyMatchAt(
  content: string,
  toks: FuzzyToken[],
  start: number,
  outEnd: { v: number },
  memo: Set<number>,
): boolean {
  const n = content.length;
  const walk = (k: number, pos: number): number | null => {
    if (k === toks.length) return pos;
    const key = pos * 1e9 + k; // (k,pos) state id — an toàn trong phạm vi integer chính xác của double
    if (memo.has(key)) return null;
    memo.add(key);
    const t = toks[k];
    if (t.gapMin !== undefined) {
      const run = wsRunEnd(content, pos) - pos;
      if (run < t.gapMin) return null;
      for (let L = run; L >= t.gapMin; L--) {
        const r = walk(k + 1, pos + L);
        if (r !== null) return r;
      }
      return null;
    }
    const lit = t.lit!;
    if (pos + lit.length > n || !content.startsWith(lit, pos)) return null;
    return walk(k + 1, pos + lit.length);
  };
  const r = walk(0, start);
  if (r === null) return false;
  outEnd.v = r;
  return true;
}

/** Whitespace-tolerant search: first match at/after `from` (end in `outEnd`), or -1. */
function fuzzyFind(content: string, toks: FuzzyToken[], from: number, outEnd: { v: number }): number {
  const n = content.length;
  const first = toks[0];
  for (let i = from; i <= n; i++) {
    // cheap prefilter (the regex engine does the same): first token must fit at i
    if (first.lit !== undefined ? !content.startsWith(first.lit, i) : wsRunEnd(content, i) - i < first.gapMin!) continue;
    if (fuzzyMatchAt(content, toks, i, outEnd, new Set())) return i;
  }
  return -1;
}

type EditOutcome =
  | { ok: true; content: string; fuzzy: boolean }
  | { ok: false; error: string };

/** Apply one exact (or whitespace-tolerant) replacement to in-memory content. */
export function applyOneEdit(
  content: string,
  path: string,
  oldString: string,
  newString: string,
): EditOutcome {
  if (typeof oldString !== "string" || oldString.length === 0) {
    return { ok: false, error: "old_string must be a non-empty string." };
  }
  // P-perf (item 8): occurrence counting via indexOf scan — `split(oldString)`
  // allocated the FULL fragment array (twice the file size in strings) just to
  // count matches, and the fuzzy path materialized every regex match through
  // `[...matchAll]` spread. Error texts below are byte-identical.
  const first = content.indexOf(oldString);
  if (first !== -1) {
    let count = 1;
    for (let idx = first + oldString.length; ;) {
      const next = content.indexOf(oldString, idx);
      if (next === -1) break;
      count++;
      idx = next + oldString.length;
    }
    if (count > 1) {
      return { ok: false, error: `old_string matches ${count} locations in ${path}; include more surrounding context to make it unique.` };
    }
    return { ok: true, content: content.slice(0, first) + newString + content.slice(first + oldString.length), fuzzy: false };
  }
  const toks = buildFuzzyTokens(oldString);
  let count = 0;
  let matchIndex = -1;
  let matchLength = 0;
  const end = { v: 0 };
  for (let idx = 0; ; ) {
    const at = fuzzyFind(content, toks, idx, end);
    if (at === -1) break;
    count++;
    if (count === 1) {
      matchIndex = at;
      matchLength = end.v - at;
    } else break; // only 1 vs 2+ matters — stop scanning (old code spread every match)
    idx = end.v > at ? end.v : at + 1;
  }
  if (count === 0) {
    return { ok: false, error: `old_string not found in ${path}. Read the file again and retry with exact text.` };
  }
  if (count > 1) {
    return { ok: false, error: `old_string not found exactly and ${count} whitespace-tolerant matches exist in ${path}; include more surrounding context to disambiguate.` };
  }
  return {
    ok: true,
    content: content.slice(0, matchIndex) + newString + content.slice(matchIndex + matchLength),
    fuzzy: true,
  };
}
