/**
 * Flowchart layout engine tests (markdown/graph.ts).
 *
 * The engine is pure (no Ink, no I/O) so most cases run in-process against
 * dist/. The ASCII-charset case needs a child process because charset
 * resolves at module load (SCODER_ASCII), same pattern as
 * markdown-ascii-nocolor.test.mjs.
 *
 * Run: node --test test/graph-layout.test.mjs  (after npm run build)
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const GRAPH = join(here, "..", "dist", "tui", "markdown", "graph.js").replace(/\\/g, "/");
const TW = join(here, "..", "dist", "tui", "text-width.js").replace(/\\/g, "/");

let parseFlowchart, renderFlowchart, cleanMermaidLabel, measure, parseMarkdown;
let resolveFocus, pulseMarks, paintCells, PULSE_FRAMES;

before(async () => {
  const g = await import(`file://${GRAPH}`);
  ({ parseFlowchart, renderFlowchart, cleanMermaidLabel, resolveFocus, pulseMarks, paintCells, PULSE_FRAMES } = g);
  ({ measure } = await import(`file://${TW}`));
  ({ parseMarkdown } = await import(`file://${join(here, "..", "dist", "tui", "markdown", "parse.js")}`));
});

const flow = (body) => body.split("\n").map((l) => l.trim()).filter((l) => l !== "");

// ── Label cleanup (bug: <br/> shown literally) ──────────────────────────────

describe("cleanMermaidLabel", () => {
  it("turns <br/> into a space instead of showing it", () => {
    assert.equal(cleanMermaidLabel("AngularJS 1.x<br/>2016"), "AngularJS 1.x 2016");
    assert.equal(cleanMermaidLabel("a <br> b <BR/> c"), "a b c");
  });
  it("drops other html tags and decodes entities", () => {
    assert.equal(cleanMermaidLabel("Deploy <b>now</b> &amp; verify"), "Deploy now & verify");
    assert.equal(cleanMermaidLabel("A &gt; B &#65;"), "A > B A");
    assert.equal(cleanMermaidLabel("x&#0;"), "x&#0;"); // control codes stay escaped
  });
  it("strips quotes and collapses whitespace", () => {
    assert.equal(cleanMermaidLabel('"  spaced   out "'), "spaced out");
    assert.equal(cleanMermaidLabel("'single'"), "single");
  });
});

// ── Parsing ──────────────────────────────────────────────────────────────────

describe("parseFlowchart", () => {
  it("returns null for non-flowchart sources", () => {
    assert.equal(parseFlowchart(flow("sequenceDiagram\n  A->>B: hi")), null);
    assert.equal(parseFlowchart(flow("gantt\n  title x")), null);
    assert.equal(parseFlowchart(flow("")), null);
  });
  it("reads direction, shapes and chain statements", () => {
    const g = parseFlowchart(flow(`flowchart LR
      A[Start] --> B{Valid?} --> C((Done))`));
    assert.equal(g?.direction, "LR");
    assert.deepEqual(g.nodes.map((n) => n.shape), ["rect", "diamond", "circle"]);
    assert.deepEqual(g.edges.map((e) => `${e.from}>${e.to}`), ["A>B", "B>C"]);
  });
  it("parses edge labels in both syntaxes and styles", () => {
    const g = parseFlowchart(flow(`graph TD
      A -- yes --> B
      C -.->|dotted| D
      E ==> F`));
    const [e1, e2, e3] = g.edges;
    assert.deepEqual([e1.label, e1.style], ["yes", "solid"]);
    assert.deepEqual([e2.label, e2.style], ["dotted", "dotted"]);
    assert.deepEqual([e3.label, e3.style], ["", "thick"]);
  });
  it("flattens subgraphs, ignores styling lines and comments", () => {
    const g = parseFlowchart(flow(`flowchart TD
      %% a comment
      subgraph Core
        A --> B
      end
      style A fill:#f9f9
      classDef x color:red
      B --> C`));
    assert.deepEqual(g.nodes.map((n) => n.id), ["A", "B", "C"]);
    assert.equal(g.edges.length, 2);
    assert.ok(g.notes.some((n) => n.includes("subgraph")));
  });
  it("notes self-loops and dedupes repeated edges", () => {
    const g = parseFlowchart(flow(`flowchart TD
      A --> A
      A --> B
      A --> B`));
    assert.equal(g.edges.length, 1);
    assert.ok(g.notes.some((n) => n.includes("self-loop")));
  });
  it("registers standalone node-def lines so subgraph members keep their shapes", () => {
    const g = parseFlowchart(flow(`flowchart TD
      subgraph S["title"]
        A[First]
        B[Second]
      end
      A --> B`));
    assert.deepEqual(g.nodes.map((n) => [n.id, n.label, n.shape]), [
      ["A", "First", "rect"],
      ["B", "Second", "rect"],
    ]);
    assert.deepEqual(g.edges.map((e) => `${e.from}>${e.to}`), ["A>B"]);
  });
  it("parses the inline dotted-text arrow `A -. text .-> B`", () => {
    const g = parseFlowchart(flow(`flowchart LR
      A -. strong ref .-> B`));
    assert.equal(g.edges.length, 1);
    assert.deepEqual([g.edges[0].from, g.edges[0].to, g.edges[0].style], ["A", "B", "dotted"]);
    assert.equal(g.edges[0].label, "strong ref");
  });
  it("is lenient with the common typo `-.>`", () => {
    const g = parseFlowchart(flow(`flowchart LR
      A -.> B`));
    assert.deepEqual(g.edges.map((e) => `${e.from}>${e.to}(${e.style})`), ["A>B(dotted)"]);
  });
  it("subgraph title does not leak into the node summary (regression: 4 nodes · 0 edges)", () => {
    // The diagram-668512 shape: nodes declared alone inside a subgraph + one
    // inline-text dotted arrow. Must render, not degrade to the summary.
    const src = flow(`flowchart LR
      subgraph Map["Map"]
        M1["map"]
        K1["key"]
        V1["value"]
      end
      M1 -. ref .-> K1`);
    assert.ok(parseFlowchart(src), "must parse");
    const r = renderFlowchart(src, 76);
    assert.ok(r, "must draw (not fall back to summary)");
    assert.equal(r.nodes, 3, "subgraph title must not count as a node");
    assert.equal(r.edges, 1);
  });
});

// ── Rasterization invariants ─────────────────────────────────────────────────

const SIMPLE = `flowchart TD
  A[Start] -->|user input| B{Valid?}
  B -->|yes| C[Process data]
  B -->|no| D[Show error]
  C --> E((Done))
  D --> A`;

const CHAIN = `flowchart LR
  A[Plan] --> B[Design] --> C[Implement] --> D[Unit test] --> E[Review]
  E --> F[Staging] --> G[Perf test] --> H[Docs] --> I[Release] --> J[Monitor]`;

// 16 nodes / 18 edges with heavy fan-out (A has six children) and one cycle —
// the real shape that regressed: too tall for `layered` at BAND 3, it fell
// through to chain layout, which draws only chain-consecutive edges and left
// an unreadable grid of 16 boxes with 4 of 18 connectors.
const BRANCHING_TALL = `flowchart TD
  A[JavaScript Runtime] --> B[Call Stack]
  A --> C[Heap / Memory]
  A --> D[Web APIs<br/>(Browser)]
  A --> E[Task Queue<br/>(Macrotask)]
  A --> F[Microtask Queue]
  A --> G[Console / DOM]
  B --> H{Stack empty?}
  H -->|Yes| I[Drain Microtask Queue]
  H -->|No| J[Execute Function]
  I --> K{Microtasks done?}
  K -->|Yes| L[Render / Paint]
  K -->|No| I
  L --> M[Request Animation Frame]
  M --> N[Next Event Loop Cycle]
  D --> E
  D --> F
  E --> O[setTimeout, setInterval, I/O, UI events]
  F --> P[Promise.then, queueMicrotask, MutationObserver]`;

// 1 hub / 8 leaves, `LR` — the exact shape from a production session
// (ClientApp page-map). 8 boxes × 3 rows + 7 × GAP 2 + gutters = 42 > 40:
// layered gave up, strip REFUSES a star (it would drop 7 of 8 edges), and the
// user saw the summary box instead of the chart. The compact cross-gap
// (siblings 1 row apart) must bring it inside the budget.
const STAR_LR = `flowchart LR
  A["Horizon<br/>(HOME_PAGE)"] --> B[Admin]
  A --> C[Studies Tracker]
  A --> D[Sites Tracker]
  A --> E[FSA QC Tracker]
  A --> F[Contracts Tracker]
  A --> G[IPG Budget]
  A --> H[Consent]
  A --> I[IOD]`;

// Two real diagrams from the user session 20261129-170829 (v1.11.4 bug
// report "mermaid không vẽ / vẽ ngang"). Verbatim except trailing whitespace.
const TIMELINE_TD = `flowchart TD
    A["🅰️ Angular Timeline"] --> B["v15–v16"]
    A --> C["v17"]
    A --> D["v19"]
    A --> E["v21 — Latest"]
    A --> F["v22 — Preview"]

    B --> B1["Standalone Components<br/>Không cần NgModule"]
    B --> B2["Non-destructive<br/>Full Hydration (Preview)"]

    C --> C1["Control Flow Syntax<br/>@if, @for, @switch"]
    C --> C2["Deferred Views<br/>@defer block"]
    C --> C3["Hydration GA<br/>LCP cải thiện 45%"]

    D --> D1["Signal Inputs<br/>Reactive component props"]
    D --> D2["New Router<br/>(Experimental)"]
    D --> D3["Zoneless Ready<br/>Không bắt buộc Zone.js"]

    E --> E1["Zoneless mặc định"]
    E --> E2["Signal Forms<br/>(Experimental)"]
    E --> E3["Vitest thay Karma"]
    E --> E4["Xóa API deprecated v19"]

    F --> F1["Hydration nâng cao"]
    F --> F2["AI-assisted Dev<br/>MCP Server"]
    F --> F3["Performance tối ưu"]

    style A fill:#e3342f,color:#fff
    style B fill:#f0f0f0
    style C fill:#f0f0f0
    style D fill:#f0f0f0
    style E fill:#ff6b6b,color:#fff
    style F fill:#dfe6e9`;

const TIMELINE_LR = `flowchart LR
    subgraph FOUNDATION["🏗️ Foundation (v15–v16)"]
        F1["Standalone Components<br/>No NgModule needed"]
        F2["Full Hydration<br/>(Dev Preview)"]
    end

    subgraph EXPRESSION["✨ Developer Experience (v17)"]
        E1["@if / @for / @switch<br/>Native control flow"]
        E2["@defer block<br/>Lazy load content"]
        E3["Hydration GA<br/>45% better LCP"]
    end

    subgraph REACTIVE["⚡ Reactive Era (v19)"]
        R1["Signal Inputs<br/>Reactive props"]
        R2["New Router<br/>(Experimental)"]
        R3["Zoneless Ready<br/>Zone.js optional"]
    end

    subgraph CURRENT["🔥 Current — v21"]
        C1["Zoneless DEFAULT"]
        C2["Signal Forms<br/>(Experimental)"]
        C3["Vitest replaces Karma"]
        C4["Removed deprecated APIs"]
    end

    subgraph FUTURE["🔮 Future — v22"]
        U1["Advanced Hydration"]
        U2["AI-assisted Dev<br/>MCP Server"]
        U3["Build Performance"]
    end

    FOUNDATION --> EXPRESSION --> REACTIVE --> CURRENT --> FUTURE

    style FOUNDATION fill:#dfe6e9
    style EXPRESSION fill:#74b9ff,color:#fff
    style REACTIVE fill:#a29bfe,color:#fff
    style CURRENT fill:#e3342f,color:#fff
    style FUTURE fill:#fdcb6e`;

// Code-ish labels (21-char single words) exceeded the widest layered cap (22 →
// inner 18), so layered rejected the WHOLE graph on wordsFit and the strip
// fallback silently dropped every side edge of the branch/merge.
const LONG_WORDS = `flowchart TD
  A[NavigationEnd event] --> B[getPageRoutedDetail()]
  B --> C[RumApmTrackingService]
  C --> D[addLabels page_name]
  C --> E[transaction.name]
  D --> F[Send data Elastic]
  E --> F`;

function assertFits(raster, width, maxRows) {
  for (const segs of raster.rows) {
    const line = segs.map((s) => s.text).join("");
    assert.ok(measure(line) <= width, `row overflows ${width}c: ${JSON.stringify(line)}`);
  }
  assert.ok(raster.height <= maxRows, `height ${raster.height} > ${maxRows}`);
  assert.ok(raster.width <= width);
}

const rowText = (r) => r.rows.map((segs) => segs.map((s) => s.text).join("")).join("\n");

describe("renderFlowchart", () => {
  it("draws the branching flowchart with every node label visible", () => {
    const r = renderFlowchart(flow(SIMPLE), 80, 40);
    assert.ok(r, "expected a graph, got fallback");
    assert.equal(r.mode, "layered");
    assert.equal(r.nodes, 5);
    for (const label of ["Start", "Valid?", "Process data", "Show error", "Done"]) {
      assert.ok(rowText(r).includes(label), `label missing: ${label}`);
    }
    assert.ok(rowText(r).includes("user input")); // edge label kept
    assert.ok(r.notes.some((n) => n.includes("cycle")), "D → A must be reported, not drawn");
    assertFits(r, 80, 40);
  });
  it("redraws a long LR chain top-down in narrow panes (strip last resort)", () => {
    // Regression (user report, v1.11.4): every diagram the model emitted as
    // `flowchart LR` drew sideways — either an LR raster too wide for the
    // pane or a chain strip that drops side edges. An LR graph that cannot
    // fit horizontally is now TRANSPOSED (same topology, TD) before strip;
    // the note says so. Strip remains the fallback for what TD cannot fit.
    const r = renderFlowchart(flow(CHAIN), 40, 40);
    assert.ok(r);
    assert.equal(r.mode, "layered");
    assert.equal(r.nodes, 10);
    assert.ok(r.edges >= 9, `transposed chain lost edges (${r.edges}/9)`);
    assert.ok(r.notes.some((n) => n.includes("redrawn top-down")), "transpose must be announced");
    assertFits(r, 40, 40);
  });
  it("prefers strip over transposing when the TD redraw would not fit", () => {
    // 16-node LR chain: TD needs ~16 ranks × (3 rows + band) > MAX_GRAPH_ROWS
    // at width 40; the wrapped strip is the only honest drawing left.
    const long = flow("flowchart LR\n  " +
      Array.from({ length: 16 }, (_, i) => `N${i}[step ${i}]`).join(" --> "));
    const r = renderFlowchart(long, 40, 40);
    assert.ok(r, "expected a drawing, got fallback");
    assert.equal(r.mode, "strip");
    assertFits(r, 40, 40);
  });
  it("draws the real 21-node Angular-timeline fan-out (user session 20261129)", () => {
    // Session complaint "vẽ không ra chart": one root, five version branches,
    // ~15 siblings in the widest layer — wider than any chat column. layered
    // refused every cap/band, strip refused the fan-out, the user got summary
    // boxes for BOTH redraws of the same map.
    const g = parseFlowchart(flow(TIMELINE_TD));
    for (const w of [50, 60, 80, 100, 120]) {
      const r = renderFlowchart(flow(TIMELINE_TD), w, 40);
      assert.ok(r, `width ${w}: expected a drawn chart, got the summary box`);
      assert.equal(r.mode, "layered");
      assert.equal(r.nodes, g.nodes.length, `width ${w}: dropped nodes`);
      assert.equal(r.edges, g.edges.length, `width ${w}: dropped edges`);
      assertFits(r, w, 40);
    }
  });
  it("transposes the real `flowchart LR` subgraph map to a vertical chart", () => {
    // Same session, second redraw ("vẽ lại"): flowchart LR + subgraphs drew a
    // sideways chain strip that lost its side edges. LR now re-lays out TD.
    const g = parseFlowchart(flow(TIMELINE_LR));
    for (const w of [50, 60, 100]) {
      const r = renderFlowchart(flow(TIMELINE_LR), w, 40);
      assert.ok(r, `width ${w}: expected a drawn chart, got the summary box`);
      assert.equal(r.mode, "layered");
      assert.equal(r.direction, "TD", "LR must be redrawn top-down");
      assert.ok(r.notes.some((n) => n.includes("redrawn top-down")));
      assert.ok(r.nodes >= g.nodes.length - 1, `only ${r.nodes}/${g.nodes.length} nodes placed`);
      assert.ok(r.edges >= g.edges.length - 1, `only ${r.edges}/${g.edges.length} edges drawn`);
      assertFits(r, w, 40);
    }
  });
  it("tightens the routing band instead of losing a tall branching graph's shape", () => {
    // Regression: the finished event-loop diagram (49 rows at BAND 3) fell
    // through to chain layout and drew 4 of 18 edges — while the partial
    // source during streaming still rendered as a real graph.
    const r = renderFlowchart(flow(BRANCHING_TALL), 140, 40);
    assert.ok(r, "expected a graph, got fallback");
    assert.equal(r.mode, "layered");
    assert.equal(r.nodes, 16);
    assert.ok(r.edges >= 14, `only ${r.edges}/17 non-cycle edges drawn`);
    assertFits(r, 140, 40);
  });
  it("keeps a 1-to-8 star inside the row budget with a compact sibling gap", () => {
    // Regression (production session, ClientApp page map): 8 leaves × 3 rows +
    // 7 × GAP 2 + gutters = 42 > MAX_GRAPH_ROWS, layered gave up, strip refuses
    // stars (would drop 7 of 8 edges) — the user saw the summary box instead.
    const r = renderFlowchart(flow(STAR_LR), 72, 40);
    assert.ok(r, "expected a graph, got fallback");
    assert.equal(r.mode, "layered");
    assert.equal(r.nodes, 9);
    assert.equal(r.edges, 8, "every spoke of the star must be drawn");
    assertFits(r, 72, 40);
  });
  it("keeps code-ish labels whole in layered instead of losing side edges", () => {
    // Regression: `getPageRoutedDetail()` (21 chars) exceeded the old widest
    // cap's inner width (22 → 18), layered rejected the whole graph on
    // wordsFit, and the strip fallback silently dropped both side edges.
    const r = renderFlowchart(flow(LONG_WORDS), 72, 40);
    assert.ok(r, "expected a graph, got fallback");
    assert.equal(r.mode, "layered");
    assert.equal(r.edges, 6, "branch and merge edges must all be drawn");
    assert.ok(!r.notes.some((n) => n.includes("not drawn")), "no silently dropped edges");
    for (const label of ["getPageRoutedDetail()", "RumApmTrackingService"]) {
      assert.ok(rowText(r).includes(label), `label missing: ${label}`);
    }
    assertFits(r, 72, 40);
  });
  it("never chain-lays-out a branching graph — it degrades to the summary", () => {
    for (const width of [40, 60, 80]) {
      const r = renderFlowchart(flow(BRANCHING_TALL), width, 40);
      assert.ok(!r || r.mode === "layered", `width ${width}: got ${r?.mode}`);
      if (r) assertFits(r, width, 40);
    }
  });
  it("shrinks label caps until the graph fits instead of clipping", () => {
    for (const width of [24, 28, 34, 40, 60, 80, 120]) {
      const r = renderFlowchart(flow(SIMPLE), width, 40);
      if (r) assertFits(r, width, 40); // null = degrade to summary, also valid
    }
  });
  it("never throws and always fits (deterministic garbage + stress)", () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const ids = ["A", "B", "C", "D", "E", "sub graph", "x--y", "(((w)))", "[", "]", "-->"];
    for (let doc = 0; doc < 60; doc++) {
      const lines = ["flowchart TD"];
      const n = 1 + Math.floor(rand() * 14);
      for (let i = 0; i < n; i++) {
        const a = ids[Math.floor(rand() * ids.length)];
        const b = ids[Math.floor(rand() * ids.length)];
        const op = ["-->", "-.->", "==>", "---", "-->|lbl|"][Math.floor(rand() * 5)];
        lines.push(`${a}${op}${b}`);
      }
      const r = renderFlowchart(lines, 20 + Math.floor(rand() * 100), 40);
      if (r) assertFits(r, 120, 40);
    }
  });
  it("gives the same raster for the same input (cache path)", () => {
    const a = renderFlowchart(flow(SIMPLE), 60, 40);
    const b = renderFlowchart(flow(SIMPLE), 60, 40);
    assert.equal(rowText(a), rowText(b));
  });
  it("degrades to null for things it cannot draw", () => {
    assert.equal(renderFlowchart(flow("sequenceDiagram\n  A->>B: x"), 80, 40), null);
    assert.equal(renderFlowchart(["flowchart TD"], 80, 40), null); // no statements
  });
});

// ── Streaming fences (bug: every repaint exported its partial source) ───────

describe("mermaid fence open flag", () => {
  it("marks an unclosed fence as open so partial sources are never exported", () => {
    const open = parseMarkdown("```mermaid\nflowchart TD\n  A --> B");
    assert.equal(open[0].kind, "mermaid");
    assert.equal(open[0].open, true);
    const closed = parseMarkdown("```mermaid\nflowchart TD\n  A --> B\n```");
    assert.equal(closed[0].kind, "mermaid");
    assert.equal(closed[0].open, undefined);
  });
});

// ── P2.3: focus, pipe lanes, packet overlay ─────────────────────────────────

describe("focus declaration channels", () => {
  it(":::focus after a shape marks the active node and pipes its edges", () => {
    const g = parseFlowchart(flow(`flowchart LR
      A[Start]:::focus --> B[Middle] --> C[End]`));
    assert.equal(g.focus, "A");
    assert.equal(g.labels.get(g.edges[0]), "*");
    assert.equal(g.labels.has(g.edges[1]), false);
  });
  it(":::focus attached to a bare id (chain tail) also works", () => {
    const g = parseFlowchart(flow(`flowchart TD
      A --> B --> C:::focus`));
    assert.equal(g.focus, "C");
  });
  it("%% focus directive wins over nothing; unknown id is dropped", () => {
    assert.equal(parseFlowchart(flow(`flowchart TD
      %% focus: C
      A --> B --> C`)).focus, "C");
    assert.equal(parseFlowchart(flow(`flowchart TD
      %% focus: ZZZ
      A --> B`)).focus, undefined);
  });
  it("unfocused graph carries no pipe labels at all", () => {
    const g = parseFlowchart(flow(SIMPLE));
    assert.equal(g.focus, undefined);
    for (const v of g.labels.values()) assert.notEqual(v, "*");
  });
});

describe("lanes & focus overlay", () => {
  it("layered raster carries a lane per drawn edge, inside bounds", () => {
    const r = renderFlowchart(flow(SIMPLE), 80, 40);
    assert.ok(r.lanes.length >= 4, "expected lanes for the drawn edges");
    for (const l of r.lanes) {
      assert.match(l.id, /^.+>.+$/, `lane id: ${l.id}`);
      assert.ok(l.cells.length > 0);
      for (const c of l.cells) {
        assert.ok(c.x >= 0 && c.x < r.width && c.y >= 0 && c.y < r.height, `lane cell out of raster: ${JSON.stringify(c)}`);
      }
      assert.equal(l.pipe, undefined, "no pipes without focus");
    }
  });
  it("focused graph pipes exactly the focus edges", () => {
    const r = renderFlowchart(flow(`${SIMPLE}\n  %% focus: B`), 80, 40);
    assert.equal(r.focus, "B");
    assert.deepEqual(r.lanes.filter((l) => l.pipe).map((l) => l.id).sort(), ["A>B", "B>C", "B>D"]);
    assertFits(r, 80, 40);
  });
  it("packet walks the pipe across the burst, then rests", () => {
    const r = renderFlowchart(flow(`${SIMPLE}\n  %% focus: B`), 80, 40);
    assert.deepEqual(pulseMarks(r, "B", null, -1), []);
    assert.deepEqual(pulseMarks(r, null, null, 2), []);
    const seen = [];
    for (let f = 0; f < PULSE_FRAMES; f++) {
      const m = pulseMarks(r, "B", null, f);
      assert.equal(m.length, 1);
      seen.push(`${m[0].x},${m[0].y}`);
      const pipe = new Set();
      for (const l of r.lanes.filter((x) => x.pipe)) for (const c of l.cells) pipe.add(`${c.x},${c.y}`);
      assert.ok(pipe.has(seen[f]), `frame ${f} packet left the pipe: ${seen[f]}`);
    }
    assert.ok(new Set(seen).size > 1, "packet never moved");
  });
  it("prev→focus direct lane beats the merged pipe", () => {
    const r = renderFlowchart(flow(`flowchart LR
      %% focus: C
      A[One] --> B[Two] --> C[Three] --> D[Four]`), 100, 40);
    const lane = r.lanes.find((l) => l.id === "B>C");
    assert.ok(lane && lane.pipe);
    const on = new Set(lane.cells.map((c) => `${c.x},${c.y}`));
    for (let f = 0; f < PULSE_FRAMES; f++) {
      const [m] = pulseMarks(r, "C", "B", f);
      assert.ok(on.has(`${m.x},${m.y}`), `frame ${f} left the direct lane`);
    }
  });
  it("paintCells replaces exactly one glyph, keeps every row width", () => {
    const r = renderFlowchart(flow(`${SIMPLE}\n  %% focus: B`), 80, 40);
    const widths = r.rows.map((segs) => segs.reduce((w, s) => w + measure(s.text), 0));
    const marks = [];
    for (const l of r.lanes) if (l.pipe) marks.push(l.cells[0]);
    assert.ok(marks.length >= 3);
    for (const c of marks) {
      const painted = paintCells(r.rows, [{ y: c.y, x: c.x, ch: "◆" }]);
      painted.forEach((segs, y) => {
        assert.equal(segs.reduce((w, s) => w + measure(s.text), 0), widths[y], `row ${y} width shifted`);
        if (y !== c.y) assert.equal(segs, r.rows[y], "untouched rows must keep identity");
      });
      assert.ok(painted[c.y].map((s) => s.text).join("").includes("◆"));
      assert.ok(painted[c.y].some((s) => s.kind === "arrow" && s.text.includes("◆")));
    }
  });
  it("paintCells is width-safe on CJK labels (wide glyph under the dot)", () => {
    const r = renderFlowchart(flow(`flowchart LR
      %% focus: A
      A[中文标签] --> B[下一个]`), 80, 40);
    const widths = r.rows.map((segs) => segs.reduce((w, s) => w + measure(s.text), 0));
    for (let y = 0; y < r.rows.length; y++) {
      for (let x = 0; x < widths[y]; x++) {
        const after = paintCells(r.rows, [{ y, x, ch: "◆" }])[y];
        assert.equal(after.reduce((w, s) => w + measure(s.text), 0), widths[y], `y${y} x${x} shifted`);
      }
    }
  });
});

describe("resolveFocus", () => {
  const src = flow(SIMPLE);
  it("accepts node ids and exact labels (case-insensitive)", () => {
    assert.equal(resolveFocus(src, "", "B")?.id, "B");
    assert.equal(resolveFocus(src, "", "valid?")?.id, "B");
    assert.equal(resolveFocus(src, undefined, "  Done ")?.id, "E");
  });
  it("a diagram hint that is absent from the block rejects the match", () => {
    assert.equal(resolveFocus(src, "event loop", "B"), null);
    assert.equal(resolveFocus(src, "Start", "B")?.id, "B");
  });
  it("unknown node / empty node → null (never paint a wrong box)", () => {
    assert.equal(resolveFocus(src, "", "ZZ"), null);
    assert.equal(resolveFocus(src, "", "   "), null);
    assert.equal(resolveFocus(flow("sequenceDiagram\n  A->>B: hi"), "", "A"), null);
  });
});

// ── ASCII fallback (charset resolves at import → child process) ─────────────

describe("ascii mode", () => {
  it("draws graphs with ASCII glyphs only when SCODER_ASCII=1", () => {
    const script = join(here, `.graph-ascii-test-${Date.now()}.mjs`);
    writeFileSync(script, `
import { renderFlowchart } from ${JSON.stringify(`file://${GRAPH}`)};
const r = renderFlowchart(
  "flowchart LR\\nA[Start] --> B{Ok?} --> C[Go]".split("\\n"), 60, 40);
const rows = r.rows.map((segs) => segs.map((s) => s.text).join(""));
process.stdout.write(rows.join("\\n") + "\\n" + (r ? "OK" : "NULL"));
`);
    try {
      const res = spawnSync(process.execPath, [script], {
        env: { ...process.env, TERM: "xterm-256color", SCODER_ASCII: "1" },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /OK$/);
      const rows = res.stdout.replace(/OK$/, "");
      const nonAscii = [...rows].filter((ch) => ch !== "\n" && (ch < " " || ch > "~"));
      assert.deepEqual(nonAscii, [], `non-ASCII in ascii raster: ${nonAscii.join(" ")}`);
      assert.match(rows, /\+-+\+/); // boxes still drawn
      assert.match(rows, />/);     // arrowheads still drawn
    } finally {
      unlinkSync(script);
    }
  });
});
