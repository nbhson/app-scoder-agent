/**
 * Đính kèm ảnh vào chat: đọc file ảnh → data URL cho message multimodal.
 * TUI (/image + paste path) là frontend chính; lớp agent/llm chỉ nhận data
 * URL đã validate ở đây (magic bytes, cỡ file, định dạng gửi được đi cả
 * Anthropic lẫn OpenAI-compatible).
 */
import { openSync, readSync, closeSync, readFileSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { detectImageBytes } from "./image.js";

export interface ImageAttachment {
  /** Tên hiển thị (basename). */
  name: string;
  /** Đường dẫn tuyệt đối đã resolve (thông báo lỗi/tracking). */
  path: string;
  /** `data:image/<ext>;base64,…` — vào thẳng ChatMessage content parts. */
  dataUrl: string;
  /** Số byte gốc (base64 ≈ ×4/3). */
  bytes: number;
}

/**
 * Trần byte gốc mỗi ảnh: Anthropic chặn nguồn base64 5MB — 3.5MB raw ≈
 * 4.7MB sau base64, an toàn cho cả hai API. Ảnh lớn hơn: user nên crop/resize.
 */
export const MAX_ATTACHMENT_BYTES = 3_500_000;
/** Trần số ảnh mỗi tin nhắn (payload + chi phí vision token). */
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

/** Đuôi media Anthropic + OpenAI cùng hỗ trợ (bmp bị loại — không gửi được). */
const SENDABLE_EXT = new Set(["png", "jpg", "gif", "webp"]);
const ANTHROPIC_MEDIA_TYPE: Record<string, string> = { jpg: "image/jpeg" };

/** `image/jpg` → `image/jpeg`; ext thuần → media type chuẩn. */
export function normalizeMediaType(ext: string): string {
  return ANTHROPIC_MEDIA_TYPE[ext] ?? `image/${ext}`;
}

/** Mở rộng `~`, `file://`, bỏ quotes — paste từ Finder/Explorer hay gặp. */
export function expandAttachmentPath(input: string, workdir: string): string {
  let p = input.trim().replace(/^["']|["']$/g, "");
  if (p.startsWith("file://")) p = decodeURIComponent(p.slice("file://".length));
  if (p === "~") p = homedir();
  else if (p.startsWith("~/")) p = resolve(homedir(), p.slice(2));
  return isAbsolute(p) ? p : resolve(workdir, p);
}

/**
 * Đọc file ảnh → attachment. Ném Error message thân thiện UI khi: không tồn
 * tại, là thư mục, không phải ảnh (magic bytes), định dạng không gửi được,
 * quá cỡ. Probe 16 byte đầu trước khi slurp — file text lớn không bị đọc
 * toàn bộ chỉ để bị từ chối.
 */
export function loadImageAttachment(input: string, workdir: string): ImageAttachment {
  const abs = expandAttachmentPath(input, workdir);
  let st;
  try {
    st = statSync(abs);
  } catch {
    throw new Error(`not a readable file: ${abs}`);
  }
  if (st.isDirectory()) throw new Error(`${basename(abs)} is a directory — pass an image file`);
  if (st.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      `${basename(abs)} is ${(st.size / 1024 / 1024).toFixed(1)}MB — limit ${(MAX_ATTACHMENT_BYTES / 1024 / 1024).toFixed(1)}MB (crop/resize it first)`,
    );
  }
  let ext: string | null;
  const fd = openSync(abs, "r");
  try {
    const head = Buffer.allocUnsafe(16);
    const rd = readSync(fd, head, 0, 16, 0);
    ext = detectImageBytes(head.subarray(0, rd));
  } finally {
    closeSync(fd);
  }
  if (!ext) throw new Error(`${basename(abs)} is not an image (magic bytes: png/jpg/gif/bmp/webp only)`);
  if (!SENDABLE_EXT.has(ext)) throw new Error(`${basename(abs)} is ${ext} — providers accept png/jpg/gif/webp`);
  return attachmentFromBuffer(readFileSync(abs), basename(abs), abs);
}

/** Buffer ảnh đã đọc → attachment (magic bytes + cỡ + định dạng gửi được). */
export function attachmentFromBuffer(buf: Buffer, name: string, path = ""): ImageAttachment {
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      `${name} is ${(buf.length / 1024 / 1024).toFixed(1)}MB — limit ${(MAX_ATTACHMENT_BYTES / 1024 / 1024).toFixed(1)}MB (crop/resize it first)`,
    );
  }
  const ext = detectImageBytes(buf);
  if (!ext) throw new Error(`${name} is not an image (magic bytes: png/jpg/gif/bmp/webp only)`);
  if (!SENDABLE_EXT.has(ext)) throw new Error(`${name} is ${ext} — providers accept png/jpg/gif/webp`);
  return { name, path, dataUrl: `data:${normalizeMediaType(ext)};base64,${buf.toString("base64")}`, bytes: buf.length };
}

const execFileAsync = promisify(execFile);

/**
 * macOS: đọc ẢNH TRỰC TIẾP từ clipboard (Ctrl+Shift+V trong TUI). Terminal chỉ
 * chuyển TEXT qua PTY — Terminal.app paste ảnh bitmap là không có gì tới app,
 * nên đọc hẳn clipboard bằng osascript (builtin, không cần pngpaste):
 * flavor PNGf → file; chỉ có TIFF (một số app ghi TIFF) → sips đổi ra PNG.
 * Không có ảnh / quyền bị từ chối / hết timeout → null (caller notice).
 */
export async function captureClipboardAttachment(): Promise<ImageAttachment | null> {
  if (process.platform !== "darwin") return null;
  const dir = mkdtempSync(join(tmpdir(), "scoder-clip-"));
  const raw = join(dir, "clip");
  try {
    // «class …» là literal AppleScript — path mkdtemp chỉ chứa [A-Za-z0-9-],
    // không có nháy nên nhúng thẳng an toàn.
    const script =
      `set p to POSIX file "${raw}"\n` +
      "try\n" +
      "  set d to (the clipboard as \u00abclass PNGf\u00bb)\n" +
      "  set fh to open for access p with write permission\n" +
      "  write d to fh\n" +
      "  close access fh\n" +
      '  return "png"\n' +
      "on error\n" +
      "  try\n" +
      "    set d to (the clipboard as \u00abclass TIFF\u00bb)\n" +
      "    set fh to open for access p with write permission\n" +
      "    write d to fh\n" +
      "    close access fh\n" +
      '    return "tiff"\n' +
      "  on error\n" +
      '    return "none"\n' +
      "  end try\n" +
      "end try";
    let flavor = "";
    try {
      const { stdout } = await execFileAsync("osascript", ["-e", script], { timeout: 15000 });
      flavor = stdout.trim();
    } catch {
      return null; // không có osascript / user deny clipboard access / treo
    }
    if (flavor !== "png" && flavor !== "tiff") return null;
    let target = raw;
    if (flavor === "tiff") {
      target = join(dir, "clip.png");
      try {
        await execFileAsync("sips", ["-s", "format", "png", raw, "--out", target], { timeout: 15000 });
      } catch {
        return null;
      }
    }
    return attachmentFromBuffer(readFileSync(target), "clipboard.png");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Text dán một dòng có phải ĐƯỜNG DẪN ảnh không? iTerm2/Finder copy file →
 * paste ra path — biến nó thành đính kèm thay vì text. Yêu cầu: 1 dòng,
 * trông như path (/, ~, file://, hoặc đuôi ảnh), tồn tại, magic bytes là ảnh.
 * Sai nhận chỉ khi user dán đúng path ảnh thật — attach là ý định hợp lệ.
 */
export function detectPastedImagePath(pasted: string, workdir: string): string | null {
  const line = pasted.trim();
  if (!line || line.includes("\n")) return null;
  if (!/^(\/|~\/|file:\/\/|\.\/|\.\.\/)/.test(line) && !/\.(png|jpe?g|gif|bmp|webp)$/i.test(line)) return null;
  const abs = expandAttachmentPath(line, workdir);
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size === 0 || st.size > MAX_ATTACHMENT_BYTES) return null;
    const fd = openSync(abs, "r");
    let isImg = false;
    try {
      const head = Buffer.allocUnsafe(16);
      const rd = readSync(fd, head, 0, 16, 0);
      isImg = SENDABLE_EXT.has(detectImageBytes(head.subarray(0, rd)) ?? "");
    } finally {
      closeSync(fd);
    }
    return isImg ? abs : null;
  } catch {
    return null;
  }
}

/** Data URL của attachment có vượt ảnh thường — dùng chung cho cả 2 API. */
export function attachmentUrls(attachments: ImageAttachment[]): string[] {
  return attachments.map((a) => a.dataUrl);
}
