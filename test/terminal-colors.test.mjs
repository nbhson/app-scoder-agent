/**
 * T-09d — OSC 10/11 terminal-default color custody (terminal-colors.ts):
 * encodeOscRgb formats, setTerminalColors slot logic, and the installThemeColors
 * paint + OSC 110/111 reset (no stdin read → no input race, idempotent, guards).
 * Chạy: node --test test/terminal-colors.test.mjs (sau khi npm run build)
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { encodeOscRgb, setTerminalColors, installThemeColors, paintThemeColors } from "../dist/tui/terminal-colors.js";

const ST = "\x1b\\";

function fakeStdout() {
  const writes = [];
  return { writes, write: (s) => { writes.push(s); return true; } };
}

describe("encodeOscRgb", () => {
  it("hex + tên ANSI + rgb() → rgb: payload", () => {
    assert.equal(encodeOscRgb("#e6e2f0"), "rgb:e6/e2/f0");
    assert.equal(encodeOscRgb("cyan"), "rgb:00/80/80"); // bảng ansi-styles
    assert.equal(encodeOscRgb("rgb(1,2,3)"), "rgb:01/02/03");
    assert.equal(encodeOscRgb("#abc"), "rgb:aa/bb/cc");
    assert.equal(encodeOscRgb(undefined), null);
    assert.equal(encodeOscRgb("notacolor"), null);
  });
});

describe("setTerminalColors", () => {
  it("ghi cả hai slot, đúng thứ tự fg rồi bg", () => {
    const out = fakeStdout();
    setTerminalColors(out, { foreground: "#e6e2f0", background: "#151020" });
    assert.deepEqual(out.writes, [
      `\x1b]10;rgb:e6/e2/f0${ST}`,
      `\x1b]11;rgb:15/10/20${ST}`,
    ]);
  });
  it("chỉ ghi slot có màu (null/rỗng bị bỏ)", () => {
    const out = fakeStdout();
    setTerminalColors(out, { foreground: "#ffffff", background: null });
    assert.deepEqual(out.writes, [`\x1b]10;rgb:ff/ff/ff${ST}`]);
    const none = fakeStdout();
    setTerminalColors(none, {});
    assert.deepEqual(none.writes, []);
  });
});

describe("installThemeColors (paint + OSC 110/111 reset)", () => {
  const savedEnv = {};
  afterEach(() => { for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  function stashEnv() { for (const k of ["NO_COLOR", "SCODER_PLAIN", "TERM"]) { if (!(k in savedEnv)) savedEnv[k] = process.env[k]; } }

  it("palette đầy đủ → paint OSC 10/11; restore() viết 110/111, idempotent", () => {
    const out = fakeStdout();
    const restore = installThemeColors({ background: "#151020", text: "#e6e2f0" }, out);
    assert.deepEqual(out.writes, [
      `\x1b]10;rgb:e6/e2/f0${ST}`,
      `\x1b]11;rgb:15/10/20${ST}`,
    ]);
    restore();
    assert.match(out.writes.at(-1), /\x1b\]110\x1b\\\x1b\]111\x1b\\/);
    const n = out.writes.length;
    restore(); // idempotent
    assert.equal(out.writes.length, n, "restore lần 2 không ghi thêm");
  });
  it("KHÔNG đụng stdin — chỉ write stdout (thiết kế no-query)", () => {
    // stdin không còn là tham số: API chỉ nhận stdout. Bắt bằng TS ở runtime:
    const out = fakeStdout();
    assert.equal(installThemeColors.length, 2); // (theme, stdout)
    installThemeColors({ background: "#000000", text: "#ffffff" }, out)();
  });
  it("mono (thiếu text/background) → noop, không ghi gì", () => {
    const out = fakeStdout();
    const restore = installThemeColors({ brand: "white" }, out);
    restore();
    assert.deepEqual(out.writes, []);
  });
  it("NO_COLOR → noop", () => {
    stashEnv();
    process.env.NO_COLOR = "1";
    const out = fakeStdout();
    const restore = installThemeColors({ background: "#151020", text: "#e6e2f0" }, out);
    restore();
    assert.deepEqual(out.writes, []);
  });
  it("SCODER_PLAIN=1 → noop", () => {
    stashEnv();
    process.env.SCODER_PLAIN = "1";
    const out = fakeStdout();
    const restore = installThemeColors({ background: "#151020", text: "#e6e2f0" }, out);
    restore();
    assert.deepEqual(out.writes, []);
  });
});

describe("paintThemeColors (hot-swap /theme, /bg)", () => {
  // Module-level dedupe cache → mỗi case dùng theme riêng, khác nhau nên không
  // ảnh hưởng thứ tự; case "dedupe" chạy ngay sau paint cùng cặp để bắt trạng thái.
  it("paint theme mới → ghi OSC 10/11; paint LẶP cặp cũ → không ghi thêm", () => {
    const out = fakeStdout();
    paintThemeColors({ text: "#26221c", background: "#ffffec" }, out);
    assert.deepEqual(out.writes, [
      `\x1b]10;rgb:26/22/1c${ST}`,
      `\x1b]11;rgb:ff/ff/ec${ST}`,
    ]);
    paintThemeColors({ text: "#26221c", background: "#ffffec" }, out);
    assert.equal(out.writes.length, 2, "dedupe: cặp fg/bg không đổi → im lặng (startup install + mount effect)");
  });
  it("đổi theme → ghi cặp mới (default fg không giữ màu theme cũ)", () => {
    const out = fakeStdout();
    paintThemeColors({ text: "#e6e2f0", background: "#151020" }, out);
    out.writes.length = 0;
    paintThemeColors({ text: "#26221c", background: "#ffffec" }, out);
    assert.deepEqual(out.writes, [
      `\x1b]10;rgb:26/22/1c${ST}`,
      `\x1b]11;rgb:ff/ff/ec${ST}`,
    ]);
  });
  it("bg → off: trả background slot về terminal (OSC 111), fg vẫn paint", () => {
    const out = fakeStdout();
    paintThemeColors({ text: "#000000", background: "#ff0000" }, out); // đổi cặp để chắc không dedupe
    out.writes.length = 0;
    paintThemeColors({ text: "#000000", background: undefined }, out);
    assert.deepEqual(out.writes, [
      `\x1b]111${ST}`, // reset bg trước
      `\x1b]10;rgb:00/00/00${ST}`, // fg slot (bg null → không ghi 11)
    ]);
  });
});
