/**
 * Drawing lore without a script: where the nodes of a relation graph go, who is family, and
 * where eras and events fall on one line of years. Pure functions: the pages turn their results
 * into SVG and HTML on the server, so the drawings work with JavaScript off and a reader's
 * browser runs nothing of ours.
 */
import type { EntityRef, Era, LoreEvent, Relation } from "./lore";

// ── The relation graph ───────────────────────────────────────────────────────

export interface GraphNode extends EntityRef {
  /** Hops from the entity the graph was asked for (0 = that entity). */
  depth: number;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  type: string;
  /** Read from `from`: "child of". */
  label: string;
}

export interface Graph {
  root: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** The API left nodes out (more than it returns in one answer). */
  truncated: boolean;
}

export const GRAPH_WIDTH = 720;
export const GRAPH_HEIGHT = 460;
/** More than this is a knot nobody reads: the nearest are drawn and the rest counted. */
export const GRAPH_MAX_NODES = 32;

export interface PlacedNode extends GraphNode {
  x: number;
  y: number;
}

export interface PlacedEdge {
  id: string;
  from: PlacedNode;
  to: PlacedNode;
  label: string;
  /** Whether it touches the centre: only those carry their label in the drawing. */
  direct: boolean;
}

const round = (n: number) => Math.round(n * 10) / 10;

/** `count` points on an ellipse around the centre, the first at the top, clockwise. */
function ring(count: number, rx: number, ry: number): { x: number; y: number; angle: number }[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / count;
    return {
      x: round(GRAPH_WIDTH / 2 + rx * Math.cos(angle)),
      y: round(GRAPH_HEIGHT / 2 + ry * Math.sin(angle)),
      angle,
    };
  });
}

/**
 * Places a graph: the entity in the centre, what it is related to on a first ring and what
 * those are related to on a second, each next to the neighbour that leads to it. The same graph
 * always gives the same drawing (nodes go by name, never by the order the API returned them).
 * `left` counts the nodes that did not fit.
 */
export function layoutGraph(
  graph: Graph,
  maxNodes = GRAPH_MAX_NODES
): { nodes: PlacedNode[]; edges: PlacedEdge[]; left: number } {
  const byName = (a: GraphNode, b: GraphNode) =>
    a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  const root = graph.nodes.find((n) => n.id === graph.root);
  if (!root) return { nodes: [], edges: [], left: 0 };

  const others = graph.nodes.filter((n) => n.id !== root.id && n.depth >= 1 && n.depth <= 2);
  const kept = [...others]
    .sort((a, b) => a.depth - b.depth || byName(a, b))
    .slice(0, Math.max(0, maxNodes - 1));
  const near = kept.filter((n) => n.depth === 1).sort(byName);
  const far = kept.filter((n) => n.depth === 2);

  const placed = new Map<string, PlacedNode>();
  placed.set(root.id, { ...root, x: GRAPH_WIDTH / 2, y: GRAPH_HEIGHT / 2 });

  const inner = ring(near.length, far.length ? 170 : 250, far.length ? 105 : 160);
  const angleOf = new Map<string, number>();
  near.forEach((n, i) => {
    placed.set(n.id, { ...n, x: inner[i].x, y: inner[i].y });
    angleOf.set(n.id, inner[i].angle);
  });

  // A far node goes round the outer ring in the order of the near node that leads to it.
  const leadOf = (n: GraphNode): number => {
    const angles = graph.edges
      .filter((e) => e.from === n.id || e.to === n.id)
      .map((e) => angleOf.get(e.from === n.id ? e.to : e.from))
      .filter((a): a is number => a !== undefined);
    return angles.length ? Math.min(...angles) : Number.POSITIVE_INFINITY;
  };
  const ordered = far
    .map((n) => ({ n, lead: leadOf(n) }))
    .sort((a, b) => a.lead - b.lead || byName(a.n, b.n))
    .map((x) => x.n);
  const outer = ring(ordered.length, 320, 200);
  ordered.forEach((n, i) => placed.set(n.id, { ...n, x: outer[i].x, y: outer[i].y }));

  const edges = graph.edges
    .map((e) => ({ e, from: placed.get(e.from), to: placed.get(e.to) }))
    .filter((x): x is { e: GraphEdge; from: PlacedNode; to: PlacedNode } => !!x.from && !!x.to)
    .map(({ e, from, to }) => ({
      id: e.id,
      from,
      to,
      label: e.label,
      direct: from.id === root.id || to.id === root.id,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return { nodes: [...placed.values()], edges, left: others.length - kept.length };
}

// ── Family ───────────────────────────────────────────────────────────────────

export interface Family {
  parents: EntityRef[];
  siblings: EntityRef[];
  spouses: EntityRef[];
  children: EntityRef[];
}

/**
 * The family of an entity from its relations, by the relation types every new world starts with
 * (`child-of`, `sibling-of`, `spouse-of`). `null` when it has none, so a place or an item (or a
 * world that renamed those types) shows no empty tree.
 */
export function familyOf(relations: Relation[]): Family | null {
  const family: Family = { parents: [], siblings: [], spouses: [], children: [] };
  const add = (list: EntityRef[], entity: EntityRef) => {
    if (!list.some((e) => e.id === entity.id)) list.push(entity);
  };
  for (const r of relations) {
    if (r.type === "child-of")
      add(r.direction === "out" ? family.parents : family.children, r.entity);
    else if (r.type === "sibling-of") add(family.siblings, r.entity);
    else if (r.type === "spouse-of") add(family.spouses, r.entity);
  }
  const lists = [family.parents, family.siblings, family.spouses, family.children];
  if (lists.every((l) => l.length === 0)) return null;
  for (const l of lists) l.sort((a, b) => a.name.localeCompare(b.name));
  return family;
}

// ── Eras and events on one line ──────────────────────────────────────────────

export interface EraBand {
  slug: string;
  name: string;
  /** Left edge and width, in percent of the line. */
  left: number;
  width: number;
  /** "1 – 250" or "251 –" while it lasts, in absolute years. */
  years: string;
}

export interface EventTick {
  id: string;
  title: string;
  label: string;
  left: number;
  /** 0 for a single moment. */
  width: number;
}

export interface YearLine {
  from: number;
  to: number;
  bands: EraBand[];
  ticks: EventTick[];
}

const percent = (n: number) => Math.round(n * 100) / 100;

/**
 * Eras as bands and events as marks on one line of absolute years. The line runs over the
 * years that have events, with a margin, and an era is cut to it: an age of ten thousand years
 * before the first event would otherwise squeeze every event into the last pixel. `null` when
 * there is nothing to draw.
 */
export function yearLine(eras: Era[], events: LoreEvent[]): YearLine | null {
  if (!events.length) return null;
  const years = events.flatMap((e) => [e.start.year, e.end?.year ?? e.start.year]);
  const first = Math.min(...years);
  const last = Math.max(...years);
  const margin = Math.max(1, Math.round((last - first) * 0.05));
  const from = first - margin;
  const to = last + margin;
  const span = to - from;
  const at = (year: number) => percent(((Math.min(Math.max(year, from), to) - from) / span) * 100);

  const bands = [...eras]
    .sort((a, b) => a.startYear - b.startYear)
    .filter((era) => era.startYear <= to && (era.endYear === null || era.endYear >= from))
    .map((era) => {
      const left = at(era.startYear);
      // An era ends with its last year: the band runs to the start of the next one.
      const right = era.endYear === null ? 100 : at(era.endYear + 1);
      return {
        slug: era.slug,
        name: era.name,
        left,
        width: percent(Math.max(right - left, 0.5)),
        years: era.endYear === null ? `${era.startYear} –` : `${era.startYear} – ${era.endYear}`,
      };
    });

  const ticks = events.map((e) => {
    const left = at(e.start.year);
    const right = e.end ? at(e.end.year) : left;
    return {
      id: e.id,
      title: e.title,
      label: e.end ? `${e.start.label} – ${e.end.label}` : e.start.label,
      left,
      width: percent(Math.max(right - left, 0)),
    };
  });

  return { from, to, bands, ticks };
}
