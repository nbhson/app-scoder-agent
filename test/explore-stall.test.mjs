/**
 * U5: rule explore-stall — N bước liên tiếp chỉ dùng tool đọc, chưa sửa file,
 * chưa trả lời ⇒ inject nhắc MỘT lần/run (log thật: 20261127-232615 run 19 phút
 * không có câu trả lời giữa chừng, user SIGINT).
 *
 * Chạy: npm run build && node --test test/explore-stall.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createGuardrailEngine } from "../dist/agent/guardrails.js";

const msg = (names) => ({
  role: "assistant",
  content: "",
  tool_calls: names.map((name, i) => ({ id: `c${i}`, name, arguments: '{"path":"a.md"}' })),
});
const ctx = (over = {}) => ({
  step: 1,
  maxSteps: 40,
  text: "",
  message: null,
  hasToolCalls: true,
  buildPassedThisStep: false,
  buildCallPresent: false,
  filesModified: false,
  chatDone: false,
  ...over,
});

async function fireRule(engine, c) {
  const ds = await engine.evaluate(c);
  return ds.find((d) => d.rule === "explore-stall") ?? null;
}

describe("explore-stall", () => {
  it("đủ N bước đọc liên tiếp → inject đúng một lần, mark chặn lần hai", async () => {
    const engine = createGuardrailEngine({ exploreNudgeStep: 3 });
    for (let i = 1; i <= 2; i++) assert.equal(await fireRule(engine, ctx({ message: msg(["read_file"]) })), null);
    const hit = await fireRule(engine, ctx({ message: msg(["grep"]) }));
    assert.ok(hit, "phải kích hoạt ở bước thứ 3");
    assert.equal(hit.action.kind, "inject");
    assert.match(hit.action.reminder, /web_search/);
    engine.markExploreNudgeInjected();
    assert.equal(await fireRule(engine, ctx({ message: msg(["read_file"]) })), null);
  });

  it("reset engine = reset per-run (không rò rỉ giữa các run)", async () => {
    const engine = createGuardrailEngine({ exploreNudgeStep: 2 });
    await fireRule(engine, ctx({ message: msg(["read_file"]) }));
    await fireRule(engine, ctx({ message: msg(["read_file"]) }));
    engine.reset();
    assert.equal(await fireRule(engine, ctx({ message: msg(["read_file"]) })), null, "streak phải về 0");
  });

  it("bước có tool biến đổi (edit_file) cắt chuỗi; filesModified chặn rule", async () => {
    const engine = createGuardrailEngine({ exploreNudgeStep: 2 });
    await fireRule(engine, ctx({ message: msg(["read_file"]) }));
    await fireRule(engine, ctx({ message: msg(["edit_file"]) }));
    await fireRule(engine, ctx({ message: msg(["read_file"]) }));
    assert.equal(await fireRule(engine, ctx({ message: msg(["read_file"]), filesModified: true })), null);
  });

  it("exploreNudgeStep=0 → tắt rule", async () => {
    const engine = createGuardrailEngine({ exploreNudgeStep: 0 });
    for (let i = 0; i < 6; i++) {
      assert.equal(await fireRule(engine, ctx({ message: msg(["web_fetch"]) })), null);
    }
  });

  it("không làm rule finish cũ đổi hành vi: text-only step không tính chuỗi đọc", async () => {
    const engine = createGuardrailEngine({ exploreNudgeStep: 2 });
    await fireRule(engine, ctx({ message: msg(["read_file"]) }));
    await fireRule(engine, ctx({ message: { role: "assistant", content: "đang nghĩ…" }, hasToolCalls: false }));
    assert.equal(await fireRule(engine, ctx({ message: msg(["read_file"]) })), null, "chuỗi đứt ở bước text");
  });
});
