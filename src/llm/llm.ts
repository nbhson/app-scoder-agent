/**
 * Minimal OpenAI-compatible chat-completions client with function calling
 * and optional SSE streaming.
 */
import { formatRetryDelay, withRetry } from "./retry.js";

// ---------------------------------------------------------------------------
// Secrets redaction (H-13) — shared by LLM error bodies, MCP tool output,
// compaction summaries and snapshot logs. Never log raw credentials.
// ---------------------------------------------------------------------------

const REDACTION_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[^\s,&\]]+/gi, "Bearer ***REDACTED***"],
  [/sk-[A-Za-z0-9_-]{8,}/g, "sk-***REDACTED***"],
  [/sk-ant-[^\s,&\]]+/gi, "sk-ant-***REDACTED***"],
  [/ghp_[A-Za-z0-9]{20,}/g, "ghp_***REDACTED***"],
  [/github_pat_[A-Za-z0-9_]{20,}/g, "github_pat_***REDACTED***"],
  [/xox[bap]-[A-Za-z0-9-]{10,}/g, "xox***REDACTED***"],
  [/AKIA[0-9A-Z]{16}/g, "AKIA***REDACTED***"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "***PRIVATE-KEY***"],
  [/\b(api[_-]?key|token|secret|password)["'\s:=]+[^\s"'&]{8,}/gi, "$1=***REDACTED***"],
];

/** Literals that every redaction pattern requires, case-insensitively. A text
 *  containing NONE of them cannot match any pattern ⇒ the 9 regex passes are
 *  skipped entirely (P-perf: a 500 KB build log was fully scanned 9× per pass
 *  on the streaming path). If any literal IS present, the original loop runs
 *  UNCHANGED → byte-identical output. */
const REDACT_GATE = ["bearer", "sk-", "ghp_", "github_pat_", "xox", "akia", "private key", "api", "token", "secret", "password"];

// P-perf (item 17): ONE case-insensitive alternation regex on the original
// string. The old gate allocated `text.toLowerCase()` — a full copy of every
// scanned string (500 KB build logs doubled memory traffic per call) — and
// ran 11 separate `includes` passes. The literals are pure ASCII, so
// /lit1|lit2/i on the raw text matches exactly the same strings.
const REDACT_GATE_RX = new RegExp(REDACT_GATE.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");

/** True when the text MIGHT contain a secret shape (cheap pre-gate for
 *  callers that would otherwise pay a serialize → redact → parse round trip
 *  on every MCP result). */
export function mayContainSecrets(text: string): boolean {
  return REDACT_GATE_RX.test(text);
}

/** Redact known secret shapes from arbitrary tool/LLM/log output. */
export function redactSecrets(text: string): string {
  if (!mayContainSecrets(text)) return text;
  let out = text;
  for (const [rx, replacement] of REDACTION_PATTERNS) {
    out = out.replace(rx, replacement);
  }
  return out;
}

export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AssistantMessage {
  role: "assistant";
  content: string | null;
  stop_reason?: string;
  tool_calls?: ToolCall[];
  /** I-05: model reasoning/thinking text — never sent back on the wire. */
  reasoning?: string;
}

/**
 * Multimodal content part (OpenAI wire shape — user ảnh đính kèm dùng
 * `image_url` với data URL base64; OpenAI-compatible pass-through nguyên vẹn,
 * Anthropic dịch sang block `{type:"image", source:{type:"base64"}}`).
 */
export interface ChatTextPart {
  type: "text";
  text: string;
}
export interface ChatImagePart {
  type: "image_url";
  image_url: { url: string };
}
export type ChatContentPart = ChatTextPart | ChatImagePart;
export type ChatContent = string | ChatContentPart[];

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  /** string = hội thoại text thuần (mặc định, giữ nguyên KV-cache); mảng parts
   *  chỉ xuất hiện ở message user khi có ảnh đính kèm. */
  content: ChatContent | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

/** Phần text của một message — mảng parts bỏ qua ảnh (chỉ chữ). */
export function contentToText(content: ChatContent | null | undefined): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  let out = "";
  for (const p of content) if (p.type === "text") out += (out ? "\n" : "") + p.text;
  return out;
}

/** Data URL của các ảnh đính kèm trong message (mảng parts → url list). */
export function contentImages(content: ChatContent | null | undefined): string[] {
  if (typeof content !== "string" && Array.isArray(content)) {
    return content.filter((p): p is ChatImagePart => p.type === "image_url").map((p) => p.image_url.url);
  }
  return [];
}

/**
 * Nội dung message user: KHÔNG có ảnh → chuỗi nguyên văn (mọi hành vi cũ và
 * prefix cache giữ nguyên); có ảnh → mảng parts [text, ...images] theo OpenAI
 * chat-completions format.
 */
export function buildUserContent(text: string, images?: string[]): ChatContent {
  if (!images || images.length === 0) return text;
  const parts: ChatContentPart[] = [];
  if (text) parts.push({ type: "text", text });
  for (const url of images) parts.push({ type: "image_url", image_url: { url } });
  return parts;
}

export interface TokenUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  /** Prompt tokens served from the provider cache (billed cheaper). */
  cached_tokens?: number;
  /** Extra usage fields from the provider (e.g. reasoning_tokens). */
  [key: string]: unknown;
}

export interface ChatResult {
  message: AssistantMessage;
  usage?: TokenUsage;
}

export interface LlmClientOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  temperature: number;
  /** Stream LLM output in real-time. Default: true. */
  stream?: boolean;
  /** G7: per-request timeout ms (default LLM_REQUEST_TIMEOUT_MS). */
  requestTimeoutMs?: number;
  /** P2.1: extra headers from the provider def (Content-Type/Authorization stay owned here). */
  headers?: Record<string, string>;
}

/** A piece of streamed output. */
export interface StreamChunk {
  /** Text delta from the assistant */
  contentDelta?: string;
  /** I-05: reasoning/thinking delta (Anthropic thinking blocks, OpenAI reasoning_content). */
  reasoningDelta?: string;
  /** Tool call delta — accumulates per call until name+complete args received */
  toolCallDelta?: {
    index: number;
    id?: string;
    name?: string;
    argumentsDelta?: string;
  };
  /** True when this is the last chunk */
  done: boolean;
  /** Only set on the final chunk */
  final?: ChatResult;
  /** Error (non-recoverable) */
  error?: string;
}

export class LlmError extends Error {
  status?: number;
  retryAfterMs?: number;
  /**
   * The provider itself reported the failure (an `error` payload carried by an
   * HTTP 200 or an SSE `error` event) rather than the transport failing.
   * Retrying the same oversized prompt non-streaming hits the same wall.
   */
  providerFault?: boolean;
  /**
   * Heuristic: the prompt was too large for the engine's REAL context window.
   * Local engines report this as "Insufficient Memory" / OOM rather than a
   * clean 4xx; some gateways answer with a generic 200 error payload.
   */
  contextOverflow?: boolean;

  constructor(message: string, status?: number, retryAfterMs?: number, providerFault?: boolean) {
    super(message);
    this.name = "LlmError";
    if (status !== undefined) this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    if (providerFault !== undefined) this.providerFault = providerFault;
  }
}

/** Patterns that indicate the engine ran out of context memory / window. */
const CONTEXT_OVERFLOW_RX =
  /context (length|window)|maximum context|too many tokens|prompt is too long|exceeds the available context|reduce the length|insufficient memory|out of memory|outofmemory|kIOGPUCommandBuffer|ANE input pack|input pack command buffer/i;

/** True when `err` looks like a context-window / memory overflow. */
export function isContextOverflowError(err: unknown): boolean {
  return err instanceof LlmError && err.contextOverflow === true;
}

/**
 * Engines behind an OpenAI-compatible gateway sometimes report a failure
 * INSIDE a successful response: `{"error":{...}}` for non-streaming and
 * `data: {"error":{...}}` mid-SSE. The common trigger is a prompt larger than
 * the engine's REAL context window (llama.cpp/Metal dies with "Insufficient
 * Memory" while still answering HTTP 200). Without this, the client only sees
 * "no choices" and reports the useless "LLM API returned no message in
 * response" — hiding both the cause and the provider's message.
 */
function providerErrorText(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const err = (body as { error?: unknown }).error;
  if (err == null) return null;
  if (typeof err === "string") return err.trim() || null;
  if (typeof err !== "object") return String(err);
  const { message, type, code } = err as { message?: unknown; type?: unknown; code?: unknown };
  const text = [message, type, code]
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .join(" · ");
  return text || "provider returned an unspecified error";
}

/** Build the error for a provider-reported failure inside a 200 response. */
function providerFaultError(text: string, url: string, status: number): LlmError {
  const err = new LlmError(
    `LLM API error ${status} at ${url}: ${redactSecrets(text).slice(0, 500)}` +
      " (provider error payload in an HTTP 200 response — with local engines this usually means the prompt exceeds the real context window / the engine ran out of memory)",
    status,
    undefined,
    true,
  );
  // The provider's message is the ground truth; a generic "Internal server
  // error" with HTTP 200 is treated as overflow too (NexGate/llama.cpp/Metal).
  err.contextOverflow = CONTEXT_OVERFLOW_RX.test(text) || (status === 200 && /internal server error/i.test(text));
  return err;
}

/** Build an LlmError from a failed Response, carrying status + Retry-After. */
async function toLlmError(res: Response, url: string): Promise<LlmError> {
  let body = await res.text().catch(() => "");
  // Redact Bearer token and raw key patterns to avoid leaking secrets in logs/errors
  body = redactSecrets(body);
  const err = new LlmError(
    `LLM API error ${res.status} at ${url}: ${body.slice(0, 500)}`,
    res.status,
  );
  // Only honor a REAL Retry-After value: Number("") === 0 would zero the backoff
  const retryAfterHeader = res.headers.get("retry-after");
  if (retryAfterHeader != null && retryAfterHeader !== "") {
    const sec = Number(retryAfterHeader);
    if (Number.isFinite(sec) && sec > 0) err.retryAfterMs = sec * 1000;
  }
  err.contextOverflow = CONTEXT_OVERFLOW_RX.test(body);
  return err;
}

// ---------------------------------------------------------------------------
// Request timeout / abort helpers
// ---------------------------------------------------------------------------

/** Default per-request timeout for LLM calls (a hung connection must not block the agent forever). */
export const LLM_REQUEST_TIMEOUT_MS = 120_000;

/**
 * Combine an external signal with a request timeout.
 * Returns a derived signal plus a cleanup fn (removes listeners).
 * Works on Node >= 18 (no AbortSignal.any dependency).
 */
export function combinedSignal(
  external: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; stopTimer: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException("LLM request timed out", "TimeoutError")), timeoutMs);
  const onExternal = () => ac.abort(new DOMException("aborted", "AbortError"));
  if (external) {
    if (external.aborted) ac.abort(external.reason);
    else external.addEventListener("abort", onExternal, { once: true });
  }
  return {
    signal: ac.signal,
    /** Clear only the request timer — keep the SIGINT listener alive. */
    stopTimer: () => clearTimeout(timer),
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternal);
    },
  };
}

// ---------------------------------------------------------------------------
// SSE parsing helpers
// ---------------------------------------------------------------------------

const SSE_PREFIX = "data: ";
const SSE_DONE = "[DONE]";

/**
 * P1-3: chuẩn hoá usage từ OpenAI-compatible server.
 *
 * llama.cpp/Ollama báo số token lấy từ KV-cache ở `usage.prompt_tokens_details
 * .cached_tokens` (kiểu OpenAI mới), không phải `cached_tokens` — nếu không
 * map thì `scoder cost` hiện cached=0 dù server thật có reuse cache, tức là
 * đúng cái metric cần để phát hiện "prefix bị đổi".
 */
export function normalizeUsage(usage: TokenUsage | undefined): TokenUsage | undefined {
  if (!usage) return undefined;
  const out: TokenUsage = { ...usage };
  const details = (out as { prompt_tokens_details?: { cached_tokens?: number } }).prompt_tokens_details;
  if (typeof out.cached_tokens !== "number" && typeof details?.cached_tokens === "number") {
    out.cached_tokens = details.cached_tokens;
  }
  return out;
}

/** Parse SSE chunks from an OpenAI-compatible stream. */
function parseSSELine(line: string): string | null {
  if (!line.startsWith(SSE_PREFIX)) return null;
  const data = line.slice(SSE_PREFIX.length);
  if (data === SSE_DONE) return null; // [DONE] signals end
  return data;
}

// ---------------------------------------------------------------------------
// LlmClient
// ---------------------------------------------------------------------------

/**
 * Serialize conversation history to the OpenAI wire format. Internal ToolCall
 * shape is `{id, name, arguments}`; the API expects
 * `{id, type: "function", function: {name, arguments}}`. Some providers
 * (Upstage/solar) reject assistant tool_calls in the internal shape with a
 * misleading "Invalid function name: ''" error — always normalize here.
 */
function toWireMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === "assistant" && m.tool_calls) {
      return {
        role: m.role,
        content: m.content,
        tool_calls: m.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        })),
      };
    }
    return m;
  });
}

export class LlmClient {
  private streamEnabled: boolean;
  /** Last interrupted stream's accumulated tool calls (H-09 continuation). */
  lastPartialToolCalls: ToolCall[] = [];

  constructor(private opts: LlmClientOptions) {
    this.streamEnabled = opts.stream !== false; // default true
  }

  get model(): string {
    return this.opts.model;
  }

  /** T-04: runtime hot-swap — next request uses the new model id. */
  setModel(model: string): void {
    this.opts = { ...this.opts, model };
  }

  private get timeoutMs(): number {
    return this.opts.requestTimeoutMs ?? LLM_REQUEST_TIMEOUT_MS;
  }

  // ── Non-streaming ──────────────────────────────────────────────────────────

  async chat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts: { signal?: AbortSignal; maxTokens?: number } = {},
  ): Promise<ChatResult> {
    const url = `${this.opts.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const { signal, cleanup } = combinedSignal(opts.signal, this.timeoutMs);
    const body = JSON.stringify({
      model: this.opts.model,
      messages: toWireMessages(messages),
      tools: tools.length > 0 ? tools : undefined,
      temperature: this.opts.temperature,
      // WARMUP: override max_tokens cho request prefill (1 token là đủ để
      // engine tính xong KV-cache của prefix) — lượt thật không truyền key này.
      max_tokens: opts.maxTokens ?? this.opts.maxTokens,
      stream: false,
    });

    let res: Response;
    try {
      /** P2.1: provider-def headers merged first; auth headers below always win. */
      const reqHeaders: Record<string, string> = {
        ...(this.opts.headers ?? {}),
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.opts.apiKey}`,
      };
      res = await withRetry(
        async () => {
          const r = await fetch(url, {
            method: "POST",
            headers: reqHeaders,
            body,
            signal,
          });
          if (!r.ok) throw await toLlmError(r, url);
          return r;
        },
        // the CALLER's signal (not the combined request-timeout one) — a
        // 120s request timeout must not cut short a 10m quota backoff.
        { signal: opts.signal },
        (attempt, delay, reason) =>
          console.error(`⚠  LLM request failed (${reason}), retrying in ${formatRetryDelay(delay)} (retry ${attempt})...`),
      );
    } catch (err) {
      cleanup(); // timer must not survive a failed request
      throw err;
    }

    let data;
    try {
      // Keep the timeout alive through the body read — a hung body must also
      // surface as a timeout, not an eternal await.
      const pending = res.json();
      pending.catch(() => {}); // no-op catch for the abort path; awaited below
      data = (await pending) as {
        choices?: Array<{
          message?: {
            role?: string;
            content?: string | null;
            stop_reason?: string;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
          };
        }>;
        usage?: TokenUsage;
        error?: unknown;
      };
    } finally {
      cleanup();
    }

    // Some gateways answer an oversized/failed request with HTTP 200 + an
    // `error` body and zero usage (proxy shows "0 in · 0 out"). Surface the
    // provider's words instead of the misleading "no message" below.
    const providerError = providerErrorText(data);
    if (providerError) throw providerFaultError(providerError, url, res.status);

    const choice = data.choices?.[0]?.message as
      | (Record<string, unknown> & { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> })
      | undefined;
    if (!choice) {
      // Keep the body in the message: an empty `choices` array with no `error`
      // field is otherwise indistinguishable from a provider bug.
      throw new LlmError(
        `LLM API returned no message in response at ${url} (choices=${data.choices?.length ?? "missing"}, body=${redactSecrets(JSON.stringify(data)).slice(0, 300)})`,
        res.status,
      );
    }

    // OpenAI-compatible API trả lý do dừng ở SIBLING của message (`choices[0].finish_reason`),
    // không phải trong message. Đọc sai chỗ ⇒ mọi đáp án bị cắt vì hết token
    // ("length") bị nhãn là "stop" và loop nhận nguyên văn câu cụt làm kết quả.
    const finishReason = (data.choices?.[0] as { finish_reason?: string } | undefined)?.finish_reason
      ?? (choice as { stop_reason?: string }).stop_reason;

    // Extract cached prompt tokens when the provider reports them
    // (OpenAI-style: usage.prompt_tokens_details.cached_tokens).
    const usage = normalizeUsage(data.usage);

    return {
      message: {
        role: "assistant",
        content: choice.content ?? null,
        stop_reason: finishReason ?? (choice.content ? "stop" : undefined),
        reasoning: typeof choice.reasoning_content === "string" && choice.reasoning_content ? choice.reasoning_content : undefined,
        tool_calls: choice.tool_calls?.map((tc) => ({
          id: tc.id ?? "",
          name: tc.function?.name ?? "",
          arguments: tc.function?.arguments ?? "",
        })),
      },
      usage,
    };
  }

  // ── Streaming ───────────────────────────────────────────────────────────────

  /**
   * Stream chat completions, yielding incremental chunks.
   * Falls back to non-streaming on stream-related errors.
   */
  async *streamChat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts: { signal?: AbortSignal; idleTimeoutMs?: number } = {},
  ): AsyncGenerator<StreamChunk> {
    const url = `${this.opts.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const { signal, cleanup, stopTimer } = combinedSignal(opts.signal, this.timeoutMs);
    const bodyStr = JSON.stringify({
      model: this.opts.model,
      messages: toWireMessages(messages),
      tools: tools.length > 0 ? tools : undefined,
      temperature: this.opts.temperature,
      max_tokens: this.opts.maxTokens,
      stream: true,
      // OpenAI-compatible providers only include usage in streaming responses
      // when this flag is set — without it token accounting silently zeros out.
      stream_options: { include_usage: true },
    });

    let res: Response;
    try {
      /** P2.1: provider-def headers merged first; auth headers below always win. */
      const reqHeaders: Record<string, string> = {
        ...(this.opts.headers ?? {}),
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.opts.apiKey}`,
      };
      res = await withRetry(
        async () => {
          const r = await fetch(url, {
            method: "POST",
            headers: reqHeaders,
            body: bodyStr,
            signal,
          });
          if (!r.ok) throw await toLlmError(r, url);
          return r;
        },
        { signal: opts.signal },
        (attempt, delay, reason) =>
          console.error(`⚠  LLM stream request failed (${reason}), retrying in ${formatRetryDelay(delay)} (retry ${attempt})...`),
      );
    } catch (err) {
      cleanup(); // don't leak the 120s request timer — it would hang the process
      throw new LlmError(`Stream fetch error after retries at ${url}: ${(err as Error).message}`);
    }

    if (!res.body) {
      throw new LlmError("Response body is not readable (not a streaming response)");
    }

    // Headers received — the WHOLE-request timeout has served its purpose.
    // A long stream is normal (big models can stream for minutes), so from
    // here on we enforce an IDLE timeout instead: reset on every received
    // chunk; only a truly silent connection for idleTimeoutMs kills the read.
    // (The old whole-request timer fired mid-stream on long generations —
    // "LLM stream timed out while reading the response".) SIGINT still aborts
    // through the same signal — stopTimer keeps the external listener alive.
    stopTimer();

    // A "stream" answered with JSON is never a stream: either a provider error
    // payload bubbled up as HTTP 200, or the server ignored `stream:true`.
    // Reading it here replaces the old cascade — silent empty stream → a
    // SECOND full non-streaming request → "no message in response" — with one
    // clear error. Only an explicit JSON content-type is treated this way:
    // sloppy SSE servers sometimes send text/plain, and those still parse below.
    if (/^application\/json/i.test(res.headers.get("content-type") ?? "")) {
      const bodyText = await res.text().catch(() => "");
      cleanup();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        // body is not JSON despite the header — report the raw text instead
      }
      const providerError = providerErrorText(parsed);
      if (providerError) throw providerFaultError(providerError, url, res.status);
      throw new LlmError(
        `LLM API stream error ${res.status} at ${url}: expected text/event-stream, got JSON: ${redactSecrets(bodyText).slice(0, 300)}`,
        res.status,
      );
    }

    const idleTimeoutMs = opts.idleTimeoutMs ?? this.timeoutMs;
    // P-perf: MỘT watchdog interval + timestamp thay vì AbortController +
    // setTimeout + Promise.race + listener per chunk — stream 50 chunk/s từng
    // tạo ~200 object tạm/giây trên hot path. Độ trễ phát hiện idle hơn tối
    // đa 1s (trần timeout vốn ≥30s) — đổi lại loop đọc không còn timer churn.
    const idleAc = new AbortController();
    let lastActivity = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivity >= idleTimeoutMs) {
        idleAc.abort(new DOMException(`stream idle for ${idleTimeoutMs / 1000}s`, "TimeoutError"));
      }
    }, 1_000);
    watchdog.unref?.();
    const readWithIdleTimeout = async (): Promise<{ done: boolean; value?: Uint8Array }> => {
      if (idleAc.signal.aborted) throw idleAc.signal.reason;
      let onAbort: () => void = () => {};
      const abortP = new Promise<never>((_, rej) => {
        onAbort = () => rej(idleAc.signal.reason);
        idleAc.signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        return await Promise.race([reader.read(), abortP]);
      } finally {
        // Shared signal: remove this read's listener, otherwise one per chunk
        // would accumulate for the whole stream (MaxListenersExceeded + leak).
        idleAc.signal.removeEventListener("abort", onAbort);
      }
    };

    // Accumulators for tool_calls across chunks
    const accumulatedToolCalls: Array<{
      id?: string;
      name?: string;
      arguments: string;
    }> = [];

    let finalResult: ChatResult | undefined;
    let finalUsage: TokenUsage | undefined;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // Reset the partial-call record for this stream (H-09 continuation).
    this.lastPartialToolCalls = [];
    // I-05: accumulate reasoning deltas for the final message.
    let reasoningAccum = "";

    try {
      while (true) {
        // Guard the pending read against a late abort (e.g. the idle timeout
        // firing while the consumer paused at a yield): attaching a no-op
        // catch prevents an unhandled rejection from crashing the process.
        const pending = readWithIdleTimeout();
        pending.catch(() => {});
        const { done, value } = await pending;
        if (done) break;
        lastActivity = Date.now(); // watchdog: chunk tới là connection còn sống

        buffer += decoder.decode(value, { stream: true });

        // Process complete lines
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? ""; // keep incomplete line in buffer

        for (const rawLine of lines) {
          const json = parseSSELine(rawLine);
          if (!json) continue;

          let chunkData: {
            choices?: Array<{
              delta?: {
                role?: string;
                content?: string | null;
                /** DeepSeek/OpenRouter-style reasoning stream (I-05). */
                reasoning_content?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: {
                    name?: string;
                    arguments?: string;
                  };
                }>;
              };
              finish_reason?: string;
            }>;
            usage?: TokenUsage;
            error?: unknown;
          };
          try {
            chunkData = JSON.parse(json);
          } catch {
            continue; // skip malformed JSON lines
          }

          // Provider-reported failure mid-stream (e.g. the engine ran out of
          // memory on a long prompt): an `error` payload instead of choices.
          // Silently ignoring it used to turn this into an empty stream.
          const streamError = providerErrorText(chunkData);
          if (streamError) throw providerFaultError(streamError, url, res.status);

          // Usage-only final chunk: many providers send usage in a chunk with
          // an empty choices array — must not be skipped.
          if (chunkData.usage) finalUsage = normalizeUsage(chunkData.usage);

          const choice = chunkData.choices?.[0];
          if (!choice) continue;

          const delta = choice.delta;

          // Text content delta
          if (delta?.content != null && delta.content.length > 0) {
            yield { contentDelta: delta.content, done: false };
          }

          // I-05: reasoning_content delta (DeepSeek/OpenRouter style)
          if (delta?.reasoning_content) {
            reasoningAccum += delta.reasoning_content;
            yield { reasoningDelta: delta.reasoning_content, done: false };
          }

          // Tool call deltas
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              if (!accumulatedToolCalls[idx]) {
                accumulatedToolCalls[idx] = { arguments: "" };
              }
              if (tc.id) accumulatedToolCalls[idx].id = tc.id;
              if (tc.function?.name) accumulatedToolCalls[idx].name = tc.function.name;
              if (tc.function?.arguments) {
                accumulatedToolCalls[idx].arguments += tc.function.arguments;
              }
              yield {
                toolCallDelta: {
                  index: idx,
                  id: tc.id,
                  name: tc.function?.name,
                  argumentsDelta: tc.function?.arguments,
                },
                done: false,
              };
            }
          }

          // Final chunk
          if (choice.finish_reason) {
            // Collect final tool_calls
            const toolCalls: ToolCall[] = accumulatedToolCalls
              .filter((tc) => tc.name)
              .map((tc) => ({
                id: tc.id ?? "",
                name: tc.name ?? "",
                arguments: tc.arguments,
              }));

            finalResult = {
              message: {
                role: "assistant",
                content: null,
                stop_reason: choice.finish_reason,
                tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
                reasoning: reasoningAccum || undefined,
              },
              usage: normalizeUsage(chunkData.usage),
            };
          }
        }
      }
    } catch (err) {
      // Normalize the abort timeout into LlmError so callers handle it as a
      // normal provider failure instead of a stray DOMException.
      const e = err as Error;
      if (e?.name === "TimeoutError" || /TimeoutError/.test(e?.message ?? "")) {
        throw new LlmError(`LLM stream timed out (${(e?.message ?? "").includes("idle") ? `no data for ${e.message.replace(/^.*idle for /, "")}` : "while reading the response"})`);
      }
      throw err;
    } finally {
      clearInterval(watchdog); // P-perf: shared idle watchdog off
      // H-09: record complete tool calls accumulated so far, for continuation.
      this.lastPartialToolCalls = accumulatedToolCalls
        .filter((tc) => tc.name)
        .map((tc) => ({ id: tc.id ?? "", name: tc.name as string, arguments: tc.arguments }));
      // Cancel the body (frees the socket) and clear the request timeout.
      // cancel() returns a promise — a rejection after abort must be swallowed
      // or it becomes an unhandled rejection that kills the process.
      try {
        const c = reader.cancel();
        if (c && typeof (c as Promise<void>).catch === "function") c.catch(() => {});
      } catch { /* already released */ }
      try { reader.releaseLock(); } catch { /* lock already released */ }
      cleanup();
    }

    // Attach usage collected from a usage-only chunk (choices: []) if the
    // finish chunk itself didn't carry it.
    if (finalResult && !finalResult.usage && finalUsage) finalResult.usage = finalUsage;
    yield { done: true, final: finalResult };
  }
}
