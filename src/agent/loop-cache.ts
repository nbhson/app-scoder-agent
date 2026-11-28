/**
 * Cache chống lặp trong một run (loop-breaker tầng thực thi).
 *
 * Doom-loop guardrail chỉ can thiệp SAU khi tool đã chạy xong. Với model hay lặp
 * theo chu kỳ (`read → grep → web_fetch → lặp lại`), chi phí thật nằm ở chỗ tool
 * bị chạy lại mỗi vòng: fetch lại đúng URL, grep lại đúng pattern, đọc lại đúng
 * file. Cache này cắt ngay từ nguồn: lần thứ 2 gọi đúng cùng tool + cùng args thì
 * KHÔNG chạy thật, trả lại kết quả cũ kèm dòng "bạn đã gọi lệnh này rồi" — bằng
 * chứng cụ thể để model thoát loop thay vì cãi lại với chính nó.
 *
 * An toàn:
 *  - chỉ tool read-only được cache (caller lọc qua READONLY_TOOLS);
 *  - mọi tool biến đổi (write/edit/patch/run_command) xoá sạch cache — thế giới
 *    đã đổi thì kết quả đọc cũ không còn đúng nữa;
 *  - chỉ cache kết quả ok; lỗi phải được thử lại thật (error-loop lo việc đó).
 */
import { callSignature } from "./tool-signature.js";

export interface CachedCall {
  ok: boolean;
  output: string;
  /** Bước đã chạy thật lần đầu — trích dẫn lại cho model thấy nó đang lặp. */
  step: number;
}

/**
 * U4: một lần đọc file trong run — path + đoạn dòng đã thực nhận.
 * Doom-loop args khớp nguyên văn (`read_file offset=1` rồi `offset=1` nữa) đã bị
 * khoá chính xác bắt; nhưng model local hay đọc LỆCH NHỎ (`1–92` rồi `1–58` của
 * cùng file — log thật 20261128-135232): args khác ⇒ cache cũ lọt. Bảng range
 * này bắt cả trường hợp chồng/phủ một phần.
 */
export interface ReadRange {
  path: string;
  start: number;
  /** Dòng cuối KHÍT đã trả (inclusive). Infinity = "đến hết file". */
  end: number;
  step: number;
  /** Nguyên văn output lần đọc (để serve lại khi bị phủ trọn). */
  output: string;
}

/** Trần range mỗi file / số file mỗi run — run dài không giữ vô hạn nội dung cũ. */
const MAX_RANGES_PER_FILE = 16;
const MAX_RANGED_FILES = 32;
/** Output lớn hơn mức này không lưu nguyên văn (serve header vẫn chạy). */
const MAX_STORED_READ_CHARS = 100_000;

/** `./a.md`, `a//b.md` → cùng khoá; không resolve symlink (đọc là đọc). */
export function normalizeReadPath(raw: string): string {
  return raw.trim().replace(/^\.\//, "").replace(/\/{2,}/g, "/");
}

export interface ReadSlice {
  path: string;
  start: number;
  end: number;
}

/**
 * Args JSON của read_file → {path,start,end}. offset mặc định 1; thiếu limit ⇒
 * end = ∞ (tool tự cắt theo trần nội bộ, coi như "đến hết"). Args hỏng JSON →
 * null — caller bỏ qua kiểm tra chồng, KHÔNG đoán bừa.
 */
export function parseReadArgs(raw: string | undefined): ReadSlice | null {
  if (!raw) return null;
  try {
    const a = JSON.parse(raw) as { path?: unknown; offset?: unknown; limit?: unknown };
    if (typeof a.path !== "string" || !a.path.trim()) return null;
    const start = typeof a.offset === "number" && Number.isFinite(a.offset) && a.offset >= 1 ? Math.floor(a.offset) : 1;
    const end = typeof a.limit === "number" && Number.isFinite(a.limit) && a.limit >= 1 ? start + Math.floor(a.limit) - 1 : Infinity;
    return { path: normalizeReadPath(a.path), start, end };
  } catch {
    return null;
  }
}

/**
 * Dòng cuối KHÍT mà output này thực nhận (inclusive). read-file.ts chỉ in
 * header `[lines A-B of N]` khi offset>1 hoặc B<N — nên:
 *  - không header ⇒ cả file đã nằm trong output ⇒ ∞;
 *  - header với B === N ⇒ chạm EOF ⇒ ∞ (lần đọc sau offset sâu hơn được phủ);
 *  - footer "more line(s)" ⇒ chỉ A–B là nội dung thật.
 * Output dính `clamp(... "truncated" ...)` (dòng khổng lồ) ⇒ tin header B, không
 * đoán EOF — thà sót dedupe còn hơn serve bản cụt như bản đầy đủ.
 */
export function readLinesCovered(output: string): number {
  if (/\[truncated/.test(output)) {
    const m = output.match(/^\[lines (\d+)-(\d+) of (\d+)/);
    if (m) return Number(m[2]);
  }
  const m = output.match(/^\[lines (\d+)-(\d+) of (\d+)/);
  if (!m) return Infinity; // full-file read
  const end = Number(m[2]);
  const total = Number(m[3]);
  return end >= total ? Infinity : end;
}

/** Trần số entry mỗi run (FIFO) — run dài không giữ vô hạn output cũ. */
const MAX_ENTRIES = 64;

export class LoopCallCache {
  private entries = new Map<string, CachedCall>();
  private reads = new Map<string, ReadRange[]>();
  /** Số lần tra trúng — đo mức độ lặp, log ra để debug model hay loop. */
  hits = 0;
  /** Lý do xoá cache gần nhất (quan sát được, không ảnh hưởng hành vi). */
  lastInvalidatedReason = "";

  /** Xoá toàn bộ state — gọi đầu mỗi run (đồng bộ với guardrails.reset()). */
  reset(): void {
    this.entries.clear();
    this.reads.clear();
    this.hits = 0;
    this.lastInvalidatedReason = "";
  }

  /** Khoá tra theo tool + args đã chuẩn hoá (không phụ thuộc cách model in JSON). */
  keyFor(name: string, rawArgs: string | undefined): string {
    return callSignature(name, rawArgs);
  }

  lookup(key: string): CachedCall | null {
    const hit = this.entries.get(key) ?? null;
    if (hit) this.hits++;
    return hit;
  }

  /** Ghi kết quả run-thật đầu tiên; không ghi đè (lần đầu là bản gốc). */
  record(key: string, step: number, call: { ok: boolean; output: string }): void {
    if (!call.ok) return;
    if (this.entries.has(key)) return;
    if (this.entries.size >= MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { ok: call.ok, output: call.output, step });
  }

  /** Thế giới đổi (tool biến đổi chạy thành công) ⇒ mọi kết quả đọc cũ vô giá trị. */
  invalidate(reason: string): void {
    const had = this.entries.size > 0 || this.reads.size > 0;
    this.entries.clear();
    this.reads.clear();
    if (had) this.lastInvalidatedReason = reason;
  }

  // ── U4: phủ range theo file (bắt read_file lệch offset) ──────────────────

  /** Entry đã biết CHỨA TRỌN [start,end] của file — ưu tiên bản nhỏ nhất (ít thừa nhất). */
  coveredRead(path: string, start: number, end: number): ReadRange | null {
    let best: ReadRange | null = null;
    for (const r of this.reads.get(normalizeReadPath(path)) ?? []) {
      if (r.start <= start && r.end >= end) {
        if (!best || r.end - r.start < best.end - best.start) best = r;
      }
    }
    return best;
  }

  /** Các range đã đọc CHỒNG một phần (không chứa trọn) lên [start,end]. */
  overlapRanges(path: string, start: number, end: number): ReadRange[] {
    return (this.reads.get(normalizeReadPath(path)) ?? []).filter(
      (r) => r.start <= end && start <= r.end && !(r.start <= start && r.end >= end),
    );
  }

  noteRead(path: string, start: number, end: number, step: number, output: string): void {
    const key = normalizeReadPath(path);
    if (!this.reads.has(key) && this.reads.size >= MAX_RANGED_FILES) {
      const oldest = this.reads.keys().next().value;
      if (oldest !== undefined) this.reads.delete(oldest);
    }
    const list = this.reads.get(key) ?? [];
    if (list.length >= MAX_RANGES_PER_FILE) list.shift();
    list.push({ path: key, start, end, step, output: output.length <= MAX_STORED_READ_CHARS ? output : "" });
    this.reads.set(key, list);
  }

  size(): number {
    return this.entries.size;
  }
}
