/**
 * T-09 unit tests — theme engine (getTheme resolution + hot-swap).
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { getTheme, setActiveTheme, useNamedTheme, setActiveBackground, resolveBackground, parseColor, derivePanelBg, THEMES, theme, defaultThemeName } from "../dist/tui/theme.js";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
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
    assert.equal(getTheme(workdir).brand, "magenta");
  });
  it("name: paper → paper palette", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), JSON.stringify({ name: "paper" }));
    assert.equal(getTheme(workdir).brand, "blue");
  });
  it("inline color override", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), JSON.stringify({ brand: "green" }));
    assert.equal(getTheme(workdir).brand, "green");
    assert.equal(getTheme(workdir).accent, "cyan"); // rest from mission
  });
  it("malformed json → default", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), "{oops");
    assert.equal(getTheme(workdir).brand, "magenta");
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
    assert.equal(getTheme(workdir).brand, "magenta"); // TERM thật trong test env ≠ dumb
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
    assert.equal(getTheme(workdir, "paper").brand, "blue");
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
    assert.equal(getTheme(workdir, undefined, "gray").background, "gray");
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
  it("accept name / hex / rgb / ansi256", () => {
    for (const c of ["gray", "blackBright", "#262626", "#abc", "rgb(38, 38, 38)", "ansi256(236)"]) {
      assert.deepEqual(resolveBackground(c), { ok: true, color: c }, c);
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
    assert.match(setActiveBackground("gray"), /gray/);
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
    assert.equal(getActiveBackground(), "gray");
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
    const expected = { mission: "#151020", paper: "#f6f3ec", light: "#eaeaea", "high-contrast": "#000000", solarized: "#002b36", mono: undefined };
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
    assert.equal(theme.background, "#f6f3ec");
    assert.ok(theme.sidebarBg && theme.sidebarBg !== "#f6f3ec");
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
