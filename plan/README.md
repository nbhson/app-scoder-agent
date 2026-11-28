# Plan — app-coding-agent

> Kế hoạch nâng cấp chuẩn enterprise — cập nhật: 29/11/2026 (RUN-QUALITY-UPGRADE)

## Phiên 29/11/2026 — RUN-QUALITY-UPGRADE (v1.8.0) — ĐÃ LAND

Xuất phát từ phân tích ~25 session thật trong `~/.scoder/sessions` (xem
`plan/RUN-QUALITY-UPGRADE.md` §0): U1 tool `web_search` + bắt buộc ra web cho câu
hỏi thời sự · U2 diagram in inline, cấm tạo file rác khi user nói "vẽ" · U3 cảnh báo
cwd = $HOME (CLI + Environment block) · U4 dedupe `read_file` theo range dòng
(OVERLAPPING READ / OVERLAP note) · U5 guardrail `explore-stall` (12 bước đọc liên
tiếp → nhắc 1 lần) + nhãn SIGINT "Run interrupted by user — best answer so far".
Gate: 1566/1566 unit, e2e + MCP smoke xanh, eval 17/17, lint 43 warnings (đúng budget),
typecheck/layers/docs:check sạch. Test mới: web-search, loop-cache-read (unit +
integration Agent), workspace-check, explore-stall.

## Tổng quan

`coder` — Autonomous coding agent CLI (giống opencode/cline/Claude Code):
LLM lập kế hoạch → tools thực thi → build → loop đến khi build pass.
15 modules TypeScript, 0 runtime deps, 57 unit tests + e2e + MCP smoke tests.

## Đánh giá ban đầu

| Hạng mục | Điểm | Ghi chú |
|----------|------|---------|
| Kiến trúc | 9/10 | Modules tách sạch (agent/llm/tools/permissions/mcp) |
| Bảo mật | 8/10 | Permission 3-mode + catastrophic deny — nhưng có lỗ hổng regex |
| Reliability | 7/10 | Timeout prompt không hoạt động |
| Testing | 5/10 | Chỉ e2e, không có unit test cho permissions |
| TypeScript | 10/10 | typecheck sạch |

## Đánh giá sau Enterprise Hardening (28/10/2026)

| Hạng mục | Trước | Sau | Ghi chú |
|----------|-------|-----|---------|
| Kiến trúc | 9/10 | 9/10 | Modules tách sạch, giữ nguyên |
| Bảo mật | 8/10 | 9.5/10 | Symlink-safe paths, word-boundary allowlist, redact sk-*, request timeout |
| Reliability | 7/10 | 9.5/10 | SIGINT cancel in-flight, no hang on timeout, no premature exit |
| Testing | 5/10 | 9/10 | 104 unit tests (9 suites) + e2e + MCP smoke; coverage 90.28% lines / 81.59% branch |
| TypeScript | 10/10 | 10/10 | typecheck sạch |
| Lint | — | 10/10 | ESLint flat config, 0 problems, chạy trong CI |

## Vấn đề phát hiện & đã sửa (28/10/2026)

### BUG-1: Timeout của permission prompt không bao giờ thực thi (Critical) — ĐÃ FIX
- **File:** `src/permissions.ts` → `promptForPermission()`
- **Triệu chứng:** UI hiển thị "timeout in 60s" đếm ngược, nhưng `rl.question()`
  chờ vô hạn — deadline chỉ dùng để hiển thị, không có cơ chế abort.
- **Fix:** dùng `AbortController` + `setTimeout` + `signal` cho readline.
  Timeout → tự động **deny** (an toàn hơn allow), `finally` dọn timer + close rl.

### BUG-2: Regex catastrophic bỏ sót dạng phổ biến nhất của pipe-to-shell (High) — ĐÃ FIX
- **File:** `src/permissions.ts` → `CATASTROPHIC_PATTERNS`
- **Fix:** `/curl\s+.*[/.].*\s*\|\s*sh\b/i` + biến thể `| bash`.

### BUG-3: Dead code `void isAnth` (Minor) — ĐÃ FIX
- **File:** `src/config.ts` — biến không dùng, đã xóa.

### TEST-1: Thiếu unit test cho module bảo mật (High) — ĐÃ FIX
- 27→29 assertions trong `test/permissions.test.mjs`.

### BUG-4: promptForPermission treo vĩnh viễn khi timeout (Critical) — ĐÃ FIX (session 2)
- **Phân tích:** Node's `rl.question()` callback **không bao giờ được gọi** khi
  interface bị đóng qua aborted signal → promise không bao giờ settle → hang.
  Fix cũ (BUG-1) chỉ đúng một nửa: có AbortController nhưng promise vẫn treo.
- **Fix:** `Promise.race([question(prompt), aborted])` — aborted là promise
  reject khi signal abort. Timeout giờ **thật sự** deny trong ~timeoutSecs.
- **Test mới:** `timeout: promptForPermission tự deny khi hết hạn (không treo)`.

### BUG-5: SessionAllowlist match sai ranh giới từ (High) — ĐÃ FIX (session 2)
- `addPrefix("git ")` bị strip trailing space → thành `"git"` → khớp cả
  `gitx-evil`, `github-cli`... Allow "git " phải chỉ cho phép lệnh `git`.
- **Fix:** normalize thành `"git "` (word boundary). Test cũ assert hành vi
  buggy ("gitx cũng khớp") đã được sửa lại để assert hành vi AN TOÀN.

### BUG-6: Premature build detection — agent dừng giữa task (Critical) — ĐÃ FIX (session 2)
- `agent.ts`: `tc.arguments.includes(buildCmd.split(" ")[0])` → chỉ match từ
  đầu tiên ("npm"). Agent chạy `npm install` giữa task → nếu build đang pass,
  agent **dừng prematurely** với trạng thái "task complete".
- **Fix:** match **full** buildCmd trong arguments.

### BUG-7: stop_reason operator precedence (High) — ĐÃ FIX (session 2)
- `choice.stop_reason ?? choice.content ? "stop" : undefined` — `??` bind
  chặt hơn `?:` nên thành `(stop_reason ?? content) ? "stop" : undefined`.
  stop_reason thực tế bị bỏ hoàn toàn.
- **Fix:** `choice.stop_reason ?? (choice.content ? "stop" : undefined)`.

### BUG-8: Không có request timeout cho LLM calls (High) — ĐÃ FIX (session 2)
- Fetch LLM không có signal/timeout → connection treo = agent chết vĩnh viễn.
- **Fix:** `combinedSignal(external, timeoutMs)` — 120s timeout mặc định +
  external AbortSignal cho SIGINT. Node ≥18 compatible (không dùng
  AbortSignal.any).

### BUG-9: SIGINT không cancel in-flight LLM request (Medium) — ĐÃ FIX (session 2)
- **Fix:** Agent giữ `runSignal: AbortController`; `abort()` abort signal →
  fetch request bị cancel ngay; runLoop catch abort → dừng graceful.
- `chatWithStream` khi aborted → trả stub message, loop break, save session.

### BUG-10: safePath không resolve symlink (High) — ĐÃ FIX (session 2)
- LLM có thể tạo symlink trong workdir trỏ ra ngoài (vd `evil-link -> /etc`)
  rồi ghi file qua symlink → **ghi ra ngoài workdir**.
- **Fix:** `realpathSync` trên file (hoặc nearest existing ancestor nếu file
  chưa tồn tại) trước khi check containment. Resolve cả workdir qua realpath
  (macOS `/tmp` → `/private/tmp`).

### BUG-11: diff over-count trailing newline (Medium) — ĐÃ FIX (session 2)
- `unifiedDiff`/`diffCounts` dùng `split("\n")` thô trong khi helper
  `splitLines()` (drop trailing empty) tồn tại nhưng **không được gọi**.
  Mỗi diff có trailing newline đếm thừa 1 dòng.
- **Fix:** dùng `splitLines()` ở cả 2 hàm.

### BUG-12: Tools throw thay vì trả structured error (Medium) — ĐÃ FIX (session 2)
- `safePath` throw → agent.ts phải try/catch; tests phải bắt throw.
- **Fix:** tools trả `{ok: false, output: "ERROR: ..."}` — nhất quán với
  ToolResult contract.

### BUG-13: read_file đọc file bất kỳ kích thước vào memory (Medium) — ĐÃ FIX (session 2)
- **Fix:** cap 2MB, trả error với gợi ý dùng grep/head/tail.

### BUG-14: confirmEdit không timeout + process.exit(130) giữa library (Medium) — ĐÃ FIX (session 2)
- **Fix:** timeout 120s (safe-deny), `[q]uit` set `abortRequested` flag thay
  vì kill process từ library code.

### BUG-15: MAX_DIFF_TEXT_LINES dead code (Medium) — ĐÃ FIX (session 2)
- Hằng số 120 dòng được khai báo nhưng không được enforce → diff 2000 dòng
  vẫn render đầy đủ. **Fix:** cap render + summary khi vượt.

### BUG-16: Double-build execution (Medium) — ĐÃ FIX (session 2)
- Khi agent tự chạy build command, agent lại chạy checkBuild() lần nữa
  (build chạy 2 lần/step). **Fix:** reuse tool result của chính call đó.

### BUG-17: Stream body không cancel (Low) — ĐÃ FIX (session 2)
- `streamChat` finally chỉ `releaseLock()`, không cancel body → socket treo
  đến khi GC. **Fix:** `reader.cancel()` trong finally.

### BUG-18: Secrets trong error body (Medium) — ĐÃ FIX (session 2)
- `toLlmError` chỉ redact `Bearer ...`. **Fix:** thêm redact `sk-*` raw keys.

### BUG-19: SessionStore.save() mkdir sai thư mục (High) — ĐÃ FIX (session 2)
- `save()` gọi `sessionsDirDirname(this.filePath)` — helper tự viết bằng
  `lastIndexOf("/")` — thay vì `sessionsDir(workdir)` chính xác.
- **Fix:** lưu workdir trong store, `mkdirSync(sessionsDir(workdir))`.
  Xóa helper thừa + method `markDisabled()` không ai gọi.

### BUG-20: ESLint phát hiện 13 lỗi code quality — ĐÃ FIX (session 2)
- 7 biến/type import không dùng (`mcpToolKey`, `VALID_PERMISSION_MODES`,
  `MAX_TOTAL_CHARS`, `AgentConfig`, `AnthropicRequest`, `existsSync`,
  `diffCounts`)
- 3 `no-useless-assignment` (`args`, `lastBuild`, `input`)
- 3 `no-useless-escape` trong regex catastrophic patterns
- 3 non-null assertions (`!`) — restructure thay vì dùng `!`
- **CI giờ chạy `npm run lint` trước typecheck/build/test.**

### IMPROVE-1: REPL dùng chung 1 session (P0.5 §4) — ĐÃ FIX (session 2)
- Trước: mỗi line REPL tạo Agent mới → mất context, tốn token.
- **Fix:** `Agent.runTurn()` append vào history hiện có; SIGINT abort
  graceful; session lưu liên tục.

### IMPROVE-2: pruneSessions chỉ xóa session completed — ĐÃ FIX (session 2)
- Trước: xóa MỌI session > 7 ngày, kể cả session dang dở đáng lẽ resume.
- **Fix:** chỉ xóa session có `lastBuild.success === true`; session fail
  giữ lại để resume; file JSON hỏng xóa ngay (vô giá trị).

### IMPROVE-3: Secrets pre-commit scanner — ĐÃ FIX (session 2)
- `scripts/check-secrets.mjs`: scan `sk-*`, `sk-ant-*`, `ghp_*`, `xox*`,
  `AIza*` + field `apiKey` trong `.coderrc.json`. Exit 1 chặn commit.

### BUG-22: `Number("") = 0` gây Retry-After = 0ms (Medium) — ĐÃ FIX
- `Number(res.headers.get("retry-after") ?? "")` → Number("") = 0 → finite
  → retryAfterMs = 0 → hammer rate-limited API với delay 0.
- **Fix:** check null/empty explicitly trước khi parse.

### BUG-23: streamChat error không call cleanup() → timer leak 120s (Critical) — ĐÃ FIX
- Khi fetch thất bại sau retries (429/network), streamChat throw ra ngoài
  **trước** khi tới reader.finally → timer 120s của `combinedSignal` tiếp tục
  tick → **process treo 2 phút sau mỗi lỗi stream**.
- **Fix:** gọi `cleanup()` trong catch block của cả `LlmClient.streamChat` và
  `AnthropicClient.streamChat`. Phát hiện nhờ test mới treo vô hạn.

### IMPROVE-4: Anthropic native SSE streaming — ĐÃ FIX
- `AnthropicClient.streamChat`: parse SSE events (message_start,
  content_block_delta text + tool_use/input_json_delta, message_delta,
  message_stop) → real-time token streaming, không còn fallback
  non-streaming cho Anthropic.
- 9 tests mới: translation edge cases + mock SSE server + 429 error flow.

### BUG-24: edit_file $-pattern interpolation hỏng nội dung literal (Medium) — ĐÃ FIX
- `content.replace(old_string, new_string)` với replacement là string:
  `$&`, `` $` ``, `$'`, `$1` bị JS interpolate (match, text sau, text trước,
  capture group) thay vì chèn nguyên văn. Edit file chứa `$&` (sed, regex,
  price template) → nội dung sai NGẦM, không có dấu hiệu lỗi.
- **Fix:** function replacement `content.replace(old, () => new)`.
  Regression test chèn literal `'$&' $` $' $1` xác minh.

## UX session #3 (31/10/2026)

### UX-1: StatusBar hiển thị token trùng lặp với header — ĐÃ FIX
- `tok X/Y` hiện cả ở LiveMetrics (header row 2) lẫn StatusBar (dưới cùng)
  → duplicated display.
- **Fix:** bỏ tokens khỏi StatusBar; StatusBar chỉ còn status · elapsed · model.
  Token chỉ hiển thị ở header metrics.

### UX-2: Header guardrail hiển thị raw "⛨ 2 · continue-nudge · plain text answer without tool calls" — ĐÃ FIX
- Không thể hiểu được ý nghĩa từ raw dump `rule · reason`.
- **Fix:** guardrail tách khỏi hàng metrics, thành hàng riêng `⚠ agent reminder: …`
  với thông điệp human-readable theo rule (state.ts HUMAN map, tiếng Việt):
  ví dụ continue-nudge → "agent trả lời text mà không dùng tool — nhắc tiếp tục làm việc".
  Metrics chỉ còn: tok in→out · tok/s · elapsed · guardrails N.

### UX-3: Thêm tok/s vào live metrics — ĐÃ FIX
- `tok 12.3k→5.4k · 89 tok/s · 2:14` — output tokens / elapsed seconds.

### UX-4: @file mention (trụ 4 — MCP & Skills UX) — ĐÃ FIX
- `expandMentions()` trong `context.ts`: `@src/a.ts` hoặc `@"path space"`.
- Được expand trong `run()`, `runTurn()`, `resume(followUp)` — nội dung file
  được inject thành block sau task; token mention bị remove khỏi text.
- Directory mention → list entries; path escape workdir → bị chặn;
  không match email (`bob@example.com` an toàn).
- 6 unit tests mới trong `test/core.test.mjs`.

### UX-5: Tab completion cho `/mcp <server> <tool>` (trụ 4) — ĐÃ FIX
- `completeMcpArg()` trong `tui/commands.ts`: hoàn thành tên server rồi tool;
  chấp nhận cả prefix `mcp__srv__tool` khi đang gõ.
- TUI Input đọc `agent.mcpStatus()` (async) khi Tab trên `/mcp …`.

### UX-6: LLM stream bị giết giữa chừng trên generation dài — ĐÃ FIX
- **Nguyên nhân:** `combinedSignal` đặt **whole-request timeout 120s** — không
  reset khi stream vẫn chảy data. Model stream dài > 120s tổng → timer fire
  giữa chừng → "LLM stream timed out while reading the response" → text treo
  `▋`, run failed. Xảy ra thường xuyên với GLM Flash.
- **Fix (cả `LlmClient` + `AnthropicClient`):** sau khi nhận response headers →
  `stopTimer()` (giữ SIGINT listener); body-read dùng **idle timeout per
  chunk** — reset mỗi lần nhận data, chỉ chết khi connection im lặng thật sự
  120s (`readWithIdleTimeout` + `Promise.race`).
- **Bài học TS:** helper phải là `async` — non-async return trong try/finally
  chạy `clearTimeout` ngay khi return promise (trước khi settle) → timeout
  không bao giờ fire.
- 2 tests mới: stream 1.2s với idle 400ms vẫn sống; stream im lặng 250ms → LlmError.

## Kiểm chứng (UX session #3)

```
npm run typecheck  →  0 errors
npm run lint       →  0 problems
npm test           →  258/258 tests pass
```

## Kiểm chứng

```
npm run typecheck  →  0 errors
npm run lint       →  0 problems
npm test           →  104/104 unit tests pass + e2e closed-loop + MCP smoke
npm run coverage   →  90.28% lines / 81.59% branch / 90.13% functions

 Suites (auto-discovered qua glob test/*.test.mjs):
  test/permissions.test.mjs        → 29 tests (catastrophic patterns, classify, allowlist word-boundary, timeout-denies)
  test/permission-prompt.test.mjs  →  2 tests (real-timeout regression qua child process)
  test/tools.test.mjs              → 10 tests (safePath traversal + symlink escape, size cap, write/edit/list)
  test/core.test.mjs               → 18 tests (diff, retry, context)
  test/config.test.mjs             → 13 tests (env/rc/cli precedence, logFile mapping, permission lists)
  test/session.test.mjs            → 17 tests (store round-trip, atomic write, smart prune, resolve)
  test/anthropic.test.mjs          →  9 tests (message translation, native SSE streaming, 429 error)
  test/llm.test.mjs                →  6 tests (OpenAI chat + SSE streaming, tool_call accumulation, redaction)
  test/run-e2e.mjs                 → closed-loop integration (mock LLM server)
  test/run-mcp-test.mjs            → MCP smoke (mock stdio server)
```

Ghi chú coverage: `ui.js` 49% lines là display-only (ANSI output) — bỏ qua;
`permissions.js` 71% thiếu phần lớn là interactive prompt path đã cover qua
`permission-prompt.test.mjs` (child process, không tính vào V8 coverage).

## Backlog đề xuất (P1/P2)

- [x] ~~REPL dùng chung 1 session~~ (IMPROVE-1)
- [x] ~~`pruneSessions` chỉ xóa session success~~ (IMPROVE-2)
- [x] ~~ESLint pipeline~~ (BUG-20)
- [x] ~~Soften `process.exit(130)`~~ (BUG-14)
- [x] ~~Secrets pre-commit scanner~~ (IMPROVE-3)
- [x] ~~Anthropic native streaming~~ (IMPROVE-4)
- [x] ~~Document design decision `checkBuild` (stop condition không qua gate)~~ (README "Reliability" design note)
- [x] ~~Log viewer CLI: `coder logs <id|last> [filter]`~~
- [ ] MCP: HTTP/SSE transport (P2 — stdio đã hoàn chỉnh, giá trị thấp)

## Lịch sử commit (Enterprise hardening session 2)

1. `fix(security)`: critical permission-prompt hang, premature build exit, SIGINT cancel, request timeout
2. `fix(reliability)`: symlink-safe paths, file-size cap, diff render cap, double-build optimization
3. `test(core)`: +18 unit tests; fix trailing-newline diff bug
4. `docs(plan)`: changelog 18 bugs
5. `chore(quality)`: eslint + fix 13 lint errors; CI chạy lint
6. `docs+security`: README hardening, .coderrc.example.json, secrets scanner
7. `fix(session)`: save() mkdir sai thư mục
8. `feat(repl+sessions)`: shared REPL session, smart prune
9. `fix(config)+test`: CODER_LOG_FILE=1 mapping, +13 config tests
10. `feat(anthropic-streaming)+fix(leak)`: native SSE, cleanup() timer leak, Retry-After=0 bug, +9 tests
11. `test(permission-prompt)`: real-timeout regression qua child process
12. `docs`: design note checkBuild (README Reliability)
13. `feat(cli)`: `coder logs <id|last> [filter]` — JSONL log viewer
14. `test(session)`: +17 tests; `npm test` glob auto-discover
15. `test(llm)`: +6 OpenAI streamChat tests
16. `docs+chore`: coverage script + README test suite list

