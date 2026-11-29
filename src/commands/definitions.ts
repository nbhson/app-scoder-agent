/**
 * Slash commands shared by the classic REPL (src/index.ts) and the Ink TUI
 * (src/tui/app.tsx). Pure parsing/formatting only — each frontend executes
 * the command against its own context, so both stay in sync on the surface.
 */

export interface SlashCommand {
  /** Canonical name including the leading slash, e.g. "/help". */
  cmd: string;
  /** Free-form argument ("" when absent). */
  arg: string;
}

// ── v2 skeleton: một nguồn duy nhất cho command metadata ─────────────────────
// Phase 6 hoàn thiện registry (handler + completion + visibility enforcement);
// Phase 0 chỉ chốt hình dạng CommandDef và để SLASH_COMMANDS suy ra từ đây —
// xoá nguy cơ 2 danh sách lệch nhau. Handler vẫn sống ở command-registry.ts /
// frontend-specific (không import agent ở module thuần này).
export type CommandVisibility = "public" | "hidden" | "tui-only";
export type CommandSource = "builtin" | "project" | "global" | "mcp";

export interface CommandDef {
  /** Canonical name including the leading slash, e.g. "/help". */
  name: string;
  aliases: string[];
  description: string;
  /** Usage line, e.g. "/model <provider/model>" (defaults to /name). */
  usage: string;
  visibility: CommandVisibility;
  source: CommandSource;
  /** Optional positional arg names (Completion v2 / help). */
  args?: string[];
  /** Optional JSON-schema-ish arg spec for validation. */
  argsSchema?: Record<string, unknown>;
  /** Optional completion provider id hint. */
  completion?: string;
  /** Handler capability hint (host method name) for unified registry. */
  handler?: string;
}

/** Built-in commands — the single catalog both help and completion read. */
export const BUILTIN_COMMANDS: CommandDef[] = [
  { name: "/help", aliases: [], description: "show this command list (builtin + custom)", usage: "/help", visibility: "public", source: "builtin" },
  { name: "/agent", aliases: [], description: "list selectable agents — /agent <name> to switch (idle only; Shift+Tab cycles build/plan/review)", usage: "/agent [name]", visibility: "public", source: "builtin" },
  { name: "/init", aliases: [], description: "create an AGENTS.md template in this project", usage: "/init", visibility: "public", source: "builtin" },
  { name: "/theme", aliases: [], description: "switch palette: /theme <name> — /theme list (mission|paper|mono|light|high-contrast|solarized)", usage: "/theme [name|list]", visibility: "tui-only", source: "builtin" },
  { name: "/bg", aliases: [], description: "paint the app background (overlay): /bg <color> — gray | blackBright | #262626 | rgb(38,38,38) | ansi256(236); /bg off; persist via .scoderrc \"background\" or SCODER_BG", usage: "/bg [color|off|list]", visibility: "tui-only", source: "builtin" },
  { name: "/clear", aliases: [], description: "clear the conversation and reset agent context", usage: "/clear", visibility: "public", source: "builtin" },
  { name: "/compact", aliases: [], description: "summarize older history now (manual compaction)", usage: "/compact", visibility: "public", source: "builtin" },
  { name: "/btw", aliases: [], description: "side question answered from session context — no tools, kept out of history: /btw <question>", usage: "/btw <question>", visibility: "public", source: "builtin" },
  { name: "/cost", aliases: [], description: "token usage of the current session", usage: "/cost", visibility: "public", source: "builtin" },
  { name: "/model", aliases: [], description: "show the active model & provider", usage: "/model [provider/model]", visibility: "public", source: "builtin" },
  { name: "/skill", aliases: [], description: "list skills, or load one into context: /skill <name>", usage: "/skill [name]", visibility: "public", source: "builtin" },
  { name: "/mcp", aliases: [], description: "MCP servers & tools: /mcp [server] [tool] [json|text]", usage: "/mcp [server [tool [json]]]", visibility: "public", source: "builtin" },
  { name: "/permission", aliases: [], description: "view or switch permission mode: /permission <auto|ask|readonly> (Shift+P cycles)", usage: "/permission [auto|ask|readonly]", visibility: "public", source: "builtin" },
  { name: "/image", aliases: ["/img", "/attach"], description: "đính kèm ảnh vào tin nhắn kế tiếp: /image <path> [path…] · /image clear (png/jpg/gif/webp ≤3.4MB, tối đa 4; dán path ảnh hoặc Ctrl+V ảnh từ clipboard cũng attach)", usage: "/image <path|clear>", visibility: "tui-only", source: "builtin" },
  { name: "/log", aliases: [], description: "harness log in the full-screen viewer: /log [cat] (all|llm|tool|mcp|sub|evt)", usage: "/log [cat]", visibility: "tui-only", source: "builtin" },
  { name: "/view", aliases: ["/viewer"], description: "newest tool output / diff in the full-screen viewer — the escape hatch for \"… truncated\" lines", usage: "/view", visibility: "tui-only", source: "builtin" },
  { name: "/shortcut", aliases: ["/shortcuts", "/keys"], description: "all keybindings in the full-screen viewer", usage: "/shortcut", visibility: "tui-only", source: "builtin" },
];

// ── TUI quick-switch — ⇧⇥ agent / ⇧P permission (use-keybinds.ts) ────────────

/** Thứ tự cycle của ⇧⇥ — chỉ 3 agent builtin; agent custom chuyển qua /agent <name>. */
export const AGENT_CYCLE = ["build", "plan", "review"] as const;
/** Thứ tự cycle của ⇧P. */
export const PERMISSION_CYCLE = ["auto", "ask", "readonly"] as const;

/** Phần tử kế tiếp trong cycle; giá trị không thuộc cycle (vd agent custom) → phần tử đầu. */
export function nextInCycle<T extends string>(cycle: readonly T[], current: string | undefined): T {
  const i = current ? cycle.indexOf(current as T) : -1;
  return cycle[(i + 1) % cycle.length];
}

/** Back-compat view used by completion + /help — derived from BUILTIN_COMMANDS. */
export const SLASH_COMMANDS: Array<{ cmd: string; desc: string }> = BUILTIN_COMMANDS
  .filter((c) => c.visibility !== "hidden")
  .map((c) => ({ cmd: c.name, desc: c.description }));

/** Resolve a command name or alias → canonical CommandDef (case-insensitive). */
export function resolveCommandDef(name: string): CommandDef | undefined {
  const n = name.toLowerCase();
  return BUILTIN_COMMANDS.find((c) => c.name === n || c.aliases.includes(n));
}

/** Parse "/cmd arg…"; returns null when the input is not a slash command. */
export function parseSlashCommand(input: string): SlashCommand | null {
  const m = /^\/([a-zA-Z][a-zA-Z0-9-]*)(?:\s+([\s\S]*\S))?\s*$/.exec(input.trim());
  if (!m) return null;
  return { cmd: resolveCommandDef("/" + m[1].toLowerCase())?.name ?? "/" + m[1].toLowerCase(), arg: m[2] ?? "" };
}

/**
 * Tab completion for a partial input starting with "/".
 * Returns the completed command (with trailing space) plus all candidates,
 * or null when the input is not completable.
 */
export function completeSlashCommand(
  input: string,
): { completed: string; candidates: Array<{ cmd: string; desc: string }> } | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return null;
  const partial = trimmed.toLowerCase();
  const matches = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(partial) && partial.length >= 1);
  if (matches.length === 0) return null;
  // Exact match — complete to it (e.g. typing "/help" + Tab still completes).
  if (matches.length === 1) return { completed: matches[0].cmd + " ", candidates: matches };
  // Common prefix of all matches (e.g. "/m" → "/m" prefix of /model+/mcp).
  let prefix = matches[0].cmd;
  for (const m of matches.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < m.cmd.length && prefix[i] === m.cmd[i]) i++;
    prefix = prefix.slice(0, i);
  }
  return { completed: prefix + (matches.length === 1 ? " " : ""), candidates: matches };
}

// ── T-02: completion-provider interface ─────────────────────────────────────
// One provider per resource kind; the Input overlay asks every provider for
// candidates and renders one ranked list. Providers are sync + cheap (≤200ms
// p95 SLO): sources are in-memory lists or the T-01 cached file index.

export interface CompletionCandidate {
  label: string;
  desc?: string;
  /** Inserted text (replaces the current token). */
  insert: string;
}

export interface CompletionProvider {
  /** Source id — also the overlay section header. */
  id: string;
  /** Does this provider own the current token? (e.g. token starts with "@") */
  match(token: string): boolean;
  candidates(token: string): CompletionCandidate[];
}

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename, extname } from "node:path";
import { suggest } from "../workspace/file-index.js";

// ── Custom commands discovery (Phase 6) ──────────────────────────────────────

export type CustomCommandExecMode = "prompt" | "agent" | "shell";

export interface CustomCommand {
  name: string;
  description: string;
  visibility: CommandVisibility;
  aliases: string[];
  /** @default "prompt" */
  exec?: CustomCommandExecMode;
  /** Agent name for exec:"agent" */
  agent?: string;
  /** Model for exec:"agent" */
  model?: string;
  /** Shell command for exec:"shell" */
  shell?: string;
  /** Argument names (positional) for $1..$n substitution. */
  args?: string[];
  /** Frontmatter body (raw) for exec:"prompt". */
  body: string;
  source: CommandSource;
  filePath: string;
}

/** Substitute $ARGUMENTS, $1..$n, @file references in the body. */
function substituteTemplate(body: string, argStr: string): string {
  const args = argStr.trim().split(/\s+/).filter(Boolean);
  let out = body;
  out = out.replace(/\$ARGUMENTS/g, argStr.trim());
  for (let i = 0; i < args.length; i++) {
    out = out.replace(new RegExp(`\\$${i + 1}`, "g"), args[i]);
  }
  out = out.replace(/\$ARGUMENTS/g, argStr.trim()); // repeat in case $ARGUMENTS contains $1
  // @file references — leave as-is (agent interprets them).
  return out;
}

/** Discover custom commands from ~/.scoder/commands/*.md + .scoder/commands/*.md.
 *
 * P-perf (item 21): memoized by a stat signature of the same file set the
 * scan reads (listing + per-file mtime+size), so every slash-command
 * dispatch and `/help` render stopped re-reading + re-parsing every command
 * .md. Rewrites/added/removed files change the signature → immediate
 * re-scan (command-registry tests create files between calls). Returns a
 * fresh array copy — callers filter/find without mutating, but keep the
 * cached list pristine regardless.
 */
const customCmdMemo = new Map<string, { sig: string; cmds: CustomCommand[] }>();

export function discoverCustomCommands(workdir: string): CustomCommand[] {
  const dirs = [resolve(workdir, ".scoder", "commands"), join(homedir(), ".scoder", "commands")];
  let sig = "";
  for (const dir of dirs) {
    sig += `${dir}\u0001`;
    let names: string[];
    try {
      names = readdirSync(dir).filter((f) => extname(f) === ".md").sort();
    } catch {
      sig += "\u0000"; // missing / not a directory — the scan skips it
      continue;
    }
    for (const f of names) {
      try {
        const st = statSync(join(dir, f));
        sig += `${f}:${st.isFile() ? 1 : 0}:${st.mtimeMs}:${st.size},`;
      } catch {
        sig += `${f}:gone,`;
      }
    }
    sig += "\u0000";
  }
  const hit = customCmdMemo.get(workdir);
  if (hit && hit.sig === sig) return [...hit.cmds];

  const results: CustomCommand[] = [];
  for (const dir of dirs) {
    let files: string[];
    try { files = readdirSync(dir); } catch { continue; }
    for (const file of files) {
      if (extname(file) !== ".md") continue;
      const filePath = join(dir, file);
      let stat;
      try { stat = statSync(filePath); } catch { continue; }
      if (!stat.isFile()) continue;
      const content = readFileSync(filePath, "utf8");
      const parsed = parseCustomCommandFile(
        basename(file, ".md"),
        filePath,
        content,
        dir === resolve(workdir, ".scoder", "commands") ? "project" : "global",
      );
      if (parsed) results.push(parsed);
    }
  }
  if (customCmdMemo.size > 64) customCmdMemo.clear();
  customCmdMemo.set(workdir, { sig, cmds: results });
  return [...results];
}

/** Parse a custom command .md file. Returns null on error. */
function parseCustomCommandFile(
  defaultName: string,
  filePath: string,
  content: string,
  source: CommandSource,
): CustomCommand | null {
  const frontMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content.trim());
  if (!frontMatch) {
    // No frontmatter: body is the entire file, name is filename.
    return {
      name: defaultName,
      description: content.trim().slice(0, 80),
      visibility: "public",
      aliases: [],
      body: content.trim(),
      source,
      filePath,
    };
  }

  const frontRaw = frontMatch[1];
  const body = frontMatch[2].trim();

  // Parse YAML frontmatter manually (no external dependency).
  const front: Record<string, unknown> = {};
  for (const line of frontRaw.split("\n")) {
    const m = /^(\w+):\s*(.*)$/.exec(line.trim());
    if (m) {
      const [, key, rawVal] = m;
      front[key] = rawVal.startsWith('"') && rawVal.endsWith('"')
        ? rawVal.slice(1, -1)
        : rawVal;
    }
  }

  return {
    name: String(front.name ?? defaultName),
    description: String(front.description ?? body.split("\n")[0].slice(0, 80)),
    visibility: (front.visibility as CommandVisibility) ?? "public",
    aliases: parseFrontList(front.aliases),
    exec: (front.exec as CustomCommandExecMode) ?? "prompt",
    agent: front.agent ? String(front.agent) : undefined,
    model: front.model ? String(front.model) : undefined,
    shell: front.shell ? String(front.shell) : undefined,
    args: front.args
      ? (Array.isArray(front.args)
          ? front.args.map(String)
          : String(front.args)
            // YAML flow array "[a, b]" → strip brackets, split on comma.
            .replace(/^\[|\]$/g, "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean))
      : undefined,
    body,
    source,
    filePath,
  };
}

/** Parse the small YAML list subset used by command aliases/args metadata. */
function parseFrontList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof value !== "string") return [];
  const raw = value.trim().replace(/^\[|\]$/g, "");
  return raw.split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
}

/** Substitute + execute a custom command; returns the prompt text to inject. */
export function runCustomCommand(cmd: CustomCommand, argStr: string): string {
  return substituteTemplate(cmd.body, argStr);
}

/** Build providers from runtime context (called once per keystroke burst). */
export function completionProviders(sources: {
  skills?: string[];
  agents?: string[];
  files?: string[];
  commands?: Array<{ cmd: string; desc: string }>;
  mcpServers?: Array<{ name: string; tools?: string[] }>;
  sessions?: string[];
  limit?: number;
}): CompletionProvider[] {
  const limit = sources.limit ?? 8;
  const skills = sources.skills ?? [];
  const agents = sources.agents ?? [];
  const files = sources.files ?? [];
  const commands = sources.commands ?? SLASH_COMMANDS;
  const out: CompletionProvider[] = [
    {
      id: "commands",
      match: (t) => t.startsWith("/") && !t.slice(1).includes(" "),
      candidates: (t) => {
        const q = t.toLowerCase();
        return commands
          .filter((c) => c.cmd.toLowerCase().startsWith(q) || c.cmd.toLowerCase().includes(q.slice(1)))
          .slice(0, limit)
          .map((c) => ({ label: c.cmd, desc: c.desc, insert: c.cmd + " " }));
      },
    },
  ];
  if (files.length > 0) {
    out.push({
      id: "files",
      match: (t) => t.startsWith("@") && t.length > 1,
      candidates: (t) => suggest(files, t.slice(1), limit).map((f) => ({ label: f, insert: "@" + f + (f.endsWith("/") ? "" : " ") })),
    });
  }
  if (skills.length > 0) {
    out.push({
      id: "skills",
      match: (t) => t.startsWith("@") && t.length > 1,
      candidates: (t) => {
        const q = t.slice(1).toLowerCase();
        return skills.filter((s) => s.toLowerCase().includes(q)).slice(0, limit).map((s) => ({ label: `@${s}`, desc: "skill", insert: `@${s} ` }));
      },
    });
  }
  if (agents.length > 0) {
    out.push({
      id: "agents",
      match: (t) => t.startsWith("@") && t.length > 1,
      candidates: (t) => {
        const q = t.slice(1).toLowerCase();
        return agents.filter((a) => a.toLowerCase().includes(q)).slice(0, limit).map((a) => ({ label: `@${a}`, desc: "agent", insert: `@${a} ` }));
      },
    });
  }
  if (sources.mcpServers && sources.mcpServers.length > 0) {
    out.push({
      id: "mcp",
      match: (t) => t.startsWith("@") && t.length > 1,
      candidates: (t) => {
        const q = t.slice(1).toLowerCase();
        const res: CompletionCandidate[] = [];
        for (const s of sources.mcpServers ?? []) {
          if (s.name.toLowerCase().includes(q)) res.push({ label: `@${s.name}`, desc: "mcp server", insert: `@${s.name} ` });
          for (const tool of s.tools ?? []) {
            if (tool.toLowerCase().includes(q)) res.push({ label: `@${tool}`, desc: `mcp:${s.name}`, insert: `@${tool} ` });
          }
        }
        return res.slice(0, limit);
      },
    });
  }
  if (sources.sessions && sources.sessions.length > 0) {
    out.push({
      id: "sessions",
      match: (t) => t.startsWith("@") && t.length > 1,
      candidates: (t) => {
        const q = t.slice(1).toLowerCase();
        return (sources.sessions ?? []).filter((s) => s.toLowerCase().includes(q)).slice(0, limit).map((s) => ({ label: `@${s}`, desc: "session", insert: `@${s} ` }));
      },
    });
  }
  return out;
}

/** Fuzzy score helper (Completion v2 ranking). Higher = better. */
export function fuzzyScore(query: string, target: string): number {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (!q) return 0;
  if (t.startsWith(q)) return 1000 - (t.length - q.length);
  const idx = t.indexOf(q);
  if (idx >= 0) return 500 - idx;
  // subsequence
  let qi = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) if (t[i] === q[qi]) qi++;
  return qi === q.length ? 100 : 0;
}

/**
 * Ghost text: when the current input has exactly ONE candidate across all
 * providers and it extends the typed token, return the remainder to render
 * dim after the cursor (Tab accepts). Returns null otherwise.
 */
export function ghostText(
  value: string,
  providers: CompletionProvider[],
): { rest: string; insert: string } | null {
  const tokens = value.split(/\s/);
  const token = tokens[tokens.length - 1] ?? "";
  if (!token || value.endsWith(" ")) return null;
  const all: CompletionCandidate[] = [];
  for (const p of providers) {
    if (!p.match(token)) continue;
    all.push(...p.candidates(token));
    if (all.length > 1) return null;
  }
  if (all.length !== 1) return null;
  const insert = all[0].insert;
  // Ghost shows only the unread part of a plain extension (no replacement).
  if (!insert.toLowerCase().startsWith(token.toLowerCase())) return null;
  const rest = insert.slice(token.length);
  if (!rest) return null;
  return { rest, insert };
}

/** Format the /help listing (shared so both frontends render identically). */
export function formatSlashHelp(commandName: string, custom: Array<{ cmd: string; desc: string }> = []): string {
  const rows = [...SLASH_COMMANDS, ...custom].map((c) => `  ${c.cmd.padEnd(12)} ${c.desc}`).join("\n");
  return `Commands (${commandName}):\n${rows}\n  Anything else is sent to the agent as a task.\n  Tab completes commands; Up/Down recalls history.\n  Keybindings: press ? in the TUI, or run /shortcut.`;
}

/**
 * Tab completion for `/mcp` arguments: server name, then tool name.
 * Input forms: "/mcp " → servers; "/mcp srv " → srv's tools; "/mcp srv par" → tools starting "par".
 * Returns the completed text or null.
 */
export function completeMcpArg(
  input: string,
  servers: Array<{ name: string; tools: Array<{ name: string }> }>,
): string | null {
  const m = /^\/mcp\s+(\S*)$/.exec(input);
  if (m) {
    // Đang gõ tên server.
    const partial = m[1].toLowerCase();
    const hits = servers.filter((s) => s.name.toLowerCase().startsWith(partial));
    if (hits.length === 1) return `/mcp ${hits[0].name} `;
    if (hits.length > 1) {
      let prefix = hits[0].name;
      for (const h of hits.slice(1)) {
        let i = 0;
        while (i < prefix.length && i < h.name.length && prefix[i] === h.name[i]) i++;
        prefix = prefix.slice(0, i);
      }
      return `/mcp ${prefix}`;
    }
    return null;
  }
  const tm = /^\/mcp\s+(\S+)\s+(\S*)$/.exec(input);
  if (tm) {
    // Đang gõ tên tool (bỏ prefix mcp__srv__ khi gõ).
    const srv = servers.find((s) => s.name.toLowerCase() === tm[1].toLowerCase());
    if (!srv) return null;
    const partial = tm[2].toLowerCase().replace(/^mcp__\S+?__/, "");
    const hits = srv.tools.filter((t) => t.name.toLowerCase().startsWith(partial));
    if (hits.length === 1) return `/mcp ${srv.name} ${hits[0].name} `;
    if (hits.length > 1) {
      let prefix = hits[0].name;
      for (const h of hits.slice(1)) {
        let i = 0;
        while (i < prefix.length && i < h.name.length && prefix[i] === h.name[i]) i++;
        prefix = prefix.slice(0, i);
      }
      return `/mcp ${srv.name} ${prefix}`;
    }
  }
  return null;
}

/**
 * Parse a `/mcp` exec invocation into (fullName, args).
 *
 * Forms:
 *   /mcp                                  → list (no exec)
 *   /mcp server tool {"k":"v"}            → mcp__server__tool
 *   /mcp mcp__server__tool {"k":"v"}      → as-is (full name)
 *   /mcp server tool free text            → args resolved from the tool's
 *                                           first string parameter (see
 *                                           Agent.callMcpTool `__text`)
 * The JSON part is optional; non-JSON text is passed as the `__text` shorthand.
 */
export function parseMcpExec(arg: string): { fullName: string; args: Record<string, unknown> } | { error: string } | null {
  const trimmed = arg.trim();
  if (!trimmed) return null; // list mode
  const tokens = trimmed.split(/\s+/);
  let fullName: string;
  let rest: string;
  if (tokens[0].startsWith("mcp__")) {
    fullName = tokens[0];
    rest = trimmed.slice(tokens[0].length).trim();
  } else {
    if (tokens.length < 2) return { error: "usage: /mcp <server> <tool> [json-args] — list servers with bare /mcp" };
    fullName = `mcp__${tokens[0]}__${tokens[1]}`;
    // Preserve the JSON part verbatim (it may contain spaces).
    const m = /^(\S+)\s+(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    rest = m?.[3] ?? "";
  }
  if (!rest) return { fullName, args: {} };
  try {
    const parsed = JSON.parse(rest) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { error: "json args must be an object, e.g. {\"prompt\": \"...\"}" };
    }
    return { fullName, args: parsed as Record<string, unknown> };
  } catch {
    // Not JSON — treat the rest as the value of the tool's first required
    // string parameter (discoverable from its inputSchema via /mcp listing),
    // e.g. `/mcp exec mcp__srv__tool phân tích project`.
    return { fullName, args: { __text: rest } };
  }
}
