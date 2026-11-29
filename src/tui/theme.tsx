/**
 * TUI design system — theme engine (T-09).
 *
 * Six built-in palettes + config-file support. Resolution order:
 * .scoder/theme.json (project, also inline color overrides) > SCODER_THEME env >
 * config "theme" (rc / --theme) > terminal-capability autodetect. Palette
 * colors are truecolor hex since T-09d (self-contained); theme.json overrides
 * accept ink color names too (16-color safe). getTheme(workdir, cfg.theme)
 * resolves once per
 * TUI mount — no hot reload (ponytail: add FS-watch when a use-case appears).
 *
 * T-09b/c: optional `background` overlay + derived sidebar panel.
 * - Each palette ships its own default background (truecolor hex — deliberate,
 *   so the surface does NOT drift with the terminal's ANSI palette; mono
 *   ships none). Sources (highest first): theme.json inline > SCODER_BG /
 *   --bg / rc "background" > palette default. ""/unset = fall back to default;
 *   "off"/"none" = explicit transparent (beats the default).
 * - `sidebarBg` (right rail) is auto-derived: same hue, shifted 10% — panel
 *   LIGHTENS on dark surfaces, DARKENS on light ones (always-visible detail).
 *   theme.json inline `sidebarBg` overrides the derivation.
 * - Ignored entirely when colors are disabled (NO_COLOR / SCODER_PLAIN /
 *   TERM=dumb).
 * T-09d: SELF-CONTAINED palettes — foregrounds are truecolor hex too, each
 * palette carries a `text` default-foreground token, and every token clears
 * WCAG AA against both of its own surfaces. Plain unstyled <Text> follows the
 * TERMINAL default, which hex cannot reach — so runTui also does an OSC 10/11
 * query→set→restore around the session (see terminal-colors.ts).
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
  /**
   * T-09d: DEFAULT foreground — the color of plain, unstyled <Text>. Ink can't
   * inherit a foreground, so this is applied through an OSC 10 query+set+restore
   * at the runTui boundary (see terminal-colors.ts); undefined (mono) leaves the
   * terminal's own default in charge. Every palette token is chosen for
   * WCAG ≥4.5:1 against BOTH `background` and the derived `sidebarBg`.
   */
  text?: string;
  // ── T-09b: background overlay ─────────────────────────────────────────────
  /**
   * T-09b: solid color painted on the root Box (see resolveBackground).
   * undefined = transparent — the app mirrors the terminal's own background.
   * Each palette ships its own default (T-09c); explicit user sources
   * (--bg / SCODER_BG / rc / theme.json inline) still win; "off" forces
   * transparent even when the palette defines one.
   */
  background?: string;
  /**
   * T-09c: sidebar panel color — same hue as `background`, shifted for
   * contrast. Derived by derivePanelBg() unless theme.json sets it inline.
   * undefined = sidebar shares the main background.
   */
  sidebarBg?: string;
}

// T-09d SELF-CONTAINED palettes: every token — foregrounds AND backgrounds —
// is a truecolor hex, deliberately. ANSI-16 *names* are resolved by the
// terminal from its own profile, so a name-based palette drifts (and inverts,
// light-vs-dark system theme) between machines; hex makes the app render
// pixel-identically everywhere, with WCAG AA (≥4.5:1, borders ≥3:1) verified
// against BOTH surfaces of each palette in theme.test.mjs. chalk degrades the
// hex to the nearest color on ≤256-color terminals. The values were auto-tuned
// with the minimum shift from the name-based colors that satisfies both
// surfaces (background + derived sidebarBg).
// MONO intentionally keeps ANSI names and ships NO background/text: it is the
// NO_COLOR / dumb-terminal / plain-TTY fallback whose point is inheriting the
// terminal's own colors, so self-containment does not apply.
const MISSION: Theme = {
  brand: "#d183e8", accent: "#4dd6e6", success: "#6ee07f", error: "#ff8a80", warn: "#ffd35c",
  user: "#7cb6ff", dim: "#b3abc4", border: "#77708c",
  mermaid: "#d183e8", thinking: "#b3abc4", code: "#6ee07f", table: "#4dd6e6",
  text: "#e6e2f0",
  background: "#151020",
};

const PAPER: Theme = {
  brand: "#1a5eb2", accent: "#15539e", success: "#0d6e37", error: "#b01218", warn: "#7f5800",
  user: "#26221c", dim: "#675e53", border: "#827a6b",
  mermaid: "#7c3dc4", thinking: "#675e53", code: "#0d6e37", table: "#0a6785",
  text: "#26221c",
  background: "#ffffec",
};

const MONO: Theme = {
  brand: "white", accent: "white", success: "white", error: "white", warn: "white",
  user: "white", dim: "gray", border: "gray",
  mermaid: "whiteBright", thinking: "white", code: "whiteBright", table: "whiteBright",
};

const LIGHT: Theme = {
  brand: "#9d1b9d", accent: "#0a6470", success: "#11692c", error: "#b11a25",
  warn: "#735600", user: "#1356b9", dim: "#565656", border: "#6f6f6f",
  mermaid: "#9d1b9d", thinking: "#565656", code: "#11692c", table: "#0a6470",
  text: "#1f1f1f",
  background: "#eaeaea",
};

const HIGH_CONTRAST: Theme = {
  brand: "#ff8aff", accent: "#00ffff", success: "#00ff7f", error: "#ff6464",
  warn: "#ffff00", user: "#66b3ff", dim: "#d0d0d0", border: "#e0e0e0",
  mermaid: "#ff8aff", thinking: "#d0d0d0", code: "#00ff7f", table: "#00ffff",
  text: "#ffffff",
  background: "#000000",
};

const SOLARIZED: Theme = {
  brand: "#f08ac9", accent: "#4fd6cc", success: "#b7d31a", error: "#ff7f74",
  warn: "#f0c441", user: "#74b6ff", dim: "#a1b0b6", border: "#8fa8b0",
  mermaid: "#f08ac9", thinking: "#a1b0b6", code: "#b7d31a", table: "#4fd6cc",
  text: "#b3c1c8",
  background: "#002b36",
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
 * T-09d: foreground counter for a solid background swatch (diff stripes, the
 * active-tab pill, the input cursor) — always pure black or pure white, the
 * one that clears WCAG 4.5:1. Hex-safe: parses any token format; unparseable
 * → "black" (the legacy behavior).
 */
export function readableOn(bg: string | undefined): string {
  const rgb = bg ? parseColor(bg) : null;
  if (!rgb) return "black";
  const lin = (c: number): number => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const lum = 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  return lum > 0.45 ? "#000000" : "#ffffff";
}

/**
 * T-09b: endpoint duy nhất map giá trị nền thô (rc / SCODER_BG / theme.json /
 * /bg) sang màu ink — color=null nghĩa transparent (off). T-09d: mọi input đều
 * được CHUẨN HÓA về #hex truecolor (tên ANSI-16 theo bảng ansi-styles,
 * ansi256(n) theo cube chuẩn) — nền user chọn cũng không "chạy theo" palette
 * của terminal. Đây cũng là SEAM cho phương án B: sau này thêm nhánh
 * `v === "auto"` trả màu xám blend, không đổi bất kỳ caller nào.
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
  const rgb = parseColor(v);
  const color = rgb ? "#" + rgb.map((c) => c.toString(16).padStart(2, "0")).join("") : v;
  return { ok: true, color };
}

// ── T-09c: color parsing + sidebar panel derivation ────────────────────────
/** 16-color ANSI → RGB, theo bảng ansi-styles (chuẩn de-facto bên JS). */
const ANSI16_RGB: readonly (readonly [number, number, number])[] = [
  [0, 0, 0], [128, 0, 0], [0, 128, 0], [128, 128, 0], [0, 0, 128], [128, 0, 128], [0, 128, 128], [192, 192, 192],
  [128, 128, 128], [255, 0, 0], [0, 255, 0], [255, 255, 0], [0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
];
const ANSI16_INDEX: Record<string, number> = {
  black: 0, red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, cyan: 6, white: 7,
  blackBright: 8, gray: 8, grey: 8, redBright: 9, greenBright: 10, yellowBright: 11,
  blueBright: 12, magentaBright: 13, cyanBright: 14, whiteBright: 15,
};
const CUBE = [0, 95, 135, 175, 215, 255];

/** Parse mọi input nền hợp lệ (isValidBgColor) → [r,g,b]; không parse được → null. */
export function parseColor(v: string): readonly [number, number, number] | null {
  if (v in ANSI16_INDEX) return ANSI16_RGB[ANSI16_INDEX[v]];
  const hex = /^#(?:([0-9a-fA-F]{3})|([0-9a-fA-F]{6}))$/.exec(v);
  if (hex) {
    const h = hex[1] ?? hex[2];
    const c = (i: number): number => h.length === 3 ? parseInt(h[i], 16) * 17 : parseInt(h.slice(i * 2, i * 2 + 2), 16);
    return [c(0), c(1), c(2)];
  }
  const rgb = /^rgb\(\s?(\d{1,3})\s?,\s?(\d{1,3})\s?,\s?(\d{1,3})\s?\)$/.exec(v);
  if (rgb) return [Math.min(255, +rgb[1]), Math.min(255, +rgb[2]), Math.min(255, +rgb[3])] as const;
  const a = /^ansi256\(\s?(\d{1,3})\s?\)$/.exec(v);
  if (a) {
    const n = +a[1];
    if (n < 16) return ANSI16_RGB[n];
    if (n < 232) { const i = n - 16; return [CUBE[Math.floor(i / 36)], CUBE[Math.floor(i / 6) % 6], CUBE[i % 6]] as const; }
    if (n <= 255) { const g = 8 + (n - 232) * 10; return [g, g, g] as const; }
  }
  return null;
}

/**
 * T-09c: deriv sidebar panel từ nền chính — CÙNG TÔNG, shift 10% sáng/tối.
 * Hướng Thích ứng (đã chốt): nền tối (luma < 0.35) → PANEL NHẠT HƠN vì đậm
 * hơn nữa sẽ hòa vào đen (0 contrast); nền vừa/sáng → panel ĐẬM HƠN theo
 * nghĩa đen. Parse fail (màu lạ) → undefined (sidebar shares main bg).
 * Kết quả luôn là #hex truecolor → không "chạy theo" palette của terminal.
 */
export function derivePanelBg(bg: string | undefined): string | undefined {
  if (!bg) return undefined;
  const rgb = parseColor(bg);
  if (!rgb) return undefined;
  const luma = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  const t = 0.1;
  const shift = (c: number): number => Math.round(luma < 0.35 ? c + (255 - c) * t : c * (1 - t));
  return "#" + rgb.map((c) => Math.max(0, Math.min(255, shift(c))).toString(16).padStart(2, "0")).join("");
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

/**
 * T-09c: nguồn nền TƯỜNG MINH từ user (theme.json inline / --bg / SCODER_BG /
 * rc). Khác với palette default: khi /theme đổi palette, override được giữ
 * lại; nếu chưa từng set, palette MỚI tự quyết định background của nó.
 * null = "off" tường minh (transparent, thắng cả default). undefined = unset.
 */
let explicitBg: string | null | undefined;

export function getTheme(workdir: string, configTheme?: string, configBackground?: string): Theme {
  const fallback = THEMES[defaultThemeName(process.env, configTheme)];
  let paletteBg: string | undefined = fallback.background;
  let merged: Theme = fallback;
  let inlineBg: string | undefined;
  let inlinePanel: string | undefined;
  const p = join(workdir, ".scoder", "theme.json");
  if (existsSync(p)) {
    try {
      const raw = JSON.parse(readFileSync(p, "utf8")) as { name?: string } & Partial<Theme>;
      const base = raw.name ? THEMES[raw.name] ?? fallback : fallback;
      paletteBg = base.background;
      if (typeof raw.background === "string") inlineBg = raw.background;
      if (typeof raw.sidebarBg === "string") inlinePanel = raw.sidebarBg;
      // "background"/"sidebarBg"/"text" whitelist tường minh: palette không khai
      // báo key (vd mono) thì filter `k in base` (T-09 gốc) sẽ âm thầm bỏ mất.
      merged = {
        ...base,
        ...Object.fromEntries(Object.entries(raw).filter(([k]) => k in base || k === "background" || k === "sidebarBg" || k === "text")),
      } as Theme;
    } catch { /* malformed → default */ }
  }
  // T-09c thứ tự: theme.json inline > --bg/SCODER_BG/rc > palette default >
  // transparent. "" = chưa đặt (rơi về default); "off"/"none" = transparent
  // tường minh, thắng default; màu sai = ignore, rơi về default.
  const explicitRaw = inlineBg ?? configBackground;
  explicitBg = undefined;
  let background = paletteBg;
  if (explicitRaw !== undefined && explicitRaw !== "") {
    const r = resolveBackground(explicitRaw);
    if (r.ok) { explicitBg = r.color; background = r.color ?? undefined; }
  }
  if (colorsSuppressed()) { explicitBg = undefined; background = undefined; }
  return { ...merged, background, sidebarBg: inlinePanel ?? derivePanelBg(background) };
}

let active: Theme = MISSION;
export function setActiveTheme(t: Theme): void { active = t; }

export function useNamedTheme(name: string): string {
  if (name === "list") return `themes: ${Object.keys(THEMES).join(", ")} — /theme <name>`;
  const t = THEMES[name];
  if (!t) return `ERROR: unknown theme "${name}" — available: ${Object.keys(THEMES).join(", ")}`;
  // Copy, không mutate THEMES. Nền: override tường minh của user thắng; chưa
  // có override thì dùng đúng default của palette mới (mỗi theme tự BG riêng).
  const background = explicitBg === undefined ? t.background : (explicitBg ?? undefined);
  active = { ...t, background, sidebarBg: derivePanelBg(background) };
  return `theme → ${name}`;
}

/**
 * T-09b/c: /bg runtime mutator (đối xứng useNamedTheme). Trả message cho
 * pushNotice. "off"/"none" → transparent TƯỜNG MINH (thắng palette default,
 * và được giữ nguyên qua các lần /theme); màu sai hoặc NO_COLOR → ERROR.
 * Sidebar tự đổi theo (derivePanelBg).
 */
export function setActiveBackground(raw: string): string {
  const r = resolveBackground(raw);
  if (!r.ok) return `ERROR: ${r.error}`;
  explicitBg = r.color;
  const background = r.color ?? undefined;
  active = { ...active, background, sidebarBg: derivePanelBg(background) };
  return r.color ? `background → ${r.color} (sidebar ${active.sidebarBg ?? "same"})` : "background → terminal (off)";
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
