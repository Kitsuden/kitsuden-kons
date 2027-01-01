/**
 * kon-lore's site pages: text that cannot execute, and drawings that are stable
 * ============================================================================
 *
 * kon-lore stores an entity's `summary` as an editor or an agent sent it, and says a frontend
 * must escape or sanitize it. `kons/kon-lore/site/` is the frontend the kon ships: a project's
 * `setup` lays it over the website. Its two libraries import nothing from outside the kon, so
 * they are tested as they are.
 */
import { describe, expect, it } from "vitest";

import * as lore from "../../kons/kon-lore/site/src/lib/lore";
import {
  familyOf,
  GRAPH_HEIGHT,
  GRAPH_WIDTH,
  layoutGraph,
  yearLine,
  type Graph,
} from "../../kons/kon-lore/site/src/lib/lore-graph";

describe("a summary on the page", () => {
  it("HTML in it is shown as text, never run", () => {
    const html = lore.summaryHtml(
      'Queen of Aldora.<script>alert(1)</script> <img src=x onerror="alert(2)"> <a href="javascript:alert(3)">x</a>'
    );
    expect(html).toContain("Queen of Aldora.");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toMatch(/<script|<img|<a\s/i);
    expect(html).not.toMatch(/\son\w+\s*=\s*["']?alert/i);
  });

  it("Markdown is rendered, and a link that would run code is not a link", () => {
    const html = lore.summaryHtml(
      "**Heir** of [the crown](/world/crown), not of [this](javascript:alert(1)) nor [that](data:text/html,x)."
    );
    expect(html).toContain("<strong>Heir</strong>");
    expect(html).toContain('<a href="/world/crown">the crown</a>');
    expect(html).not.toMatch(/javascript:|data:text/i);
    expect(html).not.toMatch(/<a[^>]*>this<\/a>|<a[^>]*>that<\/a>/);
  });

  it("[[Page]] links to that page of the world's wiki", () => {
    expect(lore.summaryHtml("Born in [[The River Kingdom]].")).toContain(
      '<a href="/world/the-river-kingdom">The River Kingdom</a>'
    );
  });

  it("nothing in the text can leave its tag or add an attribute", () => {
    for (const attack of [
      '[x](/a"onmouseover="alert(1))',
      "[x](/a'onmouseover='alert(1))",
      "[[Page|<img src=x onerror=alert(1)>]]",
      '[<b onclick="alert(1)">x</b>](/ok)',
      "[x](//evil.example/a)",
      "[x](/\\evil.example)",
      "[x](JaVaScRiPt:alert(1))",
      "`<script>alert(1)</script>`",
      "**<svg/onload=alert(1)>**",
    ]) {
      const html = lore.summaryHtml(attack);
      const tags = html.match(/<[^>]*>/g) ?? [];
      for (const tag of tags) {
        expect(tag, attack).toMatch(
          /^<\/?(?:p|br|strong|em|code)>$|^<\/a>$|^<a href="(?:\/(?!\/)[^\s"'<>\\]*|https?:\/\/[^\s"'<>\\]+|#[^\s"'<>\\]*)">$/
        );
      }
      expect(html, attack).not.toMatch(/javascript:/i);
    }
  });

  it("an empty summary renders nothing; the description is one line", () => {
    expect(lore.summaryHtml("  \n ")).toBe("");
    expect(lore.summaryLine("Queen\n\n of   Aldora.")).toBe("Queen of Aldora.");
    expect(lore.summaryLine("x".repeat(500))).toHaveLength(200);
    expect(
      lore.summaryLine(
        "**Heir** of [[The River Kingdom|the realm]] and [[Saltmarsh]].<script>alert(1)</script>"
      )
    ).toBe("Heir of the realm and Saltmarsh.scriptalert(1)/script");
  });
});

const node = (id: string, depth: number, name = id) => ({
  id,
  slug: id,
  name,
  type: "character",
  depth,
});
const edge = (id: string, from: string, to: string, label = "ally of") => ({
  id,
  from,
  to,
  type: "ally-of",
  label,
});

describe("the graph around an entity", () => {
  const graph: Graph = {
    root: "ysolde",
    truncated: false,
    nodes: [
      node("ysolde", 0),
      node("maelis", 1),
      node("guild", 1),
      node("aldric", 2),
      node("saltmarsh", 2),
    ],
    edges: [
      edge("e1", "ysolde", "maelis", "child of"),
      edge("e2", "ysolde", "guild", "leader of"),
      edge("e3", "maelis", "aldric", "spouse of"),
      edge("e4", "saltmarsh", "guild", "located in"),
    ],
  };

  it("puts the entity in the centre and every node inside the drawing", () => {
    const { nodes, edges, left } = layoutGraph(graph);
    const root = nodes.find((n) => n.id === "ysolde")!;
    expect([root.x, root.y]).toEqual([GRAPH_WIDTH / 2, GRAPH_HEIGHT / 2]);
    expect(nodes).toHaveLength(5);
    for (const n of nodes) {
      expect(n.x).toBeGreaterThan(0);
      expect(n.x).toBeLessThan(GRAPH_WIDTH);
      expect(n.y).toBeGreaterThan(0);
      expect(n.y).toBeLessThan(GRAPH_HEIGHT);
    }
    expect(new Set(nodes.map((n) => `${n.x},${n.y}`)).size).toBe(5);
    expect(edges.map((e) => [e.id, e.direct])).toEqual([
      ["e1", true],
      ["e2", true],
      ["e3", false],
      ["e4", false],
    ]);
    expect(left).toBe(0);
  });

  it("draws the same graph the same way, whatever order the API gives it in", () => {
    const shuffled: Graph = {
      ...graph,
      nodes: [...graph.nodes].reverse(),
      edges: [...graph.edges].reverse(),
    };
    const a = layoutGraph(graph);
    const b = layoutGraph(shuffled);
    const spots = (l: typeof a) => Object.fromEntries(l.nodes.map((n) => [n.id, [n.x, n.y]]));
    expect(spots(b)).toEqual(spots(a));
    expect(b.edges.map((e) => e.id)).toEqual(a.edges.map((e) => e.id));
  });

  it("draws the nearest when there are too many, counts the rest and drops their edges", () => {
    const crowd: Graph = {
      root: "hub",
      truncated: false,
      nodes: [
        node("hub", 0),
        ...Array.from({ length: 50 }, (_, i) =>
          node(`n${String(i).padStart(2, "0")}`, i < 10 ? 1 : 2)
        ),
      ],
      edges: Array.from({ length: 50 }, (_, i) =>
        edge(`e${i}`, "hub", `n${String(i).padStart(2, "0")}`)
      ),
    };
    const { nodes, edges, left } = layoutGraph(crowd, 20);
    expect(nodes).toHaveLength(20);
    expect(left).toBe(31);
    expect(nodes.filter((n) => n.depth === 1)).toHaveLength(10);
    const drawn = new Set(nodes.map((n) => n.id));
    expect(edges.every((e) => drawn.has(e.from.id) && drawn.has(e.to.id))).toBe(true);
    expect(edges).toHaveLength(19);
  });

  it("a graph without its root draws nothing", () => {
    expect(layoutGraph({ ...graph, root: "nobody" })).toEqual({ nodes: [], edges: [], left: 0 });
  });
});

describe("family", () => {
  const rel = (type: string, direction: "out" | "in", id: string) => ({
    id: `r-${type}-${id}`,
    type,
    direction,
    label: type,
    note: "",
    entity: { id, slug: id, name: id, type: "character" },
  });

  it("reads parents, children, siblings and spouses from the relations", () => {
    const family = familyOf([
      rel("child-of", "out", "maelis"),
      rel("child-of", "in", "tam"),
      rel("child-of", "in", "bryn"),
      rel("sibling-of", "in", "oren"),
      rel("spouse-of", "out", "aldric"),
      rel("leader-of", "out", "guild"),
      rel("child-of", "out", "maelis"),
    ])!;
    expect(family.parents.map((e) => e.id)).toEqual(["maelis"]);
    expect(family.children.map((e) => e.id)).toEqual(["bryn", "tam"]);
    expect(family.siblings.map((e) => e.id)).toEqual(["oren"]);
    expect(family.spouses.map((e) => e.id)).toEqual(["aldric"]);
  });

  it("an entity with no family has no tree", () => {
    expect(familyOf([rel("leader-of", "out", "guild")])).toBeNull();
    expect(familyOf([])).toBeNull();
  });
});

describe("eras and events on one line", () => {
  const date = (year: number) => ({
    year,
    month: null,
    day: null,
    era: null,
    eraYear: year,
    monthName: null,
    label: `year ${year}`,
  });
  const event = (id: string, start: number, end?: number) => ({
    id,
    title: id,
    summary: "",
    start: date(start),
    end: end === undefined ? null : date(end),
    entity: null,
    entities: [],
  });
  const eras = [
    { slug: "crowned", name: "Crowned Age", abbreviation: "CA", startYear: 301, endYear: null },
    { slug: "tides", name: "Age of Tides", abbreviation: "AT", startYear: -10_000, endYear: 300 },
  ];

  it("cuts a long era to the years that have events, so events are not squeezed together", () => {
    const line = yearLine(eras, [event("flood", 287, 288), event("crowning", 360)])!;
    expect(line.from).toBeLessThan(287);
    expect(line.from).toBeGreaterThan(200);
    expect(line.to).toBeGreaterThan(360);
    expect(line.bands.map((b) => b.slug)).toEqual(["tides", "crowned"]);
    const [tides, crowned] = line.bands;
    expect(tides.left).toBe(0);
    expect(tides.left + tides.width).toBeCloseTo(crowned.left, 1);
    expect(crowned.left + crowned.width).toBeCloseTo(100, 1);
    expect(tides.years).toBe("-10000 – 300");
    expect(crowned.years).toBe("301 –");

    const [flood, crowning] = line.ticks;
    expect(flood.left).toBeLessThan(tides.left + tides.width);
    expect(flood.width).toBeGreaterThan(0);
    expect(crowning.left).toBeGreaterThan(crowned.left);
    expect(crowning.width).toBe(0);
    for (const t of line.ticks) {
      expect(t.left).toBeGreaterThanOrEqual(0);
      expect(t.left + t.width).toBeLessThanOrEqual(100);
    }
  });

  it("leaves out an era no event falls near, and draws nothing without events", () => {
    const old = {
      slug: "dawn",
      name: "Dawn",
      abbreviation: null,
      startYear: -90_000,
      endYear: -10_001,
    };
    expect(yearLine([...eras, old], [event("crowning", 360)])!.bands.map((b) => b.slug)).toEqual([
      "crowned",
    ]);
    expect(yearLine(eras, [])).toBeNull();
    // One event, no eras: a line one year either side of it.
    expect(yearLine([], [event("only", 5)])).toMatchObject({
      from: 4,
      to: 6,
      bands: [],
      ticks: [{ left: 50 }],
    });
  });
});
