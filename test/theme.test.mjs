/**
 * T-09 unit tests — theme engine (getTheme resolution + hot-swap).
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { getTheme, setActiveTheme, useNamedTheme, setActiveBackground, resolveBackground, parseColor, derivePanelBg, readableOn, THEMES, theme, defaultThemeName } from "../dist/tui/theme.js";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let workdir;

/**
 * CI determinism: defaultThemeName() đọc process.env — GitHub Actions runner
 * KHÔNG set TERM → "mono" (brand 'white') và mọi assertion mission/magenta
 * fail, trong khi máy dev có TERM thì xanh. Pin env cho toàn file (restore
 * sau mỗi test) — test vẫn asserted đúng logic caps, chỉ bỏ phụ thuộc môi trường.
 */
const CAPS_ENV = ["TERM", "COLORTERM", "NO_COLOR", "SCODER_THEME", "SCODER_PLAIN", "COLOR_COUNT"];
let savedCapsEnv = {};

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "t09-"));
  // getTheme() (chứ KHÔNG setActiveTheme(THEMES.mission)) reset cả explicitBg
  // (module state của T-09c) — tránh leak override giữa các test.
  setActiveTheme(getTheme(workdir));
  for (const k of CAPS_ENV) savedCapsEnv[k] = process.env[k];
  for (const k of CAPS_ENV) delete process.env[k];
  process.env.TERM = "xterm-256color";
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
  for (const k of CAPS_ENV) {
    if (savedCapsEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedCapsEnv[k];
  }
});

describe("getTheme (T-09)", () => {
  it("no theme.json → mission default", () => {
    // T-09d: self-contained palettes → truecolor hex, không còn tên ANSI.
    assert.equal(getTheme(workdir).brand, "#dd9df2");
  });
  it("name: paper → paper palette", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), JSON.stringify({ name: "paper" }));
    assert.equal(getTheme(workdir).brand, "#1a5eb2");
  });
  it("inline color override", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), JSON.stringify({ brand: "green" }));
    assert.equal(getTheme(workdir).brand, "green"); // override thô được giữ nguyên
    assert.equal(getTheme(workdir).accent, "#4dd6e6"); // rest from mission
  });
  it("malformed json → default", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), "{oops");
    assert.equal(getTheme(workdir).brand, "#dd9df2");
  });
});

describe("useNamedTheme (T-09)", () => {
  it("hot-swap mono", () => {
    const notice = useNamedTheme("mono");
    assert.match(notice, /mono/);
    assert.equal(THEMES.mono.success, "white");
    setActiveTheme(THEMES.mono);
  });
  it("unknown → ERROR", () => {
    assert.match(useNamedTheme("nope"), /^ERROR/);
  });
});

describe("T8 — theme pack + terminal caps", () => {
  it("6 theme builtin", () => {
    assert.deepEqual(Object.keys(THEMES).sort(), ["high-contrast", "light", "mission", "mono", "paper", "solarized"]);
  });
  it("/theme list → notice liệt kê", () => {
    const notice = useNamedTheme("list");
    assert.match(notice, /mission/);
    assert.match(notice, /solarized/);
    assert.doesNotMatch(notice, /^ERROR/);
  });
  it("defaultThemeName: TERM=dumb → mono (degrade)", () => {
    assert.equal(defaultThemeName({ TERM: "dumb" }), "mono");
    assert.equal(defaultThemeName({}), "mono");
    assert.equal(defaultThemeName({ TERM: "xterm-256color" }), "mission");
    assert.equal(defaultThemeName({ TERM: "xterm", COLOR_COUNT: "8" }), "mono");
  });
  it("getTheme không theme.json theo caps default", () => {
    assert.equal(getTheme(workdir).brand, "#dd9df2"); // TERM thật trong test env ≠ dumb
  });
});

describe("config-file theme (rc \"theme\" / --theme)", () => {
  it("THEME_NAMES (CLI whitelist) đồng bộ THEMES", async () => {
    const { THEME_NAMES } = await import("../dist/shared/constants.js");
    assert.deepEqual([...THEME_NAMES].sort(), Object.keys(THEMES).sort());
  });
  it("defaultThemeName: config theme thắng autodetect", () => {
    assert.equal(defaultThemeName({ TERM: "xterm-256color" }, "paper"), "paper");
  });
  it("SCODER_THEME env thắng config theme", () => {
    assert.equal(defaultThemeName({ TERM: "xterm-256color", SCODER_THEME: "solarized" }, "paper"), "solarized");
  });
  it("config theme lạ -> bỏ qua, về autodetect", () => {
    assert.equal(defaultThemeName({ TERM: "xterm-256color" }, "bogus"), "mission");
  });
  it("getTheme nhận config theme khi không có theme.json", () => {
    assert.equal(getTheme(workdir, "paper").brand, "#1a5eb2");
  });
  it(".scoder/theme.json vẫn thắng config theme", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), JSON.stringify({ name: "mono" }));
    assert.equal(getTheme(workdir, "paper").brand, "white");
  });
});

describe("T-09b — background overlay (getTheme + configBackground)", () => {
  it("default theo theme (T-09c): mission có #151020", () => {
    assert.equal(getTheme(workdir).background, "#151020");
  });
  it("configBackground (rc/SCODER_BG) áp dụng khi không có theme.json", () => {
    // T-09d: tên ANSI được chuẩn hóa về #hex → nền không đổi theo terminal.
    assert.equal(getTheme(workdir, undefined, "gray").background, "#808080");
  });
  it("theme.json inline background KHÔNG bị filter k-in-base bỏ mất — thắng configBackground", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), JSON.stringify({ background: "#262626" }));
    assert.equal(getTheme(workdir, undefined, "gray").background, "#262626");
  });
  it("color sai → bỏ qua, rơi về default của theme, không crash", () => {
    assert.equal(getTheme(workdir, undefined, "notacolor").background, "#151020");
  });
  it("NO_COLOR → background bị tắt", () => {
    process.env.NO_COLOR = "1";
    assert.equal(getTheme(workdir, undefined, "gray").background, undefined);
  });
});

describe("T-09b — resolveBackground (seam cho phương án B)", () => {
  it("off/none/empty → color null (transparent)", () => {
    assert.deepEqual(resolveBackground("off"), { ok: true, color: null });
    assert.deepEqual(resolveBackground(""), { ok: true, color: null });
    assert.deepEqual(resolveBackground(undefined), { ok: true, color: null });
  });
  it("accept name / hex / rgb / ansi256 → chuẩn hóa về #hex (T-09d)", () => {
    const norm = {
      gray: "#808080", blackBright: "#808080", cyan: "#008080", "#262626": "#262626",
      "#abc": "#aabbcc", "rgb(38, 38, 38)": "#262626", "ansi256(236)": "#303030",
    };
    for (const [c, want] of Object.entries(norm)) {
      assert.deepEqual(resolveBackground(c), { ok: true, color: want }, c);
    }
  });
  it("invalid → ok:false", () => {
    assert.equal(resolveBackground("bogus").ok, false);
    assert.equal(resolveBackground("#12").ok, false);
  });
  it("NO_COLOR → ok:false (không in nền)", () => {
    const r = resolveBackground("gray", { TERM: "xterm-256color", NO_COLOR: "1" });
    assert.equal(r.ok, false);
    assert.match(r.error, /colors are disabled/);
  });
});

describe("T-09b — setActiveBackground (runtime /bg)", () => {
  it("paint rồi off; không mutate THEMES", () => {
    setActiveTheme(getTheme(workdir));
    assert.match(setActiveBackground("gray"), /#808080/); // T-09d: notice báo hex đã chuẩn hóa
    assert.equal(THEMES.mission.background, "#151020", "palette builtin không bị dirty");
    assert.match(setActiveBackground("off"), /off/);
    assert.equal(getActiveBackground(), undefined, "off thắng default → transparent");
  });
  it("đổi palette (useNamedTheme) giữ nền đang bật", () => {
    setActiveTheme(THEMES.mission);
    setActiveBackground("#262626");
    useNamedTheme("paper");
    assert.equal(getActiveBackground(), "#262626");
  });
  it("color sai → ERROR notice, nền giữ nguyên", () => {
    setActiveTheme(THEMES.mission);
    setActiveBackground("gray");
    assert.match(setActiveBackground("notacolor"), /^ERROR/);
    assert.equal(getActiveBackground(), "#808080");
  });
  it("NO_COLOR → ERROR", () => {
    setActiveTheme(THEMES.mission);
    process.env.NO_COLOR = "1";
    assert.match(setActiveBackground("gray"), /^ERROR/);
  });
});

/** Read the live active theme's background via the proxy (`theme`). */
function getActiveBackground() {
  return theme.background;
}

describe("T-09c — per-theme default background + derived sidebar panel", () => {
  it("5/6 palette có default nền; mono giữ transparent", () => {
    const expected = { mission: "#151020", paper: "#ffffec", light: "#eaeaea", "high-contrast": "#000000", solarized: "#002b36", mono: undefined };
    for (const [name, bg] of Object.entries(expected)) {
      assert.equal(getTheme(workdir, name).background, bg, name);
    }
  });
  it("sidebarBg tự dẫn xuất: nền tối → panel SÁNG hơn", () => {
    const t = getTheme(workdir); // mission
    assert.ok(t.sidebarBg && /^#[0-9a-f]{6}$/.test(t.sidebarBg), "panel là hex");
    const sum = (c) => c.reduce((a, b) => a + b, 0);
    assert.ok(sum(parseColor(t.sidebarBg)) > sum(parseColor(t.background)), "panel nhạt hơn nền tối");
  });
  it("sidebarBg tự dẫn xuất: nền sáng (gray) → panel ĐẬM hơn", () => {
    const t = getTheme(workdir, undefined, "gray");
    const sum = (c) => c.reduce((a, b) => a + b, 0);
    assert.ok(sum(parseColor(t.sidebarBg)) < sum(parseColor("#7f7f7f")), "panel đậm hơn nền sáng");
  });
  it('"off" tường minh: thắng default và giữ nguyên qua /theme', () => {
    assert.equal(getTheme(workdir, undefined, "off").background, undefined);
    setActiveBackground("off");
    useNamedTheme("paper");
    assert.equal(theme.background, undefined);
    assert.equal(theme.sidebarBg, undefined);
  });
  it('"" (value trống trong rc) = chưa đặt → rơi về default theme', () => {
    assert.equal(getTheme(workdir, undefined, "").background, "#151020");
  });
  it("/theme đổi palette khi chưa override → nền của palette MỚI", () => {
    getTheme(workdir); // reset explicitBg
    useNamedTheme("paper");
    assert.equal(theme.background, "#ffffec");
    assert.ok(theme.sidebarBg && theme.sidebarBg !== "#ffffec");
  });
  it("theme.json inline sidebarBg thắng auto-derivation", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), JSON.stringify({ background: "#262626", sidebarBg: "#333333" }));
    assert.equal(getTheme(workdir).sidebarBg, "#333333");
  });
  it("NO_COLOR → cả background lẫn sidebarBg off", () => {
    process.env.NO_COLOR = "1";
    const t = getTheme(workdir);
    assert.equal(t.background, undefined);
    assert.equal(t.sidebarBg, undefined);
  });
  it("/bg màu tường minh → sidebar tự đổi theo (derivePanelBg)", () => {
    setActiveTheme(getTheme(workdir));
    const notice = setActiveBackground("#f0f0f0");
    assert.match(notice, /sidebar #/);
    assert.equal(theme.sidebarBg, derivePanelBg("#f0f0f0"));
  });
});

describe("T-09b — CLI --bg flag (parseArgs)", () => {
  async function load() {
    const { parseArgs } = await import("../dist/cli/args.js");
    return parseArgs;
  }
  it("--bg gray → args.bg = gray", async () => {
    const parseArgs = await load();
    assert.equal(parseArgs(["tui", "--bg", "gray"]).bg, "gray");
  });
  it("-bg #262626 (single dash, user's form) → args.bg preserved", async () => {
    const parseArgs = await load();
    assert.equal(parseArgs(["tui", "-bg", "#262626"]).bg, "#262626");
  });
  it("--bg off accepted (runtime resolves to transparent)", async () => {
    const parseArgs = await load();
    assert.equal(parseArgs(["tui", "--bg", "off"]).bg, "off");
  });
  it("--bg notacolor → throws (whitelist)", async () => {
    const parseArgs = await load();
    assert.throws(() => parseArgs(["tui", "--bg", "boguscolor"]), /Invalid --bg/);
  });
  it("--bg without value → throws", async () => {
    const parseArgs = await load();
    assert.throws(() => parseArgs(["tui", "--bg"]), /Invalid --bg/);
  });
  it("BG_COLOR_NAMES (shared whitelist) là cùng mảng theme.tsx re-export", async () => {
    const { BG_COLOR_NAMES: shared } = await import("../dist/shared/constants.js");
    const { BG_COLOR_NAMES: fromTheme } = await import("../dist/tui/theme.js");
    assert.deepEqual([...shared], [...fromTheme]);
  });
  it("scoder tui -m mymodel -bg gray → cả model lẫn bg (lệnh user hỏi)", async () => {
    const parseArgs = await load();
    const a = parseArgs(["tui", "-m", "mydmodel", "-bg", "gray"]);
    assert.equal(a.model, "mydmodel");
    assert.equal(a.bg, "gray");
  });
});

// ── T-09d: self-contained palettes (truecolor hex + WCAG AA) ────────────────

function relLum(rgb) {
  const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}
function contrast(a, b) {
  const [l1, l2] = [relLum(parseColor(a)), relLum(parseColor(b))].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

describe("T-09d — self-contained palettes: hex tokens + WCAG AA", () => {
  const SELF_CONTAINED = ["mission", "paper", "light", "high-contrast", "solarized"];
  const FG_TOKENS = ["text", "brand", "accent", "success", "error", "warn", "user", "dim", "mermaid", "thinking", "code", "table"];

  it("5 palette self-contained: MỌI token foreground là #rrggbb, có text + background", () => {
    for (const name of SELF_CONTAINED) {
      const t = THEMES[name];
      assert.match(t.background, /^#[0-9a-f]{6}$/, `${name}.background`);
      assert.match(t.text, /^#[0-9a-f]{6}$/, `${name}.text (default fg token)`);
      for (const tok of [...FG_TOKENS, "border"]) {
        assert.match(t[tok], /^#[0-9a-f]{6}$/, `${name}.${tok} phải hex, không tên ANSI`);
      }
    }
  });
  it("mono KHÔNG self-contained (bất biến): tên ANSI, không background/text", () => {
    assert.equal(THEMES.mono.brand, "white"); // giữ bảng màu riêng của terminal
    assert.equal(THEMES.mono.background, undefined);
    assert.equal(THEMES.mono.text, undefined);
  });
  it("mọi token foreground ≥4.5:1 trên CẢ hai surface (background + sidebarBg)", () => {
    for (const name of SELF_CONTAINED) {
      const t = THEMES[name];
      const panel = derivePanelBg(t.background);
      for (const tok of FG_TOKENS) {
        assert.ok(contrast(t[tok], t.background) >= 4.5, `${name}.${tok} vs background ${contrast(t[tok], t.background).toFixed(2)}`);
        assert.ok(contrast(t[tok], panel) >= 4.5, `${name}.${tok} vs sidebarBg ${contrast(t[tok], panel).toFixed(2)}`);
      }
      // border: đồ họa phi văn bản → ngưỡng non-text 3.0 (WCAG 1.4.11).
      assert.ok(contrast(t.border, t.background) >= 3, `${name}.border vs background`);
      assert.ok(contrast(t.border, panel) >= 3, `${name}.border vs sidebarBg`);
    }
  });
  it("readableOn: đen/trắng đối lập ≥4.5:1 trên nền được đưa", () => {
    assert.equal(readableOn("#ffffff"), "#000000"); // white bg → black fg
    assert.equal(readableOn("#000000"), "#ffffff"); // black bg → white fg
    assert.equal(readableOn("#4dd6e6"), "#000000"); // bright cyan → black
    assert.equal(readableOn("#15539e"), "#ffffff"); // deep blue → white
    for (const name of SELF_CONTAINED) {
      const t = THEMES[name];
      assert.ok(contrast(readableOn(t.accent), t.accent) >= 4.5, `${name}: pill fg/accent`);
    }
  });
  it("resolveBackground chuẩn hóa tên/rgb/ansi256 → hex (nền user cũng không trôi)", () => {
    assert.equal(resolveBackground("cyan").color, "#008080");
    assert.equal(resolveBackground("ansi256(17)").color, "#00005f");
    assert.equal(resolveBackground("rgb(255,0,0)").color, "#ff0000");
    assert.equal(resolveBackground("#1A2B3C").color, "#1a2b3c"); // lowercase stable
  });
  it("theme.json inline text override lọt whitelist (kể cả palette mono không khai báo)", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), JSON.stringify({ name: "mono", text: "#123456" }));
    assert.equal(getTheme(workdir).text, "#123456");
  });
  it("không TUI file nào dùng dimColor (SGR attr 2 = opacity, mù trên nền sáng)", () => {
    // Terminal.app vẽ attr `2` bằng ~50% opacity → paper/light thành ghost
    // text bất kể màu. Thiết kế: color={theme.dim} tường minh, WCAG-locked.
    const offenders = [];
    const dirs = [join(import.meta.dirname, "../dist/tui")];
    while (dirs.length) {
      const dir = dirs.pop();
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) dirs.push(p);
        else if (entry.name.endsWith(".js") && readFileSync(p, "utf8").includes("dimColor")) offenders.push(p);
      }
    }
    assert.deepEqual(offenders, [], "dimColor quay lại — thay bằng color={theme.dim}");
  });
});
