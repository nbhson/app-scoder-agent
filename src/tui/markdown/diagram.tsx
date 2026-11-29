/**
 * Diagram & data previews: mermaid flowcharts drawn for real (via
 * markdown/graph.ts), mermaid summary boxes for types we cannot draw,
 * ```chart fences (bar/line/pie) and ```timeline fences. All boxes are
 * measured in display cells (text-width.ts) — borders stay aligned with
 * Unicode/emoji content.
 *
 * Mermaid strategy: DRAW what the terminal can hold. A flowchart is laid out
 * and rasterized; if it cannot fit the pane (too many nodes, labels too long),
 * we degrade to an honest structured summary (type, nodes, edges,
 * participants, messages). Other diagram types fall back to syntax-highlighted
 * source plus a friendly note. Every preview also writes its source to a real
 * file, so the export hint is a command that actually runs.
 */
import React, { createContext, useContext, useMemo } from "react";
import { Box, Text } from "ink";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { theme } from "../theme.js";
import { charset } from "../charset.js";
import { clipCells, measure, padEndCells } from "../text-width.js";
import { usePulse } from "../hooks/use-pulse.js";
import {
  cleanMermaidLabel, renderFlowchart, resolveFocus, pulseMarks, paintCells, parseFlowchart,
  MAX_GRAPH_ROWS, type CellKind, type Raster,
} from "./graph.js";

// ── Chart / timeline specs (unchanged data formats) ─────────────────────────

function scalar(value: unknown): string {
  if (value == null) return "";
  return typeof value === "string" ? value.trim() : String(value);
}

export interface ChartPoint {
  label: string;
  value: number;
}

export interface ChartSpec {
  type: "bar" | "line" | "pie";
  title?: string;
  data: ChartPoint[];
  /** Row label to mark active (P2.3): its `▌` bar marker becomes `◆`. */
  focus?: string;
}

export interface TimelineEvent {
  time: string;
  title: string;
  detail?: string;
  status?: "done" | "active" | "pending" | "error";
}

/** Parse JSON or the intentionally small line format accepted by chart fences. */
export function parseChartSpec(source: string, language = "chart"): ChartSpec | null {
  const raw = source.trim();
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }

  const object = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
  const typeRaw = scalar(object.type) || language.split(/[:\s]+/)[1] || "bar";
  const type = typeRaw.toLowerCase();
  const rows = Array.isArray(parsed)
    ? parsed
    : Array.isArray(object.data) ? object.data : [];
  const data: ChartPoint[] = rows.flatMap((row, index) => {
    if (Array.isArray(row)) {
      const value = Number(row[1]);
      return Number.isFinite(value) ? [{ label: scalar(row[0]) || String(index + 1), value }] : [];
    }
    if (row && typeof row === "object") {
      const r = row as Record<string, unknown>;
      const value = Number(r.value ?? r.y ?? r.amount);
      return Number.isFinite(value) ? [{ label: scalar(r.label ?? r.name ?? r.x) || String(index + 1), value }] : [];
    }
    return [];
  });

  // Friendly fallback: `label | value` or `label, value` per line.
  if (data.length === 0) {
    for (const [index, line] of raw.split("\n").entries()) {
      if (!line.trim() || /^(type|title|data)\s*:/i.test(line)) continue;
      const parts = line.split(/\s*[|,]\s*/);
      const value = Number(parts.at(-1));
      if (parts.length >= 2 && Number.isFinite(value)) data.push({ label: parts.slice(0, -1).join(" ").trim() || String(index + 1), value });
    }
  }
  if (data.length === 0 || !["bar", "line", "pie"].includes(type)) return null;
  const title = scalar(object.title);
  const focus = scalar(object.focus) || scalar(object.active);
  return {
    type: type as ChartSpec["type"],
    ...(title ? { title } : {}),
    ...(focus ? { focus } : {}),
    data: data.slice(0, 40),
  };
}

/** Parse JSON or `time | title | detail | status` timeline rows. */
export function parseTimelineSpec(source: string): TimelineEvent[] {
  const raw = source.trim();
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).events)
      ? (parsed as Record<string, unknown>).events as unknown[]
      : [];
  const events: TimelineEvent[] = rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const r = row as Record<string, unknown>;
    const title = scalar(r.title ?? r.name ?? r.event);
    if (!title) return [];
    const status = scalar(r.status).toLowerCase();
    return [{
      time: scalar(r.time ?? r.date ?? r.timestamp),
      title,
      detail: scalar(r.detail ?? r.description ?? r.body) || undefined,
      status: ["done", "active", "pending", "error"].includes(status) ? status as TimelineEvent["status"] : undefined,
    }];
  });
  if (events.length > 0) return events.slice(0, 40);
  return raw.split("\n").flatMap((line) => {
    const trimmed = line.replace(/^[-*]\s*/, "").trim();
    if (!trimmed) return [];
    const parts = trimmed.split(/\s*\|\s*/);
    if (parts.length < 2) return [];
    const status = parts[3]?.toLowerCase();
    return [{ time: parts[0], title: parts[1], detail: parts[2] || undefined,
      status: ["done", "active", "pending", "error"].includes(status) ? status as TimelineEvent["status"] : undefined }];
  }).slice(0, 40);
}

// ── Bordered content box (cell-measured) ────────────────────────────────────

/** Render content lines inside a properly aligned box sized to `width` cells. */
export function ContentBox({ title, lines, width, color }: {
  title: string;
  lines: string[];
  width: number;
  color?: string;
}): React.JSX.Element {
  const inner = Math.max(10, width - 2); // 2 border cells
  const titleText = ` ${title} `;
  const topFill = Math.max(0, inner - measure(titleText) - 1);
  const borderColor = color ?? theme.table;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.table} bold>{charset.tl}{charset.h}{clipCells(titleText, inner - 1)}{charset.h.repeat(topFill)}{charset.tr}</Text>
      {lines.map((line, i) => (
        <Text key={i}>
          <Text color={theme.table}>{charset.v}</Text>
          <Text color={borderColor}> {padEndCells(clipCells(line, inner - 1), inner - 1)}</Text>
          <Text color={theme.table}>{charset.v}</Text>
        </Text>
      ))}
      <Text color={theme.table} bold>{charset.bl}{charset.h.repeat(inner)}{charset.br}</Text>
    </Box>
  );
}

// ── Mermaid ─────────────────────────────────────────────────────────────────

interface MermaidSummary {
  type: string;
  supported: boolean;
  lines: string[];
}

/** Node id: any word char + unicode letters, optionally quoted label. */
const MERMAID_NODE_RX = /([\p{L}\p{N}_]+)\s*(\[\s*(?:[^\]]*)\s*\]|\(\s*(?:[^)]*)\s*\)|\{\s*(?:[^}]*)\s*\}|\(\(\s*(?:[^)]*)\s*\)\))/gu;
/** Node id with optional shape, so `A[Start] --> B{Valid?}` still parses. */
const NODE_WITH_SHAPE = String.raw`([\p{L}\p{N}_]+)(?:\(\([^)]*\)\)|\[[^\]]*\]|\([^)]*\)|\{[^}]*\})?`;
const MERMAID_EDGE_RX = new RegExp(
  NODE_WITH_SHAPE + String.raw`\s*(--?>?|-.->|==>|<--?>|x--?x|o--?o|---)\s*(?:\|([^|]*)\|)?\s*` + NODE_WITH_SHAPE,
  "gu",
);

/** Shape wrapper → display label: `"[Start<br/>2016]"` → `"Start 2016"`. */
function nodeLabel(shape: string): string {
  return cleanMermaidLabel(shape.replace(/^[[({]+|[)\]}]+$/g, "").trim());
}

export function summarizeMermaid(source: string[]): MermaidSummary {
  const text = source.join("\n");
  const typeMatch = /^\s*(\w+)/.exec(text);
  const type = typeMatch?.[1] ?? "unknown";

  if (/^(graph|flowchart)$/.test(type)) {
    const nodeMap = new Map<string, string>();
    const edges: Array<{ from: string; to: string; label?: string }> = [];
    // Prefer the real parser when it accepts the source: it flattens subgraphs
    // and reads every arrow form, so the summary can't diverge from the chart
    // the renderer would draw (regex fallback stays for oversized sources).
    const parsed = parseFlowchart(source);
    if (parsed) {
      for (const n of parsed.nodes) nodeMap.set(n.id, n.label || n.id);
      for (const e of parsed.edges) {
        edges.push({ from: e.from, to: e.to, ...(e.label ? { label: e.label } : {}) });
      }
    } else {
      for (const m of text.matchAll(MERMAID_NODE_RX)) {
        const label = nodeLabel(m[2] ?? "");
        if (label) nodeMap.set(m[1], label);
      }
      for (const m of text.matchAll(MERMAID_EDGE_RX)) {
        edges.push({ from: m[1], to: m[4], ...(m[3]?.trim() ? { label: m[3].trim() } : {}) });
      }
    }
    const lines: string[] = [`flowchart · ${nodeMap.size} nodes · ${edges.length} edges`, ""];
    for (const [id, label] of [...nodeMap.entries()].slice(0, 6)) {
      lines.push(`◦ ${label}  (${id})`);
    }
    if (nodeMap.size > 6) lines.push(`… ${nodeMap.size - 6} more nodes`);
    const nameOf = (id: string) => nodeMap.get(id) ?? id;
    for (const e of edges.slice(0, 8)) {
      lines.push(`${nameOf(e.from)} → ${nameOf(e.to)}${e.label ? `  : ${e.label}` : ""}`);
    }
    if (edges.length > 8) lines.push(`… ${edges.length - 8} more edges`);
    return { type: "flowchart", supported: true, lines };
  }

  if (type === "sequenceDiagram") {
    const aliases = new Map<string, string>();
    for (const m of text.matchAll(/(?:participant|actor)\s+([\p{L}\p{N}_]+)(?:\s+as\s+(.+))?/giu)) {
      aliases.set(m[1], m[2]?.trim() ?? m[1]);
    }
    const messages: Array<{ from: string; to: string; text: string }> = [];
    for (const m of text.matchAll(/([\p{L}\p{N}_]+)\s*(?:->>|-->>|->|-->|-\)|--\))\s*([\p{L}\p{N}_]+)\s*:\s*(.+)/gu)) {
      messages.push({ from: m[1], to: m[2], text: m[3].trim() });
    }
    const nameOf = (id: string) => aliases.get(id) ?? id;
    const lines: string[] = [
      `sequence · ${aliases.size} participants · ${messages.length} messages`,
      "",
    ];
    if (aliases.size > 0) lines.push(`participants: ${[...aliases.values()].slice(0, 6).join(", ")}`);
    for (const msg of messages.slice(0, 8)) {
      lines.push(`${nameOf(msg.from)} → ${nameOf(msg.to)}: ${msg.text}`);
    }
    if (messages.length > 8) lines.push(`… ${messages.length - 8} more messages`);
    return { type: "sequence", supported: true, lines };
  }

  const KNOWN_UNSUPPORTED = /^(stateDiagram|stateDiagram-v2|erDiagram|classDiagram|gitGraph|gantt|pie|journey|mindmap|timeline|quadrantChart|sankey|xychart-beta|block-beta|packet-beta|architecture-beta|requirementDiagram|C4Context)$/;
  if (KNOWN_UNSUPPORTED.test(type)) {
    return {
      type,
      supported: false,
      lines: [`${type} — preview not supported for this diagram type`],
    };
  }

  return {
    type,
    supported: false,
    lines: [`${type || "unknown"} — unknown diagram type`],
  };
}

const MAX_SOURCE_LINES = 12;

const exported = new Set<string>();

/** `%% focus: X` directive lines / `:::focus` classes are presentation-only:
 *  they must NOT change the export identity (P2.3), otherwise every focus
 *  re-emit would write another .mmd copy of the same diagram. */
const FOCUS_LINE_RX = /^\s*%%+\s*focus\s*:/i;

function stripFocus(source: string[]): string[] {
  let touched = false;
  const out: string[] = [];
  for (const line of source) {
    if (FOCUS_LINE_RX.test(line)) { touched = true; continue; }
    if (line.includes(":::focus")) { touched = true; out.push(line.replace(/:::focus\b/g, "")); continue; }
    out.push(line);
  }
  return touched ? out : source;
}

/** `Angular 12-14 <br/> 2021` → `angular-12-14-2021-a1b2c3`.
 *
 * P-perf (item 14): memo keyed on the source ARRAY identity — markdown AST
 * is cached (parseCached), so a finished mermaid block keeps the same array
 * across every repaint of a streaming session. The slug (two joins + regex
 * + sha1) and the writeFileSync behind it now happen ONCE per source;
 * `exported` already deduped the write, but the hash still ran per frame.
 */
const slugMemo = new WeakMap<string[], string>();

function diagramSlug(source: string[]): string {
  const hit = slugMemo.get(source);
  if (hit !== undefined) return hit;
  const content = stripFocus(source);
  const first = content.join(" ").match(/\["?([^"\]]{3,40})"\?\]/)?.[1] ?? "diagram";
  const base = first
    .toLowerCase()
    .replace(/<[^>]+>/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const hash = createHash("sha1").update(content.join("\n")).digest("hex").slice(0, 6);
  const slug = `${base || "diagram"}-${hash}`;
  try {
    slugMemo.set(source, slug);
  } catch { /* frozen array — recompute per render, as before */ }
  return slug;
}

/**
 * Save the diagram source so the export hint becomes a command that actually
 * runs. Idempotent per source and silent on failure — rendering must never
 * break because the filesystem did. `.scoder/` is gitignored.
 * The hint path is POSIX-joined on purpose: it is a DISPLAYED shell command,
 * forward slashes work in cmd/PowerShell/bash alike, and the snapshots stay
 * platform-independent.
 */
function exportDiagram(source: string[]): string | null {
  const rel = `.scoder/diagrams/${diagramSlug(source)}.mmd`;
  const path = join(".scoder", "diagrams", `${diagramSlug(source)}.mmd`);
  if (exported.has(path)) return rel;
  try {
    mkdirSync(join(".scoder", "diagrams"), { recursive: true });
    writeFileSync(path, `${source.join("\n")}\n`, "utf8");
    exported.add(path);
    return rel;
  } catch {
    return null;
  }
}

/**
 * Export hint, pre-split so the real path is never clipped by a box border:
 * break before the arguments and indent the continuation line.
 */
function exportHintLines(file: string | null, width: number): string[] {
  if (!file) {
    return [
      "export: save these lines to a .mmd file, then",
      "  npx @mermaid-js/mermaid-cli -i FILE -o diagram.svg",
    ];
  }
  const oneLine = `export: npx @mermaid-js/mermaid-cli -i ${file} -o diagram.svg`;
  if (measure(oneLine) <= width) return [oneLine];
  const args = `-i ${file} -o diagram.svg`;
  return [
    "export: npx @mermaid-js/mermaid-cli",
    `  ${measure(args) <= width - 2 ? args : clipCells(args, Math.max(4, width - 2))}`,
  ];
}

/** Cell kind → text props: boxes/edges stay quiet, labels carry the meaning.
 *  `active` marks cells belonging to the focused node (P2.3 diagram_focus).
 *  Labels paint theme.text EXPLICITLY (08cad15 rule): a bare `bold` rides the
 *  terminal default foreground, which on terminals that ignore OSC 10 reads as
 *  ghost text over the painted background — the whole chart looked broken. */
function cellStyle(kind: CellKind, active = false): { color?: string; bold?: boolean } {
  switch (kind) {
    case "box": return active ? { color: theme.accent } : { color: theme.mermaid };
    case "arrow": return { color: theme.mermaid };
    case "edge": return { color: theme.dim };
    case "label": return active ? { color: theme.accent, bold: true } : { color: theme.text, bold: true };
    case "elabel": return { color: theme.accent };
    default: return { color: theme.text };
  }
}

/** Live focus request (diagram_focus event, held in TuiState.diagramFocus).
 *  `prev` is the previously focused node of the SAME diagram — the packet
 *  rides that lane when it exists (the route the explanation just walked). */
export interface DiagramFocusEvent {
  diagram?: string;
  node: string;
  prev?: string | null;
  ts: number;
}

/** Provided once at the app root; consumed by every MermaidPreview. Context
 *  (not props) because ChatItemView is memoized — prop threading would have
 *  to break the memo, context updates reach consumers directly. */
export const DiagramFocusContext = createContext<DiagramFocusEvent | null>(null);

/** A flowchart drawn for real: box-drawing nodes, routed edges, edge labels.
 *  When a node is focused (source `:::focus`/`%% focus:` or the diagram_focus
 *  event), its box lights up accent and a `◆` packet walks the lane from the
 *  previous node over ~0.7 s, then rests — ROUTER-tab cadence, grid-stable:
 *  the overlay only recolour/replaces glyphs inside the already-measured
 *  raster, never reflows, and no timer runs at rest. */
export function FlowchartView({ raster, source, width, open, focus, focusLabel, prev, ts }: {
  raster: Raster;
  source: string[];
  width: number;
  open?: boolean;
  /** Event-resolved node id (wins over the raster's own source directive). */
  focus?: string | null;
  focusLabel?: string | null;
  prev?: string | null;
  ts?: number | null;
}): React.JSX.Element {
  const file = open ? null : exportDiagram(source);
  const node = focus ?? raster.focus ?? null;
  // A source-declared focus bursts once when the block first paints; an
  // event-driven one bursts whenever `ts` changes. No node → no timer.
  const frame = usePulse(node == null ? null : ts ?? 0);
  const marks = frame >= 0 && node != null ? pulseMarks(raster, node, prev ?? null, frame) : [];
  const rows = marks.length > 0 ? paintCells(raster.rows, marks) : raster.rows;
  return (
    <Box flexDirection="column">
      <Text color={theme.dim}>
        <Text color={theme.mermaid} bold>◉ </Text>
        flowchart {raster.direction} · {raster.nodes} nodes · {raster.edges} edges
        {raster.mode === "strip" ? " · chain layout" : ""}
        {node != null && <Text color={theme.accent}> · focus: {clipCells(focusLabel ?? node, Math.max(8, width - 34))}</Text>}
      </Text>
      {rows.map((segs, y) => (
        <Text key={y}>
          {segs.map((seg, i) => (
            <Text key={i} {...cellStyle(seg.kind, node != null && seg.owner === node)}>{seg.text}</Text>
          ))}
        </Text>
      ))}
      {raster.notes.map((note, i) => (
        <Text key={`note-${i}`} color={theme.dim}>{`${charset.bullet} ${clipCells(note, Math.max(8, width - 2))}`}</Text>
      ))}
      {exportHintLines(file, Math.max(24, width)).map((line, i) => (
        <Text key={`hint-${i}`} color={theme.dim}>{line}</Text>
      ))}
    </Box>
  );
}

/**
 * Mermaid block: draw the graph when it fits the pane; otherwise an honest
 * structured summary (supported types) or source + note (unsupported).
 * `open` marks a still-streaming (unclosed) fence: its partial source must
 * not be exported — every repaint would write a new truncated file.
 * Live focus (P2.3): the diagram_focus event targets whichever finalized
 * block actually contains the node + diagram hint (resolveFocus); blocks that
 * do not match stay completely untouched.
 */
export function MermaidPreview({ source, width, open }: {
  source: string[]; width: number; open?: boolean;
}): React.JSX.Element {
  const event = useContext(DiagramFocusContext);
  const hit = useMemo(() => {
    if (!event || open) return null;
    return resolveFocus(source, event.diagram, event.node);
  }, [event, source, open]);
  const prevHit = useMemo(() => {
    if (!event?.prev || !hit) return null;
    return resolveFocus(source, event.diagram, event.prev);
  }, [event, source, hit]);

  const graph = renderFlowchart(source, Math.max(24, width), MAX_GRAPH_ROWS);
  if (graph) {
    return (
      <FlowchartView
        raster={graph}
        source={source}
        width={width}
        open={open}
        {...(hit ? { focus: hit.id, focusLabel: hit.label, prev: prevHit?.id ?? null, ts: event!.ts } : {})}
      />
    );
  }

  const summary = summarizeMermaid(source);
  if (summary.supported) {
    const boxWidth = Math.min(width, 72);
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={theme.dim}>  ◉ mermaid diagram</Text>
        <ContentBox
          title="◈ diagram preview"
          lines={[...summary.lines, "", ...exportHintLines(open ? null : exportDiagram(source), boxWidth - 4)]}
          width={boxWidth}
          color={theme.mermaid}
        />
      </Box>
    );
  }
  const file = open ? null : exportDiagram(source);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.dim}>  ◉ mermaid diagram — {summary.lines[0]}</Text>
      {source.slice(0, MAX_SOURCE_LINES).map((l, i) => (
        <Text key={i} color={theme.mermaid}>  {clipCells(l, Math.max(8, width - 2))}</Text>
      ))}
      {source.length > MAX_SOURCE_LINES && (
        <Text color={theme.dim}>  … +{source.length - MAX_SOURCE_LINES} more lines</Text>
      )}
      {exportHintLines(file, Math.max(24, width - 2)).map((line, i) => (
        <Text key={`hint-${i}`} color={theme.dim}>  {line}</Text>
      ))}
    </Box>
  );
}

// ── Chart fence ─────────────────────────────────────────────────────────────

export function ChartPreview({ spec, width }: { spec: ChartSpec; width: number }): React.JSX.Element {
  const chartWidth = Math.max(24, Math.min(72, width - 8));
  const max = Math.max(...spec.data.map((p) => Math.abs(p.value)), 1);
  const min = Math.min(...spec.data.map((p) => p.value), 0);
  const range = Math.max(1, max - min);
  const labelWidth = Math.min(14, Math.max(4, ...spec.data.map((p) => measure(p.label))));
  const valueWidth = Math.max(1, ...spec.data.map((p) => String(p.value).length));
  // Row = label + " " + marker + bar + " " + value ≤ chartWidth-3 (ContentBox
  // padding) → plot budget = chartWidth - labelWidth - valueWidth - 6.
  const plotWidth = Math.max(12, chartWidth - labelWidth - valueWidth - 6);

  const isFocus = (label: string): boolean =>
    spec.focus != null && label.trim().toLowerCase() === spec.focus.trim().toLowerCase();

  if (spec.type === "pie") {
    const total = spec.data.reduce((sum, p) => sum + Math.max(0, p.value), 0) || 1;
    const lines = spec.data.map((p) => {
      const pct = Math.round((Math.max(0, p.value) / total) * 100);
      // Row = label + " " + "NN%" + " " + bar ≤ chartWidth-3 → -9.
      const barWidth = Math.max(1, chartWidth - labelWidth - 9);
      const bar = charset.blockFull.repeat(Math.min(barWidth, Math.max(1, Math.round((pct / 100) * barWidth))));
      return `${padEndCells(clipCells(p.label, labelWidth), labelWidth)} ${String(pct).padStart(3)}% ${isFocus(p.label) ? charset.active : charset.blockFull}${bar.slice(1)}`;
    });
    return <ContentBox title={spec.title ?? "pie chart"} lines={lines} width={chartWidth} color={theme.code} />;
  }

  const rows = spec.data.map((point) => {
    const ratio = (point.value - min) / range;
    const filled = Math.max(0, Math.min(plotWidth, Math.round(ratio * plotWidth)));
    const bar = charset.blockFull.repeat(filled) + charset.blockEmpty.repeat(plotWidth - filled);
    return `${padEndCells(clipCells(point.label, labelWidth), labelWidth)} ${isFocus(point.label) ? charset.active : "▌"}${bar} ${String(point.value).padStart(valueWidth)}`;
  });
  return <ContentBox title={spec.title ?? `${spec.type} chart`} lines={rows} width={chartWidth} color={theme.code} />;
}

// ── Timeline fence ──────────────────────────────────────────────────────────

export function TimelinePreview({ events, width }: { events: TimelineEvent[]; width: number }): React.JSX.Element {
  const detailWidth = Math.max(16, width - 18);
  const icon = (status?: TimelineEvent["status"]) => status === "done" ? charset.ok : status === "error" ? charset.fail : status === "active" ? charset.active : charset.pending;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.table} bold> timeline · {events.length} event{events.length === 1 ? "" : "s"}</Text>
      {events.map((event, i) => (
        <Box key={i} flexDirection="column">
          <Text>
            <Text color={event.status === "error" ? theme.error : event.status === "done" ? theme.success : theme.accent} bold>
              {icon(event.status)}
            </Text>
            <Text color={theme.dim}> {padEndCells(clipCells(event.time || "—", 16), 16)} </Text>
            <Text bold color={theme.text}>{clipCells(event.title, detailWidth)}</Text>
          </Text>
          {event.detail && <Text color={theme.dim}>  {i === events.length - 1 ? " " : charset.v} {clipCells(event.detail, detailWidth)}</Text>}
          {i < events.length - 1 && <Text color={theme.dim}>  {charset.v}</Text>}
        </Box>
      ))}
    </Box>
  );
}
