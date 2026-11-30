import type { AgentConfig } from "./config/config.js";
import { loadPermissionLists, loadPolicyRules, loadSavedApprovals, adaptiveToolOutputChars } from "./config/config.js";
import { LlmError, redactSecrets, buildUserContent, contentToText, type ChatMessage, type ChatResult, type ToolCall, type ToolSpec } from "./llm/llm.js";
import { parseToolArgsCached } from "./llm/tool-args.js";
import type {ToolResult} from "./tools/types.js";
import { createClientRuntime, createSwappedRuntime, resolveSwapConnection } from "./agent/provider-runtime.js";
import { allToolSpecs, baseToolSpecs } from "./tools/registry.js";
import {setMaxOutputChars, setMaxToolOutputChars} from "./tools/path-safety.js";
import { type ToolContext, type TodoItem, type AskUserRequest } from "./tools/types.js";
import { detectBuildCommand, type BuildResult } from "./workspace/build.js";
import { expandMentions } from "./context/context.js";
import { createGuardrailEngine, type GuardrailDecision } from "./agent/guardrails.js";
import type { VerifyCommands } from "./workspace/diagnostics.js";
import { PROMPT_VERSION } from "./context/prompt.js";
import { PermissionChecker, type PermissionAnswer, type PermissionMode, type PermissionRequest } from "./security/permissions.js";
import { SessionStore, EventSessionStore, type SessionFile } from "./session/session.js";
import { DEFAULT_COMPACTION, estimateTokens, estimateSchemaTokens, findCutIndex, extractSummaryInput, COMPACTION_INSTRUCTION, applyCompaction, type CompactionConfig } from "./context/compaction.js";
import { SnapshotManager } from "./workspace/snapshot.js";
import { contextWindowFor } from "./llm/model-catalog.js";
import { probeContextWindow, type ProbedWindow } from "./llm/context-probe.js";
import { promptMetrics, type PromptMetrics } from "./llm/prompt-metrics.js";
import { JsonlLogger } from "./session/logger.js";
import { resolveProvider, splitProviderModel } from "./llm/provider-registry.js";
import { loadRcFile, isLocalBaseUrl, loadMergedProviders, parseRouter } from "./config/config.js";
import { RouterRuntime } from "./router/router-runtime.js";
import { TurnSensors } from "./router/sensors.js";
import { resolveRouterTiers } from "./router/tiers.js";
import type { RouteDecision, RouterModel } from "./router/types.js";
import type { McpManager } from "./mcp/manager.js";
import { watchWorkdir, type ReloadWatcher } from "./workspace/watch.js";
import type { Skill } from "./context/skills.js";
import { type AgentDef } from "./context/agents.js";
import { createTaskRunner, type SubagentChild } from "./agent/subagent-runner.js";
import {
  emptyWorkingMemory,
  setMemoryGoal,
  noteFileRead,
  noteFileChanged,
  noteFailure,
  notePlan,
  type WorkingMemory,
} from "./context/memory.js";

import { SteeringInbox } from "./session/steering.js";
import { randomUUID } from "node:crypto";
import { consoleReporter } from "./io/console-reporter.js";
import type { Reporter } from "./io/reporter.js";
import {
  resolveVerify as resolveVerificationCommands,
  verifyAll as runVerification,
  failureSignature as getFailureSignature,
  collectRunDiff as collectVerificationDiff,
  selfReviewGate as runSelfReviewGate,
  type VerificationRuntime,
  type SelfReviewRuntime,
} from "./agent/verification.js";
import {
  callMcpTool as callMcpToolBridge,
  confirmMcpTool as confirmMcpToolBridge,
  connectMcp as connectMcpBridge,
  governedMcpSpecs,
  invokeMcpTool as invokeMcpToolBridge,
  mcpStatus as mcpStatusBridge,
  rebuildToolList as rebuildMcpToolList,
  shutdownMcp as shutdownMcpBridge,
  type McpBridgeRuntime,
} from "./agent/mcp-bridge.js";
import { InteractionBroker, type InteractionRuntime } from "./agent/interaction.js";
import { ToolExecutor, type ToolExecutorRuntime } from "./agent/tool-executor.js";
import { LoopCallCache } from "./agent/loop-cache.js";
import { PromptContext, buildRunMessages, memoryBlock } from "./agent/prompt-context.js";
import { persistSession, restoreSessionState } from "./agent/session-persistence.js";
import { runAgentLoop, type RunLoopRuntime } from "./agent/run-loop.js";

// CHAT_DONE_MARKER import từ guardrails.js (marker chat thuần, rule 9).

import {
  EVENT_SCHEMA_VERSION,
  type AgentEvent,
  type AgentRunResult,
  type UsageTotals,
  type VerificationInfo,
  resolvePrimaryConfig,
} from "./agent/types.js";

export { EVENT_SCHEMA_VERSION, resolvePrimaryConfig } from "./agent/types.js";
export type { AgentEvent, AgentRunResult, ResolvedPrimary, UsageTotals, VerificationInfo } from "./agent/types.js";

/**
 * FILE-READ-PERF P3: nhịp heartbeat re-warm khi idle — 4' < TTL cache ~5'
 * (Anthropic ephemeral / Ollama keep_alive mặc định), để prefix không bao giờ
 * nguội trong lúc session còn mở.
 */
export const WARMUP_IDLE_REFRESH_MS = 240_000;

/**
 * Tốc độ prefill ước lượng cho tới khi CÓ SỐ ĐO THẬT (warmupTokPerSec): đo trên
 * máy cá nhân 20–60k token hết 30–120s → ~500 tok/s. Cycle warm-up đầu dùng nó
 * để thanh progress bò theo giây thật; các cycle sau dùng tok/s ĐO ĐƯỢC từ
 * response trước (prompt_tokens / request-time).
 */
export const WARMUP_DEFAULT_TOK_PER_SEC = 500;

export class Agent {
  /** v2 event schema: stable id for the run — links agent_start/agent_end. */
  readonly id = randomUUID();
  private client: import("./llm/provider-registry.js").ProviderRuntimeContract;
  private config: AgentConfig;
  /** v2: the def resolved at construction (primary agent) — prompt override, skills. */
  private primaryDef: AgentDef | null = null;
  private messages: ChatMessage[] = [];
  private tools: ToolSpec[] = allToolSpecs();
  private ctx: ToolContext;
  private permissions: PermissionChecker;
  /** T-03: frontend interaction broker — permission and ask_user flows. */
  private interaction = new InteractionBroker();
  private session: SessionStore;
  /** v2 durable event log (session/ + events.jsonl) — crash recovery + steering. */
  private events: EventSessionStore;
  /** Git shadow-repo checkpoints before write batches (H-11). */
  readonly snapshots: SnapshotManager;
  private logger: JsonlLogger;
  private aborted = false;
  /** P2-guard: true while run()/turn()/resume() is inside runLoop (in-flight). */
  private runActive = false;
  private streamFallbackWarned = false;
  private sessionCreatedAt: string | undefined;
  private currentTask = "";
  private lastBuildResult: BuildResult | null = null;
  /** P1-2 (RC-5): kết quả verify thành công gần nhất theo (lệnh, fingerprint). */
  private verifyCacheStore = new Map<string, { fingerprint: string; result: BuildResult }>();
  /** Accumulated token usage across the current run (session state). */
  private usageTotals: UsageTotals = { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  private mcp: McpManager | null = null;
  /** Aborted when abort() is called — cancels in-flight LLM requests (SIGINT). */
  /** Steering inbox — user input delivered at safe step boundaries (H-08, I5 module). */
  private steerInbox = new SteeringInbox();
  private runSignal = new AbortController();
  /**
   * P2.2: turn signals for the RouterRuntime (step/phase/build-fail streaks),
   * fed by snooping this agent's own event stream — `routerLive` only when a
   * RouterRuntime was actually constructed.
   */
  private turnSensors = new TurnSensors();
  private routerLive = false;
  /** When set, `/model <x>` and `/model auto` go through it — never rebuild. */
  private router: RouterRuntime | null = null;
  /** Optional structured-event sink (used by the HTTP/SSE server frontend). */
  onEvent: ((ev: AgentEvent) => void) | null = null;
  /** Live subagent children by id — routes tagged permission answers back (task relay, T-03). */
  private spawnedChildren = new Map<string, SubagentChild>();
  /** Set while a tool call is executing, for tool_output event correlation. */
  private currentToolCall: { step: number; id: string; name: string } | null = null;
  /** True once any file-writing tool succeeded during the current run. */
  private filesModified = false;
  /** Kết quả tool đọc trong run hiện tại — phục vụ loop-breaker (xem loop-cache.ts). */
  private loopCache = new LoopCallCache();
  /** Project/global skills and one-shot `/skill` context. */
  private promptContext: PromptContext;
  /** M4: hot-reload watcher (rc + skills dir). */
  private watcher: ReloadWatcher | null = null;
  /** Session plan (write_todos tool). */
  private plan: TodoItem[] = [];
  /** v2: working memory ledger (see src/memory.ts) — kept across compaction. */
  private memory: WorkingMemory = emptyWorkingMemory();
  /** v2: one-shot guardrail nudge for editing without a plan. */
  private planNudged = false;
  /** v2: diffs accumulated during the run (for the self-review pass). */
  private runDiffs: string[] = [];
  /** v2: self-review consumed once per run. */
  private selfReviewDone = false;
  /** v2: build no-progress tracking — same failure signature twice → escalate. */
  private lastVerifySignature = "";
  private verifyStrikes = 0;
  /**
   * WARMUP (plan/WARMUP-PLAN.md): request prefill nền — dựng đúng prefix
   * system+tools mà lượt thật sẽ gửi, max_tokens=1, vứt response. Null khi
   * chưa trigger; `settled` sau khi LLM request kết thúc (thành công/abort/lỗi).
   */
  private warmupRun: { promise: Promise<void>; abort: AbortController; settled: boolean } | null = null;
  /** True after dispose() — warm-up không được để MCP server con mọc lại. */
  private disposed = false;
  /**
   * FILE-READ-PERF P3 (plan/FILE-READ-PERF-PLAN.md): heartbeat re-warm khi idle —
   * engine local có keep_alive ~5', model unload thì lượt kế trả 35–56s cold
   * prefill (đo thật). Timer chạy CHỈ lúc nhàn rỗi (settleWarmup tắt, finish()
   * bật lại), unref để không giữ process. CHỈ cho baseUrl loopback.
   */
  private warmupIdleTimer: ReturnType<typeof setTimeout> | null = null;
  /** True nếu frontend này THỰC sự dùng warm-up (REPL/TUI) — serve/run-once không heartbeat. */
  private warmupUsed = false;
  /**
   * Progress THẬT: throughput prefill ĐO ĐƯỢC (tok/s) từ request warm-up gần
   * nhất (usage.prompt_tokens / thời gian request) — dùng hiệu chỉnh đường
   * cong % cho các cycle sau thay vì đoán.
   */
  private warmupTokPerSec: number | null = null;
  /** Test knob: thu ngắn nhịp heartbeat (default WARMUP_IDLE_REFRESH_MS). */
  warmupIdleRefreshMs = WARMUP_IDLE_REFRESH_MS;
  /** v2: ask_user plumbing (frontends register handlers; serve → not-interactive). */
  /** Guardrail Engine — khởi tạo trong constructor (cần this.config). */
  private guardrails: ReturnType<typeof createGuardrailEngine>;
  private reporter: Reporter;

  /** Log một quyết định guardrail ra JSONL + event (quan sát được, không ồn ào UI). */
  /** v2: single plan-update path — ledger + UI + event + log. */
  private setPlan(items: TodoItem[]): void {
    this.plan = items;
    notePlan(this.memory, items);
    const done = items.filter((t) => t.status === "completed").length;
    this.reporter.info(`plan: ${done}/${items.length} completed`);
    this.emit({ type: "todo", items: [...items] });
    this.logger.log({ type: "todo", items });
  }

  /** Frontend-facing: current plan snapshot. */
  getPlan(): TodoItem[] {
    return [...this.plan];
  }

  /** Frontend-facing: mark a plan step by id/index/text. */
  markPlanStep(status: "completed" | "in_progress", ref: string): { ok: boolean; message: string } {
    if (this.plan.length === 0) {
      return { ok: false, message: "no plan yet — the agent has not called write_todos" };
    }
    const r = ref.trim();
    let idx = /^\d+$/.test(r) ? Number(r) - 1 : this.plan.findIndex((t) => t.id === r);
    if (idx < 0) {
      const sub = r.toLowerCase();
      idx = this.plan.findIndex((t) => t.content.toLowerCase().includes(sub));
    }
    if (idx < 0 || idx >= this.plan.length) {
      return { ok: false, message: `step not found: "${ref}" — ids: ${this.plan.map((t) => t.id).join(", ")}` };
    }
    const next = this.plan.map((t, i) => {
      if (i === idx) return { ...t, status };
      if (status === "in_progress" && t.status === "in_progress") return { ...t, status: "pending" as const };
      return t;
    });
    this.setPlan(next);
    return { ok: true, message: `step ${idx + 1} (${next[idx].id}) → ${status}: ${next[idx].content}` };
  }

  /**
   * Compaction helper (v2): fold the working-memory ledger into the summary
   * instruction and into the kept summary text, then snapshot it to the log.
   */
  private memoryBlock(taskNote?: string): { instruction: string; suffix: string } {
    return memoryBlock(this.memory, taskNote);
  }

  /** Log the ledger into the event log (observability; resume rebuilds it). */
  private snapshotMemory(trigger: string): void {
    try {
      this.events.append({ type: "memory.snapshot", trigger, memory: { ...this.memory } });
    } catch {
      // observability must never break the run
    }
  }

  // ── v2: ask_user (frontend-wired question flow) ───────────────────────────

  /** Frontends register a question handler (TUI modal / REPL readline). */
  setQuestionHandler(fn: ((req: AskUserRequest & { id: string }) => Promise<string | null>) | null): void {
    this.interaction.setQuestionHandler(fn);
  }

  private async programmaticAsk(req: AskUserRequest): Promise<{ ok: boolean; output: string }> {
    return this.interaction.ask(this.interactionRuntime(), req);
  }

  private interactionRuntime(): InteractionRuntime {
    return {
      logger: this.logger,
      emit: (event) => this.emit(event),
      hasEventSink: () => this.onEvent !== null,
    };
  }

  // ── v2: verification pipeline (build → test → typecheck → lint) ───────────

  /** Resolved verify commands: rc overrides → manifest detection → buildCmd. */
  private resolveVerify(buildCmd: string): VerifyCommands {
    return resolveVerificationCommands(this.config, buildCmd);
  }

  /** Run the full gate: build → test → typecheck → lint, fail fast, one build event per cmd. */
  private async verifyAll(buildCmd: string): Promise<BuildResult> {
    const runtime: VerificationRuntime = {
      config: this.config,
      reporter: this.reporter,
      logger: this.logger,
      events: this.events,
      emit: (event) => this.emit(event),
      onToolOutput: (stream, delta) => this.handleToolOutput("build", stream, delta),
      endToolStream: () => this.endToolStream(),
      setLastBuildResult: (result) => { this.lastBuildResult = result; },
      // P1-2: verify cache sống trong run (key = chuỗi lệnh verify).
      verifyCache: {
        read: (key) => this.verifyCacheStore.get(key),
        write: (key, entry) => {
          this.verifyCacheStore.set(key, entry);
        },
      },
    };
    return runVerification(runtime, buildCmd);
  }

  /** Signature of a verification failure — stable across cosmetic differences. */
  private failureSignature(output: string): string {
    return getFailureSignature(output);
  }

  /** Collect the run's diff texts (capped) for the self-review pass. */
  private collectRunDiff(): string {
    return collectVerificationDiff(this.runDiffs);
  }

  /**
   * v2: self-review pass — ask the model to review the accumulated diff for
   * blocking issues before we call the run done. [blocking] lines or LGTM;
   * infrastructure problems never block completion.
   */
  private async selfReviewGate(): Promise<string | null> {
    const runtime: SelfReviewRuntime = {
      config: this.config,
      currentTask: () => this.currentTask,
      runDiffs: () => this.runDiffs,
      filesModified: () => this.filesModified,
      selfReviewDone: () => this.selfReviewDone,
      setSelfReviewDone: (value) => { this.selfReviewDone = value; },
      client: this.client,
      signal: this.runSignal.signal,
      recordLlmUsage: (usage) => this.recordLlmUsage(usage),
      logger: this.logger,
    };
    return runSelfReviewGate(runtime);
  }

  private logGuardrailDecision(d: GuardrailDecision): void {
    const kind = d.action.kind;
    this.logger.log({ type: "guardrail", rule: d.rule, action: kind, reason: d.reason });
    this.emit({ type: "guardrail", rule: d.rule, action: kind, reason: d.reason });
  }

  constructor(config: AgentConfig) {
    // v2 (3.1): resolve the primary agent FIRST — model routing, tool filter,
    // permission mode and prompt override all derive from it. The local
    // `config` alias below keeps the rest of the body readable.
    const reporter = config.reporter ?? consoleReporter;
    const resolved = resolvePrimaryConfig(config, reporter);
    this.config = resolved.config;
    this.primaryDef = resolved.def;
    config = this.config;
    this.reporter = reporter;
    this.tools = baseToolSpecs(resolved.def, reporter, config.allowSubagents);
    this.guardrails = createGuardrailEngine(config.guardrails ?? {}, (d) => this.logGuardrailDecision(d));
    // I-01/I-05/I-12: runtime selection lives in agent/provider-runtime.ts so
    // `/model` hot-swap and construction cannot drift apart.
    // P2.2: the router's seams must be on the config BEFORE construction —
    // RouterRuntime captures them in its options. Subagent children re-wire
    // them in their own constructors, so each Agent owns its sensors.
    config.routerSensors = () => this.turnSensors.context();
    config.onRoute = (d) => this.handleRouteDecision(d);
    this.client = createClientRuntime(config);
    this.router = this.client instanceof RouterRuntime ? this.client : null;
    this.routerLive = this.router !== null;
    this.permissions = this.buildPermissionChecker(config.permissionMode);
    this.ctx = {
      workdir: config.workdir,
      permissions: this.permissions,
      permissionMode: config.permissionMode,
      onToolOutput: this.handleToolOutput,
      plan: {
        get: () => this.plan,
        set: (items) => this.setPlan(items),
      },
      formatter: config.formatter,
      sandbox: config.sandbox,
      allowSubagents: config.allowSubagents,
      askUser: (req) => this.programmaticAsk(req),
      reporter: this.reporter,
    };
    // G7: thresholds từ rc limits.
    if (config.limits?.maxOutputChars) setMaxOutputChars(config.limits.maxOutputChars);
    // P0-2: ngân sách ký tự của một tool result trong history (read_file cắt
    // theo dòng theo giá trị này).
    if (config.limits?.toolOutputChars) setMaxToolOutputChars(config.limits.toolOutputChars);
    this.session = new SessionStore(config.workdir, config.noSave !== true);
    this.events = new EventSessionStore(config.workdir, config.noSave !== true, this.session.id);
    this.snapshots = new SnapshotManager(config.workdir, config.snapshots !== false);
    // I-06/P2: task tool → child Agent runs (same process, own session,
    // event relay, abort cascade via parent's runSignal, summary clamp).
    // Extracted to agent/subagent-runner.ts (I-09): the Agent is injected
    // through createAgent — depth-1 stays a property of ctx (children are
    // built with allowSubagents:false and the RUNNER checks ctx, not a global
    // flag), and the runner lives on the per-instance ctx so concurrent
    // Agents (server multi-run) stay isolated.
    if (config.allowSubagents !== false) {
      this.ctx.taskRunner = createTaskRunner({
        config,
        getRunSignal: () => this.runSignal,
        parentId: () => this.id,
        emit: (ev) => this.emit(ev),
        summaryBudget: () => this.config.limits?.maxOutputChars ?? 20_000,
        createAgent: (cfg) => new Agent(cfg),
        registerChild: (id, child) => this.spawnedChildren.set(id, child),
        unregisterChild: (id) => {
          this.spawnedChildren.delete(id);
        },
      });
    }
    this.logger = JsonlLogger.forSession(config.workdir, this.session.id, config.logFile);
    this.promptContext = new PromptContext(config.workdir);
    // v2: a def may declare skills to pre-stage for every task of this agent.
    for (const s of this.primaryDef?.skills ?? []) {
      const r = this.stageSkill(s);
      this.logger.log({ type: "stage_skill", name: s, ok: r.ok });
    }
    // M4: hot-reload — .scoderrc (MCP servers) + .scoder/skills/ đổi giữa
    // session → reload ở turn sau (debounced, không watcher trong test).
    if (config.noSave !== true && process.env.SCODER_NO_WATCH !== "1") {
      this.watcher = watchWorkdir(config.workdir, (kind) => {
        if (kind === "skills") {
          this.promptContext.reloadSkills();
          this.logger.log({ type: "hot_reload", kind, skills: this.promptContext.skillCount() });
        } else if (kind === "config") {
          // MCP servers mới: merge vào manager hiện tại (turn sau advertise).
          const rc = loadRcFile(config.workdir);
          const servers = rc.mcpServers ?? {};
          this.config.mcpServers = servers;
          if (this.mcp) {
            void this.mcp.applyConfig(servers).catch(() => {});
          }
          // P2.2: sửa `router.tiers` giữa session → decision lượt kế dùng
          // tier mới (setTiers giữa nguyên hysteresis + client cache).
          const nextRouter = parseRouter(rc.router);
          this.config.router = nextRouter;
          if (this.router && nextRouter?.enabled) {
            const t = resolveRouterTiers(
              nextRouter,
              loadMergedProviders(config.workdir),
              this.config.providerDef?.id ?? this.config.provider,
            );
            if (t.fallback) this.router.setTiers(t.models, t.fallback.ref);
          }
        }
      });
    }
  }

  /**
   * Handle SIGINT: abort gracefully after current tool finishes.
   * Also kills any in-flight run_command child process via the context signal.
   */
  abort(): void {
    this.aborted = true;
    this.runSignal.abort(new DOMException("interrupted by user", "AbortError"));
    // WARMUP: SIGINT giết luôn request prefill nếu còn chạy nền.
    this.warmupRun?.abort.abort(new DOMException("interrupted by user", "AbortError"));
  }

  /**
   * Steer: user input delivered at the NEXT safe step boundary (pattern from
   * opencode "steer by default"). Injected as a user message before the next
   * LLM call; resets the doom-loop text-allowance once for the whole batch.
   * `images` — data URL đính kèm (TUI /image khi agent đang chạy).
   */
  steer(text: string, images?: string[]): void {
    this.steerInbox.steer(text, images);
    const t = text.trim();
    if (!t && !images?.length) return;
    const label = t || `📎 ${images?.length ?? 0} ảnh`;
    this.events.append({ type: "steer.enqueued", mode: "steer", text: label });
    this.emit({ type: "steer_queued", mode: "steer", text: label });
    this.emit({ type: "queue", ...this.steerInbox.counts() });
  }

  /** Queue: same inbox, but only relevant when the agent is idle (queued run). */
  queue(text: string): void {
    this.steerInbox.queue(text);
    const t = text.trim();
    if (!t) return;
    this.events.append({ type: "steer.enqueued", mode: "queue", text: t });
    this.emit({ type: "steer_queued", mode: "queue", text: t });
    this.emit({ type: "queue", ...this.steerInbox.counts() });
  }

  /** Drain the steering inbox; delivered at the top of the next step. */
  private drainSteerInbox(): Array<{ text: string; images?: string[] }> {
    return this.steerInbox.drain().map((x) => ({ text: x.text, images: x.images }));
  }

  /** `/btw` không arg mở lại đáp án gần nhất (Claude Code) — chỉ sống trong phiên. */
  private lastSideAnswer: { question: string; answer: string } | null = null;

  /**
   * `/btw` — side question (pattern from Claude Code): one disposable LLM call
   * over a READ-ONLY copy of the current conversation. No tools are offered;
   * neither question nor answer enters `this.messages`, so the main thread and
   * its provider-side prompt cache stay untouched. Because the prefix is
   * identical, the exchange costs barely more than the answer itself. Works
   * while a run is in flight — the snapshot is taken synchronously, so it is
   * always a consistent history.
   */
  async sideQuestion(question: string): Promise<{ ok: boolean; answer: string }> {
    const q = question.trim();
    if (!q) {
      if (this.lastSideAnswer) return { ok: true, answer: `${this.lastSideAnswer.question}\n${this.lastSideAnswer.answer}` };
      return { ok: false, answer: "usage: /btw <question> — ask without interrupting the task" };
    }
    if (!this.config.apiKey) return { ok: false, answer: "no API key configured — set SCODER_API_KEY or OPENAI_API_KEY" };
    // Snapshot BEFORE awaiting: single-threaded, so no run-loop push can slip
    // in mid-copy. A dangling assistant tool_calls (snapshot landed between the
    // model asking for tools and all results being pushed) would make providers
    // reject the request — cut that unfinished round, keep everything before it.
    const messages = this.messages.slice();
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === "assistant" && m.tool_calls?.length) {
        const answered = new Set(
          messages.slice(i + 1).filter((t) => t.role === "tool" && t.tool_call_id).map((t) => t.tool_call_id),
        );
        if (!m.tool_calls.every((tc) => answered.has(tc.id))) messages.length = i;
        break;
      }
    }
    messages.push({
      role: "user",
      content:
        "This is a SIDE QUESTION from the user (`/btw`). Answer it directly and concisely " +
        "from what you already know in this conversation — you have NO tools here, so do " +
        "not attempt to read files, run commands, or continue the main task. " +
        "Your reply will not be added to the conversation history.\n\n" +
        q,
    });
    try {
      // Own AbortController — NOT runSignal: Esc must keep steering the main
      // task, and a /btw must never be cancelled by an in-flight run.
      const ac = new AbortController();
      const res = await this.client.chat(messages, [], { signal: ac.signal });
      const text = (res.message.content ?? "").trim();
      if (!text) return { ok: false, answer: "side question returned no answer" };
      // /cost stays honest: count the side call (silently — no reporter noise
      // while a run is streaming, no context event that would fight the loop).
      this.usageTotals.calls += 1;
      this.usageTotals.inputTokens += res.usage?.prompt_tokens ?? 0;
      this.usageTotals.outputTokens += res.usage?.completion_tokens ?? 0;
      this.usageTotals.cachedTokens += res.usage?.cached_tokens ?? 0;
      this.logger.log({
        type: "llm_usage",
        model: this.client.model,
        provider: this.config.provider,
        side: "btw",
        usage: {
          input_tokens: res.usage?.prompt_tokens ?? 0,
          output_tokens: res.usage?.completion_tokens ?? 0,
          cached_tokens: res.usage?.cached_tokens ?? 0,
        },
      });
      this.lastSideAnswer = { question: q, answer: text };
      return { ok: true, answer: text };
    } catch (err) {
      return { ok: false, answer: `side question failed: ${(err as Error).message}` };
    }
  }

  /** Reset the run-signal so a new run() can use a fresh controller. */
  private resetRunSignal(): void {
    this.runSignal = new AbortController();
    // Task-runner children carry the spawner's signal: an abort delivered while
    // this Agent was still being constructed (between the parent's listener
    // attach and this reset) used to be erased here, and the subagent then ran
    // a FULL uncapped run after the user pressed Esc. Keep it aborted.
    const inherited = this.config.parentSignal?.aborted === true;
    this.aborted = inherited;
    if (inherited) this.runSignal.abort(new DOMException("parent run interrupted", "AbortError"));
    // Keep the tool context in sync so run_command can observe SIGINT and
    // terminate its child process immediately (long builds must be interruptible).
    this.ctx.signal = this.runSignal.signal;
  }

  /** Emit one structured run event to the sink (if attached). */
  private emit(ev: AgentEvent): void {
    // P2.2: the router's turn signals are derived by *listening* to the very
    // events this agent already emits (step/tool_call/build/…) — no parallel
    // bookkeeping. PINNED mode skips even the switch statement: zero overhead.
    if (this.routerLive) this.turnSensors.track(ev);
    this.onEvent?.(ev);
  }

  /**
   * P2.2 §6: one router decision for the turn about to run → AgentEvent +
   * JSONL. `route_decision` is additive in schema v3; readers ignore unknown
   * types, so old sessions replay unchanged.
   */
  private handleRouteDecision(d: RouteDecision): void {
    this.emit({ type: "route_decision", ...d });
    this.logger.log({ type: "route_decision", ...d });
    // Transcript line only on a REAL switch (the ROUTER tab + LOG ring carry
    // every decision anyway) — §7 anti-spam: same ref = no new chatter.
    if (d.switched) {
      this.reporter.info(`⤳ ${d.tier} ${d.ref} — ${d.reason.split(" · ")[0]}`);
    }
  }

  /**
   * T-03: permission ask via the event stream. Emits permission_request and
   * waits for resolvePermission(); when no sink is attached, falls back to
   * deny (the TUI always attaches one; programmatic callers answer directly).
   * Timeout ⇒ deny + auto-resolve (no leaked promise).
   */
  private programmaticPermissionPrompt(req: PermissionRequest): Promise<PermissionAnswer> {
    return this.interaction.permissionPrompt(this.interactionRuntime(), req);
  }

  /**
   * P0-4: the ONE factory for this agent's PermissionChecker. It always wires
   * `promptHandler` (T-03) — a checker built without it falls back to readline
   * on stdin, which corrupts the TUI alt-screen and leaves the modal hanging.
   * `ctx.permissions` keeps the same instance: mode changes go through
   * `setMode()` rather than a rebuild, so session approvals and the handler
   * survive `/permission`.
   */
  private buildPermissionChecker(mode: PermissionMode): PermissionChecker {
    const permLists = loadPermissionLists(this.config.workdir);
    const checker = new PermissionChecker({
      mode,
      allowCommands: permLists.allowCommands,
      denyCommands: permLists.denyCommands,
      nonInteractive: this.config.yes,
      rules: this.config.permissionRules,
      savedRules: loadSavedApprovals(this.config.workdir),
      policyRules: loadPolicyRules(this.config.workdir),
    });
    checker.promptHandler = (req) => this.programmaticPermissionPrompt(req);
    return checker;
  }

  /**
   * T-03: answer a pending permission_request (called from the TUI modal /
   * HTTP API). Unknown id → silently ignored (already timed out).
   * Subagent prompts arrive tagged `<childId>:perm-N` (task relay) — the
   * answer is routed back to that child's broker, not the parent's.
   */
  resolvePermission(id: string, answer: PermissionAnswer): void {
    const sep = id.indexOf(":");
    if (sep > 0) {
      this.spawnedChildren.get(id.slice(0, sep))?.resolvePermission(id.slice(sep + 1), answer);
      return;
    }
    this.interaction.resolvePermission(id, answer);
  }

  /** Aborted when abort() is called — cancels in-flight LLM requests (SIGINT). */

  /**
   * Live tool-output handler: renders chunks in the terminal (dimmed block) and
   * forwards them as `tool_output` events. Opens the stream block lazily on the
   * first chunk; `endToolStream()` closes it after the tool completes.
   */
  private handleToolOutput = (name: string, stream: "stdout" | "stderr", delta: string): void => {
    if (!this.reporter.isToolStreamOpen()) {
      this.reporter.toolStreamStart();
    }
    this.reporter.toolStreamChunk(delta);
    this.emit({ type: "tool_output", name, stream, delta });
  };

  /** Close the live tool-output block (if open) before printing the next UI element. */
  private endToolStream(): void {
    if (this.reporter.isToolStreamOpen()) this.reporter.toolStreamEnd();
  }

  /** Push one tool-result message back into the conversation. */
  private pushToolResult(tc: ToolCall, content: string): void {
    const msg: ChatMessage = {
      role: "tool",
      tool_call_id: tc.id,
      name: tc.name,
      content,
    };
    this.messages.push(msg);
    this.events.append({ type: "message.added", message: msg });
    // v2: working memory — file usage + failures (cheap, best-effort).
    try {
      const args = parseToolArgsCached(tc);
      if (tc.name === "read_file" && typeof args.path === "string") noteFileRead(this.memory, args.path);
      else if ((tc.name === "write_file" || tc.name === "edit_file" || tc.name === "apply_patch") && typeof args.path === "string") {
        noteFileChanged(this.memory, args.path);
      }
      if (/\b(error|fail(ed|ure)|fatal)\b/i.test(content.slice(0, 120))) {
        const first = content.split("\n").find((l) => l.trim().length > 0) ?? content;
        noteFailure(this.memory, `${tc.name}: ${first.trim().slice(0, 160)}`);
      }
    } catch {
      // memory must never break a run
    }
  }

  /**
   * Handle a rejected tool call (unknown tool, policy denial, user denial):
   * render the failure, log the event, and push an ERROR tool message so the
   * LLM can react. Replaces the previously duplicated denied/deny/unknown blocks.
   */
  private rejectToolCall(
    step: number,
    tc: ToolCall,
    output: string,
    logExtra: Record<string, unknown>,
  ): void {
    this.reporter.toolResult(tc.name, false, output);
    this.emit({ type: "tool_result", step, id: tc.id, name: tc.name, ok: false, output });
    this.logger.log({ type: "tool", step, tool: tc.name, ok: false, ...logExtra });
    this.pushToolResult(tc, output);
  }

  private toolExecutor(): ToolExecutor {
    const runtime: ToolExecutorRuntime = {
      config: this.config,
      ctx: this.ctx,
      permissions: this.permissions,
      reporter: this.reporter,
      logger: this.logger,
      getMcp: () => this.mcp,
      getTools: () => this.tools,
      invokeMcpTool: (name, args) => this.invokeMcpTool(name, args),
      confirmMcpTool: (name) => this.confirmMcpTool(name),
      emit: (event) => this.emit(event),
      pushToolResult: (tc, content) => this.pushToolResult(tc, content),
      endToolStream: () => this.endToolStream(),
      setCurrentToolCall: (call) => { this.currentToolCall = call; },
      setAborted: (value) => { this.aborted = value; },
      markFilesModified: () => { this.filesModified = true; },
      addRunDiff: (diff) => {
        this.runDiffs.push(diff);
        if (this.runDiffs.length > 40) this.runDiffs.shift();
      },
      loopCache: this.loopCache,
    };
    return new ToolExecutor(runtime);
  }

  /** MCP tool call with output clamp (extracted for I-09 readability). */
  private async invokeMcpTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    return invokeMcpToolBridge(this.mcpBridgeRuntime(), name, args);
  }

  /**
   * Record usage of one LLM call: render token counts, log an `llm_usage`
   * event, and accumulate totals into session state.
   */
  /** Token usage totals accumulated in this session (for REPL `/cost`). */
  getUsage(): UsageTotals {
    return { ...this.usageTotals };
  }

  /** v2: emit context-window pressure (tokens/window/pct) after an LLM turn. */
  private emitContextEvent(compacted = false): void {
    try {
      const window = this.compactionSettings().contextWindow;
      // P1-1: token áp lực context phải tính cả tool schema (chi phí cố định
      // mỗi lượt) — UI/`/compact` mới hiện đúng mức "còn thở" thật.
      const tokens = estimateTokens(this.messages, this.fixedPromptTokens());
      const pct = window > 0 ? Math.min(100, Math.round((tokens / window) * 100)) : 0;
      this.emit({ type: "context", tokens, window, pct, ...(compacted ? { compacted: true } : {}) });
    } catch {
      // best-effort metric — never break the loop on it
    }
  }

  /**
   * Learn the engine's real (smaller) context window from a rejected prompt.
   * Mirrors applyContextProbe's bookkeeping so a later model swap drops it
   * again (P0-5) — the value is only valid for the engine that produced it.
   */
  private learnContextWindow(tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.config.contextWindow = tokens;
    this.probedWindow = tokens;
  }

  private recordLlmUsage(usage: ChatResult["usage"]): void {
    if (!usage) return;
    const input = usage.prompt_tokens ?? 0;
    const output = usage.completion_tokens ?? 0;
    const cached = usage.cached_tokens ?? 0;
    // P1-3: metrics của lượt vừa rồi (consumed one-shot — lượt summarizer
    // của compaction đi đường khác nên không có perf).
    const perf = this.lastPerf;
    this.lastPerf = null;
    // P1-1 calibration: engine vừa báo đúng số token nó thấy. Lấy số đó trừ
    // đi phần messages mình ước lượng = chi phí cố định THẬT (tool schema +
    // chat template + sai số bộ đếm). bộ đếm cl100k đo phần schema rất chuẩn
    // (lệch ~1% trên Qwen3.6-35B) nhưng không biết token đóng gói của template.
    if (perf && input > 0 && perf.messageTokens > 0) {
      const fixed = input - perf.messageTokens;
      if (fixed > 0) this.measuredFixedTokens = fixed;
    }
    this.usageTotals.calls += 1;
    this.usageTotals.inputTokens += input;
    this.usageTotals.outputTokens += output;
    this.usageTotals.cachedTokens += cached;
    this.reporter.info(`tokens: in=${usage.prompt_tokens ?? "?"} out=${usage.completion_tokens ?? "?"}`);
    this.emit({
      type: "llm_usage",
      usage: { input_tokens: input, output_tokens: output, cached_tokens: cached },
      // P2.2: same attribution as the JSONL line — ROUTER tab modelStats.
      ...(this.router?.lastRouteDecision
        ? { ref: this.router.lastRouteDecision.ref, tier: this.router.lastRouteDecision.tier }
        : {}),
    });
    this.logger.log({
      type: "llm_usage",
      model: this.client.model,
      provider: this.config.provider,
      // P2.2: with routing live, the LAST decision is this call's route —
      // persist ref/tier so `scoder cost --router` can attribute per-model
      // without correlating timestamps (which drift between judge/aux calls).
      ...(this.router?.lastRouteDecision
        ? { ref: this.router.lastRouteDecision.ref, tier: this.router.lastRouteDecision.tier }
        : {}),
      usage: {
        input_tokens: input,
        output_tokens: output,
        cached_tokens: cached,
      },
      ...(perf
        ? {
            perf: {
              ttftMs: perf.ttftMs,
              callMs: perf.callMs,
              /** Chi phí cố định/lượt mà agent đang dùng để tính ngân sách. */
              fixedTokens: this.fixedPromptTokens(),
              fixedSource: this.fixedPromptSource(),
              /** token/s vùng prefill — TTFT ≈ prefill trên máy local. */
              prefillTokPerSec: perf.ttftMs > 0 && input > 0 ? Math.round((input / perf.ttftMs) * 1000) : undefined,
              ...(perf.prompt
                ? {
                    promptChars: perf.prompt.promptChars,
                    /** phần chat (system+repo map+history+task) vs phần tool defs */
                    messageChars: perf.prompt.messageChars,
                    schemaChars: perf.prompt.schemaChars,
                    promptMessages: perf.prompt.messages,
                    promptTools: perf.prompt.tools,
                    promptHash: perf.prompt.promptHash,
                    historyHash: perf.prompt.historyHash,
                    /** RC-1: history lượt trước có còn là tiền tố của lượt này? */
                    prefixReused: perf.prompt.prefixReused,
                    commonPrefixMessages: perf.prompt.commonPrefixMessages,
                  }
                : {}),
            },
          }
        : {}),
    });
  }

  /** prefixHash của lượt trước — phát hiện invalidation KV-cache (P1-3). */
  private lastPromptRef: { messageHashes: string[] } | null = null;

  /** Reset per-run usage accumulation (called when a fresh run starts). */
  private resetUsageTotals(): void {
    this.usageTotals = { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  }

  /**
   * One LLM turn: streaming if enabled (renders deltas live), with automatic
   * fallback to non-streaming when the provider/stream fails.
   *
   * H-09 incomplete-stream continuation: when a stream dies mid-flight but a
   * COMPLETE tool-call delta was already accumulated, surface the partial
   * result (flagged `incomplete`) instead of discarding it — the run loop
   * executes the tool calls and continues with a synthetic instruction.
   */
  /**
   * P1-3: một lượt gọi LLM được đo: thời gian tới token đầu (TTFT ≈ prefill
   * trên máy local), tổng thời gian, và hash prompt/prefix. `prefixHash` đổi
   * giữa hai lượt = có gì đó sửa history ⇒ mất KV-cache (RC-1).
   * Consumed one-shot bởi recordLlmUsage (lượt summarizer không có perf).
   */
  private pendingPerf: { t0: number; ttftMs: number; messageTokens: number; prompt: PromptMetrics | null } | null = null;
  private lastPerf: { ttftMs: number; callMs: number; messageTokens: number; prompt: PromptMetrics | null } | null = null;
  /**
   * P1-1 (calibration): chi phí cố định của một lượt gọi ĐO TỪ CHÍNH ENGINE.
   * = prompt_tokens thật − số token mình ước lượng cho messages. Phần chênh
   * gồm tool schema + token đóng gói của chat template (ChatML) + sai số bộ
   * đếm. Đo trên Qwen3.6-35B: schema ước lượng đúng ~1%, nhưng prompt thật
   * lớn hơn ước lượng tổng ~19% vì chat template. null = chưa có phép đo.
   */
  private measuredFixedTokens: number | null = null;

  /**
   * Chi phí cố định mỗi lượt (không nằm trong history) để trừ khỏi window khi
   * tính ngân sách trim/compaction. Lấy max giữa ước lượng tool schema và
   * phép đo thật từ engine — phép đo chỉ có thể SIẾT ngân sách, không bao giờ
   * mở rộng hơn mức ước lượng (an toàn với RC-4).
   */
  fixedPromptTokens(): number {
    return Math.max(estimateSchemaTokens(this.tools), this.measuredFixedTokens ?? 0);
  }

  /** Nguồn của con số trên — ghi vào log để giải thích ngân sách. */
  fixedPromptSource(): "measured" | "estimate" {
    return this.measuredFixedTokens !== null && this.measuredFixedTokens >= estimateSchemaTokens(this.tools)
      ? "measured"
      : "estimate";
  }

  /** One LLM turn (wrapper) — see chatWithStreamInner for the streaming logic. */
  private async chatWithStream(): Promise<ChatResult & { incomplete?: boolean }> {
    const t0 = Date.now();
    let prompt: PromptMetrics | null = null;
    // Số token mình ước lượng cho phần messages — dùng để suy ra chi phí cố
    // định thật của engine khi usage quay về (P1-1 calibration).
    let messageTokens = 0;
    try {
      messageTokens = estimateTokens(this.messages);
      prompt = promptMetrics(this.messages, this.tools);
    } catch {
      // metrics không được phép làm hỏng lượt gọi
    }
    this.pendingPerf = { t0, ttftMs: 0, messageTokens, prompt };
    // Keep the per-message hashes for the NEXT call: `prefixReused` in the log
    // is the direct answer to "KV-cache còn dùng được không?" (RC-1).
    this.lastPromptRef = prompt ? { messageHashes: prompt.messageHashes } : null;
    try {
      return await this.chatWithStreamInner();
    } finally {
      const p = this.pendingPerf;
      this.pendingPerf = null;
      if (p) this.lastPerf = { ttftMs: p.ttftMs, callMs: Date.now() - t0, messageTokens: p.messageTokens, prompt: p.prompt };
    }
  }

  /** Đánh dấu token đầu tiên tới (best-effort, cho TTFT). */
  private markFirstToken(): void {
    const p = this.pendingPerf;
    if (p && p.ttftMs === 0) p.ttftMs = Date.now() - p.t0;
  }

  private async chatWithStreamInner(): Promise<ChatResult & { incomplete?: boolean }> {
    const signal = this.runSignal.signal;
    if (!this.config.stream) {
      return this.client.chat(this.messages, this.tools, { signal });
    }
    let streamedText = "";
    let final: ChatResult | undefined;
    let started = false;
    let sawToolCallDelta = false;
    try {
      for await (const chunk of this.client.streamChat(this.messages, this.tools, { signal })) {
        // P1-3: TTFT tính từ lúc request bắt đầu tới delta đầu tiên (bất kể
        // loại — content/reasoning/tool_call đều nghĩa là prefill đã xong).
        if (chunk.contentDelta || chunk.reasoningDelta || chunk.toolCallDelta) this.markFirstToken();
        if (chunk.reasoningDelta) {
          // I-05: reasoning hiển thị dim qua UI stream; không vào llm_delta.
          this.emit({ type: "llm_reasoning", delta: chunk.reasoningDelta });
        }
        if (chunk.contentDelta) {
          if (!started) {
            this.reporter.llmStreamStart("assistant");
            started = true;
          }
          this.reporter.llmStreamChunk(chunk.contentDelta);
          this.emit({ type: "llm_delta", delta: chunk.contentDelta });
          streamedText += chunk.contentDelta;
        }
        if (chunk.toolCallDelta) sawToolCallDelta = true;
        if (chunk.final) final = chunk.final;
      }

      if (started) this.reporter.llmStreamEnd();

      if (final) {
        if ((final.message.content == null || final.message.content === "") && streamedText) {
          final.message.content = streamedText;
        }
        return final;
      }
      // No finish_reason seen — fall through to non-streaming. Carry the run
      // signal: a fallback WITHOUT it could not be cancelled by Esc/SIGINT and
      // the agent kept generating invisibly after the user stopped it.
      return this.client.chat(this.messages, this.tools, { signal });
    } catch (caught) {
      if (started) this.reporter.llmStreamEnd();
      // An abort is a stop request, not a streaming quirk: falling back would
      // fire a fresh full-price request the user already cancelled (and on a
      // subagent it stalled the parent's `task` call for the whole request
      // timeout — up to 120s, plus retries).
      if (signal.aborted || this.aborted) throw caught as Error;
      // A timeout is a real failure, not a streaming quirk — falling back to
      // non-streaming would just wait the full timeout a second time.
      const e = caught as Error;
      const isTimeout = e?.name === "TimeoutError" || /timed out|TimeoutError/i.test(e?.message ?? "");
      const err = isTimeout
        ? (caught instanceof LlmError ? caught : new LlmError(`LLM request timed out: ${e?.message ?? caught}`))
        : caught;
      // Incomplete-stream continuation: the stream died (timeout/disconnect)
      // after a complete tool-call delta → execute what we have rather than
      // failing the whole step (pattern from opencode runner).
      if (
        sawToolCallDelta &&
        (isTimeout || /ECONNRESET|socket hang up|network|terminated/i.test(e?.message ?? ""))
      ) {
        const partial = this.client.lastPartialToolCalls ?? [];
        if (partial.length > 0) {
          this.reporter.warn("stream interrupted after complete tool-call(s) — continuing with what was received");
          return {
            message: {
              role: "assistant",
              content: streamedText || null,
              tool_calls: partial,
            },
            usage: undefined,
            incomplete: true,
          };
        }
      }
      // Provider-reported failures (an error payload inside HTTP 200, engine
      // out-of-memory, …) are not streaming quirks: retrying non-streaming
      // resends the SAME oversized prompt and fails identically, after paying
      // the whole prefill a second time.
      if (err instanceof LlmError && err.providerFault) throw err;
      if (err instanceof LlmError && !this.streamFallbackWarned) {
        this.streamFallbackWarned = true;
        this.reporter.warn(`streaming unavailable (${(err as Error).message.slice(0, 120)}) — falling back to non-streaming`);
      }
      return this.client.chat(this.messages, this.tools, { signal });
    }
  }

  private get buildCmd(): string {
    return this.config.buildCmd ?? detectBuildCommand(this.config.workdir) ?? "echo BUILD";
  }

  /** P8: current session id — the harness log resolves evicted payloads
   *  from `.scoder/logs/<sessionId>.jsonl` through this. */
  get sessionId(): string {
    return this.session.id;
  }

  private mcpBridgeRuntime(): McpBridgeRuntime {
    return {
      config: this.config,
      reporter: this.reporter,
      logger: this.logger,
      permissions: this.permissions,
      primaryDef: this.primaryDef,
      pendingAllowedTools: this.promptContext.pendingTools(),
      getMcp: () => this.mcp,
      setMcp: (manager) => { this.mcp = manager; },
      setTools: (tools) => {
        this.tools = tools;
        // Tool list đổi ⇒ chi phí cố định đo trước không còn đúng nữa.
        this.measuredFixedTokens = null;
      },
      emit: (event) => this.emit(event),
      confirmMcpTool: (name) => this.confirmMcpTool(name),
    };
  }

  /** Connect configured MCP stdio servers (if any) and merge their tools. */
  private async connectMcp(opts: { rebuildTools?: boolean; onServerSettled?: (name: string, state: string) => void } = {}): Promise<void> {
    await connectMcpBridge(this.mcpBridgeRuntime(), opts);
  }

  /**
   * P1-1 (RC-4): hỏi server lấy context window THẬT khi user chưa đặt tường
   * minh (rc `contextWindow` / provider def). Fallback 128k của catalog khiến
   * compaction và trim kích hoạt muộn hơn server thật hàng chục nghìn token —
   * server tự cắt history, và mỗi lần nó cắt là một lần mất KV-cache.
   */
  private async applyContextProbe(): Promise<void> {
    if (this.config.contextWindow) {
      this.applyAdaptiveReadBudget();
      return;
    }
    let probe: ProbedWindow | null = null;
    try {
      // Server local vẫn có thể bật --api-key: /props trả 401 nếu không gửi
      // Authorization, và probe im lặng => agent tưởng còn 128k (RC-4 cũ).
      probe = await probeContextWindow(this.config.baseUrl, this.client.model, 1_500, {
        apiKey: this.config.apiKey,
      });
    } catch {
      // probe là best-effort — không được làm hỏng run
    }
    if (!probe) {
      if (isLocalBaseUrl(this.config.baseUrl)) {
        const catalog = contextWindowFor(this.config.provider, this.config.model);
        this.reporter.warn(
          `không probe được context window của server cục bộ — đang dùng fallback ${catalog} token. ` +
            `Nếu nhỏ hơn (vd. llama.cpp -c 16384 / Ollama num_ctx), đặt "contextWindow" trong rc để trim/compaction tính đúng.`,
        );
      }
      return;
    }
    this.config.contextWindow = probe.tokens;
    this.probedWindow = probe.tokens;
    this.logger.log({ type: "context_window", tokens: probe.tokens, source: probe.source, detail: probe.detail, model: this.client.model });
    const catalog = contextWindowFor(this.config.provider, this.config.model);
    if (probe.tokens !== catalog) {
      this.reporter.info(
        `context window: ${probe.tokens} token (${probe.detail}) — thay fallback ${catalog} token, compaction/trim tính theo số này`,
      );
    }
    this.applyAdaptiveReadBudget();
  }

  /**
   * P0-5: context window discovered by the probe (0 = never probed). A swap
   * must discard it — the 4096-token window probed off local Ollama would keep
   * trimming/compacting a conversation aimed at a 200k endpoint (and vice
   * versa). An rc-declared `contextWindow` is never probed, so it survives.
   */
  private probedWindow = 0;
  private dropProbedWindow(): void {
    if (!this.probedWindow) return;
    if (this.config.contextWindow === this.probedWindow) this.config.contextWindow = undefined;
    this.probedWindow = 0;
  }

  /**
   * FILE-READ-PERF (plan/FILE-READ-PERF-PLAN.md) P1: nới ngân sách một lần đọc
   * theo window THẬT khi local + user không đặt tường minh. Chạy một lần; giá
   * trị ghi cả vào config.limits (safety-net ở tool-executor) lẫn module budget
   * mà read-file.ts cắt theo. Probe thất bại (không có window) → giữ floor cũ.
   */
  private readBudgetAdapted = false;
  private applyAdaptiveReadBudget(): void {
    if (this.readBudgetAdapted) return;
    const window = this.config.contextWindow;
    if (!window || !isLocalBaseUrl(this.config.baseUrl) || this.config.localProfile === false) return;
    if (this.config.limits?.toolOutputChars !== undefined) return; // user thắng, không đụng
    const budget = adaptiveToolOutputChars(window);
    this.config.limits = { ...this.config.limits, toolOutputChars: budget };
    setMaxToolOutputChars(budget);
    this.readBudgetAdapted = true;
    this.logger.log({ type: "read_budget", chars: budget, window });
  }

  /** Rebuild built-in and connected MCP tool specs for the current skill scope. */
  private rebuildToolList(): void {
    rebuildMcpToolList(this.mcpBridgeRuntime());
  }

  /**
   * WARMUP (plan/WARMUP-PLAN.md): prefill prefix system+tools NỀN ngay khi mở
   * session, để lượt chat đầu không phải trả cold-load + 20–60k token prefill
   * trên đường tới token đầu (đo: 30–120s trên máy cá nhân, xem P2-3). One-shot,
   * idempotent, fire-and-forget — lỗi im lặng (best-effort).
   * `rewarm` (FILE-READ-PERF P3): bản heartbeat — bỏ guard "chưa có messages",
   * tiền đề là entry trước đã settle.
   */
  warmup(opts: { rewarm?: boolean } = {}): Promise<void> {
    const w = this.warmupRun;
    if (w && (!w.settled || !opts.rewarm)) return w.promise;
    if (this.config.warmup === false) return Promise.resolve();
    // aborted chỉ chặn warm KHỞI ĐẦU; heartbeat sống lại sau lượt kế (resetRunSignal).
    if (this.disposed || (this.aborted && !opts.rewarm)) return Promise.resolve();
    if (!opts.rewarm && this.messages.length > 0) return Promise.resolve();
    if (!this.config.apiKey) return Promise.resolve();
    // I-12: harness eval thay client bằng scripted transcript — warm-up sẽ ăn
    // mất một lượt kịch bản, làm hỏng mọi assertion đếm request.
    if (this.config.clientFactory) return Promise.resolve();
    const abort = new AbortController();
    const entry = { abort, settled: false, promise: Promise.resolve() };
    this.warmupUsed = true;
    entry.promise = this.runWarmup(abort.signal, () => {
      entry.settled = true;
    }, opts.rewarm === true);
    this.warmupRun = entry;
    return entry.promise;
  }

  private async runWarmup(signal: AbortSignal, settle: () => void, rewarm = false): Promise<void> {
    const t0 = Date.now();
    // Progress THẬT (không còn % nhảy cố định 5→60→80→100): percent tính từ
    // sự kiện có xảy trên đường — probe context xong, TỪNG MCP server settle,
    // prefix dựng xong — rồi trong lúc prefill (30–120s chỉ chờ network) thanh
    // % bò theo GIÂY THẬT với đường cong hiệu chỉnh bằng tok/s đo được từ
    // cycle trước, và chỉ chạm 100 khi response thật về.
    let ctxDone = false;
    let mcpDone = false;
    let mcpSettled = 0;
    const mcpTotal = Object.keys((this.config.mcpServers ?? {}) as Record<string, unknown>).length;
    const progress = (): number => {
      const mcpFrac = mcpTotal === 0 ? (mcpDone ? 1 : 0) : Math.min(1, mcpSettled / mcpTotal);
      return Math.round(5 + 25 * (ctxDone ? 1 : 0) + 25 * mcpFrac);
    };
    const report = (stage: string, message: string): void => {
      this.emit({ type: "warmup", active: true, stage, percent: progress(), message });
    };
    let tick: ReturnType<typeof setInterval> | null = null;
    try {
      // Báo UI biết warm-up đang chạy (giữ màn hình welcome + progress bar).
      this.emit({ type: "warmup", active: true, stage: "init", percent: 5, message: "đang chuẩn bị warm-up…" });
      // Dời hai việc network ra khỏi đường tới token đầu. run() vẫn gọi lại
      // nguyên như cũ — cả hai đều return sớm khi đã hoàn tất ở đây. Mỗi task
      // báo milestone THẬT của chính nó thay vì một cú nhảy "60%" gộp.
      const ctxTask = this.applyContextProbe().then(
        () => {
          ctxDone = true;
          report("context", `context window: ${this.config.contextWindow ?? "mặc định"}`);
        },
        () => {
          ctxDone = true;
          report("context", "context probe lỗi — giữ mặc định");
        },
      );
      const mcpTask = this
        .connectMcp({
          onServerSettled: (name, state) => {
            mcpSettled += 1;
            report("mcp", `MCP "${name}" ${state} (${mcpSettled}/${mcpTotal})`);
          },
        })
        .then(
          () => {
            mcpDone = true;
            report("mcp", mcpTotal > 0 ? `MCP: ${mcpTotal}/${mcpTotal} server sẵn sàng` : "không có MCP server");
          },
          () => {
            mcpDone = true;
            report("mcp", "MCP connect lỗi — warm-up bỏ qua");
          },
        );
      await Promise.allSettled([ctxTask, mcpTask]);
      if (signal.aborted || this.disposed) return;
      // FILE-READ-PERF P3: heartbeat sau khi đã chạy ≥1 lượt thật gửi lại
      // HISTORY THẬT — đó mới là prefix của lượt kế tiếp (placeholder sẽ phân
      // nhánh ngay sau system). Trước lượt đầu: dựng đúng messages như run().
      const hasHistory = this.messages.length > 0;
      // Tool list + messages dựng ĐÚNG như run() — cache-key (Anthropic
      // breakpoint, prefix KV của llama.cpp) là từng byte JSON của schema.
      const pendingAllowedTools = this.promptContext.pendingTools();
      const allow = pendingAllowedTools?.length
        ? new Set(pendingAllowedTools.map((t) => t.toLowerCase()))
        : null;
      let baseTools = baseToolSpecs(this.primaryDef, this.reporter, this.config.allowSubagents);
      if (allow) baseTools = baseTools.filter((s) => allow.has(s.function.name.toLowerCase()));
      const mcpSpecs = governedMcpSpecs(this.mcpBridgeRuntime());
      const tools = allow
        ? [...baseTools, ...mcpSpecs.filter((s) => allow.has(s.function.name.toLowerCase()))]
        : [...baseTools, ...mcpSpecs];
      const messages: ChatMessage[] = hasHistory
        ? this.messages
        : buildRunMessages({
            config: this.config,
            primaryDef: this.primaryDef,
            skills: this.promptContext.getSkills(),
            buildCmd: this.buildCmd,
            // Placeholder KHÔNG mention file nào: system prompt trùng byte với
            // request thật ở mọi task không có focus-file guide (xem plan §7).
            task: "[warmup]",
            pendingContext: this.promptContext.peekPendingContext(),
          });
      this.emit({ type: "warmup", active: true, stage: "prompt", percent: 58, message: "đang dựng prefix system+tools…" });
      // Kích thước THẬT của prefix vừa dựng (messages + tool schema) — con số
      // request prefill sẽ thực sự xử lý, không phải ước lượng treo từ trên trời.
      const estTokens = estimateTokens(messages, estimateSchemaTokens(tools));
      const reqT0 = Date.now();
      const tokPerSec = this.warmupTokPerSec ?? WARMUP_DEFAULT_TOK_PER_SEC;
      const estMs = Math.max(1_000, (estTokens / tokPerSec) * 1000);
      const prefillMsg = (sec: number): string =>
        `đang prefill ${(estTokens / 1000).toFixed(1)}k token… ${sec.toFixed(0)}s${this.warmupTokPerSec ? "" : " (ước lượng)"}`;
      this.emit({ type: "warmup", active: true, stage: "prefill", percent: 60, message: prefillMsg(0) });
      // Tick theo GIÂY THẬT: 60 → 95 hội tụ tại estMs — KHÔNG chạm 100 trước
      // response thật (5% cuối đợi sự kiện thật, tránh cảm giác "bar nói dối").
      tick = setInterval(() => {
        const el = Date.now() - reqT0;
        const p = Math.min(95, Math.round(60 + 35 * (el / (el + estMs))));
        this.emit({ type: "warmup", active: true, stage: "prefill", percent: p, message: prefillMsg(el / 1000) });
      }, 1_000);
      tick.unref?.(); // không được giữ process (run-once/test thoát sạch)
      const res = await this.client.chat(messages, tools, { signal, maxTokens: 1 });
      // Đo throughput THẬT của request vừa xong (prompt_tokens do server báo) →
      // cycle/heartbeat sau thanh prefill chạy bằng số đo, không phải đoán.
      const reqMs = Math.max(1, Date.now() - reqT0);
      const promptTokens = res.usage?.prompt_tokens;
      if (promptTokens) this.warmupTokPerSec = (promptTokens * 1000) / reqMs;
      this.emit({
        type: "warmup",
        active: true,
        stage: "done",
        percent: 100,
        message:
          `warm-up xong · ${((promptTokens ?? estTokens) / 1000).toFixed(1)}k token · ${(reqMs / 1000).toFixed(1)}s` +
          (promptTokens ? ` · ~${Math.round((promptTokens * 1000) / reqMs)} tok/s` : ""),
      });
      this.logger.log({
        type: "warmup",
        ok: true,
        rewarm,
        ms: Date.now() - t0,
        model: this.client.model,
        promptTokens: res.usage?.prompt_tokens,
        cachedTokens: res.usage?.cached_tokens,
      });
    } catch (err) {
      // Warm-up không bao giờ được làm hỏng run thật — kể cả SIGINT abort.
      this.logger.log({
        type: "warmup",
        ok: false,
        ms: Date.now() - t0,
        error: ((err as Error)?.message ?? String(err)).slice(0, 200),
      });
    } finally {
      if (tick) clearInterval(tick);
      this.emit({ type: "warmup", active: false, stage: "done", percent: 100, message: "warm-up kết thúc" });
      settle();
      // dispose() chạy giữa chừng: kill lại MCP servers mà connectMcp của
      // warm-up vừa spawn (killAll của dispose đã chạy TRƯỚC khi chúng mọc).
      if (this.disposed) this.shutdownMcp();
      // FILE-READ-PERF P3: cycle warm kết thúc TỰ NHIÊN (không bị supersede/
      // abort) → arm nhịp heartbeat tiếp theo. Bị abort nghĩa là run thật đang
      // chạy — finish() sẽ arm lại khi xong.
      else if (!signal.aborted) this.scheduleWarmupRefresh();
    }
  }

  /**
   * Đầu mọi run thật (run/runTurn/resume): lượt thật thắng warm-up — abort
   * request prefill nếu còn treo, rồi await cho settle để connectMcp/probe
   * không double-spawn server con song song với chính nó.
   */
  private async settleWarmup(): Promise<void> {
    // Run thật bắt đầu → heartbeat phải im lặng (timer re-arm ở finish()).
    this.clearWarmupTimer();
    const w = this.warmupRun;
    if (!w) return;
    if (!w.settled) w.abort.abort(new DOMException("real run supersedes warmup", "AbortError"));
    await w.promise.catch(() => {});
  }

  /** Tắt heartbeat idle (run thật vào / dispose). */
  private clearWarmupTimer(): void {
    if (this.warmupIdleTimer) {
      clearTimeout(this.warmupIdleTimer);
      this.warmupIdleTimer = null;
    }
  }

  /**
   * FILE-READ-PERF P3: arm lại nhịp re-warm — chỉ khi engine local và bộ máy
   * warmup còn bật (đúng các guard của warmup()). unref(): timer không được
   * giữ process sống (run-once/test thoát sạch).
   */
  private scheduleWarmupRefresh(): void {
    if (this.disposed || !this.warmupUsed) return;
    if (this.config.warmup === false || !this.config.apiKey || this.config.clientFactory) {
      this.clearWarmupTimer();
      return;
    }
    // KHÔNG phải local (kể cả /model đổi từ local → cloud giữa session): tắt
    // heartbeat đang arm — không đốt tiền API để giữ cache.
    if (!isLocalBaseUrl(this.config.baseUrl)) {
      this.clearWarmupTimer();
      return;
    }
    this.clearWarmupTimer();
    this.warmupIdleTimer = setTimeout(() => {
      this.warmupIdleTimer = null;
      void this.warmup({ rewarm: true }).catch(() => {});
    }, this.warmupIdleRefreshMs);
    this.warmupIdleTimer.unref();
  }

  /**
   * Disconnect MCP servers when the agent is disposed — connections are kept
   * alive for the whole agent/session lifetime (one "connected" line, no
   * re-spawn per message). Ephemeral owners (server runs, one-shot CLI) call
   * dispose() when their agent is done.
   */
  private shutdownMcp(): void {
    shutdownMcpBridge(this.mcpBridgeRuntime());
  }

  /** M4: đóng hot-reload watcher (khi agent bị hủy vĩnh viễn). */
  dispose(): void {
    this.disposed = true;
    this.clearWarmupTimer();
    this.watcher?.close();
    this.watcher = null;
    // WARMUP: hủy request prefill đang chạy (chặn MCP servers connect thêm
    // sau khi kill — runWarmup tự shutdownMcp lần cuối trong finally).
    this.warmupRun?.abort.abort(new DOMException("agent disposed", "AbortError"));
    this.shutdownMcp();
  }

  /**
   * Dấu mốc "một lượt run bắt đầu": stamp `run.started` vào event log VÀ emit
   * `run_start` cho UI.
   *
   * Trước đây chỉ `run()` làm việc này; `runTurn()` (câu hỏi thứ 2+ trong
   * TUI/REPL) và `resume()` bỏ qua, mà reducer TUI lại reset mọi anchor
   * per-run trong nhánh `run_start` (`startedAt`, `endedAt = null`, `usage`,
   * `context`, `phases`, `lastLlmTokPerSec`...). Hệ quả đo được: từ câu hỏi
   * thứ hai, `endedAt` vẫn đóng của lượt trước ⇒ thanh elapsed đứng im, áp lực
   * ctx và tok/s không nhảy nữa — dù text vẫn stream bình thường.
   *
   * `taskForUi` là NGUYÊN VĂN user gõ (chưa expand mentions) để dedupe trong
   * reducer khớp đúng item user mà TUI/REPL đã tự append. `loggedTask` (đã
   * expand) ghi vào event log để resume/phân tích giữ đúng nội dung model thấy.
   * `quiet` = UI đã tự hiển thị task (resume) ⇒ reducer không append thêm.
   */
  private emitRunBoundary(taskForUi: string, buildCmd: string, loggedTask?: string, quiet = false): void {
    this.events.append({ type: "run.started", task: loggedTask ?? taskForUi });
    this.emit({
      type: "run_start",
      task: taskForUi,
      model: this.client.model,
      provider: this.config.provider,
      workdir: this.config.workdir,
      buildCmd,
      permission: this.config.permissionMode,
      schemaVersion: EVENT_SCHEMA_VERSION,
      agent: this.config.agent ?? "build",
      ...(quiet ? { quiet: true } : {}),
      ...(this.router?.routerMode === "auto" ? { routingMode: "auto" as const } : {}),
      ...(this.router ? { tiers: this.router.candidates.map((m) => ({ ref: m.ref, tier: m.tier })) } : {}),
    });
  }

  /**
   * Autonomous closed loop:
   * task -> LLM plans -> tool calls -> build -> on failure: read error, patch, retry.
   * `images`: data URL đính kèm — message user đầu tiên gửi dạng multimodal
   * parts (chat ảnh, TUI /image). Không ảnh ⇒ content vẫn là chuỗi nguyên văn.
   */
  async run(task: string, images?: string[]): Promise<AgentRunResult> {
    if (!this.config.apiKey) {
      throw new Error(
        "No API key configured. Set SCODER_API_KEY or OPENAI_API_KEY (or put apiKey in .scoderrc.json).",
      );
    }
    this.enterRun();
    try {
      return await this.runBody(task, images);
    } catch (err) {
      // runLoop releases on its own; this covers throws during SETUP,
      // before the loop ever started (a stuck flag would wedge the agent).
      this.runActive = false;
      throw err;
    }
  }

  private async runBody(task: string, images?: string[]): Promise<AgentRunResult> {
    // WARMUP: lượt thật thắng request prefill đang chạy nền (xem warmup()).
    await this.settleWarmup();

    const buildCmd = this.buildCmd;
    const rawTask = task;
    // @file mention expansion — task trước khi build messages.
    task = expandMentions(task, this.config.workdir);
    this.reporter.banner("scoder", [
      ["task", task],
      ["model", `${this.client.model} (${this.config.provider}${this.config.stream ? ", stream" : ""})`],
      ["workdir", this.config.workdir],
      ["build", buildCmd],
      ["steps", `max ${Number.isFinite(this.config.maxSteps) ? this.config.maxSteps : "∞"}  ·  permission ${this.config.permissionMode}`],
    ]);

    this.currentTask = task;
    this.resetRunSignal();
    this.resetUsageTotals();
    this.filesModified = false;
    this.plan = [];
    this.planNudged = false;
    this.memory = emptyWorkingMemory(task);
    this.runDiffs = [];
    this.selfReviewDone = false;
    this.verifyStrikes = 0;
    this.lastVerifySignature = "";
    // Skills 2.0: rebuild tool list honouring a staged skill's allowed-tools.
    const pendingAllowedTools = this.promptContext.pendingTools();
    let baseTools = baseToolSpecs(this.primaryDef, this.reporter, this.config.allowSubagents);
    if (pendingAllowedTools && pendingAllowedTools.length > 0) {
      const allow = new Set(pendingAllowedTools.map((t) => t.toLowerCase()));
      baseTools = baseTools.filter((s) => allow.has(s.function.name.toLowerCase()));
    }
    // P0-3: MCP specs đi qua đúng một cửa (allowlist "mcpTools" + trần
    // schema). Trước đây chỗ này tự ghép raw specs → run nối tiếp trên cùng
    // Agent (MCP đã connect, connectMcp return sớm) gửi lại đủ 53 tool.
    const mcpSpecs = governedMcpSpecs(this.mcpBridgeRuntime());
    if (pendingAllowedTools?.length) {
      const allow = new Set(pendingAllowedTools.map((t) => t.toLowerCase()));
      this.tools = [...baseTools, ...mcpSpecs.filter((s) => allow.has(s.function.name.toLowerCase()))];
    } else {
      this.tools = [...baseTools, ...mcpSpecs];
    }
    // Tool list (re)built for this run — previous calibration no longer valid.
    this.measuredFixedTokens = null;
    this.messages = buildRunMessages({
      config: this.config,
      primaryDef: this.primaryDef,
      skills: this.promptContext.getSkills(),
      buildCmd,
      task,
      pendingContext: this.promptContext.takePendingContext(),
      images,
    });
    // Phiên bản system prompt được ghi vào log — giúp so sánh chất lượng
    // giữa các phiên bản prompt khi phân tích JSONL.
    this.logger.log({ type: "prompt_version", version: PROMPT_VERSION });
    this.emitRunBoundary(rawTask, buildCmd, task);

    // P-perf: probe (HTTP GET window thật) và MCP connect (spawn + handshake
    // N server) là hai việc network ĐỘC LẬP — trước đây chạy tuần tự trên
    // đường start (~0,5–1,5s). Ràng buộc thứ tự duy nhất: trần schema MCP là
    // window-aware (SCHEMA_SHARE_OF_WINDOW) ⇒ rebuildToolList phải chạy SAU
    // khi probe set config.contextWindow — connect defer rebuild, gọi ở đây.
    await Promise.all([this.applyContextProbe(), this.connectMcp({ rebuildTools: false })]);
    if (this.mcp) this.rebuildToolList();
    this.promptContext.clearPendingTools();
    return this.runLoop(0, buildCmd, null);
  }

  /**
   * One conversational turn in an ongoing session (used by the REPL):
   * appends the task to the existing message history instead of resetting it,
   * then runs the autonomous loop. First call behaves like run().
   */
  /**
   * T-07: trim the conversation back one exchange (last user message +
   * everything after) — fork/edit-resend. The caller re-sends an edited
   * task via runTurn().
   */
  trimLastTurn(): void {
    // Cut = last REAL user message (skip guardrail reminder tails injected at
    // finish); drop it and everything after. Reminder tails BEFORE the cut
    // point belong to earlier turns and stay (history intact).
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role !== "user") continue;
      if (this.isReminderTail(contentToText(m.content))) continue;
      this.messages = this.messages.slice(0, i);
      return;
    }
    this.messages = [];
  }
  /** True for guardrail-injected user messages (not real user tasks). */
  private isReminderTail(content: string): boolean {
    return (
      content.includes("<system-reminder>") ||
      /^Continue working on (the task|the original task)\. Build must pass before you finish\.$/.test(content.trim())
    );
  }

  async runTurn(task: string, images?: string[]): Promise<AgentRunResult> {
    if (this.messages.length === 0) {
      return this.run(task, images);
    }
    this.enterRun();
    try {
      return await this.runTurnBody(task, images);
    } catch (err) {
      this.runActive = false;
      throw err;
    }
  }

  private async runTurnBody(task: string, images?: string[]): Promise<AgentRunResult> {
    // WARMUP: thường đã settle ở run() đầu; await lại cho chắc (race /clear+
    // warm-up + runTurn ngay lập tức).
    await this.settleWarmup();
    const buildCmd = this.buildCmd;
    const rawTask = task;
    task = expandMentions(task, this.config.workdir);
    // P-perf: cap — chuỗi này nối thêm MỖI lượt REPL và đi vào verification
    // prompt, session save, run-boundary event. Trần 8k giữ các lượt GẦN NHẤT
    // (thứ mà "task hiện tại" cần tham chiếu); session thường dưới xa mức này.
    this.currentTask = `${this.currentTask}\n${task}`.trim();
    const MAX_TASK_CTX = 8_000;
    if (this.currentTask.length > MAX_TASK_CTX) this.currentTask = `…${this.currentTask.slice(-(MAX_TASK_CTX - 1))}`;
    // F1 (log 20261127-104714-602d / -105851-7fb8): ledger giữ nguyên qua các lượt
    // là CHỦ Ý (files/failures/decisions), nhưng `goal` thì cũ RỊCH — run-loop fold
    // nó vào hội thoại mỗi 6 bước ⇒ model đọc "goal: chào" và chào lại thay vì trả
    // lời yêu cầu hiện tại. Mọi state khác vẫn reset ở dưới; goal phải theo lượt.
    setMemoryGoal(this.memory, task);
    this.resetRunSignal();
    this.resetUsageTotals();
    this.filesModified = false;
    this.plan = [];
    this.runDiffs = [];
    this.selfReviewDone = false;
    this.verifyStrikes = 0;
    this.lastVerifySignature = "";
    for (const content of this.promptContext.takePendingContext()) this.messages.push({ role: "user", content });
    this.messages.push({ role: "user", content: buildUserContent(task, images) });
    // Cùng một dấu mốc run_start mà run() phát — UI reset anchor per-run ở đó.
    this.emitRunBoundary(rawTask, buildCmd, task);
    this.rebuildToolList();
    // P-perf: xem run() — probe ∥ connect, rebuild sau probe (giữ skill-filter
    // rebuild ở trên: nó áp allowed-tools của skill staged ngay lập tức).
    await Promise.all([this.applyContextProbe(), this.connectMcp({ rebuildTools: false })]);
    if (this.mcp) this.rebuildToolList();
    this.promptContext.clearPendingTools();
    return this.runLoop(0, buildCmd, null);
  }

  /**
   * Resume a previous session: restore messages/step count and continue the loop.
   * An optional follow-up task is appended as a new user message.
   */
  async resume(session: SessionFile, followUp?: string): Promise<AgentRunResult> {
    this.enterRun();
    try {
      return await this.resumeBody(session, followUp);
    } catch (err) {
      this.runActive = false;
      throw err;
    }
  }

  private async resumeBody(session: SessionFile, followUp?: string): Promise<AgentRunResult> {
    // WARMUP: session restore mang system prompt RIÊNG (từ session cũ) — hủy
    // request prefill của prompt mới để không nhân đôi prefill nền.
    await this.settleWarmup();
    const buildCmd = this.buildCmd;
    this.sessionCreatedAt = session.createdAt;
    this.currentTask = session.task;
    this.resetRunSignal();
    this.resetUsageTotals();
    this.filesModified = false;
    this.promptContext.reloadSkills();
    const restored = restoreSessionState(session);
    this.messages = restored.messages;
    // v2: rebuild the working memory from history (files/decisions/failures/plan)
    // and restore the last write_todos plan so resumed runs keep their ledger.
    this.memory = restored.memory;
    this.planNudged = false;
    this.runDiffs = [];
    this.selfReviewDone = false;
    this.verifyStrikes = 0;
    this.lastVerifySignature = "";
    if (restored.plan) {
      this.plan = restored.plan;
      this.emit({ type: "todo", items: [...this.plan] });
      this.reporter.info(`restored plan: ${this.plan.length} step(s)`);
    }

    this.reporter.header(`RESUME ${session.id}`);
    this.reporter.info(`previous task: ${session.task} (${session.steps} step(s) done)`);

    if (followUp) {
      const follow = expandMentions(followUp, this.config.workdir);
      for (const content of this.promptContext.takePendingContext()) this.messages.push({ role: "user", content });
      this.messages.push({ role: "user", content: follow });
      // Ledger dựng từ history ⇒ goal là request CUỐI của phiên cũ; follow-up này
      // mới là yêu cầu hiện tại (xem runTurnBody — cùng lỗi F1).
      setMemoryGoal(this.memory, follow);
    } else {
      this.messages.push({
        role: "user",
        content: "Continue working on the original task. Build must pass before you finish.",
      });
    }

    const lastBuild = restored.lastBuild;
    // v2: opening a resumed run stamps a fresh run.started + run_start (event log
    // continuity VÀ UI anchor reset). quiet: transcript đã được restore, đừng
    // append lại task thành một dòng user mới.
    this.emitRunBoundary(this.currentTask, buildCmd, undefined, true);

    // P-perf: probe ∥ connect — xem comment ở run().
    await Promise.all([this.applyContextProbe(), this.connectMcp({ rebuildTools: false })]);
    if (this.mcp) this.rebuildToolList();
    return this.runLoop(session.steps ?? 0, buildCmd, lastBuild);
  }

  /**
   * Resolve compaction settings from config + model catalog (H-10/I-02).
   * Also used by `/compact`: manual compaction is an explicit user action and
   * stays available even when auto-compaction is disabled.
   */
  private compactionSettings(): CompactionConfig {
    const catalogWindow = contextWindowFor(this.config.provider, this.config.model);
    const overrides = this.config.compaction;
    return {
      ...DEFAULT_COMPACTION,
      contextWindow: this.config.contextWindow ?? catalogWindow,
      ...(overrides && typeof overrides === "object" ? overrides : {}),
    };
  }

  /**
   * The shared autonomous loop:
   * LLM plans -> tool calls -> build -> on failure: read error, patch, retry.
   */
  private async runLoop(
    startSteps: number,
    buildCmd: string,
    initialBuild: BuildResult | null = null,
  ): Promise<AgentRunResult> {
    // P2-guard: entries (run/runTurn/resume) acquire the slot synchronously
    // via enterRun(); runLoop owns the RELEASE — including guardrail stops,
    // aborts, and throws out of the loop itself.
    try {
      return await runAgentLoop(this.runLoopRuntime(), startSteps, buildCmd, initialBuild);
    } finally {
      this.runActive = false;
    }
  }

  /**
   * P2-guard: an Agent holds live state (messages, memory, runSignal,
   * session writer). Two overlapping runs on ONE instance used to interleave
   * silently: the second reset the first's signals mid-flight and both
   * appended to the same event log. Overlap is always a caller bug — refuse
   * at the ENTRY, before any setup clobbers the in-flight run.
   */
  private enterRun(): void {
    if (this.runActive) {
      throw new Error("agent is already running — await the current run (or abort()) before starting another");
    }
    this.runActive = true;
    // Loop-breaker cache là per-run: kết quả đọc của run trước không còn đúng.
    this.loopCache.reset();
  }

  private runLoopRuntime(): RunLoopRuntime {
    // Getters keep the runtime view live while the loop mutates Agent state.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const agent = this;
    return {
      config: this.config,
      client: this.client,
      get messages() { return agent.messages; },
      set messages(value) { agent.messages = value; },
      get aborted() { return agent.aborted; },
      get currentTask() { return agent.currentTask; },
      get filesModified() { return agent.filesModified; },
      get plan() { return agent.plan; },
      get planNudged() { return agent.planNudged; },
      set planNudged(value) { agent.planNudged = value; },
      get memory() { return agent.memory; },
      get usageTotals() { return agent.usageTotals; },
      get verifyStrikes() { return agent.verifyStrikes; },
      set verifyStrikes(value) { agent.verifyStrikes = value; },
      get lastVerifySignature() { return agent.lastVerifySignature; },
      set lastVerifySignature(value) { agent.lastVerifySignature = value; },
      get selfReviewDone() { return agent.selfReviewDone; },
      get runSignal() { return agent.runSignal; },
      guardrails: this.guardrails,
      permissions: this.permissions,
      snapshots: this.snapshots,
      events: this.events,
      logger: this.logger,
      reporter: this.reporter,
      drainSteerInbox: () => this.drainSteerInbox(),
      steerCounts: () => this.steerInbox.counts(),
      chatWithStream: () => this.chatWithStream(),
      recordLlmUsage: (usage) => this.recordLlmUsage(usage),
      tools: () => this.tools,
      fixedPromptTokens: () => this.fixedPromptTokens(),
      fixedPromptSource: () => this.fixedPromptSource(),
      emit: (event) => this.emit(event),
      emitContextEvent: (force) => this.emitContextEvent(force),
      learnContextWindow: (tokens) => this.learnContextWindow(tokens),
      toolExecutor: () => this.toolExecutor(),
      verifyAll: (command) => this.verifyAll(command),
      selfReviewGate: () => this.selfReviewGate(),
      failureSignature: (output) => this.failureSignature(output),
      compactionSettings: () => this.compactionSettings(),
      memoryBlock: () => this.memoryBlock(),
      snapshotMemory: (trigger) => this.snapshotMemory(trigger),
      saveSession: (steps, command, lastBuild) => this.saveSession(steps, command, lastBuild),
      finish: (success, steps, command, summary, chatOnly) => this.finish(success, steps, command, summary, chatOnly),
    };
  }


  /** Persist current agent state (v2 event log + manifest; crash-resumable). */
  private saveSession(steps: number, buildCmd: string, lastBuild: BuildResult | null, force = false): void {
    this.lastBuildResult = lastBuild;
    persistSession({
      config: this.config,
      events: this.events,
      session: this.session,
      currentTask: this.currentTask,
      client: this.client,
      messages: this.messages,
      usageTotals: this.usageTotals,
      sessionCreatedAt: this.sessionCreatedAt,
    }, steps, buildCmd, lastBuild, { force });
  }

  // ── Frontend-facing APIs (REPL/TUI slash commands) ─────────────────────────

  /**
   * Manual compaction (`/compact`): summarize older history now, keeping the
   * system prompt + the most recent turns. Explicit user action — available
   * even when auto-compaction is disabled via `"compaction": false`.
   */
  async compactHistory(): Promise<{ ok: boolean; message: string }> {
    if (this.messages.length === 0) {
      return { ok: false, message: "nothing to compact — no conversation yet" };
    }
    const cfg = this.compactionSettings();
    const firstContent = this.messages[0]?.role === "system" ? 1 : 0;
    if (findCutIndex(this.messages, cfg) <= firstContent) {
      return { ok: false, message: "nothing to compact — conversation is already short" };
    }
    const tokensBefore = estimateTokens(this.messages);
    const messagesBefore = this.messages.length;
    const summaryInput = extractSummaryInput(this.currentTask, this.messages);
    const mem = this.memoryBlock();
    this.reporter.info("compaction: summarizing older history…");
    try {
      // A previous run interrupted with Esc leaves the shared signal aborted.
      if (this.runSignal.signal.aborted) this.resetRunSignal();
      const summaryRes = await this.client.chat(
        [
          ...this.messages,
          { role: "user", content: `${summaryInput}\n\n${COMPACTION_INSTRUCTION}${mem.instruction}` },
        ],
        [], // no tools for the summarizer call
        { signal: this.runSignal.signal },
      );
      this.recordLlmUsage(summaryRes.usage);
      const summary = redactSecrets(summaryRes.message.content ?? "History summarized.") + mem.suffix;
      this.messages = applyCompaction(this.messages, summary, cfg);
      const tokensAfter = estimateTokens(this.messages);
      this.events.append({
        type: "compaction.ran",
        tokensBefore,
        tokensAfter,
        manual: true,
        summary: summary.slice(0, 2000),
        messages: this.messages, // replay anchor — see run-loop compaction path
      });
      this.reporter.info(`compaction: done (${tokensBefore} → ${tokensAfter} tokens)`);
      this.emit({ type: "compaction", tokensBefore, tokensAfter, manual: true });
      this.emitContextEvent(true);
      this.snapshotMemory("compaction-manual");
      return {
        ok: true,
        message: `compaction done: ${messagesBefore} → ${this.messages.length} messages · ~${tokensBefore} → ~${tokensAfter} tokens`,
      };
    } catch (err) {
      const msg = (err as Error).message.slice(0, 200);
      this.reporter.warn(`compaction failed (${msg})`);
      return { ok: false, message: `compaction failed: ${msg}` };
    }
  }

  /** Skills visible to this project (for /skill). */
  getSkills(): Skill[] {
    return this.promptContext.getSkills();
  }
  /** Skills 2.0: hot-reload skills. */
  reloadSkills(): void {
    this.promptContext.reloadSkills();
  }

  /**
   * Stage a skill's content for injection before the next run/turn (/skill).
   * Non-destructive: nothing is sent to the LLM until the user submits a task.
   */
  stageSkill(name: string): { ok: boolean; message: string } {
    return this.promptContext.stageSkill(name);
  }

  /** MCP server overview (for /mcp): config always; tools once connected. */
  async mcpStatus(): Promise<Array<{ name: string; command: string; connected: boolean; tools: Array<{ name: string; description?: string }>; serverInfo: { name?: string; version?: string }; capabilities: Record<string, unknown>; resourceCount: number; promptCount: number }>> {
    return mcpStatusBridge(this.mcpBridgeRuntime());
  }

  /** Call one MCP tool directly by its full name (mcp__server__tool) (/mcp exec). */
  async callMcpTool(fullName: string, args: Record<string, unknown>): Promise<{ ok: boolean; output: string; structured?: Record<string, unknown> }> {
    return callMcpToolBridge(this.mcpBridgeRuntime(), fullName, args);
  }

  /** Ask user to approve an MCP tool call; "always" persists a project-scoped rule. */
  async confirmMcpTool(fullName: string): Promise<boolean> {
    return confirmMcpToolBridge(this.mcpBridgeRuntime(), fullName);
  }

  /**
   * P0-4: switch permission mode at runtime (`/permission`). The checker is
   * mutated in place — rebuilding it used to drop `promptHandler` and leave
   * `ctx.permissions` on the stale instance, so shell/edit prompts fell back
   * to readline on stdin inside the TUI alt-screen (garbled output, modal
   * never answered) and the tool layer kept evaluating the OLD mode.
   */
  setPermissionMode(mode: PermissionMode): void {
    if (mode === this.config.permissionMode && this.ctx.permissions === this.permissions) return;
    this.config = { ...this.config, permissionMode: mode };
    this.permissions.setMode(mode);
    // Belt and braces: keep every view of the checker in sync, even if a
    // future rebuild path swaps the instance.
    this.ctx.permissions = this.permissions;
    this.ctx.permissionMode = mode;
    this.reporter.info(`permission mode → ${mode}`);
  }

  /**
   * T-04: runtime model hot-swap. Same provider → setModel on the live
   * client (zero rebuild, mid-session). Different provider (provider/model
   * syntax) → rebuild the runtime from the registry. Returns a notice line.
   */
  setModel(model: string): string {
    // P2.2: a live RouterRuntime OWNS the client cache + routing state —
    // rebuilding the runtime here would silently drop both. Delegate:
    // "auto" turns routing on, anything else pins (router's own warm path).
    if (this.router) return this.setRouterModel(this.router, model);
    const [prov, id] = splitProviderModel(model);
    if (!prov || prov === this.config.provider) {
      const m = id ?? model;
      if (m === this.config.model) return `model → ${m} (${this.config.provider})`;
      this.client.setModel(m);
      this.config = { ...this.config, model: m };
      this.dropProbedWindow();
      return `model → ${m} (${this.config.provider})`;
    }
    // Cross-provider: rebuild the client runtime. P2.1: the SAME merged map
    // as startup — legacy `providers.<id>` and the new `provider` block both
    // resolve here (previously this path only saw the legacy format).
    const resolved = resolveProvider(prov, loadMergedProviders(this.config.workdir));
    if ("error" in resolved) return `ERROR: ${resolved.error}`;
    // P0-5: endpoint + key are re-resolved for the TARGET provider. Passing the
    // outgoing config.baseUrl here made `anthropic/…` POST to
    // https://api.openai.com/v1/messages with the OpenAI key.
    const conn = resolveSwapConnection(this.config, resolved.def);
    this.config = {
      ...this.config,
      provider: resolved.def.kind === "anthropic" ? "anthropic" : "openai",
      providerDef: resolved.def,
      model: id,
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
    };
    this.client = createSwappedRuntime(this.config, resolved.def, conn);
    this.dropProbedWindow();
    const endpoint = conn.endpointFromDef ? `, ${conn.baseUrl}` : "";
    // P2.1 §6: escape hatch — swapping to an id the provider does not declare
    // still works, but say so (typo detection for `box-api/kimi-k4`).
    const declared = resolved.def.models;
    const undeclared = declared && Object.keys(declared).length > 0 && !declared[id] ? ` · warn: "${id}" not declared in provider "${prov}"` : "";
    return `model → ${id} (provider ${prov}${endpoint})${undeclared}`;
  }

  /**
   * P2.2 §4c: `/model` while a RouterRuntime is live. "auto" hands control to
   * the pipeline; a tier ref (or bare unique id) pins it; anything else pins
   * as an external model — all inside the runtime, no rebuild.
   */
  private setRouterModel(router: RouterRuntime, model: string): string {
    const before = router.candidates.length;
    router.setModel(model);
    this.dropProbedWindow();
    if (model === "auto") {
      const tiers = router.candidates.map((m) => `${m.tier[0]}:${m.ref}`).join(" ");
      return `routing → auto · ${tiers}`;
    }
    const external = router.candidates.length > before ? " · warn: not a tier model" : "";
    return `model → ${router.activeRef} · pinned${external} · "/model auto" resumes routing`;
  }

  /**
   * P2.2: `/router` + `/model` introspection — null when no RouterRuntime
   * exists (router off), the live snapshot (mode/active/tiers/last decision)
   * otherwise. Read-only: commands must not be able to mutate routing.
   */
  routerStatus(): {
    mode: "auto" | "pinned";
    activeRef: string;
    candidates: readonly RouterModel[];
    last: RouteDecision | null;
    judge: string | null;
  } | null {
    if (!this.router) return null;
    return {
      mode: this.router.routerMode,
      activeRef: this.router.activeRef,
      candidates: this.router.candidates,
      last: this.router.lastRouteDecision,
      judge: this.router.judgeLabel,
    };
  }

  private finish(
    success: boolean,
    steps: number,
    buildCmd: string,
    summary: string,
    chatOnly = false,
  ): AgentRunResult {
    this.events.append({ type: "finish", success, summary: summary.slice(0, 2000) });
    // P-perf item 2: the per-step snapshot write is throttled — every terminal
    // path must force the final projection (manifest ordering + resume both
    // read it, and finish() is otherwise the ONLY end for the success paths).
    this.saveSession(steps, buildCmd, this.lastBuildResult, true);
    if (success) {
      if (chatOnly) {
        this.reporter.success(`Done in ${steps} step(s).`);
      } else {
        this.reporter.success(`Task complete in ${steps} step(s). Build passed: ${buildCmd}`);
      }
    } else {
      this.reporter.error(`Task NOT complete. ${summary}`);
    }
    const lb = this.lastBuildResult;
    const verification: VerificationInfo = chatOnly
      ? { ok: null, detail: "chat-only turn — nothing to verify" }
      : lb
        ? { ok: lb.success, detail: `${lb.success ? "build passed" : "build FAILED"}: ${lb.command}` }
        : { ok: null, detail: "no verification command ran" };
    this.emit({ type: "finish", success, steps, summary: summary.slice(0, 2000), usage: this.getUsage(), verification });
    this.logger.log({ type: "finish", success, steps });
    // FILE-READ-PERF P3: run kết thúc → session quay về nhàn rỗi, arm heartbeat.
    this.scheduleWarmupRefresh();
    return { success, steps, buildCmd, summary: summary.slice(0, 2000) };
  }
}
