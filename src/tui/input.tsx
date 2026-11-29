/**
 * T2: Input component — ↑/↓ history, Tab slash-command completion, @ fuzzy
 * file autocomplete, ghost text. Tách khỏi app.tsx.
 */
import React, { useCallback, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, usePaste, useWindowSize } from "ink";
import type { AgentConfig } from "../config/config.js";
import type { Agent } from "../agent.js";
import { applySuggestion, atQuery, fileIndexStale, suggest } from "./at-complete.js";
import { completeSlashCommand, completionProviders, ghostText, completeMcpArg } from "../commands/definitions.js";
import { applyNormalKey, type VimMode } from "./vim.js"; // T5
import { wrapCells } from "./text-width.js";
import { readableOn, theme } from "./theme.js";

export interface InputProps {
  /** Source of truth — updated synchronously by the parent (submit clears it
   *  before the next keystroke can arrive, so chunks never merge across a
   *  keystroke + submit boundary). */
  valueRef: React.MutableRefObject<string>;
  /** Render mirror of valueRef.current. */
  value: string;
  onChange: (v: string) => void;
  /** Called with the final value — chỉ Enter mới submit; paste không bao giờ submit. */
  onSubmit: (value: string) => void;
  /** Sent-message history for ↑/↓ recall. */
  historyRef: React.MutableRefObject<string[]>;
  /** Skill names for "/skill <Tab>" argument completion. */
  skillNames: string[];
  /** Agent ref — /mcp Tab completion reads mcpStatus() lazily (servers + tools). */
  agentRef: React.MutableRefObject<Agent | null>;
  /** Workdir for the @ file index (T-01). */
  config: AgentConfig;
  /** T-02: completion sources (skills/agents/files). */
  atSources: { skills: string[]; agents: string[]; files: string[] };
  /** T-03: when set, the permission modal owns the keyboard. */
  modalRef: React.MutableRefObject<unknown>;
  /**
   * Improve TUI #2: số hàng hiển thị TỐI ĐA input được chiếm (kể cả chỉ báo
   * "⋮ +N"). Chat viewport + sidebar giữ nguyên chiều cao khi buffer dài ra.
   */
  maxRows?: number;
  /**
   * Single characters that GLOBAL keybinds consume when the input is empty
   * (`?`, LOG-tab keys…). Ink fires every useInput handler, so without
   * swallowing them here the reserved key would ALSO be typed into the line.
   */
  reservedRef?: React.MutableRefObject<Set<string>>;
  /**
   * T8: ảnh đã staged qua /image — render chip "📎 …" dưới dòng input để user
   * thấy rõ tin kế tiếp sẽ đi kèm ảnh.
   */
  pendingImages?: Array<{ name: string }>;
  /**
   * T8: mồi cho usePaste — đường dẫn dán về máy. Trả về true nếu handler đã
   * tiêu thụ paste (ví dụ: biến path ảnh thành đính kèm), buffer không đổi.
   */
  onPasteText?: (pasted: string) => boolean;
}

/**
 * ⇧⏎ / ⌥⏎ có phải "xuống dòng" không? Nguồn: kitty keyboard protocol
 * (ink 8 trả key.shift/key.meta trên key.return), ESC+CR legacy (iTerm2 bind),
 * hoặc `\n` trần — số terminal gửi LF cho Shift+Enter, và Ctrl+J cũng rơi vào
 * đây (fallback phổ thông). Terminal không phân biệt được Enter có modifier
 * sẽ gửi `\r` thường — ⇧⏎ lúc đó giống Enter, không có cách nào bắt.
 */
export function isNewlineKey(input: string, key: { return?: boolean; shift?: boolean; meta?: boolean }): boolean {
  return (key.return === true && (key.shift === true || key.meta === true)) || input === "\n";
}

/**
 * Văn bản paste → nội dung chèn vào buffer: CRLF/CR thống nhất LF, bỏ đúng 1
 * LF cuối (clipboard hay kèm newline chốt). Nhiều dòng GIỮ NGUYÊN — paste là
 * nội dung, không phải phím.
 */
export function normalizePastedText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
}

/**
 * Phân loại chunk input CHỨA newline (terminal không hỗ trợ bracketed paste
 * giao cả paste lẫn nhịp gõ nhanh thành một chunk gộp, vd "line1\nline2" hoặc
 * "exit\r"). Trả về text chèn vào + cờ submit:
 * - nhiều dòng (newline ở GIỮA nội dung) = paste block → chèn hết, KHÔNG gửi
 *   (hành vi cũ cắt mất các dòng sau dòng 1 rồi auto-submit — bug);
 * - đúng một dòng + newline chốt cuối = "text rồi Enter" (gõ nhanh/PTY write)
 *   → chèn text rồi gửi, giữ semantics cũ.
 */
export function splitInputChunk(input: string): { text: string; submit: boolean } {
  const text = normalizePastedText(input);
  const submit = !text.includes("\n") && /[\r\n]$/.test(input) && text.length < input.length;
  return { text, submit };
}

/** Số hàng hiển thị một logical line chiếm sau khi wrap ở `avail` cell. */
function displayRows(line: string, avail: number): number {
  return wrapCells(line === "" ? " " : line, avail).length;
}

/**
 * Improve TUI #2: chọn cửa sổ dòng [start, end] của buffer để input KHÔNG bao
 * giờ cao quá maxRows hàng hiển thị. ⇧⏎ nhiều lần / paste nhiều dòng trước đây
 * phình input lên chiếm hết chiều cao chat viewport + sidebar; giờ chỉ cửa sổ
 * quanh dòng con trỏ được render, phần ẩn thay bằng chỉ báo "⋮ +N lines".
 * Budget trừ 1 hàng dành cho chỉ báo; cursorLine luôn nằm trong cửa sổ (khi
 * gõ insert-mode con trỏ ở cuối → cửa sổ tự trượt về tail).
 */
export function windowInputLines(lines: string[], cursorLine: number, avail: number, maxRows: number): { start: number; end: number } {
  const n = Math.max(1, lines.length);
  const heights = lines.map((ln) => Math.max(1, displayRows(ln, avail)));
  const cur = Math.min(Math.max(0, cursorLine), n - 1);
  const win = (budget: number) => {
    let start = cur;
    let end = cur;
    let used = heights[cur];
    while (end + 1 < n && used + heights[end + 1] <= budget) used += heights[++end];
    while (start - 1 >= 0 && used + heights[start - 1] <= budget) used += heights[--start];
    return { start, end };
  };
  // 1 hàng dự phòng cho chỉ báo "⋮ +N"; buffer dài → CẢ HAI đầu ẩn → trừ 2.
  let w = win(Math.max(1, maxRows - 1));
  if (w.start > 0 && w.end < n - 1 && maxRows >= 3) w = win(Math.max(1, maxRows - 2));
  return w;
}

/** Suggestion overlay cap — @-list nhiều kết quả cũng không được đẩy layout. */
const SUGG_WINDOW = 5;

export function Input({ valueRef, value, onChange, onSubmit, historyRef, skillNames, agentRef, config, atSources, modalRef, reservedRef, pendingImages, onPasteText, maxRows = 6 }: InputProps): React.JSX.Element {
  const histIdx = useRef<number | null>(null);
  const draft = useRef<string>("");

  // ── T5: vim normal/insert mode ──
  // Insert là mode mặc định (chat input); Esc → normal, i/a/A → insert.
  // Cursor position chỉ có ý nghĩa khi normal mode; insert luôn ở cuối.
  const [vimMode, setVimMode] = useState<VimMode>("insert");
  const [cursor, setCursor] = useState<number | null>(null); // null = insert (cuối)
  const vimRef = useRef<{ mode: VimMode; cursor: number }>({ mode: "insert", cursor: 0 });
  vimRef.current = { mode: vimMode, cursor: cursor ?? value.length };

  // ── T-01: `@` fuzzy file autocomplete ──────────────────────────────────────
  // Overlay state kept out of React re-render hot path: suggestions are sync
  // (fuzzysort over cached index ≤5s TTL) so we can compute inside useInput.
  const [atState, setAtState] = useState<{ at: { start: number; query: string }; suggestions: string[]; idx: number } | null>(null);
  const atStateRef = useRef(atState);
  const workdir = config?.workdir ?? process.cwd();
  const refreshAt = useCallback(
    (v: string) => {
      const at = atQuery(v);
      if (!at) {
        if (atStateRef.current) {
          atStateRef.current = null;
          setAtState(null);
        }
        return;
      }
      // P-perf: stale-while-revalidate — không spawnSync `rg` giữa keystroke
      // (xem file-index.ts); overlay cập nhật ở lần gõ kế sau khi rebuild xong.
      const suggestions = suggest(fileIndexStale(workdir), at.query);
      const prev = atStateRef.current;
      // Keep selection when the query narrows (still points at same entry).
      const idx = prev && prev.at.start === at.start && suggestions[prev.idx] === prev.suggestions[prev.idx] ? prev.idx : 0;
      const next = suggestions.length > 0 ? { at, suggestions, idx } : null;
      atStateRef.current = next;
      setAtState(next);
    },
    [workdir],
  );
  const acceptAt = useCallback(
    (sel: string | undefined) => {
      const st = atStateRef.current;
      if (!st || sel === undefined) return;
      const v = applySuggestion(valueRef.current, st.at, sel);
      valueRef.current = v;
      onChange(v);
      atStateRef.current = null;
      setAtState(null);
    },
    [onChange, valueRef],
  );

  // ── Paste nhiều dòng ─────────────────────────────────────────────────────
  // usePaste (ink 8) bật bracketed paste (\x1b[?2004h): nội dung dán về máy
  // dưới thành DUY NHẤT một chuỗi — không lọt vào useInput, không bị newline
  // trong text kích hoạt submit. Chèn thẳng cả block vào buffer; chỉ ⏎ gửi.
  usePaste((text) => {
    if (modalRef.current) return; // modal đang giữ bàn phím
    if (vimRef.current.mode === "normal") return; // normal mode bỏ qua paste (như chunk thường)
    const pasted = normalizePastedText(text);
    if (!pasted) return;
    // T8: dán ĐƯỜNG DẪN ảnh (iTerm2/Finder copy file) → đính kèm, không gõ path
    // vào buffer. Handler trả true khi đã tiêu thụ (kèm notice của riêng nó).
    if (onPasteText?.(pasted)) return;
    const next = valueRef.current + pasted;
    valueRef.current = next;
    onChange(next);
    refreshAt(next);
    setCursor(null);
  });

  useInput(
    (input, key) => {
      if (modalRef.current) return; // T-03: modal owns the keyboard
      const current = valueRef.current;
      // ⇧⏎ (hoặc ⌥⏎, Ctrl+J, \n) — xuống dòng thay vì gửi. Đặt TRƯỚC mọi
      // nhánh khác để thắng vim-Enter-submit và @ overlay.
      if (isNewlineKey(input, key)) {
        const next = current + "\n";
        valueRef.current = next;
        onChange(next);
        refreshAt(next);
        if (vimRef.current.mode === "insert") setCursor(null);
        return;
      }
      // T5: vim mode — Esc → normal (nếu không có @ overlay), normal keys qua keymap.
      if (key.escape && !atStateRef.current) {
        setCursor(vimRef.current.cursor);
        setVimMode("normal");
        return;
      }
      if (vimRef.current.mode === "normal" && input.length === 1 && !key.ctrl && !key.meta) {
        const r = applyNormalKey(current, vimRef.current.cursor, input);
        if (!r.unhandled) {
          valueRef.current = r.value;
          onChange(r.value);
          setCursor(r.cursor);
          setVimMode(r.mode);
          return;
        }
        if (key.return) {
          setVimMode("insert");
          setCursor(null);
          histIdx.current = null;
          onSubmit(current);
          return;
        }
        // Phím lạ trong normal mode (mũi tên, ctrl...) — fall through với
        // cursor giữ nguyên, xử lý như insert bên dưới.
      } else if (vimRef.current.mode === "normal") {
        return; // normal mode bỏ qua paste chunks
      }
      // T-01: Esc closes the @ overlay (before submit semantics).
      if (key.escape) {
        if (atStateRef.current) {
          atStateRef.current = null;
          setAtState(null);
        }
        return;
      }
      if (key.return) {
        histIdx.current = null;
        onSubmit(current);
        return;
      }
      // ↑/↓ message history recall — but T-01 @ overlay takes precedence.
      if (key.upArrow || key.downArrow) {
        if (atStateRef.current) {
          const st = atStateRef.current;
          const idx = key.upArrow ? Math.max(0, st.idx - 1) : Math.min(st.suggestions.length - 1, st.idx + 1);
          const next = { ...st, idx };
          atStateRef.current = next;
          setAtState(next);
          return;
        }
        const hist = historyRef.current;
        if (hist.length === 0) return;
        if (histIdx.current === null) {
          if (key.downArrow) return;
          draft.current = current;
          histIdx.current = hist.length - 1;
        } else if (key.upArrow) {
          histIdx.current = Math.max(0, histIdx.current - 1);
        } else {
          histIdx.current += 1;
          if (histIdx.current >= hist.length) {
            histIdx.current = null;
            onChange(draft.current);
            valueRef.current = draft.current;
            return;
          }
        }
        const v = hist[histIdx.current];
        valueRef.current = v;
        onChange(v);
        return;
      }
      // Tab — complete slash command (and /skill, /mcp arguments).
      // ⇧⇥ được reserved cho global cycle-agent (use-keybinds) — không complete.
      if (key.tab) {
        if (key.shift) return;
        const argMatch = /^\/skill\s+(\S*)$/.exec(current);
        if (argMatch) {
          const partial = argMatch[1].toLowerCase();
          const hits = skillNames.filter((n) => n.toLowerCase().startsWith(partial));
          if (hits.length > 0) {
            const v = "/skill " + hits[0] + (hits.length === 1 ? " " : "");
            valueRef.current = v;
            onChange(v);
          }
          return;
        }
        if (/^\/mcp\s/.test(current)) {
          // /mcp completion cần danh sách server/tools — async qua mcpStatus().
          const agent = agentRef.current;
          if (agent) {
            void agent.mcpStatus().then((servers) => {
              const v = completeMcpArg(current, servers);
              if (v) {
                valueRef.current = v;
                onChange(v);
              }
            });
          }
          return;
        }
        // T-02: Tab accepts ghost text (unique candidate extension).
        if (!atStateRef.current && ghostRef.current) {
          const v = ghostRef.current.insert;
          valueRef.current = v;
          onChange(v);
          return;
        }
        // T-01: Tab accepts the active @ suggestion (dirs keep trailing slash).
        if (atStateRef.current) {
          acceptAt(atStateRef.current.suggestions[atStateRef.current.idx]);
          return;
        }
        const comp = completeSlashCommand(current);
        if (comp) {
          valueRef.current = comp.completed;
          onChange(comp.completed);
        }
        return;
      }
      if (key.backspace || key.delete) {
        const next = current.slice(0, -1);
        valueRef.current = next;
        onChange(next);
        refreshAt(next);
        return;
      }
      if (input.length > 0 && !key.ctrl && !key.meta && !key.escape && !key.upArrow && !key.downArrow && !key.tab) {
        // ⇧P với input trống = phím tắt cycle permission (use-keybinds) — đừng chèn "P".
        if (key.shift && input === "P" && current === "") return;
        // Phím tắt toàn cục (v, ?, log-tab keys) — use-keybinds xử lý ở handler
        // KHÁC (Ink không stop propagation giữa các useInput); input trống thì
        // ký tự phải bị nuốt ở đây, không rơi vào dòng soạn thảo.
        if (input.length === 1 && current.trim() === "" && reservedRef?.current.has(input)) return;
        // Chunk nhiều ký tự = paste/PTY gộp trên terminal KHÔNG có bracketed
        // paste — có thể mang newline thật ("line1\nline2", "exit\r"). Giữ ĐỦ
        // mọi dòng trong buffer; chỉ chunk dạng "1 dòng + Enter chốt" mới gửi
        // (gõ nhanh/PTY write). Paste nhiều dòng KHÔNG auto-submit nữa.
        const chunk = splitInputChunk(input);
        const next = current + chunk.text;
        valueRef.current = next;
        onChange(next);
        refreshAt(next);
        if (chunk.submit) {
          histIdx.current = null;
          onSubmit(next);
        }
      }
      // T5: bất kỳ phím gõ nào trong insert mode cũng đưa cursor về cuối.
      if (vimRef.current.mode === "insert") setCursor(null);
    },
    // Always active: typing while the agent runs is allowed (text is kept,
    // submit is a no-op until idle) so keystrokes are never silently lost.
  );

  // Live candidates hint while a slash command is partially typed.
  const hint = value.startsWith("/") && !value.includes(" ") ? completeSlashCommand(value) : null;
  const candidates = hint && hint.candidates.length > 1 ? hint.candidates.map((c) => c.cmd).join("  ") : null;
  const at = atState;
  // T-02 ghost text: unique extension of the last token, dim after cursor.
  const providers = useMemo(() => completionProviders(atSources), [atSources]);
  const ghost = useMemo(() => (atState ? null : ghostText(value, providers)), [value, providers, atState]);
  const ghostRef = useRef(ghost);
  ghostRef.current = ghost;
  // Multi-line (⇧⏎): dòng 0 sau prompt ❯, dòng nối lùi 2 ô cho thẳng hàng.
  // Con trỏ vim normal mode: map index → dòng/cột để block đúng chỗ.
  const { columns } = useWindowSize();
  const lines = value.split("\n");
  const curPos = vimMode === "normal" && cursor !== null ? Math.min(cursor, value.length) : null;
  // Dòng chứa con trỏ: insert mode → dòng cuối; vim normal → dòng của curPos.
  let cursorLine = lines.length - 1;
  if (curPos !== null) {
    let acc = 0;
    for (let i = 0; i < lines.length; i++) {
      if (curPos <= acc + lines[i].length) { cursorLine = i; break; }
      acc += lines[i].length + 1;
    }
  }
  // avail = terminal cols − wrapper paddingX(1)×2 − prompt gutter 2.
  const avail = Math.max(20, (columns ?? 100) - 4);
  const { start: firstRow, end: lastRow } = windowInputLines(lines, cursorLine, avail, maxRows);
  let lineStart = 0;
  for (let i = 0; i < firstRow; i++) lineStart += lines[i].length + 1;
  const lineNodes: React.ReactNode[] = [];
  for (let i = firstRow; i <= lastRow; i++) {
    const ln = lines[i];
    const start = lineStart;
    lineStart += ln.length + 1;
    const isLast = i === lines.length - 1;
    const cursorOnLine = curPos !== null && curPos >= start && curPos <= start + ln.length;
    let body: React.ReactNode;
    if (cursorOnLine) {
      const c = (curPos as number) - start;
      body = (
        <>
          <Text>{ln.slice(0, c)}</Text>
          <Text backgroundColor={theme.dim} color={readableOn(theme.dim)}>{ln[c] ?? " "}</Text>
          <Text>{ln.slice(c + 1)}</Text>
        </>
      );
    } else if (isLast && value.length === 0) {
      body = (
        <>
          <Text color={theme.dim}>type a message…</Text>
          <Text color={theme.dim}>▌</Text>
        </>
      );
    } else if (isLast) {
      body = (
        <>
          <Text>{ln}</Text>
          {ghost && <Text color={theme.dim}>{ghost.rest}</Text>}
          <Text color={theme.dim}>▌</Text>
        </>
      );
    } else {
      body = <Text wrap="truncate">{ln === "" ? " " : ln}</Text>;
    }
    lineNodes.push(
      <Box key={i}>
        {i === 0 ? <Text color={theme.brand} bold>❯{" "}</Text> : <Text>  </Text>}
        {body}
      </Box>
    );
  }
  const hiddenAbove = firstRow;
  const hiddenBelow = lines.length - 1 - lastRow;
  // Danh sách @ gợi ý: cửa sổ SUGG_WINDOW hàng quanh kết quả đang chọn.
  const sugg = at
    ? at.suggestions.length > SUGG_WINDOW
      ? {
          from: Math.min(Math.max(0, at.idx - (SUGG_WINDOW - 1)), at.suggestions.length - SUGG_WINDOW),
          items: at.suggestions.slice(
            Math.min(Math.max(0, at.idx - (SUGG_WINDOW - 1)), at.suggestions.length - SUGG_WINDOW),
            Math.min(Math.max(0, at.idx - (SUGG_WINDOW - 1)), at.suggestions.length - SUGG_WINDOW) + SUGG_WINDOW,
          ),
          hidden: at.suggestions.length - SUGG_WINDOW,
        }
      : { from: 0, items: at.suggestions, hidden: 0 }
    : null;
  return (
    <Box flexDirection="column">
      {at && sugg && (
        <Box flexDirection="column" paddingLeft={2}>
          {sugg.items.map((s, j) => {
            const i = sugg.from + j;
            return (
              <Text key={s} color={i === at.idx ? theme.brand : undefined} bold={i === at.idx}>
                {i === at.idx ? "▸ " : "  "}
                {s}
              </Text>
            );
          })}
          <Text color={theme.dim}>  Up/Down select · Tab/Enter accept · Esc close{sugg.hidden > 0 ? ` · +${sugg.hidden} more` : ""}</Text>
        </Box>
      )}
      {/* Input row(s) — styled prompt + typed text + ghost + block cursor.
          hiddenAbove/hiddenBelow: chỉ báo cửa sổ khi buffer vượt maxRows. */}
      {hiddenAbove > 0 && <Text color={theme.dim}>  ⋮ +{hiddenAbove} line{hiddenAbove > 1 ? "s" : ""} above</Text>}
      {lineNodes}
      {hiddenBelow > 0 && <Text color={theme.dim}>  ⋮ +{hiddenBelow} line{hiddenBelow > 1 ? "s" : ""} below</Text>}
      {/* T8: ảnh staged — tin nhắn kế tiếp sẽ gửi kèm (/image <path> để thêm). */}
      {pendingImages && pendingImages.length > 0 && (
        <Text color={theme.accent}>
          {"  📎 "}
          {pendingImages.map((p) => p.name).join(" · ")}
          <Text color={theme.dim}>{` — ảnh sẽ gửi kèm tin nhắn tiếp theo (Enter) · /image clear để gỡ`}</Text>
        </Text>
      )}
      {candidates && <Text color={theme.dim}>  {candidates}  (tab completes)</Text>}
      {vimMode === "normal" && <Text color={theme.dim}>  -- NORMAL -- h/l/w/b/e · x · i/a/A insert · Enter send · Shift+Enter newline</Text>}
    </Box>
  );
}
