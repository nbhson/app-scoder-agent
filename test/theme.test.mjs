/**
 * T-09 unit tests — theme engine (getTheme resolution + hot-swap).
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { getTheme, setActiveTheme, useNamedTheme, setActiveBackground, resolveBackground, THEMES, theme, defaultThemeName } from "../dist/tui/theme.js";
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
  setActiveTheme(THEMES.mission);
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
  it("default: undefined → transparent (mirror terminal)", () => {
    assert.equal(getTheme(workdir).background, undefined);
  });
  it("configBackground (rc/SCODER_BG) áp dụng khi không có theme.json", () => {
    assert.equal(getTheme(workdir, undefined, "gray").background, "gray");
  });
  it("theme.json inline background KHÔNG bị filter k-in-base bỏ mất — thắng configBackground", () => {
    mkdirSync(join(workdir, ".scoder"), { recursive: true });
    writeFileSync(join(workdir, ".scoder", "theme.json"), JSON.stringify({ background: "#262626" }));
    assert.equal(getTheme(workdir, undefined, "gray").background, "#262626");
  });
  it("color sai → bỏ qua (về transparent), không crash", () => {
    assert.equal(getTheme(workdir, undefined, "notacolor").background, undefined);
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
    setActiveTheme(THEMES.mission);
    assert.match(setActiveBackground("gray"), /gray/);
    assert.equal(THEMES.mission.background, undefined, "palette builtin không bị dirty");
    assert.match(setActiveBackground("off"), /off/);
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
