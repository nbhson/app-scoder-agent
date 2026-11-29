/**
 * T8: chat multimodal — ảnh đính kèm đi từ file → data URL → content parts →
 * wire format 2 provider, không vỡ token budget / steering / TUI state.
 * Chạy: node --test test/chat-image.test.mjs (sau khi npm run build)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { buildUserContent, contentToText, contentImages } from "../dist/llm/llm.js";
import { toAnthropicMessages } from "../dist/llm/provider-anthropic.js";
import { estimateDataUrlTokens, halfblockRowsFromDataUrl, parseDataUrl } from "../dist/media/image.js";
import {
  loadImageAttachment,
  detectPastedImagePath,
  expandAttachmentPath,
  normalizeMediaType,
  attachmentFromBuffer,
  captureClipboardAttachment,
  MAX_ATTACHMENT_BYTES,
} from "../dist/media/attach.js";
import { estimateHistoryTokens } from "../dist/router/types.js";
import { SteeringInbox } from "../dist/session/steering.js";
import { historyPressure } from "../dist/context/context.js";
import { initialState, applyEvent } from "../dist/tui/state.js";

// PNG thật (IHDR+IDAT+IEND) — copy helper từ tui-image.test.mjs.
function makePng(width, height, rgbAt = () => [10, 20, 30]) {
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = rgbAt(x, y);
      const o = y * (stride + 1) + 1 + x * 3;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const dir = mkdtempSync(join(tmpdir(), "scoder-chatimg-"));

describe("buildUserContent / content accessors (llm)", () => {
  it("không ảnh → chuỗi nguyên văn (giữ wire + cache như cũ)", () => {
    assert.equal(buildUserContent("hello", []), "hello");
    assert.equal(buildUserContent("hello"), "hello");
  });
  it("có ảnh → mảng parts text trước, ảnh sau", () => {
    const c = buildUserContent("nhìn này", ["data:image/png;base64,AAA"]);
    assert.ok(Array.isArray(c));
    assert.deepEqual(c, [
      { type: "text", text: "nhìn này" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
    ]);
  });
  it("chỉ ảnh không caption → mảng không có part text", () => {
    const c = buildUserContent("", ["data:image/png;base64,AAA"]);
    assert.equal(c.length, 1);
    assert.equal(c[0].type, "image_url");
  });
  it("contentToText/contentImages đọc cả 2 dạng", () => {
    const c = buildUserContent("a", ["data:image/png;base64,AAA", "data:image/gif;base64,BBB"]);
    assert.equal(contentToText(c), "a");
    assert.equal(contentImages(c).length, 2);
    assert.equal(contentToText("plain"), "plain");
    assert.equal(contentImages(null).length, 0);
  });
});

describe("toAnthropicMessages (multimodal)", () => {
  it("user parts → blocks text + image base64, jpg→jpeg", () => {
    const { messages } = toAnthropicMessages([
      { role: "user", content: buildUserContent("đây", ["data:image/jpg;base64,/9j/4AAQ"]) },
    ]);
    assert.deepEqual(messages[0].content, [
      { type: "text", text: "đây" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" } },
    ]);
  });
  it("user content chuỗi thường giữ nguyên (string, không mảng)", () => {
    const { messages } = toAnthropicMessages([{ role: "user", content: "thoại thuần" }]);
    assert.equal(messages[0].content, "thoại thuần");
  });
  it("tool_result + assistant vẫn dịch đúng sau khi content rộng hơn", () => {
    const { messages } = toAnthropicMessages([
      { role: "assistant", content: "để tôi đọc", tool_calls: [{ id: "t1", name: "read_file", arguments: "{}" }] },
      { role: "tool", tool_call_id: "t1", content: "ok" },
    ]);
    assert.equal(messages[0].role, "assistant");
    assert.equal(messages[1].role, "user");
    assert.equal(messages[1].content[0].type, "tool_result");
  });
});

describe("media/attach", () => {
  it("PNG file → attachment data URL + name + bytes", () => {
    const f = join(dir, "anh.png");
    const png = makePng(6, 4);
    writeFileSync(f, png);
    const a = loadImageAttachment(f, dir);
    assert.equal(a.name, "anh.png");
    assert.equal(a.path, f);
    assert.ok(a.dataUrl.startsWith("data:image/png;base64,"));
    assert.equal(a.bytes, png.length);
    assert.deepEqual(parseDataUrl(a.dataUrl).base64, png.toString("base64"));
  });
  it("đuôi giả (text đổi tên .png) → lỗi magic bytes; BMP → lỗi định dạng", () => {
    const fake = join(dir, "fake.png");
    writeFileSync(fake, "đây là text, không phải ảnh");
    assert.throws(() => loadImageAttachment(fake, dir), /not an image/);
    const bmp = join(dir, "anh.bmp");
    writeFileSync(bmp, Buffer.concat([Buffer.from("BM"), Buffer.alloc(14)]));
    assert.throws(() => loadImageAttachment(bmp, dir), /providers accept/);
  });
  it("không tồn tại / thư mục / quá cỡ → message thân thiện", () => {
    assert.throws(() => loadImageAttachment(join(dir, "khong-co.png"), dir), /not a readable file/);
    assert.throws(() => loadImageAttachment(dir, dir), /is a directory/);
    const big = join(dir, "to.png");
    const png = makePng(4, 4);
    const head = Buffer.from(png.subarray(0, 8));
    writeFileSync(big, Buffer.concat([head, Buffer.alloc(MAX_ATTACHMENT_BYTES + 10)]));
    assert.throws(() => loadImageAttachment(big, dir), /limit/);
  });
  it("expandAttachmentPath: ~, file://, quotes, tương đối", () => {
    assert.ok(!expandAttachmentPath("~/a.png", dir).startsWith("~"));
    assert.equal(expandAttachmentPath("file:///tmp/x.png", dir), "/tmp/x.png");
    assert.equal(expandAttachmentPath('"/tmp/y.png"', dir), "/tmp/y.png");
    assert.equal(expandAttachmentPath("a.png", dir), join(dir, "a.png"));
    assert.equal(normalizeMediaType("jpg"), "image/jpeg");
    assert.equal(normalizeMediaType("png"), "image/png");
  });
  it("detectPastedImagePath: path ảnh thật → abs; text/multi-line/path ảo → null", () => {
    const f = join(dir, "paste.png");
    writeFileSync(f, makePng(3, 3));
    assert.equal(detectPastedImagePath(f, dir), f);
    assert.equal(detectPastedImagePath(`  ${f}  `, dir), f);
    assert.equal(detectPastedImagePath("xin chào", dir), null);
    assert.equal(detectPastedImagePath(`a\n${f}`, dir), null);
    assert.equal(detectPastedImagePath(join(dir, "khong-ton-tai.png"), dir), null);
  });
});

describe("ước lượng token ảnh", () => {
  it("estimateDataUrlTokens = w·h/750, clamp 1600", () => {
    const small = `data:image/png;base64,${makePng(300, 300).toString("base64")}`;
    assert.equal(estimateDataUrlTokens(small), Math.ceil((300 * 300) / 750));
    const big = `data:image/png;base64,${makePng(2000, 2000).toString("base64")}`;
    assert.equal(estimateDataUrlTokens(big), 1600);
    assert.equal(estimateDataUrlTokens("http://khong-phai-data-url"), 1600);
  });
  it("historyPressure: base64 không bị tokenize như text", () => {
    const url = `data:image/png;base64,${makePng(300, 300, (x, y) => [(x * 7) & 255, (y * 13) & 255, (x ^ y) & 255]).toString("base64")}`;
    const msg = { role: "user", content: buildUserContent("caption", [url]) };
    const p = historyPressure([msg], 1_000_000);
    assert.ok(url.length > 3000, "data URL phải dài để bài test có nghĩa");
    assert.ok(p.tokens < url.length / 2, `tokens ${p.tokens} không được tới từ base64`);
    assert.ok(p.tokens >= 120, "còn ước lượng vision token cho ảnh");
  });
  it("router estimateHistoryTokens chịu được mảng parts", () => {
    const n = estimateHistoryTokens([
      { role: "user", content: [{ type: "text", text: "ab" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    ]);
    assert.ok(Number.isFinite(n) && n > 0);
  });
});

describe("halfblock preview có trần dòng", () => {
  it("maxRows chặn số dòng render (ảnh cao 40px → ≤8 dòng khi cap 8)", () => {
    const url = `data:image/png;base64,${makePng(4, 40).toString("base64")}`;
    const full = halfblockRowsFromDataUrl(url);
    assert.equal(full.length, 20); // 40px / 2
    const capped = halfblockRowsFromDataUrl(url, 8);
    assert.ok(capped.length <= 8 && capped.length > 0);
  });
  it("cùng ảnh 2 cỡ không lẫn cache", () => {
    const url = `data:image/png;base64,${makePng(2, 20).toString("base64")}`;
    assert.notEqual(halfblockRowsFromDataUrl(url, 4).length, halfblockRowsFromDataUrl(url, 10).length);
  });
});

describe("SteeringInbox với ảnh", () => {
  it("steer(text, images) giữ nguyên cặp; text rỗng vẫn vào khi có ảnh", () => {
    const ib = new SteeringInbox();
    ib.steer("dừng lại", ["data:image/png;base64,AAA"]);
    ib.steer("", ["data:image/png;base64,BBB"]);
    ib.steer("", undefined); // rỗng không ảnh → bỏ qua
    const d = ib.drain();
    assert.equal(d.length, 2);
    assert.deepEqual(d[0].images, ["data:image/png;base64,AAA"]);
    assert.deepEqual(d[1], { mode: "steer", text: "", images: ["data:image/png;base64,BBB"] });
  });
});

describe("clipboard capture (Ctrl+V, macOS)", () => {
  it("attachmentFromBuffer: PNG → data URL; text/BMP/quá cỡ → lỗi", () => {
    const png = makePng(2, 2);
    const a = attachmentFromBuffer(png, "clipboard.png");
    assert.ok(a.dataUrl.startsWith("data:image/png;base64,"));
    assert.equal(a.bytes, png.length);
    assert.throws(() => attachmentFromBuffer(Buffer.from("chỉ là text"), "x.png"), /not an image/);
    assert.throws(() => attachmentFromBuffer(Buffer.concat([Buffer.from("BM"), Buffer.alloc(14)]), "x.bmp"), /providers accept/);
    assert.throws(() => attachmentFromBuffer(Buffer.alloc(MAX_ATTACHMENT_BYTES + 1), "x.png"), /limit/);
  });
  it("captureClipboardAttachment không bao giờ throw/treo — resolve null hoặc attachment", async () => {
    const r = await captureClipboardAttachment();
    assert.ok(r === null || typeof r.dataUrl === "string");
    if (process.platform !== "darwin") assert.equal(r, null, "non-macOS → null (notice hướng dẫn /image)");
  });
});

describe("TUI state", () => {
  it("initialState có pendingImages rỗng", () => {
    const s = initialState();
    assert.deepEqual(s.pendingImages, []);
  });
  it("run_start dedupe giữ user item kèm ảnh đã push lúc submit", () => {
    let s = initialState();
    const urls = ["data:image/png;base64,AAA"];
    s.items = [...s.items, { kind: "user", text: "xem ảnh này", images: urls }];
    const n0 = s.items.length;
    s = applyEvent(s, { type: "run_start", task: "xem ảnh này" });
    assert.equal(s.items.length, n0, "không duplicate dòng user");
    const first = s.items.find((i) => i.kind === "user");
    assert.deepEqual(first.images, urls, "preview ảnh sống sót qua run_start");
  });
});
