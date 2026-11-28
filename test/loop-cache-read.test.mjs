/**
 * U4: fuzzy dedupe read_file theo range — nền cho "[OVERLAPPING READ]" trong
 * tool-executor. Tình huống thật (20261128-135232): đọc lines 1–92 của file 125
 * dòng, bước sau đọc lại 1–58 của ĐÚNG file đó ⇒ args khác, cache khoá nguyên
 * văn lọt; coverage map bắt được.
 *
 * Chạy: npm run build && node --test test/loop-cache-read.test.mjs
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../dist/agent.js";
import {
  LoopCallCache,
  parseReadArgs,
  readLinesCovered,
  normalizeReadPath,
} from "../dist/agent/loop-cache.js";

describe("parseReadArgs", () => {
  it("offset/limit mặc định: 1..∞; limit hữu hạn suy ra end khít", () => {
    assert.deepEqual(parseReadArgs('{"path":"a.md"}'), { path: "a.md", start: 1, end: Infinity });
    assert.deepEqual(parseReadArgs('{"path":"a.md","offset":10,"limit":5}'), { path: "a.md", start: 10, end: 14 });
    assert.deepEqual(parseReadArgs('{"limit":5,"path":"./a//b.md"}'), { path: "a/b.md", start: 1, end: 5 });
  });
  it("args hỏng / thiếu path → null (bỏ kiểm tra, không đoán bừa)", () => {
    assert.equal(parseReadArgs(undefined), null);
    assert.equal(parseReadArgs("{oops"), null);
    assert.equal(parseReadArgs('{"offset":2}'), null);
    assert.deepEqual(parseReadArgs('{"path":"a","offset":0}'), { path: "a", start: 1, end: Infinity });
  });
});

describe("readLinesCovered", () => {
  it("không header = cả file đã nằm trong output → ∞", () => {
    assert.equal(readLinesCovered("1: hello\n2: world"), Infinity);
  });
  it("header A–B of N: B<N → B; B===N → ∞ (EOF)", () => {
    assert.equal(readLinesCovered("[lines 1-92 of 125 — x.md]\n..."), 92);
    assert.equal(readLinesCovered("[lines 5-143 of 143 — x.md]\n..."), Infinity);
  });
  it("dính clamp '[truncated' → tin header, không đoán EOF", () => {
    assert.equal(readLinesCovered("[lines 1-9 of 500 — big.md]\n... [truncated 12000 chars]"), 9);
  });
});

describe("LoopCallCache coverage map", () => {
  it("coveredRead: entry chứa trọn được chọn, bản nhỏ nhất thắng", () => {
    const c = new LoopCallCache();
    c.noteRead("a.md", 1, 100, 2, "OUT-wide");
    c.noteRead("a.md", 10, 20, 3, "OUT-narrow");
    const hit = c.coveredRead("a.md", 12, 18);
    assert.equal(hit.output, "OUT-narrow");
    assert.equal(hit.step, 3);
  });
  it("EOF (∞) phủ mọi offset phía sau; range hữu hạn KHÔNG phủ ∞", () => {
    const c = new LoopCallCache();
    c.noteRead("b.md", 1, Infinity, 4, "FULL");
    assert.ok(c.coveredRead("b.md", 50, 60));
    assert.ok(c.coveredRead("b.md", 50, Infinity));
    c.noteRead("c.md", 1, 92, 1, "PART");
    assert.equal(c.coveredRead("c.md", 1, Infinity), null);
    assert.ok(c.coveredRead("c.md", 1, 58)); // vụ thật 20261128-135232
  });
  it("overlapRanges: chỉ phần chồng, không tính entry chứa trọn", () => {
    const c = new LoopCallCache();
    c.noteRead("a.md", 1, 50, 1, "A");
    c.noteRead("a.md", 80, 120, 2, "B");
    const o = c.overlapRanges("a.md", 40, 90);
    assert.deepEqual(o.map((r) => r.step), [1, 2]);
    assert.deepEqual(c.overlapRanges("a.md", 60, 70), []);
    // chứa trọn ⇒ lookup covered, không phải overlap
    assert.deepEqual(c.overlapRanges("a.md", 10, 20).filter((r) => r.step === 1), []);
  });
  it("path chuẩn hoá: ./x và x cùng khoá", () => {
    const c = new LoopCallCache();
    c.noteRead("./a.md", 1, 30, 1, "A");
    assert.ok(c.coveredRead("a.md", 2, 3));
    assert.equal(normalizeReadPath("./x//y.md"), "x/y.md");
  });
  it("reset/invalidate xoá cả reads; cap FIFO theo file", () => {
    const c = new LoopCallCache();
    c.noteRead("a.md", 1, 10, 1, "x");
    c.invalidate("write_file");
    assert.equal(c.coveredRead("a.md", 1, 5), null);
    for (let i = 1; i <= 20; i++) c.noteRead("b.md", i, i, 1, "y");
    assert.equal(c.overlapRanges("b.md", 1, 100).length <= 16, true);
    c.noteRead("c.md", 1, 5, 1, "z");
    c.reset();
    assert.equal(c.coveredRead("c.md", 1, 2), null);
  });
});

describe("U4 integration — Agent run với read_file chồng range", () => {
  const wd = mkdtempSync(join(tmpdir(), "sc-overlap-"));
  writeFileSync(join(wd, "f.md"), Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"));
  after(() => rmSync(wd, { recursive: true, force: true }));

  const queue = [
    { tool_calls: [{ id: "1", name: "read_file", arguments: JSON.stringify({ path: "f.md", offset: 1, limit: 10 }) }] },
    { tool_calls: [{ id: "2", name: "read_file", arguments: JSON.stringify({ path: "f.md", offset: 8, limit: 10 }) }] },
    { tool_calls: [{ id: "3", name: "read_file", arguments: JSON.stringify({ path: "f.md", offset: 9, limit: 2 }) }] },
    { content: "xong <<CHAT_DONE>>", tool_calls: [] },
  ];

  it("overlap một phần → [OVERLAP:]; bị phủ trọn → [OVERLAPPING READ:] serve cache, không chạy tool", async () => {
    let step = 0;
    const client = {
      model: "m",
      lastPartialToolCalls: [],
      setModel() {},
      async chat() {
        const q = queue[Math.min(step, queue.length - 1)];
        step++;
        return {
          message: { role: "assistant", content: q.content ?? "", tool_calls: q.tool_calls ?? [] },
          usage: { prompt_tokens: 1000, completion_tokens: 300, cached_tokens: 0 },
        };
      },
    };
    const agent = new Agent({
      workdir: wd, provider: "openai", baseUrl: "http://localhost:1", apiKey: "k", model: "m",
      maxSteps: 8, permissionMode: "auto", noSave: true, snapshots: false, stream: false,
      clientFactory: () => client,
    });
    const r = await agent.run("đọc f.md làm 3 lần chồng nhau");
    assert.equal(r.success, true, r.summary);
    const toolMsgs = agent.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    const overlapNote = toolMsgs.find((c) => c.includes("[OVERLAP:"));
    assert.ok(overlapNote, "bước 2 phải có note phần chồng: " + toolMsgs.map((c) => c.slice(0, 40)).join(" | "));
    assert.match(overlapNote, /lines 1–10 already read at step \d+/);
    const served = toolMsgs.find((c) => c.includes("[OVERLAPPING READ"));
    assert.ok(served, "bước 3 phải bị serve từ coverage cache");
    assert.match(served, /do not re-read this file/);
    // 4 lượt chat = 3 lệnh (lệnh 3 VẪN còn giá trị vì chạy qua cache path) + 1 chốt.
    assert.equal(step, 4);
  });
});
