/**
 * Shared entry point for every task submission (steer vs. new-run, slash
 * commands). Extracted verbatim from app.tsx.
 */
import { useCallback, type Dispatch, type SetStateAction } from "react";
import type { Agent, AgentEvent } from "../../agent.js";
import type { AgentConfig } from "../../config/config.js";
import type { Skill } from "../../context/skills.js";
import type { CommandHost } from "../../commands/registry.js";
import { dispatchCommand } from "../../commands/registry.js";
import { parseSlashCommand } from "../../commands/definitions.js";
import { detectPastedImagePath, loadImageAttachment, captureClipboardAttachment, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE } from "../../media/attach.js";
import { applyEvent, type TuiState } from "../state.js";
import { THEMES, useNamedTheme, setActiveBackground, theme } from "../theme.js";
import { paintThemeColors } from "../terminal-colors.js";

export function useSubmit(deps: {
  cfg: AgentConfig;
  pushNotice: (text: string, level?: "info" | "warn" | "error") => void;
  writeInput: (v: string) => void;
  exit: () => void;
  update: (fn: (s: TuiState) => TuiState) => void;
  queueEvent: (ev: AgentEvent) => void;
  skills: Skill[];
  skillNames: string[];
  permMode: AgentConfig["permissionMode"];
  tuiHost: () => CommandHost;
  agentRef: { current: Agent | null };
  runningRef: { current: boolean };
  stateRef: { current: TuiState };
  historyRef: { current: string[] };
  setScrollOffset: Dispatch<SetStateAction<number>>;
  createAgent: () => Agent;
  bumpFrame: () => void;
  /** `/log [cat]` (tui-only) — render the harness log into the full-screen viewer. */
  openLogPager: (arg: string) => void;
  /** `/shortcut` (tui-only) — the keybinding cheat sheet in the full-screen viewer. */
  openShortcutsPager: () => void;
  /**
   * `/view` (tui-only) — newest tool output / diff in the viewer. This used to
   * be the bare `v` key; the key is gone so "v" can be typed as the first
   * character of a message (and the popup never appears on its own).
   */
  openViewer: () => void;
}) {
  const { cfg, pushNotice, writeInput, exit, update, queueEvent, skills, skillNames, permMode, tuiHost, agentRef, runningRef, stateRef, historyRef, setScrollOffset, createAgent, bumpFrame, openLogPager, openShortcutsPager, openViewer } = deps;
  // Close any lingering streaming messages when the user sends a new query —
  // prevents green/dim text from the previous response appearing stale.
  // P-perf: immutable rewrite. Mutating `it.streaming = false` in place left
  // the SAME object references in `items`, so memoized row components (and the
  // virtualization window) saw no prop change and could keep painting the old
  // streaming style until the next unrelated re-render.
  const closeStreamingItems = useCallback(() => {
    update((s) => {
      if (!s.items.some((it) => it.kind === "assistant" && it.streaming)) return s;
      return {
        ...s,
        items: s.items.map((it) => (it.kind === "assistant" && it.streaming ? { ...it, streaming: false } : it)),
      };
    });
  }, [update]);

  /**
   * Shared entry point for every task submission:
   *   1. Close any still-streaming assistant message from the previous response.
   *   2. Record the query in history.
   *   3. Clear the input field.
   * Then the caller handles steer vs. new-run separately.
   */
  const preSubmit = useCallback(
    (task: string) => {
      closeStreamingItems();
      historyRef.current = [...historyRef.current, task].slice(-100);
      writeInput("");
    },
    [closeStreamingItems, writeInput],
  );

  /**
   * T8: nạp danh sách path ảnh vào pendingImages. Trả về số ảnh đã attach;
   * lỗi từng file (không tồn tại/không phải ảnh/quá cỡ/vượt trần 4 ảnh) qua
   * notice — một path sai không hủy cả lệnh.
   */
  const attachPaths = useCallback(
    (paths: string[]): number => {
      let added = 0;
      for (const p of paths) {
        const pend = stateRef.current.pendingImages;
        if (pend.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
          pushNotice(`max ${MAX_ATTACHMENTS_PER_MESSAGE} images per message — /image clear để gỡ bớt`, "warn");
          break;
        }
        try {
          const att = loadImageAttachment(p, cfg.workdir);
          update((s) => (s.pendingImages.length >= MAX_ATTACHMENTS_PER_MESSAGE
            ? s
            : { ...s, pendingImages: [...s.pendingImages, { name: att.name, dataUrl: att.dataUrl }] }));
          added++;
          pushNotice(`📎 ${att.name} (${(att.bytes / 1024).toFixed(0)} KB) — sẽ gửi kèm tin nhắn tiếp theo`);
        } catch (err) {
          pushNotice((err as Error).message, "error");
        }
      }
      return added;
    },
    [cfg, pushNotice, update, stateRef],
  );

  /** Dán path ảnh (Finder/iTerm2 copy file) → attach thay vì gõ text. true = đã tiêu thụ. */
  const handlePasteText = useCallback(
    (pasted: string): boolean => {
      const abs = detectPastedImagePath(pasted, cfg.workdir);
      if (!abs) return false;
      attachPaths([abs]);
      return true;
    },
    [cfg, attachPaths],
  );

  /**
   * Ctrl+V / Ctrl+Shift+V — đọc ảnh TRỰC TIẾP từ clipboard macOS (Terminal.app
   * không chuyển bitmap qua PTY, phải tự đọc bằng osascript). Async: notice
   * "no image" khi clipboard rỗng/từ chối quyền; không phải macOS → hướng dẫn
   * dùng /image.
   */
  const attachClipboard = useCallback(async (): Promise<void> => {
    if (stateRef.current.pendingImages.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      pushNotice(`max ${MAX_ATTACHMENTS_PER_MESSAGE} images per message — /image clear để gỡ bớt`, "warn");
      return;
    }
    try {
      const att = await captureClipboardAttachment();
      if (!att) {
        pushNotice(
          process.platform === "darwin"
            ? "clipboard không có ảnh (hoặc quyền bị từ chối) — Cmd+C ảnh ở Preview/Chrome rồi thử lại, hoặc /image <path>"
            : "clipboard capture chỉ có trên macOS — dùng /image <path> để đính kèm ảnh",
          "warn",
        );
        return;
      }
      update((s) =>
        s.pendingImages.length >= MAX_ATTACHMENTS_PER_MESSAGE
          ? s
          : { ...s, pendingImages: [...s.pendingImages, { name: att.name, dataUrl: att.dataUrl }] },
      );
      pushNotice(`📎 ${att.name} (clipboard, ${(att.bytes / 1024).toFixed(0)} KB) — sẽ gửi kèm tin nhắn tiếp theo`);
    } catch (err) {
      pushNotice((err as Error).message, "error");
    }
  }, [pushNotice, update, stateRef]);

  const submit = useCallback(
    async (text: string) => {
      let task = text.trim();
      // T8: cho phép gửi CHỈ ảnh (không caption) — rỗng text nhưng còn ảnh staged.
      if (!task && stateRef.current.pendingImages.length === 0) return;
      // "exit"/"quit" always works — aborts a running agent first.
      if (task === "exit" || task === "quit") {
        agentRef.current?.abort();
        exit();
        return;
      }
      // Slash commands — TUI-specific first (/theme), then the shared
      // registry (T1) for the rest.
      const slash = parseSlashCommand(task);
      if (slash) {
        writeInput("");
        if (slash.cmd === "/image") {
          // T8 (tui-only): staging ảnh cho tin nhắn kế tiếp. Không send gì ở
          // đây — ảnh nằm pendingImages, submit thường bên dưới pickup.
          const arg = slash.arg.trim();
          if (!arg) {
            const pend = stateRef.current.pendingImages;
            pushNotice(
              pend.length > 0
                ? `📎 ${pend.length}/${MAX_ATTACHMENTS_PER_MESSAGE} ảnh chờ gửi: ${pend.map((p) => p.name).join(", ")} — Enter để gửi kèm, /image clear để gỡ`
                : `usage: /image <path> [path…] — đính kèm ảnh (png/jpg/gif/webp, ≤${(MAX_ATTACHMENT_BYTES / 1024 / 1024).toFixed(1)}MB/ảnh, tối đa ${MAX_ATTACHMENTS_PER_MESSAGE}); ảnh đi kèm tin nhắn kế tiếp; model cần hỗ trợ vision`,
            );
            return;
          }
          if (arg === "clear") {
            update((s) => (s.pendingImages.length ? { ...s, pendingImages: [] } : s));
            pushNotice("📎 đã gỡ toàn bộ ảnh chờ gửi");
            return;
          }
          attachPaths(arg.split(/\s+/).filter(Boolean));
          return;
        }
        if (slash.cmd === "/theme") {
          // T-09: palette hot-swap.
          if (!slash.arg) {
            pushNotice(`themes: ${Object.keys(THEMES).join(", ")} — /theme <name>; default via .scoderrc "theme" or .scoder/theme.json`);
            return;
          }
          pushNotice(useNamedTheme(slash.arg.trim()), "info");
          // T-09d: uncolored <Text> follows the terminal default fg (OSC 10) —
          // re-point it at the new palette, else it keeps the OLD theme's color.
          paintThemeColors(theme, process.stdout);
          bumpFrame();
          return;
        }
        if (slash.cmd === "/bg") {
          // T-09b: background overlay hot-swap (root Box, see theme.tsx
          // resolveBackground — "auto"/OSC-11 blend là seam tương lai).
          const arg = slash.arg.trim();
          if (!arg || arg === "list") {
            pushNotice(
              `bg: ${theme.background ?? "terminal (default)"} · sidebar: ${theme.sidebarBg ?? "same"} (auto-toned) — /bg <gray|blackBright|#262626|rgb(38,38,38)|ansi256(236)|off>; persist via .scoderrc "background" or SCODER_BG`,
              "info",
            );
            return;
          }
          pushNotice(setActiveBackground(arg), "info");
          paintThemeColors(theme, process.stdout); // same OSC-10/11 reason as /theme
          bumpFrame();
          return;
        }
        if (slash.cmd === "/log") {
          // P8 (tui-only): harness log in the full-screen viewer — works on
          // narrow terminals where the sidebar tab is not reachable.
          writeInput("");
          openLogPager(slash.arg.trim());
          return;
        }
        if (slash.cmd === "/view") {
          // tui-only: lối thoát cho mọi "… truncated" trong transcript — từng là
          // phím `v`, này về sau gọi tường minh để `v` gõ được bình thường.
          writeInput("");
          openViewer();
          return;
        }
        if (slash.cmd === "/shortcut") {
          // parseSlashCommand canonicalizes the /shortcuts + /keys aliases.
          // tui-only: the full keybinding cheat sheet in the viewer (the ?
          // overlay only carries the headline keys).
          writeInput("");
          openShortcutsPager();
          return;
        }
        // T1: phần còn lại qua registry dùng chung với REPL.
        const { handled, outcome } = await dispatchCommand(task, tuiHost(), pushNotice);
        if (handled && outcome?.task) {
          task = outcome.task;
        } else {
          return;
        }
      }
      // T8: ảnh staged (/image / paste path) đi kèm tin nhắn này — đọc TRƯỚC
      // khi clear, clear ngay trong update push item (đồng bộ, không race).
      const atts = stateRef.current.pendingImages;
      const urls = atts.length > 0 ? atts.map((a) => a.dataUrl) : undefined;
      if (runningRef.current) {
        // Steer: user input while the agent runs — deliver at next step
        // boundary (H-08, "steer by default" — pattern from opencode).
        preSubmit(task);
        agentRef.current?.steer(task, urls);
        // Steer = user message mới → plan cũ reset (cùng ngữ nghĩa latestPlan).
        update((s) => ({ ...s, plan: null, pendingImages: [], items: [...s.items, { kind: "user", text: `${task}  (steered)`, ...(urls ? { images: urls } : {}) }] }));
        return;
      }
      preSubmit(task);
      runningRef.current = true;
      setScrollOffset(0);
      // isFirst must be computed BEFORE pushing the user item below.
      const isFirst = stateRef.current.items.every((i) => i.kind !== "user");
      // run_start (cả run() lẫn runTurn() đều phát) dedupe với dòng user mà TUI
      // vừa push ở dòng trên, nên câu hỏi thứ 2+ không hiển thị hai lần.
      // runTurn cũng reset plan — cùng semantics với run_start.
      update((s) => ({ ...s, plan: null, pendingImages: [], items: [...s.items, { kind: "user", text: task, ...(urls ? { images: urls } : {}) }], status: "running", summary: null }));

      const agent = createAgent();
      try {
        // First submission runs the full closed loop; later ones continue the session.
        const result = isFirst ? await agent.run(task, urls) : await agent.runTurn(task, urls);
        void result;
        runningRef.current = false;
      } catch (err) {
        runningRef.current = false;
        // Surface the failure through the reducer (not just a notice) so the
        // status leaves "running" and the error is visible as the final line.
        update((s) =>
          applyEvent(
            { ...s, items: [...s.items] },
            { type: "finish", success: false, steps: s.step, summary: `Run failed: ${(err as Error).message}` },
          ),
        );
        update((s) => ({ ...s, items: [...s.items, { kind: "notice", text: (err as Error).message, level: "error" }] }));
      }
    },
    [cfg, pushNotice, writeInput, exit, update, queueEvent, skills, skillNames, permMode, tuiHost, preSubmit, stateRef, attachPaths],
  );
  return { submit, handlePasteText, attachPaths, attachClipboard };
}
