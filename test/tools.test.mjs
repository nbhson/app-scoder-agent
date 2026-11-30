/**
 * Unit tests cho tools.js — đặc biệt là safePath (path traversal / symlink).
 * Chạy: node --test test/tools.test.mjs (sau khi npm run build)
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync, symlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {getTool} from "../dist/tools/registry.js";
import {toolRunCommand} from "../dist/tools/run-command.js";
import {applyOneEdit} from "../dist/tools/file-edit-common.js";

const TMP = join("/tmp", `scoder-tools-test-${process.pid}`);
const workdir = join(TMP, "workdir");
mkdirSync(join(workdir, "sub"), { recursive: true });

const listFiles = getTool("list_files");
const readFile = getTool("read_file");
const writeFile = getTool("write_file");
const editFile = getTool("edit_file");
const applyPatch = getTool("apply_patch");

const ctx = { workdir, permissionMode: "auto", permissions: undefined };

after(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("safePath — path traversal", () => {
  it("deny: ../ thoát khỏi workdir", async () => {
    const r = await readFile.run(ctx, { path: "../outside.txt" });
    assert.equal(r.ok, false);
    assert.match(r.output, /escapes working directory/i);
  });

  it("deny: absolute path ngoài workdir", async () => {
    const r = await readFile.run(ctx, { path: "/etc/hostname" });
    assert.equal(r.ok, false);
    assert.match(r.output, /escapes working directory/i);
  });

  it("deny: đường dẫn trông hợp lệ nhưng chứa .. ở giữa", async () => {
    const r = await readFile.run(ctx, { path: "sub/../../etc/passwd" });
    assert.equal(r.ok, false);
  });
});

// Windows chỉ tạo được symlink khi có quyền (admin hoặc Developer Mode) — dò trước, thiếu quyền thì skip.
const canSymlink = (() => {
  try {
    const probe = join(TMP, "symlink-probe");
    writeFileSync(probe, "x");
    symlinkSync(probe, join(TMP, `symlink-probe-link-${process.pid}`));
    return true;
  } catch {
    return false;
  }
})();

describe("safePath — symlink escape", () => {
  it("deny: ghi qua symlink trỏ ra ngoài workdir", { skip: !canSymlink && "Windows: cần admin/Developer Mode để tạo symlink" }, async () => {
    // Tạo file ngoài workdir + symlink bên trong trỏ ra đó
    const outside = join(TMP, "outside.txt");
    writeFileSync(outside, "original");
    symlinkSync(outside, join(workdir, "evil-link"));

    const r = await writeFile.run(ctx, { path: "evil-link", content: "PWNED" });
    assert.equal(r.ok, false, "write qua symlink phải bị chặn");
    assert.match(r.output, /escapes working directory/i);
    assert.equal(readFileSync(outside, "utf8"), "original", "file ngoài không bị ghi");
  });
});

describe("read_file — size cap", () => {
  it("deny: file > 2MB với gợi ý dùng grep/head", async () => {
    const big = join(workdir, "big.txt");
    writeFileSync(big, "x".repeat(3 * 1024 * 1024));
    const r = await readFile.run(ctx, { path: "big.txt" });
    assert.equal(r.ok, false);
    assert.match(r.output, /limit 2MB/);
    assert.match(r.output, /grep|head|tail/);
  });

  it("deny: read_file trên directory", async () => {
    const r = await readFile.run(ctx, { path: "sub" });
    assert.equal(r.ok, false);
    assert.match(r.output, /is a directory/);
  });
});

describe("write_file / edit_file", () => {
  it("write_file tạo file + parent dirs, trả số dòng", async () => {
    const r = await writeFile.run(ctx, { path: "sub/deep/new.txt", content: "a\nb\nc" });
    assert.equal(r.ok, true);
    assert.match(r.output, /Wrote 3 lines/);
  });

  it("edit_file: old_string không tồn tại -> error rõ ràng", async () => {
    const r = await editFile.run(ctx, { path: "sub/deep/new.txt", old_string: "KHONGCO", new_string: "x" });
    assert.equal(r.ok, false);
    assert.match(r.output, /not found/);
  });

  it("edit_file: old_string xuất hiện 2 lần -> yêu cầu context nhiều hơn", async () => {
    const p = "sub/dup.txt";
    await writeFile.run(ctx, { path: p, content: "same\nsame\n" });
    const r = await editFile.run(ctx, { path: p, old_string: "same", new_string: "diff" });
    assert.equal(r.ok, false);
    assert.match(r.output, /matches 2 locations/);
  });

  it("edit_file: new_string chứa $-pattern ($&, $`, $') -> chèn LITERAL không interpolate", async () => {
    const p = "sub/dollar.txt";
    await writeFile.run(ctx, { path: p, content: "echo PLACEHOLDER\n" });
    // $& và $' là special replacement patterns — phải được chèn nguyên văn
    const r = await editFile.run(ctx, {
      path: p,
      old_string: "echo PLACEHOLDER",
      new_string: "echo '$&' $` $' $1",
    });
    assert.equal(r.ok, true);
    assert.equal(
      readFileSync(join(workdir, "sub/dollar.txt"), "utf8"),
      "echo '$&' $` $' $1\n",
      "literal $-patterns phải giữ nguyên, không bị interpolate",
    );
  });

  it("edit_file fuzzy: whitespace drift (indent/trailing) still matches", async () => {
    const p = "sub/fuzzy.txt";
    await writeFile.run(ctx, { path: p, content: "  const x   = 1;\n  const y=2;\n" });
    // old_string thiếu chính xác (khác indent + khoảng trắng) → fuzzy fallback
    const r = await editFile.run(ctx, {
      path: p,
      old_string: "const x = 1;",
      new_string: "let x = 3;",
    });
    assert.equal(r.ok, true, `expected fuzzy match, got: ${r.output}`);
    assert.match(r.output, /fuzzy whitespace match/);
    assert.equal(readFileSync(join(workdir, "sub/fuzzy.txt"), "utf8"), "  let x = 3;\n  const y=2;\n");
  });

  it("edit_file fuzzy: ambiguous whitespace matches are refused, not guessed", async () => {
    const p = "sub/fuzzy-ambig.txt";
    // Exact "const x = 1;" absent (6 vs 2 spaces) → only fuzzy matches, and they're ambiguous
    await writeFile.run(ctx, { path: p, content: "const x      = 1;\n\tconst x  = 1;\n" });
    const r = await editFile.run(ctx, {
      path: p,
      old_string: "const x = 1;",
      new_string: "const y = 9;",
    });
    assert.equal(r.ok, false);
    assert.match(r.output, /tolerant matches|disambiguate/);
  });
});

describe("fuzzy edit — P-perf-hang (irregexp backtracking freeze)", () => {
  // Hiện trường (session 20261130-232528-60ef, model local): old_string lệch khớp
  // ở giữa file → regex `\s+`-per-char cũ explore 2^(ws-run) cách split, TUI treo
  // vô hạn (sample(): 100% main-thread trong RegExp::Exec). Scanner mới: <50ms.
  it("dense-whitespace old_string that fails mid-pattern returns fast (no hang)", () => {
    const indented = Array.from({ length: 40 }, (_, i) => " ".repeat(12) + `step_${i} = calc(${i})`).join("\n");
    const oldString = indented;
    const mutated = indented.slice(0, indented.length >> 1) + "XXXX_CHANGED_XXXX" + indented.slice((indented.length >> 1) + 18);
    const content = "noise\n".repeat(200) + mutated + "\nfooter\n";
    assert.equal(content.indexOf(oldString), -1, "must force the fuzzy path");
    const t = performance.now();
    const r = applyOneEdit(content, "x.py", oldString, "X");
    const ms = performance.now() - t;
    assert.equal(r.ok, false);
    assert.match(r.error, /not found/);
    assert.ok(ms < 2000, `fuzzy scan took ${ms.toFixed(0)}ms — backtracking regression?`);
  });

  it("600-char whitespace runs on both sides complete instantly", () => {
    const oldString = "def f(" + " ".repeat(300) + "):\n    " + "x".repeat(50) + " " + " ".repeat(300) + "pass";
    const content = "def f(" + "\t".repeat(600) + "):\n    " + "x".repeat(50) + "\n".repeat(600) + "pass";
    const t = performance.now();
    const r = applyOneEdit(content, "e.py", oldString, "Y");
    assert.ok(r.ok && r.fuzzy, `expected fuzzy success, got ${JSON.stringify(r).slice(0, 120)}`);
    assert.ok(performance.now() - t < 2000);
  });

  it("semantics kept: N ws chars in old_string need a ≥N run; greedy span like the old regex", () => {
    // "a  b" (2 ws) không khớp "a b" (1 ws) — như `\s+\s+` cũ
    const miss = applyOneEdit("x a b y", "f.txt", "a  b", "Z");
    assert.equal(miss.ok, false);
    assert.match(miss.error, /not found/);
    // khớp tham lam: span = "a" + cả run ws greedy + "b" → "a \t\n  b" ≡ "Z"
    const hit = applyOneEdit("head a \t\n  b tail", "f.txt", "a b", "Z");
    assert.ok(hit.ok && hit.fuzzy);
    assert.equal(hit.content, "head Z tail");
  });
});

describe("apply_patch — multi-hunk atomic edits", () => {
  it("applies multiple edits in one write, sequentially", async () => {
    const p = "sub/patch.txt";
    await writeFile.run(ctx, { path: p, content: "alpha\nbeta\ngamma\n" });
    const r = await applyPatch.run(ctx, {
      path: p,
      edits: [
        { old_string: "alpha", new_string: "ALPHA" },
        // depends on edit #1 having run first
        { old_string: "ALPHA\nbeta", new_string: "ALPHA\nBETA" },
        { old_string: "gamma", new_string: "GAMMA" },
      ],
    });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /Applied 3 edits/);
    assert.equal(readFileSync(join(workdir, p), "utf8"), "ALPHA\nBETA\nGAMMA\n");
    assert.ok(r.diff, "phải trả diff để TUI hiển thị");
    assert.match(r.diff.text, /-alpha/);
    assert.match(r.diff.text, /\+ALPHA/);
  });

  it("is atomic: a failing edit leaves the file untouched", async () => {
    const p = "sub/patch-atomic.txt";
    await writeFile.run(ctx, { path: p, content: "one\ntwo\n" });
    const r = await applyPatch.run(ctx, {
      path: p,
      edits: [
        { old_string: "one", new_string: "ONE" },
        { old_string: "NOT_THERE", new_string: "x" },
      ],
    });
    assert.equal(r.ok, false);
    assert.match(r.output, /edit #2\/2 failed/);
    assert.match(r.output, /No changes written/);
    assert.equal(readFileSync(join(workdir, p), "utf8"), "one\ntwo\n", "file phải giữ nguyên");
  });

  it("refuses an ambiguous old_string without writing", async () => {
    const p = "sub/patch-dup.txt";
    await writeFile.run(ctx, { path: p, content: "same\nsame\n" });
    const r = await applyPatch.run(ctx, {
      path: p,
      edits: [{ old_string: "same", new_string: "diff" }],
    });
    assert.equal(r.ok, false);
    assert.match(r.output, /matches 2 locations/);
    assert.equal(readFileSync(join(workdir, p), "utf8"), "same\nsame\n");
  });

  it("supports fuzzy whitespace matching inside a patch", async () => {
    const p = "sub/patch-fuzzy.txt";
    await writeFile.run(ctx, { path: p, content: "  const x   = 1;\n" });
    const r = await applyPatch.run(ctx, {
      path: p,
      edits: [{ old_string: "const x = 1;", new_string: "const x = 2;" }],
    });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /1 fuzzy whitespace match/);
    assert.equal(readFileSync(join(workdir, p), "utf8"), "  const x = 2;\n");
  });

  it("rejects empty edits, missing files, and path escapes", async () => {
    const empty = await applyPatch.run(ctx, { path: "sub/patch.txt", edits: [] });
    assert.equal(empty.ok, false);
    assert.match(empty.output, /non-empty array/);

    const missing = await applyPatch.run(ctx, {
      path: "sub/does-not-exist.txt",
      edits: [{ old_string: "a", new_string: "b" }],
    });
    assert.equal(missing.ok, false);
    assert.match(missing.output, /cannot read/);

    const escape = await applyPatch.run(ctx, {
      path: "../outside.txt",
      edits: [{ old_string: "a", new_string: "b" }],
    });
    assert.equal(escape.ok, false);
    assert.match(escape.output, /escapes working directory/);
  });
});

describe("list_files", () => {
  it("liệt kê + bỏ qua node_modules/.git/dist", async () => {
    mkdirSync(join(workdir, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(workdir, ".git"), { recursive: true });
    writeFileSync(join(workdir, "node_modules/pkg/index.js"), "x");
    writeFileSync(join(workdir, "visible.txt"), "x");
    const r = await listFiles.run(ctx, {});
    assert.equal(r.ok, true);
    assert.match(r.output, /visible\.txt/);
    assert.doesNotMatch(r.output, /node_modules\/pkg/);
    assert.doesNotMatch(r.output, /\.git\//);
  });
});

describe("toolRunCommand (async spawn)", () => {
  it("exit 0 -> ok=true, có stdout", async () => {
    const r = await toolRunCommand(workdir, { command: "echo hello" });
    assert.equal(r.ok, true);
    assert.match(r.output, /\(exit 0\)/);
    assert.match(r.output, /echo hello/);
  });

  it("exit != 0 -> ok=false, có stderr", async () => {
    const r = await toolRunCommand(workdir, { command: "echo err >&2; exit 3" });
    assert.equal(r.ok, false);
    assert.match(r.output, /\(exit 3\)/);
    assert.match(r.output, /--- stderr ---/);
    assert.match(r.output, /err/);
  });

  it("timeout_secs=1 -> lệnh treo bị kill sau timeout (BUG: execFileSync block)", async () => {
    const r = await toolRunCommand(workdir, { command: "sleep 30", timeout_secs: 1 });
    assert.equal(r.ok, false);
    assert.match(r.output, /timed out after 1s/);
    assert.ok(r.output.includes("sleep 30"), "phải trả về output đã thu được trước khi kill");
  }, 15_000);

  it("abort signal -> lệnh bị giết ngay, trả về 'interrupted by user'", async () => {
    const ac = new AbortController();
    const p = toolRunCommand(workdir, { command: "sleep 30" }, ac.signal);
    setTimeout(() => ac.abort(new DOMException("interrupted", "AbortError")), 300);
    const r = await p;
    assert.equal(r.ok, false);
    assert.match(r.output, /interrupted by user/);
  }, 15_000);

  it("output lớn -> clamp ở MAX_OUTPUT_CHARS", async () => {
    const r = await toolRunCommand(workdir, { command: "yes A | head -c 100000" });
    assert.ok(r.output.length < 100_000, "output phải được truncate");
    assert.match(r.output, /\[truncated/);
  });

  it("không block event loop: Promise.all chạy song song", async () => {
    const t0 = Date.now();
    await Promise.all([
      toolRunCommand(workdir, { command: "sleep 1" }),
      toolRunCommand(workdir, { command: "sleep 1" }),
    ]);
    const elapsed = Date.now() - t0;
    // win32: spawn Git Bash cold-start ~0.5–1.5s nên bound rộng hơn; POSIX giữ 1900ms (phân biệt song song vs tuần tự).
    const limit = process.platform === "win32" ? 4500 : 1900;
    assert.ok(elapsed < limit, `2 lệnh sleep 1s song song phải xong ~1s (thực tế ${elapsed}ms)`);
  }, 10_000);

  describe("toolRunCommand — live output streaming (onOutput)", () => {
    it("onOutput nhận chunk realtime TRƯỚC khi command kết thúc", async () => {
      const chunks = [];
      let firstChunkAt = null;
      const t0 = Date.now();
      const r = await toolRunCommand(
        workdir,
        { command: "for i in 1 2 3; do echo line$i; sleep 0.3; done" },
        undefined,
        (stream, delta) => {
          chunks.push({ stream, delta });
          if (firstChunkAt === null) firstChunkAt = Date.now() - t0;
        },
      );
      assert.equal(r.ok, true);
      assert.ok(chunks.length >= 3, `phải nhận nhiều chunk (thực tế ${chunks.length})`);
      assert.ok(firstChunkAt < 1500, `chunk đầu phải về sớm (sau ${firstChunkAt}ms), không chờ lệnh xong`);
      assert.equal(chunks[0].stream, "stdout");
      assert.equal(chunks.map((c) => c.delta).join(""), "line1\nline2\nline3\n");
      assert.match(r.output, /line1.*line2.*line3/s, "output cuối vẫn đầy đủ");
    });

    it("onOutput phân biệt stdout vs stderr", async () => {
      const sources = [];
      await toolRunCommand(
        workdir,
        { command: "echo out1; echo err1 >&2" },
        undefined,
        (stream, delta) => sources.push([stream, delta]),
      );
      assert.ok(sources.some(([s, d]) => s === "stdout" && /out1/.test(d)));
      assert.ok(sources.some(([s, d]) => s === "stderr" && /err1/.test(d)), "stderr phải được forward");
    });

    it("không có onOutput -> vẫn hoạt động bình thường (backward compatible)", async () => {
      const r = await toolRunCommand(workdir, { command: "echo ok" });
      assert.equal(r.ok, true);
      assert.match(r.output, /\(exit 0\)/);
    });
  });
});
