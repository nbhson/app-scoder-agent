# Run Quality Upgrade — hết vướng khi dùng hằng ngày (U1–U5)

> Trạng thái: **HOÀN TẤT — land v1.8.0** (29/11/2026). Base: v1.7.0.
> Nguồn yêu cầu: phân tích ~25 session thật trong `~/.scoder/sessions` —
> không phải tính năng trang trí, mỗi U đánh vào một triệu chứng đã xảy ra.

## 0. Bằng chứng từ log thật

| Triệu chứng | Session | Diễn biến |
|---|---|---|
| Hỏi "feature mới nhất của angular" → agent lục $HOME thay vì ra web, **210s**, trả lời từ README tutorial cũ; user các hôm trước phải nhắc "hãy tìm từ internet xem" | `20261128-135232`, `20261124-154057` | Không có tool search — `web_fetch` chỉ fetch URL chính xác |
| "vẽ mermaid chart" → agent tạo `.mmd`/`.png` vào thẳng $HOME; user SIGINT, gõ "ý tôi là muốn bạn vẽ trực tiếp ở đây" — **3 run fail liên tiếp** | `20261126-204906` | System prompt không có quy tắc deliverable inline |
| Run làm việc với cwd = **$HOME**: `list_files` trả `Library/Application Scripts/…`, grep rác | `20261128-135232` | Không có cảnh báo workspace |
| Đọc `README.md` 2 lần vùng dòng chồng nhau (1–92 rồi 1–58 của cùng file 125 dòng) — loop-cache chỉ khớp args nguyên văn | `20261128-135232` | Thiếu fuzzy dedupe theo range |
| Run research >3 phút không câu trả lời trung gian; SIGINT gắn nhãn `fail` dù đã có đáp án tốt | `20261127-232615`, `20261126-204906` | Thiếu nudge + summary "stopped" dễ hiểu nhầm agent lỗi |

## 1. U1 — Tool `web_search` (+ hint "tin mới phải ra web")

- **File mới `src/tools/web-search.ts`**: tìm DuckDuckGo (`https://html.duckduckgo.com/html/?q=`),
  parse `result__a`/`result__snippet`, gỡ redirect `uddg=`, decode entities, bỏ quảng cáo (`result--ad`).
  - Fetch qua `resolvePinnedAddress` + `pinnedRequest` của `webfetch.ts` — **thừa kế toàn bộ
    SSRF pinning/redirect validation**, không tự viết HTTP.
  - Env `SCODER_SEARCH_URL` override endpoint (test local server + tự chọn mirror).
  - Args: `query` (bắt buộc), `count` (default 8, cap 15). Output: `# | title / url / snippet(300)`.
- `registry.ts`: đăng ký tool + **sửa mô tả `web_fetch`** ("use web_search first to find URLs").
- `tool-signature.ts`: thêm `web_search` vào `READ_ONLY_TOOLS` (cache + song song + phase "explore"
  — `router/classifier.ts` đã dự phòng tên này sẵn).
- `prompt.ts` (chỉ V6 — V5/V4 đóng băng rollback): Tool policy thêm dòng
  web_search + quy tắc: câu hỏi **latest/newest/version/news → phải ra web**, không trả lời
  từ memory hay file local cũ.
- Test mới `test/web-search.test.mjs`: unit parser (fixture HTML: redirect, entity, ad, rỗng)
  + integration qua local HTTP server (`SCODER_SEARCH_URL` + `SCODER_WEB_ALLOW_PRIVATE=1`).

## 2. U2 — Diagram phải in inline, không tạo file rác

- `prompt.ts` V6 `output`: user hỏi "vẽ/draw/plot/chart" → in ```mermaid fence thẳng vào câu trả lời
  (TUI đã render thật từ v1.6); **cấm** tạo `.mmd`/`.png` trừ khi user yêu cầu rõ ra file.
- Không thêm guardrail mới cho U2 — rule cũ (completion-claim) + prompt contract đủ; tránh thêm
  đường can thiệp loop.

## 3. U3 — Cảnh báo workspace = $HOME

- Mới `src/cli/workspace-check.ts`: `workspaceAdvisory(workdir, homedir?)` thuần, test được:
  - `workdir === homedir` → warn: đây là HOME, không phải project; file rác sẽ rơi vào đây;
    gợi ý `cd <project>` hoặc `--workdir`.
  - Không phải home nhưng không có project marker (`.git`, `package.json`, `pyproject.toml`,
    `go.mod`, `Cargo.toml`, `pom.xml`, `*.sln`) → info nhẹ.
- `main.ts`: gọi 1 lần sau `loadConfig`, in ở các đường chạy agent (`tui`, repl fallback,
  run-once, serve) — subcommand khác (list/cost/logs/models) không ồn.
- `prompt-builder.ts` `buildEnvInfo`: khi workdir === homedir → nối
  `NOTE: this is the user's HOME directory, not a project` vào Environment (model tự biết hỏi lại).
- Test mới `test/workspace-check.test.mjs`.

## 4. U4 — Fuzzy dedupe `read_file` theo range

- `loop-cache.ts`: thêm `reads: Map<path, Range[]>` (`{start,end,step,output}`):
  - `coveredRead(path,start,end)` → entry chứa trọn range (end = ∞ khi model không gửi limit);
  - `overlaps(...)` → các entry chồng một phần;
  - `reset()`/`invalidate()` xoá kèm (thế giới đổi ⇒ range cũ vô giá trị).
- `tool-executor.ts`:
  - `lookupCachedRead`: `read_file` chưa khớp khoá nguyên văn thì thử containment → serve
    kết quả cũ với header `[OVERLAPPING READ — these lines came with the range read at step N]`
    (hành vi DUPLICATE CALL cũ giữ nguyên text);
  - call thật có overlap một phần → output vẫn trả đủ, nối NOTE liệt kê range đã đọc;
  - mọi `read_file` ok được `noteRead` (end tính theo **số dòng thực trả** trong output).
- Test mới `test/loop-cache-read.test.mjs` (unit cache) + giữ nguyên test `DUPLICATE CALL` cũ.

## 5. U5 — Explore-stall nudge + nhãn "interrupted" rõ hơn

- `guardrails.ts`:
  - `GuardrailOptions.exploreNudgeStep` (default **12**), tracker `readOnlyRunSteps` +
    `exploreNudgeInjected` (reset per-run như `wrapUpInjected`);
  - rule mới `explore-stall` sau `doom-loop`: `!filesModified && readOnlyRunSteps >= N`
    → inject **một lần/run** reminder: "đừng khám phá nữa — trả lời ngay với những gì đã biết,
    hoặc dùng web_search, hoặc nói rõ thiếu gì";
  - run-loop đánh dấu qua `markExploreNudgeInjected()` cùng pattern `markLoopIntervention`.
- `run-loop.ts`: summary khi SIGINT đổi `Agent stopped: interrupted by user (SIGINT). Best
  available answer…` → `Run interrupted by user (SIGINT) — best answer so far: …`
  (giữ `success:false` — exit code CLI không đổi; chỉ hết hiểu nhầm agent hỏng).
- `config.ts`: thêm `exploreNudgeStep` vào 2 type `guardrails`; ví dụ trong
  `.scoderrc.example.json`.

## 6. Docs & release

- README (mục tools + version dòng đầu vẫn stale 0.9.7 → 1.8.0), `docs/commands.md`/`docs/api.md`
  nếu có bảng tool, `src/tools/README.md`, `docs/guardrails.md` (rule explore-stall),
  `CHANGELOG.md` `[1.8.0]`, package.json `1.7.0 → 1.8.0`.

## 7. Gates

Mỗi U: `npm run build && npm run typecheck && npm run lint` + test liên quan;
toàn bộ: `npm test` (unit+e2e+MCP) · `npm run eval` · `npm run check:layers` · `npm run docs:check`.

## 8. Thứ tự

U1 → U2 → U3 → U4 → U5 → docs/changelog/version (U1+U2 giải quyết đúng 2 pain lặp nhiều nhất).
