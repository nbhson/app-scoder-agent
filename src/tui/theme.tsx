/**
 * TUI design system — theme engine (T-09).
 *
 * Six built-in palettes + config-file support. Resolution order:
 * .scoder/theme.json (project, also inline color overrides) > SCODER_THEME env >
 * config "theme" (rc / --theme) > terminal-capability autodetect. Ink color
 * names only (16-color safe). getTheme(workdir, cfg.theme) resolves once per
 * TUI mount — no hot reload (ponytail: add FS-watch when a use-case appears).
 *
 * T-09b: optional `background` overlay — a solid Ink color painted on the root
 * Box so the app no longer mirrors whatever color the terminal window has.
 * Default UNSET (fully transparent, current behavior). Sources (highest first):
 * theme.json inline > SCODER_BG env / rc "background" (folded into
 * configBackground) > /bg command (runtime). Ignored when colors are disabled
 * (NO_COLOR / SCODER_PLAIN / TERM=dumb).
 */
import React from "react";
import { Text } from "ink";
import { clipCells } from "./text-width.js";
import { BG_COLOR_NAMES, isValidBgColor } from "../shared/constants.js";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export interface Theme {
  brand: string;
  accent: string;
  success: string;
  error: string;
  warn: string;
  user: string;
  dim: string;
  border: string;
  // ── T-15: display enhancement tokens ──────────────────────────────────────
  mermaid: string;  // mermaid diagram accent (purple)
  thinking: string; // reasoning/thinking blocks
  code: string;     // inline code + syntax highlight base
  table: string;    // table header accent
  // ── T-09b: background overlay ─────────────────────────────────────────────
  /**
   * T-09b: solid color painted on the root Box (see resolveBackground).
   * undefined = transparent — the app mirrors the terminal's own background.
   */
  background?: string;
}

const MISSION: Theme = {
  brand: "magenta", accent: "cyan", success: "green", error: "red", warn: "yellow",
  user: "blue", dim: "gray", border: "gray",
  mermaid: "magentaBright", thinking: "gray", code: "green", table: "cyan",
};

const PAPER: Theme = {
  brand: "blue", accent: "blue", success: "green", error: "red", warn: "yellow",
  user: "black", dim: "gray", border: "gray",
  mermaid: "magentaBright", thinking: "gray", code: "green", table: "cyan",
};

const MONO: Theme = {
  brand: "white", accent: "white", success: "white", error: "white", warn: "white",
  user: "white", dim: "gray", border: "gray",
  mermaid: "whiteBright", thinking: "white", code: "whiteBright", table: "whiteBright",
};

const LIGHT: Theme = {
  brand: "magentaBright", accent: "cyanBright", success: "greenBright", error: "redBright",
  warn: "yellowBright", user: "blueBright", dim: "blackBright", border: "blackBright",
  mermaid: "magentaBright", thinking: "gray", code: "greenBright", table: "cyanBright",
};

const HIGH_CONTRAST: Theme = {
  brand: "whiteBright", accent: "cyanBright", success: "greenBright", error: "redBright",
  warn: "yellowBright", user: "whiteBright", dim: "white", border: "whiteBright",
  mermaid: "magentaBright", thinking: "whiteBright", code: "greenBright", table: "cyanBright",
};

const SOLARIZED: Theme = {
  brand: "magentaBright", accent: "cyanBright", success: "greenBright", error: "redBright",
  warn: "yellowBright", user: "blueBright", dim: "gray", border: "gray",
  mermaid: "magentaBright", thinking: "gray", code: "greenBright", table: "cyanBright",
};

export const THEMES: Record<string, Theme> = {
  mission: MISSION, paper: PAPER, mono: MONO,
  light: LIGHT, "high-contrast": HIGH_CONTRAST, solarized: SOLARIZED,
};

/** NO_COLOR spec (no-color.org): mọi giá trị non-empty ≠ "0" đều tắt màu. */
function noColorSet(v: string | undefined): boolean {
  return v !== undefined && v !== "" && v !== "0";
}

/**
 * T-09b: màu bị tắt hẳn (không được in SGR nền) — cùng điều kiện autodetect
 * "mono" trong defaultThemeName: NO_COLOR/SCODER_PLAIN/TERM=dumb/thiếu TERM.
 * Lưu ý: chọn theme "mono" qua /theme KHÔNG tắt nền — mono là lựa chọn thiết
 * kế, còn NO_COLOR là yêu cầu của user/môi trường.
 */
export function colorsSuppressed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SCODER_PLAIN === "1" || noColorSet(env.NO_COLOR) || noColorSet(process.env.NO_COLOR)
    || env.TERM === "dumb" || !env.TERM;
}

// ── T-09b: background overlay validation ───────────────────────────────────
// Danh sách + validator nằm ở shared/constants.ts vì CLI --bg cũng cần duyệt
// cùng tập màu (layer check chặn cli → tui). Re-export tại đây giữ entrypoint
// `../theme.js` ổn định cho callers (use-submit) và tests. (import ở đầu file.)
export { BG_COLOR_NAMES, isValidBgColor };

/**
 * T-09b: endpoint duy nhất map giá trị nền thô (rc / SCODER_BG / theme.json /
 * /bg) sang màu ink — color=null nghĩa transparent (off). Đây cũng là SEAM cho
 * phương án B: sau này thêm nhánh `v === "auto"` trả màu xám blend từ OSC 11
 * query, không đổi bất kỳ caller nào.
 */
export function resolveBackground(
  raw: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; color: string | null } | { ok: false; error: string } {
  const v = (raw ?? "").trim();
  if (!v || v === "off" || v === "none") return { ok: true, color: null };
  if (colorsSuppressed(env)) {
    return { ok: false, error: "colors are disabled (NO_COLOR / SCODER_PLAIN / TERM=dumb) — background ignored" };
  }
  if (!isValidBgColor(v)) {
    return { ok: false, error: `invalid color "${v}" — use a name (${BG_COLOR_NAMES.slice(0, 8).join("|")}|…Bright|gray), #hex, rgb(r,g,b), ansi256(n) or off` };
  }
  return { ok: true, color: v };
}

/**
 * Palette mặc định khi project không có .scoder/theme.json:
 * env SCODER_THEME > config "theme" (rc/flag, truyền qua cfg.theme) > autodetect caps.
 */
export function defaultThemeName(env: NodeJS.ProcessEnv = process.env, configTheme?: string): string {
  if (env.SCODER_THEME && THEMES[env.SCODER_THEME]) return env.SCODER_THEME;
  if (configTheme && THEMES[configTheme]) return configTheme;
  if (env.SCODER_PLAIN === "1" || noColorSet(env.NO_COLOR) || noColorSet(process.env.NO_COLOR)) return "mono";
  if (env.TERM === "dumb" || !env.TERM) return "mono";
  if (env.COLOR_COUNT && Number(env.COLOR_COUNT) < 16) return "mono";
  return "mission";
}

export function getTheme(workdir: string, configTheme?: string, configBackground?: string): Theme {
  const fallback = THEMES[defaultThemeName(process.env, configTheme)];
  let merged: Theme = fallback;
  const p = join(workdir, ".scoder", "theme.json");
  if (existsSync(p)) {
    try {
      const raw = JSON.parse(readFileSync(p, "utf8")) as { name?: string } & Partial<Theme>;
      const base = raw.name ? THEMES[raw.name] ?? fallback : fallback;
      // "background" được whitelist tường minh: palettes không khai báo key này
      // nên filter `k in base` (T-09 gốc) sẽ âm thầm bỏ mất overlay đặt trong file.
      merged = {
        ...base,
        ...Object.fromEntries(Object.entries(raw).filter(([k]) => k in base || k === "background")),
      } as Theme;
    } catch { /* malformed → default */ }
  }
  // T-09b: theme.json inline > SCODER_BG / rc "background" (gộp qua tham số) >
  // transparent. Giá trị sai / màu bị tắt (NO_COLOR…) → bỏ qua, không crash.
  const r = resolveBackground(merged.background ?? configBackground);
  return { ...merged, background: r.ok ? r.color ?? undefined : undefined };
}

let active: Theme = MISSION;
export function setActiveTheme(t: Theme): void { active = t; }

export function useNamedTheme(name: string): string {
  if (name === "list") return `themes: ${Object.keys(THEMES).join(", ")} — /theme <name>`;
  const t = THEMES[name];
  if (!t) return `ERROR: unknown theme "${name}" — available: ${Object.keys(THEMES).join(", ")}`;
  // Copy: giữ overlay /bg đang bật qua lần đổi palette, và không mutate object
  // trong THEMES (setActiveBackground cũng trả về object mới, không đụng bảng palette).
  active = { ...t, background: active.background };
  return `theme → ${name}`;
}

/**
 * T-09b: /bg runtime mutator (đối xứng useNamedTheme). Trả message cho
 * pushNotice. "off"/"none"/"" → về transparent; màu sai hoặc NO_COLOR → ERROR.
 */
export function setActiveBackground(raw: string): string {
  const r = resolveBackground(raw);
  if (!r.ok) return `ERROR: ${r.error}`;
  active = { ...active, background: r.color ?? undefined };
  return r.color ? `background → ${r.color}` : "background → terminal (off)";
}

export const theme = new Proxy({} as Theme, {
  get(_t, prop: string) { return (active as unknown as Record<string, unknown>)[prop]; },
});

/** Icon per tool name — compact visual vocabulary for the flight recorder. */
const TOOL_ICONS: Record<string, string> = {
  list_files: "🗂", read_file: "📖", write_file: "📝", edit_file: "✏️",
  run_command: "⚡", web_fetch: "🌐", write_todos: "☑",
};

export function toolIcon(name: string): string {
  if (TOOL_ICONS[name]) return TOOL_ICONS[name];
  if (name.startsWith("mcp__")) return "🔌";
  return "🔧";
}

export function fit(text: string, max: number): string {
  return clipCells(text, max);
}

/** The agent's signature mark, used as an avatar on assistant output. */
export function AgentMark(): React.JSX.Element {
  return <Text color={theme.brand} bold>◆ </Text>;
}
