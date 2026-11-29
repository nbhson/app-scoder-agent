/**
 * Sidebar TUI (pattern opencode) — các phần thuần logic, không render:
 *   · reducer mcp_status structured (server/state) → map mcpServers cho sidebar
 *   · latestPlan(items) — plan mới nhất (last-wins) cho PlanSection
 *   · state.plan — field chuyên dụng cho sidebar (miễn nhiễm MAX_ITEMS eviction)
 *   · height budget — thứ tự section cố định (layout gốc) SESSION → MCP →
 *     METRICS → PHASES → PLAN → SUBAGENTS → BUILD; section không vừa trọn vẹn
 *     bị bỏ qua (không clip nửa chừng); PLAN co giãn theo chỗ còn lại
 * Chạy: node --test test/tui-sidebar.test.mjs (sau khi npm run build)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import React from "react";
import { render, Box } from "ink";
import { applyEvent, initialState, latestPlan } from "../dist/tui/state.js";
import { nextSidebarTab, Sidebar } from "../dist/tui/sidebar.js";

const baseEvent = {
  type: "run_start",
  task: "fix the bug",
  model: "m1",
  provider: "openai",
  workdir: "/tmp/x",
  buildCmd: "npm run build",
};

// ── Reducer: mcp_status structured (sidebar map) ─────────────────────────────

describe("tui sidebar — mcp_status structured", () => {
  it("event có server+state cập nhật map mcpServers, không append notice", () => {
    const s = applyEvent(initialState(), baseEvent);
    applyEvent(s, { type: "mcp_status", line: 'MCP "fs" ready — connected', server: "fs", state: "ready" });
    applyEvent(s, { type: "mcp_status", line: 'MCP "db" connecting — spawn', server: "db", state: "connecting" });
    assert.deepEqual(s.mcpServers, { fs: "ready", db: "connecting" });
    // Không spam chat: chỉ user item từ run_start.
    assert.equal(s.items.filter((i) => i.kind === "notice").length, 0);
  });

  it("transition reconnecting → ready → dead ghi đè theo server", () => {
    const s = applyEvent(initialState(), baseEvent);
    applyEvent(s, { type: "mcp_status", line: "l1", server: "fs", state: "connecting" });
    applyEvent(s, { type: "mcp_status", line: "l2", server: "fs", state: "reconnecting" });
    applyEvent(s, { type: "mcp_status", line: "l3", server: "fs", state: "ready" });
    assert.equal(s.mcpServers.fs, "ready");
    applyEvent(s, { type: "mcp_status", line: "l4", server: "fs", state: "dead" });
    assert.equal(s.mcpServers.fs, "dead");
  });

  it("event text thuần (không server/state) vẫn append notice như cũ", () => {
    const s = applyEvent(initialState(), baseEvent);
    applyEvent(s, { type: "mcp_status", line: '✓ MCP "fs" connected — 2 tools' });
    assert.deepEqual(s.mcpServers, {});
    const notices = s.items.filter((i) => i.kind === "notice");
    assert.equal(notices.length, 1);
    assert.match(notices[0].text, /connected/);
  });

  it("state mới (initialState) có map rỗng — không phá reducer cũ", () => {
    const s = initialState();
    assert.deepEqual(s.mcpServers, {});
  });
});

// ── latestPlan — nguồn dữ liệu PlanSection của sidebar ───────────────────────

describe("tui sidebar — latestPlan", () => {
  it("trả về null khi chưa có todo item nào", () => {
    assert.equal(latestPlan([]), null);
    const s = applyEvent(initialState(), baseEvent);
    assert.equal(latestPlan(s.items), null);
  });

  it("last-wins: todo update sau chiếm chỗ todo trước (sidebar chỉ cần snapshot)", () => {
    const items = [
      { kind: "todo", items: [{ content: "step 1", status: "completed" }] },
      { kind: "notice", text: "n", level: "info" },
      {
        kind: "todo",
        items: [
          { content: "step 1", status: "completed" },
          { content: "step 2", status: "in_progress" },
          { content: "step 3", status: "pending" },
        ],
      },
    ];
    const plan = latestPlan(items);
    assert.equal(plan.items.length, 3);
    assert.equal(plan.items[1].status, "in_progress");
  });

  it("reset realtime: user message mới xoá stale plan từ task trước", () => {
    // Plan A từ task trước, sau đó user gửi message mới → plan reset
    const items = [
      { kind: "user", text: "task 1" },
      { kind: "todo", items: [{ content: "old plan", status: "in_progress" }] },
      { kind: "user", text: "task 2 — new request" },
    ];
    assert.equal(latestPlan(items), null, "plan từ task trước reset khi user gửi message mới");
  });

  it("reset realtime: todo sau user message hiện bình thường (plan mới)", () => {
    const items = [
      { kind: "user", text: "task 1" },
      { kind: "todo", items: [{ content: "step 1", status: "completed" }] },
      { kind: "user", text: "task 2" },
      { kind: "todo", items: [{ content: "step A", status: "in_progress" }] },
    ];
    const plan = latestPlan(items);
    assert.ok(plan, "plan mới hiện sau user message mới");
    assert.equal(plan.items[0].content, "step A");
  });
});

// ── state.plan — nguồn dữ liệu PlanSection (không qua items, không bị evict) ──

describe("tui sidebar — state.plan field", () => {
  const planEvent = {
    type: "todo",
    items: [
      { content: "step 1", status: "completed" },
      { content: "step 2", status: "in_progress" },
    ],
  };

  it("todo event set state.plan (last-wins snapshot)", () => {
    const s = applyEvent(initialState(), baseEvent);
    assert.equal(s.plan, null);
    applyEvent(s, planEvent);
    assert.equal(s.plan.length, 2);
    applyEvent(s, { type: "todo", items: [{ content: "only", status: "in_progress" }] });
    assert.equal(s.plan.length, 1);
    assert.equal(s.plan[0].content, "only");
  });

  it("run_start reset plan (stale plan không lọt sang task mới)", () => {
    const s = applyEvent(initialState(), baseEvent);
    applyEvent(s, planEvent);
    assert.ok(s.plan);
    applyEvent(s, { ...baseEvent, task: "new task" });
    assert.equal(s.plan, null);
  });

  it("plan sống sót qua MAX_ITEMS eviction — regression 'tác vụ nặng mất plan'", () => {
    const s = applyEvent(initialState(), baseEvent);
    applyEvent(s, planEvent);
    // Run nặng: > 400 items (MAX_ITEMS) đẩy todo item ra khỏi transcript…
    for (let i = 0; i < 450; i++) {
      applyEvent(s, { type: "tool_call", id: `c${i}`, name: "read_file", args: {}, step: i });
    }
    assert.equal(latestPlan(s.items), null, "todo item đã bị evict khỏi items");
    assert.ok(s.plan, "state.plan vẫn giữ snapshot cho sidebar");
    assert.equal(s.plan[1].content, "step 2");
  });
});

// ── Height budget — thứ tự gốc cố định, section thừa bỏ qua gọn ─────────────

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
}

async function renderSidebar(state, cfg, rows, containerHeight = rows, tab = "overview") {
  const stream = new PassThrough();
  stream.columns = 100;
  stream.rows = Math.max(containerHeight, 24);
  let out = "";
  stream.on("data", (c) => (out += String(c)));
  const app = render(
    React.createElement(
      Box,
      { flexDirection: "row", height: containerHeight },
      React.createElement(Box, { flexGrow: 1 }, React.createElement("ink-text", null, "chat")),
      React.createElement(Sidebar, { state, config: cfg, rows, tab }),
    ),
    { stdout: stream, stderr: stream, patchConsole: false, exitOnCtrlC: false },
  );
  await new Promise((r) => setTimeout(r, 80));
  app.unmount();
  await app.waitUntilExit();
  return stripAnsi(out);
}

describe("tui sidebar — height budget (thứ tự gốc, fit gọn)", () => {
  const cfg = { workdir: "/tmp/demo", model: "gpt-4o", mcpServers: { fs: {}, gate: {} } };

  function busyState() {
    const s = applyEvent(initialState(), baseEvent);
    applyEvent(s, {
      type: "todo",
      items: [
        { content: "investigate root cause", status: "completed" },
        { content: "implement fix", status: "in_progress" },
        { content: "verify build", status: "pending" },
      ],
    });
    applyEvent(s, { type: "step", step: 3, maxSteps: 40 });
    applyEvent(s, { type: "llm_usage", usage: { input_tokens: 1500, output_tokens: 700, cached_tokens: 200 } });
    applyEvent(s, { type: "mcp_status", line: "l", server: "fs", state: "ready" });
    applyEvent(s, { type: "mcp_status", line: "l", server: "gate", state: "ready" });
    applyEvent(s, { type: "build", success: false, command: "npm run build" });
    return s;
  }

  it("thứ tự section đúng layout gốc: SESSION → MCP → METRICS → PHASES → PLAN → BUILD", async () => {
    const out = await renderSidebar(busyState(), cfg, undefined, 60);
    const order = ["─ SESSION", "─ MCP", "─ METRICS", "─ PHASES", "─ PLAN", "─ BUILD"];
    let prev = -1;
    for (const section of order) {
      const idx = out.indexOf(section);
      assert.ok(idx > prev, `section ${section} phải hiện và đứng sau section trước`);
      prev = idx;
    }
  });

  it("terminal thấp (~22 dòng): section dưới không vừa bị BỎ QUA trọn vẹn (không clip nửa chừng)", async () => {
    // P8 frame: border chỉ còn 2 cạnh │ (top/bottom ─ bỏ vì glyph nằm giữa ô
    // tạo khe sâu) → budget = rows − 2 (tab bar + tab gap). 22 → avail 20:
    // SESSION(4)+MCP(4)+METRICS(9)=17, PHASES(7)/PLAN/BUILD(4) không vừa.
    const out = await renderSidebar(busyState(), cfg, 22);
    // Vừa: SESSION + MCP + METRICS. Hết chỗ: PHASES + PLAN + BUILD.
    assert.match(out, /─ SESSION/);
    assert.match(out, /─ MCP/);
    assert.match(out, /─ METRICS/);
    assert.ok(!out.includes("─ PHASES"), "PHASES không vừa → bỏ qua, không render nửa section");
    assert.ok(!out.includes("─ PLAN"), "PLAN không vừa → bỏ qua, không render nửa section");
    assert.ok(!out.includes("─ BUILD"), "BUILD không vừa → bỏ qua, không render nửa section");
    assert.ok(!out.includes("┌") && !out.includes("└"), "khung P8 không có border trên/dưới");
  });

  it("terminal vừa (~31 dòng): PHASES hiện, PLAN co giãn theo chỗ còn lại", async () => {
    // 31 → avail 29 (rows − 2): PHASES vừa (24), PLAN cap 1 dòng + "+2 more".
    const out = await renderSidebar(busyState(), cfg, 31);
    assert.match(out, /─ PHASES/);
    assert.match(out, /─ PLAN/);
    assert.match(out, /1\/3 steps/);
    assert.match(out, /… \+2 more/, "plan bị cap theo chỗ còn lại");
  });

  it("không truyền rows → render đủ mọi section (back-compat cho terminal cao)", async () => {
    const out = await renderSidebar(busyState(), cfg, undefined, 60);
    for (const section of ["SESSION", "MCP", "METRICS", "PHASES", "PLAN", "BUILD"]) {
      assert.ok(out.includes(`─ ${section}`), `thiếu section ${section}`);
    }
  });

  it("plan dài bị cap theo chỗ còn lại, METRICS (đứng trước) không bị ảnh hưởng", async () => {
    const s = busyState();
    applyEvent(s, {
      type: "todo",
      items: Array.from({ length: 14 }, (_, i) => ({ content: `step ${i + 1}`, status: i === 0 ? "in_progress" : "pending" })),
    });
    // 31 → avail 29 (rows − 2): plan 14 items bị cap còn 1 dòng + "+13 more".
    const out = await renderSidebar(s, cfg, 31);
    assert.match(out, /─ METRICS/, "METRICS vẫn hiện dù plan dài");
    assert.match(out, /steps ▰/, "fuel gauge của METRICS vẫn vẽ");
    assert.match(out, /─ PLAN/);
    assert.match(out, /… \+13 more/, "plan bị cap khi thiếu chỗ");
    assert.ok(!out.includes("step 14"), "không vẽ tràn hết 14 dòng plan");
  });
});

// ── Anchor per-run: câu hỏi thứ 2+ phải chạy realtime trở lại ────────────────

describe("tui sidebar — anchor elapsed/tok-s reset theo từng lượt", () => {
  const turn1 = (s) => {
    s = applyEvent(s, baseEvent);
    s = applyEvent(s, { type: "step", step: 1, maxSteps: 24 });
    s = applyEvent(s, { type: "llm_delta", delta: "trả lời 1 " });
    s = applyEvent(s, { type: "llm_usage", usage: { input_tokens: 120, output_tokens: 9, cached_tokens: 0 } });
    return applyEvent(s, { type: "finish", success: true, steps: 1, summary: "xong" });
  };

  /**
   * Đồng hồ nhân tạo: `startedAt`/`endedAt` đều lấy từ Date.now(), nên nếu để
   * giờ thật thì hai run_start liên tiếp dễ trùng 1 ms và test flaky.
   * `tick(ms)` dịch đồng hồ tới trước — đúng như người dùng chờ giữa 2 lượt.
   */
  function withFakeClock(body) {
    const realNow = Date.now;
    let t = 1_700_000_000_000;
    Date.now = () => t;
    try {
      body((ms) => {
        t += ms;
      });
    } finally {
      Date.now = realNow;
    }
  }

  it("sau finish, run_start của lượt 2 mở khóa endedAt (elapsed chạy tiếp)", () => {
    withFakeClock((tick) => {
      let s = turn1(initialState());
      assert.ok(s.endedAt, "lượt 1 kết thúc thì endedAt đóng");
      const started1 = s.startedAt;
      tick(5_000); // user ngồi nghĩ 5s rồi gõ câu 2

      s = applyEvent(s, { ...baseEvent, task: "câu 2" });
      assert.equal(s.endedAt, null, "endedAt phải mở lại — nếu không, elapsed đứng im cả lượt");
      assert.equal(s.startedAt, started1 + 5_000, "startedAt phải là mốc của lượt mới");
      assert.equal(s.status, "running");
      assert.deepEqual(s.usage, { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
      assert.equal(s.context, null);
      assert.equal(s.lastLlmTokPerSec, null);

      // Và elapsed của sidebar phải chạy tiếp trong lúc lượt 2 đang stream.
      const started2 = s.startedAt;
      s = applyEvent(s, { type: "step", step: 1, maxSteps: 24 });
      s = applyEvent(s, { type: "llm_delta", delta: "trả lời 2 " });
      tick(3_000);
      const elapsed = (s.endedAt ?? Date.now()) - s.startedAt;
      assert.equal(started2, started1 + 5_000, "lượt 2 tính giờ từ lúc nó bắt đầu");
      assert.equal(elapsed, 3_000, "elapsed đếm tiếp trong lượt 2, không đóng băng");
      assert.ok(
        s.streamingOutputChars > 0 && s.streamStartedAt != null,
        "delta vẫn được tính cho tok/s",
      );
    });
  });

  it("tái hiện bug cũ: thiếu run_start thì elapsed đóng băng ở con số của lượt trước", () => {
    withFakeClock((tick) => {
      let s = turn1(initialState());
      const frozen = s.endedAt;
      tick(60_000);
      // Lượt 2 chỉ có step/delta (hành vi CŨ của runTurn) -> mọi anchor giữ nguyên.
      s = applyEvent(s, { type: "step", step: 1, maxSteps: 24 });
      s = applyEvent(s, { type: "llm_delta", delta: "trả lời 2 " });
      assert.equal(s.endedAt, frozen, "không có run_start ⇒ endedAt không mở");
      assert.equal(
        (s.endedAt ?? Date.now()) - s.startedAt,
        frozen - s.startedAt,
        "elapsed vẫn bằng đúng thời lượng lượt 1 dù đã qua 60s",
      );
    });
  });

  it("run_start trùng text không nhân đôi dòng user; quiet cũng không", () => {
    let s = initialState();
    s = applyEvent(s, { ...s, items: [{ kind: "user", text: "câu 2" }] });
    s = applyEvent(s, { ...baseEvent, task: "câu 2" });
    assert.equal(s.items.filter((i) => i.kind === "user").length, 1);
    // resume: transcript đã restore, task không nằm ở item cuối vẫn không được append
    let r = applyEvent({ ...initialState(), items: [{ kind: "assistant", text: "…" }] }, { ...baseEvent, quiet: true });
    assert.equal(r.items.length, 1, "quiet ⇒ không append dòng user");
    assert.ok(r.startedAt, "quiet vẫn reset anchor");
    let n = applyEvent({ ...initialState(), items: [{ kind: "assistant", text: "…" }] }, baseEvent);
    assert.equal(n.items.length, 2, "không quiet thì vẫn append như cũ");
  });

  it("run_start vẫn dedupe khi có notice chen giữa dòng user và sự kiện (bug duplicate display)", () => {
    // TUI pushes the user item on submit; a notice (e.g. Enter on the empty
    // log tab) can land before run_start arrives. The old last-item check
    // missed the dedupe and printed the command twice.
    let s = { ...initialState(), items: [{ kind: "user", text: "phân tích readme.md" }, { kind: "notice", text: "no log row selected", level: "info" }] };
    s = applyEvent(s, { ...baseEvent, task: "phân tích readme.md" });
    assert.equal(s.items.filter((i) => i.kind === "user").length, 1, "không nhân đôi khi notice chen giữa");
    // ...nhưng text KHÁC vẫn phải append normally.
    let d = applyEvent({ ...initialState(), items: [{ kind: "user", text: "câu cũ" }, { kind: "notice", text: "n", level: "info" }] }, { ...baseEvent, task: "câu mới" });
    assert.equal(d.items.filter((i) => i.kind === "user").length, 2, "task khác text ⇒ append");
  });
});

// ── P2.2 Phase C/D: ROUTER tab ───────────────────────────────────────────────

describe("tui sidebar — ROUTER tab (graph + decisions + stats)", () => {
  process.env.SCODER_ANIM = "0"; // packet tĩnh cho test — animation có test riêng

  const cfg = { workdir: "/tmp/demo", model: "gpt-4o", mcpServers: {} };

  function routedState() {
    const s = applyEvent(initialState(), {
      ...baseEvent,
      routingMode: "auto",
      tiers: [
        { ref: "box-api/qwen-mini", tier: "small" },
        { ref: "box-api/kimi-k3", tier: "large" },
      ],
    });
    applyEvent(s, { type: "route_decision", step: 1, tier: "small", ref: "box-api/qwen-mini", provider: "box-api", model: "qwen-mini", reason: "ctx 3k", signals: {}, switched: true });
    applyEvent(s, { type: "llm_usage", usage: { input_tokens: 1000, output_tokens: 100, cached_tokens: 0 }, ref: "box-api/qwen-mini", tier: "small" });
    return s;
  }

  it("Ctrl+B cycle 3 tab: overview → router → log → overview", () => {
    assert.equal(nextSidebarTab("overview"), "router");
    assert.equal(nextSidebarTab("router"), "log");
    assert.equal(nextSidebarTab("log"), "overview");
  });

  it("tab router: graph user→router→models, active highlight, decisions + stats", async () => {
    const frame = await renderSidebar(routedState(), cfg, 24, 24, "router");
    assert.match(frame, /overview/);
    assert.match(frame, /ROUTER ⤳/); // badge router khi candidates đang sống
    assert.match(frame, /user ─▶ router/);
    assert.match(frame, /├──▶ qwen-mini/);
    assert.match(frame, /└──▶ kimi-k3/);
    assert.match(frame, /DECISIONS/);
    assert.match(frame, /⤳ small qwen-mini/);
    assert.match(frame, /MODELS/);
    assert.match(frame, /1c 1.0k→100t/);
  });

  it("tab bar trên overview cũng có 3 nhãn + ⤳ badge", async () => {
    const frame = await renderSidebar(routedState(), cfg, 24, 24, "overview");
    assert.match(frame, /router ⤳/);
    assert.match(frame, /log/);
    assert.match(frame, /SESSION/);
  });

  it("router không active → empty state trung thực, graph không vẽ", async () => {
    const s = applyEvent(initialState(), baseEvent);
    const frame = await renderSidebar(s, cfg, 24, 24, "router");
    assert.match(frame, /router off/);
    assert.ok(!frame.includes("user ─▶ router"), "không vẽ graph khi không có candidates");
  });

  it("height budget: sidebar thấp vẫn giữ graph + decisions, bỏ MODELS (không clip nửa chừng)", async () => {
    const s = routedState();
    applyEvent(s, { type: "route_decision", step: 2, tier: "large", ref: "box-api/kimi-k3", provider: "box-api", model: "kimi-k3", reason: "ctx 40k", signals: {}, switched: true });
    const frame = await renderSidebar(s, cfg, 11, 11, "router");
    assert.match(frame, /user ─▶ router/);
    assert.match(frame, /DECISIONS/);
    assert.match(frame, /⤳ large kimi-k3/);
    assert.ok(!frame.includes("MODELS"), `MODELS phải bị bỏ khi hết chỗ:\n${frame}`);
  });

  it("nhiều hơn GRAPH_MAX refs → dòng gộp '+N refs (/router)' thay vì tràn", async () => {
    const s = applyEvent(initialState(), {
      ...baseEvent,
      routingMode: "auto",
      tiers: ["a/one", "a/two", "a/three", "a/four", "a/five", "a/six"].map((ref) => ({ ref, tier: "small" })),
    });
    const frame = await renderSidebar(s, cfg, 24, 24, "router");
    assert.match(frame, /user ─▶ router/);
    assert.match(frame, /\+2 refs \(\/router\)/);
    assert.ok(!frame.includes("a/six"), "ref thứ 6+ chỉ đếm, không vẽ");
  });
});
