# scoder — Autonomous Coding Agent CLI

**Current version: 1.10.2**

[![CI](https://github.com/nbhson/app-scoder-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/nbhson/app-scoder-agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org/)
[![npm](https://img.shields.io/badge/npm-s--app--scoder--agent-orange)](https://www.npmjs.com/package/s-app-scoder-agent)

**scoder** is a command-line coding agent that autonomously writes, edits, and builds code until your project compiles without errors. Inspired by *Cline*, *Claude Code*, and *OpenCode*, but runs as a single standalone CLI tool.

## Installation

**Requirements:** Node.js ≥ 20

### Install from npm (Recommended)

```bash
npm install -g s-app-scoder-agent
```

### Install from GitHub

```bash
npm install -g github:nbhson/app-scoder-agent
```

### From local clone

```bash
git clone https://github.com/nbhson/app-scoder-agent.git
cd app-scoder-agent
npm install && npm run build && npm install -g .
```

### Try without installing

```bash
npx s-app-scoder-agent "your task here"
```

## Quick Start

```bash
# One-time setup wizard — writes .scoderrc.json (base URL, key, model, build cmd)
scoder init

# …or set your API key manually
export SCODER_API_KEY=sk-...          # any OpenAI-compatible key (OpenAI, Groq, OpenRouter, Ollama, …)
export OPENAI_BASE_URL=https://api.openai.com/v1  # optional, for custom endpoints

# Run a task
scoder "add a ping function to src/network.ts"

# Interactive REPL (supports /help, /clear, /compact, /btw, /cost, /model, /router, /skill, /mcp, /permission)
scoder

# Full-screen TUI with rich agent display
scoder tui
```

## How It Works

```
You (task) → LLM plans → Tools execute code → Build runs → Success? → Done
                              ↑                  |
                              └── Build failed? ─┘ (auto-loop)
```

**Key constraint:** scoder runs autonomously without stopping for confirmation prompts. If the build fails, it reads the error, patches the code, and retries automatically — until the build passes or the max-step limit is reached.

## Tool Set

| Tool | Description |
|------|-------------|
| `read_file` | Read a file with line numbers |
| `write_file` | Overwrite/create a file |
| `edit_file` | Find-and-replace (unique match required) |
| `list_files` | Recursive directory listing |
| `run_command` | Execute any shell command (subject to permission policy) |
| `web_fetch` | Fetch a public HTTP(S) URL → readable text (HTML→text, JSON pretty-printed) |
| `web_search` | Search the public web (DuckDuckGo, no API key) → titles + URLs + snippets; feed the best hit into `web_fetch` |
| `write_todos` | Live plan for multi-step tasks (checkbox list, kept current) |
| `load_skill` | Load a SKILL.md into context when the task matches its description |
| `mcp__<server>__<tool>` | Tools from configured MCP servers (routed transparently) |

File writes (`write_file` / `edit_file`) are symlink-safe: paths are resolved via `realpath` and cannot escape the working directory, even through a malicious symlink. `read_file` refuses files larger than 2MB with guidance to use `grep`/`head`/`tail`.

### Web access (`web_search` + `web_fetch`)

`web_search` finds pages (DuckDuckGo HTML endpoint, no API key): it returns ranked titles, URLs and snippets, marked as untrusted third-party text. The system prompt routes any question about **current external facts** — latest versions, releases, news, docs whose URL is unknown — through search first, so the agent stops answering "what's new in Angular?" from stale local READMEs. `web_fetch` then reads an exact URL and returns readable plain text: HTML is converted to text (scripts/styles stripped, entities decoded, title extracted), JSON is pretty-printed, binary content is refused. SSRF is closed at the socket level for **both** tools: DNS is resolved once, every returned address is validated, and the connection is then **pinned to that audited IP** — a hostile nameserver rotating records after the check (DNS rebinding) can no longer redirect the request to `127.0.0.1` or cloud metadata (`169.254.169.254`). Set `SCODER_SEARCH_URL` to point search at a mirror/self-hosted engine.

Safety defaults:

- **SSRF protection** — `localhost`, private and link-local addresses (10.x, 172.16/12, 192.168.x, 127.x, 169.254.x, IPv6 ULA/link-local) are blocked. Set `SCODER_WEB_ALLOW_PRIVATE=1` to allow local dev servers.
- Only `http`/`https`; up to 5 redirects — every hop is re-validated against the private-address block list.
- 30 s timeout, SIGINT-abortable; body capped at 512 KB; extracted text capped at 20k chars (configurable via `max_chars`).
- HTML is converted to plain text (no JS execution); images/archives/PDFs are refused.
- Read-only — the tool never writes locally, so it is allowed even in `readonly` permission mode.

## Configuration

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `SCODER_API_KEY` | — | API key (required) |
| `SCODER_MODEL` | `gpt-4o-mini` | Model name |
| `SCODER_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible endpoint |
| `SCODER_BUILD_CMD` | auto-detected | Build/compile command |
| `SCODER_MAX_STEPS` | `40` | Max loop iterations before giving up |
| `SCODER_PERMISSION` | `auto` | Permission mode: `auto` \| `ask` \| `readonly` |
| `SCODER_THEME` | auto-detected | TUI palette: `mission` \| `paper` \| `mono` \| `light` \| `high-contrast` \| `solarized` |
| `SCODER_BG` | unset | TUI background overlay (ink color name / `#hex` / `rgb()` / `ansi256()`); unset = palette default; `off` = transparent |
| `SCODER_STREAM` | `1` | `0` to disable streaming LLM output |
| `SCODER_RETRY_LADDER_MS` | `10000,30000,60000,180000,300000,600000` | Comma-separated escalating retry waits for transient LLM failures |
| `SCODER_SERVER_TOKEN` | auto-generated | `scoder serve` only: bearer token every request must send (auth is never optional) |
| `SCODER_WEB_ALLOW_PRIVATE` | — | Set to `1` to let `web_fetch`/`web_search` reach localhost/private addresses (local dev) |
| `SCODER_SEARCH_URL` | DuckDuckGo HTML | `web_search` endpoint override (mirror/self-host); http(s) only |
| `SCODER_TRUST_PROJECT` | — | Set to `1` to accept the current directory's project config for this run (CI/scripts) |
| `SCODER_NO_APIKEY_WARNING` | — | Set to `1` to suppress the apiKey-in-rc warning |

### Per-project config file (.scoderrc.json)

For any OpenAI-compatible endpoint, just point `baseUrl`, `apiKey`, and `model` at it — no code changes needed. Create `.scoderrc.json` in your project root (see `.scoderrc.example.json`):

```json
{
  "baseUrl": "https://api.groq.com/openai/v1",
  "apiKey": "gsk_...",
  "model": "llama-3.3-70b-versatile"
}
```

Then simply run `scoder "your task"` — values are picked up automatically.

### Global config (~/.scoder/config.json)

Machine-wide defaults shared by **all** projects: `mcpServers`, `model`, `baseUrl`, `permission`, `permissions` lists, `modelPricing`… The project `.scoderrc.json` wins field-by-field; `mcpServers` and lists merge per-key (project entries override same-named global ones). API keys are safe here — the file lives in your home dir, outside any repo.

#### All fields

| Field | Default | Description |
|---|---|---|
| `baseUrl` | `https://api.openai.com/v1` | OpenAI-compatible endpoint (must support `/chat/completions` with tool calling) |
| `apiKey` | — | API key (⚠️ prefer `SCODER_API_KEY` env var, see warning below) |
| `model` | `gpt-4o-mini` | Model name served by the endpoint |
| `buildCmd` | auto-detected | Build/compile command (stop condition) |
| `maxSteps` | `40` | Max autonomous loop iterations |
| `stream` | `true` | Stream LLM output token-by-token |
| `provider` | auto-detected | `"openai"` \| `"anthropic"` selector **or** an opencode-style provider block `{ "box-api": { npm, name, options:{baseURL, apiKey}, models:{…} } }` — see [docs/configuration.md](docs/configuration.md#custom-providers--models-opencode-style-provider-block) |
| `permission` | `auto` | `auto` \| `ask` \| `readonly` |
| `theme` | auto-detected | TUI palette: `mission` \| `paper` \| `mono` \| `light` \| `high-contrast` \| `solarized` (project `.scoder/theme.json` still wins — it also allows inline color overrides). All palettes except `mono` are **self-contained truecolor** (WCAG-AA verified against their own surfaces) so the app looks identical on any terminal |
| `background` | unset | TUI background overlay painted on the root box — ink color name / `#hex` / `rgb()` / `ansi256()` (normalized to `#rrggbb`); unset = palette default (each theme ships its own background + auto-toned sidebar panel), `off` = mirror the terminal window color. Ignored when `NO_COLOR`/`SCODER_PLAIN`/`TERM=dumb` |
| `mcpServers` | — | MCP servers — stdio (`command`) hoặc HTTP (`url`) (see below) |
| `permissions` | — | `{ mode, allowCommands, denyCommands }` |

#### Precedence

Values are merged from highest to lowest priority — your `.scoderrc.json` value only applies when no flag/env is set:

1. **CLI flags** — `-m`, `--base-url`, `-k`, `--provider`, `-B`
2. **Environment variables** — `SCODER_API_KEY` / `OPENAI_API_KEY`, `SCODER_BASE_URL`, `SCODER_MODEL`, …
3. **`.scoderrc.json`** (or `.scoderrc`) in the project root, merged over the global `~/.scoder/config.json` — project values win field-by-field; `mcpServers`/lists/pricing merge per-key
4. Built-in defaults

> 💡 If your config in `.scoderrc.json` seems ignored, check `echo $SCODER_API_KEY` — env vars override the file.

#### Examples for common providers

```jsonc
// Local Ollama
{
  "baseUrl": "http://localhost:11434/v1",
  "apiKey": "ollama",
  "model": "qwen2.5-scoder:32b"
}
```

```jsonc
// DeepSeek
{
  "baseUrl": "https://api.deepseek.com/v1",
  "apiKey": "sk-...",
  "model": "deepseek-chat"
}
```

#### Notes

- Models starting with `claude-`, or a `baseUrl` containing `api.anthropic.com`, automatically switch to the native Anthropic provider — no `provider` field needed.
- If an `apiKey` is present in the rc file, scoder prints a warning on every run. Silence it with `SCODER_NO_APIKEY_WARNING=1`.

> ⚠️ **Security:** never commit `apiKey` in `.scoderrc.json` — add the file to `.gitignore` and prefer `SCODER_API_KEY` env var or the `-k` flag. A pre-commit check is available at `scripts/check-secrets.mjs`.

## Permissions & Safety

scoder ships with a layered permission system for `run_command`:

| Mode | Behavior |
|------|----------|
| `auto` (default) | Autonomous — runs shell commands without confirmation (original behavior) |
| `ask` | Prompts before each shell command not covered by `allowCommands` |
| `readonly` | Shell commands are disabled entirely; the agent can only read/list files. Every `mcp__` call is denied outright |

Layered checks, in order:

1. **Catastrophic-command analysis** — structural argv inspection (quoting/obfuscation-proof, not a regex list): `rm -rf /`, `dd of=/dev/...`, fork bombs, `curl | sh` are **always denied**, in every mode.
2. **`denyCommands`** (config) — always denied.
3. **Session allowlist** — commands you approved with `[a] always allow` in this session.
4. **`allowCommands`** (config) — auto-approved.
5. **Mode** — `auto` runs everything else; `ask` prompts; `readonly` denies.

In `ask` mode the prompt offers `[y] yes / [a] always allow "<prefix>" / [n] no / [q] quit`. With `-y` (non-interactive), commands needing confirmation are denied instead of hanging CI.

### Project-config trust

A `.scoderrc.json` inside a cloned repo is just another file from that repo —
so sensitive fields (`baseUrl`, `apiKey`, `providers`, `provider`,
`mcpServers`,
`buildCmd`, `verifyCmds`, `formatter`, `permission(s)`, `sandbox`,
`shellEnvAllow`) are **dropped on first sight** of an unknown directory, with
one warning explaining how to accept them. Global/user config is never
filtered. Accepting is one-time and out-of-band:

```bash
scoder trust                 # trust this directory (~/.scoder/trust.json)
scoder trust --list          # show accepted directories
scoder trust --revoke <path> # withdraw
SCODER_TRUST_PROJECT=1 …     # one-shot escape hatch (CI)
```

Committed `.scoder/permissions.local.json` ("commands the user already
approved") is gated by the same trust.

## Skills (SKILL.md)

scoder can load reusable instruction packs ("skills") into the conversation. A skill is a directory with a `SKILL.md` (YAML-lite frontmatter + markdown body):

```
.scoder/skills/code-review/SKILL.md     # project-level
~/.scoder/skills/code-review/SKILL.md   # global (project overrides on name clash)
```

```markdown
---
name: code-review
description: Review code for bugs, security issues, and style
allowed-tools: read_file, grep
license: MIT
when-to-use: Run after any multi-file change before committing
---
Read the current diff. Check for: null derefs, injection risks, ...
```

- **Advertised to the model** — every run's system prompt lists skill names + descriptions; the agent reads a matching `SKILL.md` itself via `read_file` when a task fits
- **Explicit load** — `/skill <name>` stages the skill's content; it is injected as context before your next task
- **Bare `/skill`** lists everything discovered (both scopes)
- **Metadata (Anthropic convention)** — `description` is required (a skill without one is skipped with a warning); optional `allowed-tools` (comma-separated tool list, informational — enforcement goes through permission rules), `license`, `when-to-use`
- **Validation warnings** — duplicate names across scopes warn (project wins); missing `description` skips the skill; warnings surface in the log/notice stream
- **Hot-reload** — `.scoderrc` and `.scoder/skills/` are watched (debounced); a skill added mid-session is advertised on the next turn, no restart needed

## Slash commands (REPL + TUI)

| Command | Description |
|---|---|
| `/help` | command list (builtin + custom) |
| `/agent` | list/select primary agents (build/plan/review/custom) — **Shift+Tab** cycles the 3 built-ins in the TUI |
| `/init` | create an AGENTS.md template in this project |
| `/theme` | switch palette (TUI) — persisted via `theme` in the config file |
| `/bg` | paint the app background overlay (TUI) — `/bg <color\|off\|list>`; empty = palette default, every theme ships one and the sidebar re-derives its tone from it; persisted via `background` in the config file / `SCODER_BG` |
| `/clear` | reset conversation + agent context |
| `/compact` | summarize older history now (manual compaction) |
| `/btw <question>` | side question answered from session context — no tools, never added to history; works while a task runs (bare `/btw` replays the last answer) |
| `/cost` | session token usage |
| `/model` | active model/provider/build; `/model auto` turns on routing, `/model <provider/model>` pins |
| `/router` | model router status — mode, tiers, last decision, judge layer (needs `router.enabled`) |
| `/skill [name]` | list discovered skills; with a name, stage it for the next task |
| `/mcp` | MCP servers + tools; exec one directly: `/mcp <server> <tool> [json\|text]` or `/mcp mcp__server__tool [json\|text]` — non-JSON text binds to the tool's first string parameter |
| `/permission <auto\|ask\|readonly>` | switch permission mode at runtime — **Shift+P** cycles the 3 modes in the TUI (input empty) |
| `/image <path…>` | (TUI) attach image(s) to the next message — png/jpg/gif/webp ≤3.4MB, max 4; `/image` lists pending, `/image clear` removes; pasting a file path auto-attaches; **Ctrl+V** captures a copied image straight from the macOS clipboard (raw bitmaps never reach a terminal through paste, so ask the app for it directly); CLI equivalent: `scoder --image <path> "<task>"` |

Sessions are managed with `scoder list` / `scoder resume` (CLI) or the **Ctrl+S** session picker (TUI). Quit with `exit`, `quit`, or **Ctrl+C**.

In the TUI, **Tab** completes commands (and `/skill` names, `/mcp <server> <tool>` arguments), **↑/↓** recall sent-message history, **Shift+Enter** inserts a newline for multi-line messages.

### Side questions (`/btw`)

`/btw <question>` asks something **without touching the main conversation** (pattern from Claude Code):

- One tool-less LLM call over a read-only snapshot of the current history — no file reads, no commands, and neither the question nor the answer is appended to the conversation. The prefix stays byte-identical, so the provider-side prompt cache keeps working and the aside costs barely more than the answer itself
- Works while a task is running in the TUI — the run loop never sees the exchange and the task is not interrupted
- Token usage still counts toward `/cost`; bare `/btw` re-shows the last answer (session-only)
- Good for quick factual questions and forgotten constraints you do not want padded into the thread; if the answer should steer the task, send a normal message (which steers at the next step boundary) instead

### Context compaction

Long runs are summarized automatically when history reaches `contextWindow × trigger` (default **80%**). Mechanical trimming only starts later, at **95%** of the window, so compaction gets the first chance to preserve task state. `/compact` runs the same summarization immediately (useful mid-session or when auto-compaction is disabled).

```jsonc
// .scoderrc.json — all fields optional
"compaction": {
  "trigger": 0.8,      // fraction of the model window that triggers compaction
  "keep": 0.15,        // recent-history fraction kept verbatim
  "buffer": 0.15,      // extra recent-history fraction never summarized
  "contextWindow": 128000 // override the model-catalog window
}
// "compaction": false disables automatic compaction (mechanical trim only)
```

`/compact` remains available even when automatic compaction is disabled.

### @file mentions

Prefix any path with `@` in your task to inline its content into the agent's context:

```bash
scoder "fix the bug in @src/agent.ts"
scoder "refactor the handlers in @src/handlers/ and update @README.md"
```

- `@src/file.ts` — file content is injected into the task; `@"path with spaces.ts"` for paths containing spaces
- `@src/dir/` — directory listing injected instead
- Emails (`bob@example.com`) are never treated as mentions; missing paths produce a visible note the LLM can react to; paths are contained to the working directory

## Planning tool

For multi-step tasks the agent writes a live plan with `write_todos` (`[x]` completed · `[~]` in progress · `[ ]` pending) — rendered inline in the TUI and included in session state.

## Guardrails (Guardrail Engine)

The autonomous loop is wrapped by a configurable rule engine (`src/agent/guardrails.ts`) — every rule is a pure function over the step context that returns a decision (`inject` a reminder / `finish` / `verify-build` / `trim`), and every triggered decision is logged to the JSONL log (`type: "guardrail"`) and surfaced as an `AgentEvent` for frontends:

| Rule | What it does |
|---|---|
| `wrap-up` | Injects a converge-now reminder 2 steps before the budget ends |
| `chat-done` | Ends conversational turns (marker-based) without a build |
| `completion-claim` | Never trusts "the task is complete" — forces an independent build verification |
| `text-only-streak` | Ends the run after 2 consecutive tool-less steps with no file changes (the "chào" failure mode) |
| `continue-nudge` | Nudges plain-text answers back to work (no build demand when no files changed — suggests the `<<CHAT_DONE>>` exit instead); an announced intention without a tool call ("I'll look that up…") is nudged to act, never accepted as an answer |
| `doom-loop` | Intervenes on repeated tool calls — identical consecutive batches, a cyclic pattern (period 2–4), or the same read-only call scattered through the run; ends the run with the last answer if it continues |
| `no-new-information` | Ends runs that keep gathering the **same content** through different calls (URL counting `/page-2`, `/page-3`…): under 15% unseen output lines for N consecutive steps |
| `explore-stall` | After N (default 12) consecutive read-only steps with nothing modified, injects once: answer now / web_search once / state what's missing |
| `build-stop` | Ends the run when the exact build command succeeds; re-verifies on failure |
| `history-trim` | Char-budget history trimming with whole-turn drops + old-tool-result pruning |

Thresholds are configurable via `GuardrailOptions` (`textOnlyStreakLimit`, `doomLoopRepeats`, `wrapUpStepsBeforeEnd`, `exploreNudgeStep`) without touching the loop, and custom rules can be added via `GuardrailEngine.register()`.

Alongside the rules, read-only tool calls are deduplicated per run (`src/agent/loop-cache.ts`): repeating `read_file`/`grep`/`web_fetch` with the same normalized arguments replays the cached result instead of executing again; `read_file` additionally tracks **line ranges per file** — a slice already contained in an earlier read is served from cache (`[OVERLAPPING READ…]`), a partially overlapping one comes back with an `[OVERLAP…]` note — and the cache is dropped by any mutating tool. See `docs/guardrails.md`.

## Usage & cost metrics

`scoder cost` reads the JSONL logs and reports per session and total: LLM calls, tokens (in/out/cached), estimated cost, **steps, average LLM latency, tool calls, guardrail interventions, and the session success rate**:

```
  20261031-110353-d034  calls=1  in=4,042  out=88  cost≈$0.0022  |  steps=1 llm-avg=7.5s tools=1 guardrails=1 ✓success
TOTAL (1 session(s))  ...  |  success-rate=1/1
```

With the model router (see `docs/configuration.md`), every routed turn also logs a
`route_decision` event; `scoder cost --router` adds a per-model cost breakdown and an
estimated saving vs. running everything on the large tier. In the TUI, `Ctrl+B` cycles
OVERVIEW → ROUTER → HARNESS LOG — the ROUTER tab draws the live `user → router → models`
graph with the packet animation, folded decision audit and per-model stats.

The system prompt is versioned (`PROMPT_VERSION` in `src/prompt.ts`) and stamped into every session log (`type: "prompt_version"`) so prompt quality can be compared across versions.

## MCP Servers (stdio / HTTP)

scoder can use tools from [MCP](https://modelcontextprotocol.io) servers configured in `.scoderrc.json`:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "{env:GITHUB_TOKEN}" }
    },
    "remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "authorization": "Bearer {env:MCP_TOKEN}" }
    }
  }
}
```

- Tools are exposed to the LLM as `mcp__<server>__<tool>` (no name collisions with built-ins)
- Servers connect at agent start; a failing server only logs a warning — the agent keeps running with its built-in tools
- `{env:VAR}` substitution keeps secrets out of config files (both `env` and `headers`)
- **Transports**: `command` → stdio (line-delimited JSON-RPC); `url` → Streamable HTTP (POST JSON-RPC, JSON or SSE responses, `Mcp-Session-Id` echo). Force with `"type": "stdio" | "http"`
- **Resilience**: a dead stdio server reconnects with exponential backoff (max 5 attempts) and refreshes its tool list; HTTP calls are stateless and retry on the next call
- Built-in tools always take priority over MCP tools with colliding names
- ⚠️ **MCP tools are permission-checked by NAME, not content**: permission rules can match `mcp__<server>__<tool>`, `readonly` mode denies every MCP call, and `ask` mode prompts per call — but there is no command classification or diff preview of what a server does internally, and server processes run outside the OS sandbox. Only add MCP servers you trust.

### MCP governance

Each server supports `enabled`, `trust` (`auto`/`ask`/`readonly`/`deny`), `tools.include`/`exclude`
(globs), and `timeoutMs`. `readonly` servers are never spawned. Import existing configs with
`scoder mcp import`. MCP tool output is flagged `untrusted` and wrapped with an `[UNTRUSTED]`
marker; audit entries are written to the JSONL log.

## Sessions

Every run auto-saves its state (messages, steps, build result) to `.scoder/sessions/<id>.json` after each step. If the run is interrupted (Ctrl+C, crash, max steps), you can continue where it left off:

```bash
scoder list                      # list saved sessions
scoder resume last               # continue the most recent session
scoder resume <id> "follow-up"   # resume + add a new instruction
```

Sessions older than 7 days are pruned automatically on the next run. Use `--no-save` to disable (e.g. in CI).

## Streaming

scoder streams everything it can, live, as it happens:

- **LLM tokens** — assistant text renders character-by-character (OpenAI-compatible SSE and native Anthropic streaming). If a provider doesn't support streaming, scoder automatically falls back to non-streaming requests. Disable with `SCODER_STREAM=0`.
- **Tool output** — `run_command` and build output print live (dimmed block) while the command runs, instead of appearing only after it finishes. Live output is capped at 20k chars; the full output still goes to the LLM.
- **SIGINT-safe** — Ctrl+C kills the running command immediately; streamed rendering never blocks the event loop.
- Output honors `NO_COLOR` and degrades to plain text when piped (CI-friendly).

## Full-Screen TUI (`scoder tui`)

**Mission Control for the build loop** — a terminal UI built with [Ink](https://github.com/vadimdemedes/ink) (React for terminals), driven by the same `AgentEvent` stream the HTTP API exposes:

```bash
scoder tui                     # start an interactive full-screen session
scoder tui "fix the bug"       # auto-submit an initial task
```

Features:

- **Alternate screen buffer** (vim/htop style) — the app owns the full screen: the header stays pinned at the top, input + status bar at the bottom, the chat pane scrolls internally, and your terminal content is restored on exit. Terminals without alt-screen support (`TERM=dumb`, non-TTY) automatically render inline instead.
- **Build Rail** (pinned top app bar — brand row over a thin hairline divider) — brand, build lamp (`✓ ok` / `✗ fail` / `no build yet`), permission mode, and a center region that shows either the phase breadcrumb (`plan › explore › edit › build › verify`) or the latest guardrail notice spanning the full available width (e.g. `⚠ trả lời text chưa dùng tool — nhắc tiếp tục`)
- **Sidebar (≥100 cols, 48 wide)** — SESSION (model + workdir, no permission line), METRICS (step fuel gauge, tokens, tok/s, ctx input/limit, cost, elapsed, guardrail count), PHASES, BUILD, MCP, PLAN (live checklist at the bottom; resets on each new user message)
- **Chat pane** — your messages with a left accent border + `you ▸` label (no heavy background block), streaming assistant text with a live block cursor (`▋`), and every tool call with live stdout/stderr preview (`✔/✘` status, spinner while running, wall-clock duration per tool), prefixed with a flight-recorder step number (`03 ▸`)
- **Header row 2** — (no longer present; phase breadcrumb + metrics moved into the sidebar / status bar to avoid duplication)
- **Diff cards** (`✎`) — every file write/edit renders as a unified diff (`+` green / `-` red / `@@` cyan hunk headers); the same diff also flows out of the HTTP SSE stream
- **Status bar** — model, token usage (input/output/cached), scroll position, keybind hints
- **Slash commands** — `/help`, `/clear`, `/compact`, `/btw`, `/cost`, `/model`, `/router`, `/skill`, `/mcp`, `/permission` (identical to the REPL; `/theme`, `/bg`, `/log` and `/shortcut` are TUI-only). `/theme` switches for the current session only — to persist a palette, set `theme` in `.scoderrc.json` / `~/.scoder/config.json`, `SCODER_THEME`, or `.scoder/theme.json`. Each palette ships its own background (with the sidebar auto-toned from it) and all palettes except `mono` are self-contained truecolor (identical rendering on any terminal); `/bg <color>` overrides that for the session (any ink color name, `#hex`, `rgb()` or `ansi256()` — normalized to hex) — persist via `background` / `SCODER_BG`; `/bg off` returns to the transparent terminal mirror
- **Multi-turn** — keep typing follow-ups after a task finishes; the conversation context carries over (same as the REPL)
- **Scrollback** — `PageUp`/`PageDown` page in 0.8-viewport steps, `Home`/`End` jump to top/bottom, `Esc` returns to the live tail (press again to abort); rendering is capped at the last 200 items for smooth scrolling on long runs
- **Keybinds** — `Enter` send · `Shift+Enter` newline (multi-line input) · `Shift+Tab` cycle agent build→plan→review · `Shift+P` cycle permission auto→ask→readonly (input empty) · `PageUp`/`PageDown` scroll · `Esc` reset scroll / abort · `Ctrl+O` toggle select mode (releases mouse tracking so you can drag-highlight chat text and copy it with `Cmd+C`/`Ctrl+C`) · `Ctrl+C` quit. `Shift+Enter` needs a terminal that reports modified Enter (kitty keyboard protocol — auto-detected at startup; iTerm2-style `\n`, `Alt+Enter` and `Ctrl+J` work everywhere)
- Non-TTY environments (CI, pipes) automatically fall back to the classic REPL
- `permission: "ask"` works in the TUI — prompts render as an in-pane modal (`y`/`a`/`n`/`q`)

## HTTP Server Mode (`scoder serve`)

Run scoder as a local HTTP service — submit tasks programmatically and consume progress as Server-Sent Events:

```bash
scoder serve                    # http://127.0.0.1:0 (random port, printed at startup)
scoder serve --port 4114        # fixed port
SCODER_SERVER_TOKEN=secret scoder serve --host 127.0.0.1
```

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/health` | GET | Liveness: `{ ok, running, runs }` |
| `/api/runs` | POST | Start a run: `{ "task": "...", "workdir?", "buildCmd?", "model?", "provider?", "maxSteps?", "permission?" }` → `202 { id, eventsUrl }` |
| `/api/runs` | GET | List runs with status/timing |
| `/api/runs/<id>` | GET | Run status + final result |
| `/api/runs/<id>/events` | GET | **SSE stream** — full event replay, then live, closes on finish |
| `/api/runs/<id>/abort` | POST | Abort a running run (equivalent to SIGINT) |

SSE event types: `run_start`, `step`, `llm_delta` (assistant text), `tool_call`, `tool_output` (live stdout/stderr chunks), `tool_result`, `llm_usage`, `build`, `finish`. The stream replays every event from the beginning, then stays live, and closes after `finish` — safe to (re)connect at any time.

Notes:

- Runs are always non-interactive; `permission: "ask"` is rejected — use `auto` or `readonly`.
- Binds `127.0.0.1` by default. Every request must send `Authorization: Bearer <token>` — `SCODER_SERVER_TOKEN` sets it, otherwise a random one is generated and printed. Requests with a foreign `Host` (DNS rebinding) or non-loopback `Origin` (browser CSRF) are rejected, and JSON endpoints require `Content-Type: application/json`.
- Max 4 concurrent runs (extra requests get `429`); per-run overrides: `workdir`, `buildCmd`, `model`, `provider`, `maxSteps`, `permission`.

## Logging

Enable a structured JSONL event log with `--log-file` (or `SCODER_LOG_FILE=1`, or `SCODER_LOG_FILE=/path/to/log.jsonl`):

```bash
scoder --log-file "fix the failing test"
cat .scoder/logs/<session-id>.jsonl | jq 'select(.type == "error")'
```

Events: `step` (with `durationMs` LLM latency + tool-call count), `tool` (args, ok, elapsedMs, denied reason), `build`, `guardrail` (rule/action/reason for every Guardrail Engine decision), `prompt_version`, `finish`. One JSON object per line — pipe to `jq` or any log consumer.

## Reliability

scoder is designed for unattended use. Key guarantees:

- **Request timeouts** — LLM calls have a 120s timeout; on timeout, the agent retries or fails gracefully (never hangs indefinitely).
- **SIGINT handling** — pressing Ctrl+C cancels the in-flight LLM request immediately, kills the running shell command (SIGTERM → SIGKILL), saves the session, and exits with status 130. You can resume with `scoder resume last`.
- **Graceful retries** — transient LLM API failures (HTTP 429/5xx, network errors) are retried on an escalating ladder of waits — 10s, 30s, 1m, 3m, 5m, 10m (+jitter) — so a rate-limit quota window is ridden out instead of failing the run. A server-supplied `Retry-After` wins (capped at 15m), aborts/Ctrl-C cut a pending wait immediately, and client errors (401/403/404) fail fast. Tune via `SCODER_RETRY_LADDER_MS`.
- **Double-build prevention** — when the agent itself runs the build command, scoder reuses that result instead of running the build twice.
- **Build diff preview** — run `scoder --permission ask` to see a unified diff before every file write/edit.

> **Design note:** the build command (stop condition) always runs without a permission prompt, even in `readonly` mode — the agent must be able to verify its stop condition. Builds are invoked as-is from your config (`buildCmd`) or auto-detection, never invented by the LLM. Shell commands *chosen by the LLM* (`run_command` tool) go through the full permission policy above.

### Auto-detected build commands

scoder detects the build command automatically:

| Project type | Detected command |
|---|---|
| `package.json` with `scripts.build` | `npm run build` |
| `Makefile` | `make` |
| `go.mod` | `go build ./...` |
| `Cargo.toml` | `cargo build` |
| `tsconfig.json` | `npx tsc --noEmit` |
| `pyproject.toml` | `python -m compileall .` |

## CLI Options

```
scoder [options] "<task>"     Run a task autonomously until the build passes
scoder                       Start interactive session
scoder init                  Setup wizard — writes .scoderrc.json (+ connection test)
scoder tui [task]            Full-screen terminal UI (Mission Control)
scoder serve [--port] [--host]   HTTP server mode (see above)
scoder trust [path|--list|--revoke <path>]   Manage project-config trust (~/.scoder/trust.json)
scoder mcp <list|add|remove|test|import>   MCP server management
scoder --help | --version     Help and version
```

| Flag | Description |
|------|-------------|
| `-m <model>` | Model to use |
| `--base-url <url>` | OpenAI-compatible API base URL |
| `-k <key>` | API key |
| `-B, --build <cmd>` | Build command (stop condition) |
| `-d, --dir <path>` | Working directory |
| `-s, --max-steps <n>` | Max iterations (default 40) |
| `--permission <mode>` | `auto` \| `ask` \| `readonly` shell-command policy (default `auto`) |
| `-y` | Non-interactive mode (denies commands needing confirmation) |
| `--provider <name>` | `openai` \| `anthropic` (env SCODER_PROVIDER; auto-detected) |
| `--agent <name>` | Primary agent to run (build/plan/review/custom) |
| `--no-save` | Disable session auto-save to `.scoder/sessions/` |
| `--no-color` | Disable colored output |
| `--no-motion` | Disable animations |
| `--plain` | Plain (monochrome) output |
| `--high-contrast` | High-contrast theme |
| `--theme <name>` | TUI palette: mission \| paper \| mono \| light \| high-contrast \| solarized (env `SCODER_THEME`, config `theme`) |
| `--bg <color>` | TUI background overlay: ink color name \| `#hex` \| `rgb(r,g,b)` \| `ansi256(n)` \| `off`; unset = palette default (env `SCODER_BG`, config `background`) |
| `--log-file` | Write a structured JSONL event log to `.scoder/logs/` |
| `--port <n>` | (`serve`) TCP port, `0` = random free port |
| `--host <addr>` | (`serve`) Bind address (default `127.0.0.1`) |

## Examples

```bash
# Run a task (auto-saves session to .scoder/sessions/)
scoder -B "npm test" "fix the null pointer in UserService"

# Resume after a crash or interrupt
scoder resume last "now add unit tests for the fix"

# Interactive mode with permission guard
scoder --permission ask "npm install express and wire up a route"

# Custom LLM (Groq, Ollama, vLLM, OpenRouter…)
scoder --base-url https://api.groq.com/openai/v1 -k $GROQ_KEY \
  "add input validation to the CLI"

# Anthropic (auto-detected when model starts with 'claude-')
scoder -m claude-sonnet-4-5 "refactor the parser module"

# CI: non-interactive, no session saving
scoder --no-save -y "run the full migration"

# Run as an HTTP service and consume progress via SSE
scoder serve --port 4114 &
curl -s -X POST localhost:4114/api/runs -H 'Content-Type: application/json' \
  -d '{"task": "add input validation to the CLI"}'
curl -N http://127.0.0.1:4114/api/runs/<id>/events     # live progress

# Fetch external docs during a task (agent decides when, via web_fetch)
scoder "upgrade express to v5 — check the official migration guide first"
```

## Architecture

Domain-oriented source layout — see [src/README.md](src/README.md), [docs/architecture.md](docs/architecture.md) and the [refactor plan](plan/REFACTOR-PLAN.md).

```
┌─────────────────────────────────────────────┐
│  CLI (src/index.ts → src/cli/)              │
│   arg parsing, REPL, serve, tui, SIGINT     │
└───────┬─────────────────────┬───────────────┘
        │                     │
┌───────▼───────────┐  ┌──────▼─────────────────────┐
│  TUI (src/tui/)   │  │  Agent (src/agent.ts + src/agent/) │
│  Ink/React alt-   │  │  Closed-loop orchestrator  │
│  screen UI,       │─▶│  + Guardrail Engine        │
│  renders the same │  │  (src/agent/guardrails.ts) │
│  AgentEvent stream│  │  emits AgentEvent          │
└───────────────────┘  └──┬──────────┬──────────────┘
                          │          │
                          │          └────────────────────┐
                          ▼                               ▼
┌───────────────────────────────┐   ┌──────────────────────────┐
│  LLM (src/llm/)               │   │  Server (src/server/)    │
│  OpenAI-compatible + native   │   │  HTTP API + SSE          │
│  Anthropic provider           │   │  runs in background      │
└──────────────┬────────────────┘   └──────────────────────────┘
               ▼
┌────────────────────────────────────────┐
│  Tool Registry (src/tools/)            │
│  + web_fetch (src/tools/webfetch.ts)   │
└──────────────┬─────────────────────────┘
               ▼
┌───────────────────────────────┐
│  Build Checker (src/workspace/build.ts) │
│  run build → exit 0 = stop    │
└───────────────────────────────┘
```

## Integration Testing

```bash
npm test          # runs: build → unit tests (node --test) → e2e closed-loop → MCP smoke
npm run lint      # eslint flat config — warning-budget ratcheted (--max-warnings pinned in package.json)
npm run typecheck # tsc --noEmit
```

Test suites (run with `npm test` — auto-discovers `test/*.test.mjs`):
- `test/permissions.test.mjs` — catastrophic patterns, mode classification, allowlist word-boundary, timeout-denies
- `test/permission-prompt.test.mjs` — interactive prompt timeout behavior
- `test/tools.test.mjs` — safePath traversal, symlink escape, file-size cap, write/edit/list, live `run_command` output streaming
- `test/webfetch.test.mjs` — HTML→text, JSON, redirects, SSRF guard, DNS-rebinding IP pinning, binary refusal, truncation
- `test/server.test.mjs` — HTTP API: run lifecycle via SSE, abort, auth, request-boundary validation
- `test/project-trust.test.mjs` — project-config trust gate: gated fields, `scoder trust` round-trip, CI escape hatch
- `test/sandbox.test.mjs` — sandbox argv plans, fail-closed wrapper resolution, real macOS Seatbelt enforcement
- `test/tui.test.mjs` — full-screen TUI in a real PTY (via `test/pty-run.py`): closed loop render + slash commands (`/help`, `/cost`) + clean exit
- `test/tui-state.test.mjs` — event reducer unit tests: diff items, build lamp, abort marking, slash-command parsing & help formatting
- `test/core.test.mjs` — unified diff, retry backoff, context trimming, @file mention expansion
- `test/config.test.mjs` — env/rc/cli precedence, logFile mapping, permission lists
- `test/session.test.mjs` — session store, smart prune, resolve
- `test/cost.test.mjs` — token usage & cost aggregation, session metrics (latency/success/guardrails)
- `test/btw.test.mjs` — `/btw` side questions: tool-less snapshot call, main history untouched, dangling tool-call round trimmed, last-answer replay
- `test/guardrails.test.mjs` — Guardrail Engine: rule registry, default rules, configurable thresholds, decision logging, priority order
- `test/prompt.test.mjs` — system prompt versioning (`PROMPT_VERSION`) + dynamic assembly
- `test/anthropic.test.mjs` — message translation + native SSE streaming
- `test/llm.test.mjs` — OpenAI-compatible chat + SSE streaming + redaction + wire-format normalization
- `test/run-e2e.mjs` — closed-loop integration (mock LLM server)
- `test/run-mcp-test.mjs` — MCP smoke (mock stdio server)

## Exit Codes

| Code | Meaning |
|------|---------|
| `0` | Task completed — build passed |
| `1` | Build failed after max steps |
| `2` | Fatal error (no API key, network error, etc.) |

## Documentation

See [docs/](docs/) for detailed guides:

| Doc | Description |
|-----|-------------|
| [Installation](docs/installation.md) | Install from npm, GitHub, or local clone |
| [Configuration](docs/configuration.md) | Environment variables, config file, permissions |
| [Commands](docs/commands.md) | CLI commands & flags reference |
| [Architecture](docs/architecture.md) | System design & module overview |
| [TUI Guide](docs/tui.md) | Full-screen terminal UI |
| [Guardrails](docs/guardrails.md) | Safety & progress engine |
| [MCP Integration](docs/mcp.md) | Model Context Protocol servers |
| [HTTP API](docs/api.md) | Server mode & SSE API |
| [Sessions](docs/sessions.md) | Session persistence & resume |
| [Skills](docs/skills.md) | SKILL.md instruction packs |
| [Testing](docs/testing.md) | Test suites & coverage |

## License

MIT
