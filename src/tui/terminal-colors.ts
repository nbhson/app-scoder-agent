/**
 * T-09d: OSC 10/11 terminal-default color custody.
 *
 * The self-contained hex palettes pin every color the app paints EXPLICITLY,
 * but a plain <Text> with no `color` prop still renders in the terminal's
 * DEFAULT FOREGROUND (OSC 10), and unpainted cells show its DEFAULT BACKGROUND
 * (OSC 11) — Ink cannot override a foreground from the Box tree (Text only
 * inherits backgroundColor). So around a TUI session we PAINT the terminal's
 * defaults with the palette's `text`/`background` (OSC 10/11) and RESET them on
 * exit (OSC 110/111). Result: unstyled text is ours on every machine, and the
 * terminal returns to its default palette when we quit.
 *
 * WHY RESET, NOT SAVE/RESTORE-VIA-QUERY: reading the current defaults needs an
 * OSC 10;? query on stdin, which RACES the app's own input — an early keypress
 * or focus event is consumed by the query and lost (it broke Ink's focus-out
 * detection in the PTY tests). The 110/111 reset sequences never read stdin, so
 * user input is untouched and startup is never stalled. Trade-off: a user who
 * customized defaults via shell-level OSC (not terminal config) gets the
 * built-in default back on exit — the same contract vim/htop rely on.
 *
 * Guards: no-op under colorsSuppressed() (NO_COLOR / SCODER_PLAIN / TERM=dumb)
 * and for palettes without `text`/`background` (mono) — those keep the raw
 * terminal canvas by design. Known trade-off (accepted, same class as
 * alt-screen/mouse residue): a SIGKILL mid-session leaves colors set until the
 * terminal resets; every graceful exit restores.
 */
import { parseColor, colorsSuppressed, type Theme } from "./theme.js";

const OSC = "\x1b]";
const ST = "\x1b\\";

type Stdout = { write: (s: string) => unknown };

/** Palette color (any parseable format) → the "rgb:rr/gg/bb" OSC payload; unparseable → null. */
export function encodeOscRgb(color: string | undefined): string | null {
  if (!color) return null;
  const rgb = parseColor(color);
  if (!rgb) return null;
  return "rgb:" + rgb.map((c) => c.toString(16).padStart(2, "0")).join("/");
}

/** Point the terminal's defaults at the palette (only slots that encode). */
export function setTerminalColors(stdout: Stdout, colors: { foreground?: string | null; background?: string | null }): void {
  const fg = encodeOscRgb(colors.foreground ?? undefined);
  const bg = encodeOscRgb(colors.background ?? undefined);
  if (fg) stdout.write(`${OSC}10;${fg}${ST}`);
  if (bg) stdout.write(`${OSC}11;${bg}${ST}`);
}

/**
 * One-stop runTui hook (call BEFORE ink render() so the first frame already
 * carries the right default fg): paint OSC 10/11, return an idempotent restore
 * closure that writes the OSC 110/111 reset. Returns a no-op when the palette
 * ships no text/background or colors are suppressed.
 */
export function installThemeColors(theme: Theme, stdout: Stdout): () => void {
  paintThemeColors(theme, stdout);
  if (colorsSuppressed() || (!theme.text && !theme.background)) return (): void => {};
  let done = false;
  return (): void => {
    if (done) return;
    done = true;
    lastPainted = null;
    // 110 = reset foreground, 111 = reset background (xterm/VTE/kitty/iTerm…).
    stdout.write(`${OSC}110${ST}${OSC}111${ST}`);
  };
}

/** Last (fg, bg) we actually painted — hot-swaps re-paint only on change. */
let lastPainted: { fg: string | null; bg: string | null } | null = null;

/**
 * Hot-swap entry (/theme, /bg, config change): re-point the terminal defaults
 * at the NEW theme. Uncolored <Text> (log rows, section values) follows OSC 10
 * — without this the default fg would stay the PREVIOUS theme's color, which
 * on a light palette reads as illegible ghost text. No-op when the pair is
 * unchanged (startup install + first mount effect must not double-write).
 */
export function paintThemeColors(theme: Theme, stdout: Stdout): void {
  if (colorsSuppressed()) return;
  const fg = theme.text ?? null;
  const bg = theme.background ?? null;
  if (lastPainted && lastPainted.fg === fg && lastPainted.bg === bg) return;
  // bg painted → off: hand the background slot back to the terminal.
  if (lastPainted && lastPainted.bg && !bg) stdout.write(`${OSC}111${ST}`);
  setTerminalColors(stdout, { foreground: fg, background: bg });
  lastPainted = { fg, bg };
}
