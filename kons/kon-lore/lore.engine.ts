/**
 * Lore — the rules, without a database
 * ============================================================================
 *
 * Everything here is a pure function, so the tests run it without Postgres and the routes,
 * the admin view and a frontend can share one reading of the data:
 *
 *   · the typed fields of each entity type (one table of field specs → the zod schemas and
 *     the `GET /entity-types` answer, so the two cannot drift);
 *   · the in-world calendar: months with their own length, eras on one absolute year line,
 *     dates checked against the calendar and described for a reader ("4 Frostfall, 12 TA");
 *   · the walk of the relation graph, N hops from one entity, with a cap on nodes.
 *
 * ── WHY ONE ABSOLUTE YEAR LINE ──────────────────────────────────────────────
 *
 * An event stores the absolute year, and an era is a range of that line. Storing "year 12 of
 * the Third Age" instead would make every event depend on the era it was written in: renaming,
 * splitting or moving an era would mean rewriting events, and events of two eras could not be
 * sorted without loading the eras. Here the era is DERIVED from the year when the event is read,
 * so eras can be redrawn at any time and the timeline still sorts by three integers.
 */

import { wikiPageSlug } from "@kitsuden/shared";
import { z } from "@kitsuden/kon-sdk/zod";

// ── Entity types and their fields ────────────────────────────────────────────

export const ENTITY_TYPES = ["character", "place", "faction", "item", "event"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

/** One typed field of an entity type: what the API validates and what `GET /entity-types` shows. */
export interface FieldSpec {
  name: string;
  kind: "text" | "integer" | "list" | "choice";
  description: string;
  /** Longest text (or list item). */
  max?: number;
  /** For `choice`. */
  values?: readonly string[];
}

const text = (name: string, description: string, max = 200): FieldSpec => ({
  name,
  kind: "text",
  description,
  max,
});
const choice = (name: string, description: string, values: readonly string[]): FieldSpec => ({
  name,
  kind: "choice",
  description,
  values,
});

/**
 * The fields of each type. Dates are NOT fields: a birth, a founding or a battle is an event on
 * the timeline that names the entity, so each date lives in one place and the entity's page can
 * list them all.
 */
export const ENTITY_FIELDS: Record<EntityType, readonly FieldSpec[]> = {
  character: [
    { name: "aliases", kind: "list", description: "Other names it is known by", max: 100 },
    text("species", "Species or people", 100),
    text("gender", "Gender", 60),
    text("occupation", "Occupation or title", 120),
    choice("status", "Alive, dead or unknown", ["alive", "dead", "unknown"]),
  ],
  place: [
    text("kind", "City, region, landmark, plane…", 60),
    { name: "population", kind: "integer", description: "Number of inhabitants" },
    text("climate", "Climate", 120),
    text("government", "Who rules it", 120),
  ],
  faction: [
    text("kind", "Guild, house, cult, nation…", 60),
    text("motto", "Motto", 200),
    text("ideology", "What it believes or wants", 200),
    choice("status", "Active, disbanded or unknown", ["active", "disbanded", "unknown"]),
  ],
  item: [
    text("kind", "Weapon, relic, book…", 60),
    text("rarity", "Rarity", 60),
    text("material", "What it is made of", 120),
    choice("status", "Intact, lost, destroyed or unknown", ["intact", "lost", "destroyed", "unknown"]),
  ],
  event: [text("kind", "Battle, treaty, coronation…", 60), text("outcome", "How it ended", 500)],
};

/** Free fields every type also takes, for what the typed ones do not cover. */
export const MAX_CUSTOM_FIELDS = 30;
const CUSTOM_KEY = /^[a-z][a-z0-9_]{0,39}$/;

function fieldSchema(spec: FieldSpec) {
  switch (spec.kind) {
    case "text":
      return z.string().trim().max(spec.max ?? 200).describe(spec.description);
    case "integer":
      return z.number().int().min(0).max(1_000_000_000_000).describe(spec.description);
    case "list":
      return z
        .array(z.string().trim().min(1).max(spec.max ?? 100))
        .max(20)
        .describe(spec.description);
    case "choice":
      return z.enum(spec.values as [string, ...string[]]).describe(spec.description);
  }
}

const Custom = z
  .record(
    z.string().regex(CUSTOM_KEY, "custom keys: lowercase letters, digits and _, at most 40"),
    z.union([z.string().max(500), z.number().finite(), z.boolean()])
  )
  .refine((r) => Object.keys(r).length <= MAX_CUSTOM_FIELDS, `at most ${MAX_CUSTOM_FIELDS} custom fields`)
  .describe("Free fields: text, number or yes/no values");

/** The zod schema of one type's `fields`: every field optional, unknown keys refused. */
export function fieldsSchema(type: EntityType) {
  const shape: Record<string, z.ZodType> = {};
  for (const spec of ENTITY_FIELDS[type]) shape[spec.name] = fieldSchema(spec).optional();
  shape.custom = Custom.optional();
  return z.object(shape).strict();
}

export const FIELD_SCHEMAS = Object.fromEntries(
  ENTITY_TYPES.map((t) => [t, fieldsSchema(t)])
) as Record<EntityType, ReturnType<typeof fieldsSchema>>;

export type EntityFields = Record<string, unknown>;

/**
 * Merges a change into stored fields: a key set to `null` is removed, a key left out is kept,
 * and `custom` merges the same way one level down.
 */
export function mergeFields(stored: EntityFields, change: Record<string, unknown>): EntityFields {
  const out: EntityFields = { ...stored };
  for (const [key, value] of Object.entries(change)) {
    if (value === null) {
      delete out[key];
    } else if (key === "custom" && typeof value === "object" && !Array.isArray(value)) {
      const custom: Record<string, unknown> = { ...((stored.custom as Record<string, unknown>) ?? {}) };
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === null) delete custom[k];
        else custom[k] = v;
      }
      if (Object.keys(custom).length) out.custom = custom;
      else delete out.custom;
    } else {
      out[key] = value;
    }
  }
  return out;
}

// ── Who reads a row ──────────────────────────────────────────────────────────

/** `public`: everyone. `team`: the team only (a secret, a game master's note). */
export const VISIBILITIES = ["public", "team"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

// ── Search ───────────────────────────────────────────────────────────────────

export const MAX_SEARCH_WORDS = 8;

/**
 * What a reader typed → a Postgres `to_tsquery` text that matches rows holding every word, each
 * as the start of a word ("ysol mael" → `ysol:* & mael:*`). Only letters and digits get through,
 * so nothing typed is read as tsquery syntax. `null` when there is no word to search.
 */
export function searchQuery(text: string): string | null {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!words.length) return null;
  return [...new Set(words)]
    .slice(0, MAX_SEARCH_WORDS)
    .map((w) => `${w}:*`)
    .join(" & ");
}

// ── Slugs ────────────────────────────────────────────────────────────────────

export const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SLUG = 80;

/**
 * The slug of a name. The same rule as kon-wiki's page slugs (`wikiPageSlug` in
 * @kitsuden/shared), so "Queen Ysolde" is `queen-ysolde` in both and a frontend can pair an
 * entity with its wiki page by name.
 */
export function slugOf(name: string): string {
  return wikiPageSlug(name).slice(0, MAX_SLUG).replace(/-+$/, "");
}

// ── The calendar ─────────────────────────────────────────────────────────────

export interface CalendarMonth {
  name: string;
  days: number;
}

export interface Era {
  slug: string;
  name: string;
  /** Short form for dates ("TA"). */
  abbreviation: string | null;
  /** First absolute year of the era. */
  startYear: number;
  /** Last absolute year, or `null` while it lasts. */
  endYear: number | null;
}

export interface Calendar {
  months: CalendarMonth[];
  weekdays: string[];
  eras: Era[];
}

/** What a world starts with when it is created without one: plain months, one open era. */
export const DEFAULT_CALENDAR: Calendar = {
  months: Array.from({ length: 12 }, (_, i) => ({ name: `Month ${i + 1}`, days: 30 })),
  weekdays: [],
  eras: [],
};

export const MAX_YEAR = 1_000_000_000;
const Year = z.number().int().min(-MAX_YEAR).max(MAX_YEAR);

export const EraInput = z.object({
  slug: z.string().regex(SLUG, "slug: lowercase letters, numbers and hyphens").max(MAX_SLUG),
  name: z.string().trim().min(1).max(120),
  abbreviation: z.string().trim().max(12).nullable().optional(),
  startYear: Year.describe("First year of the era on the world's absolute year line"),
  endYear: Year.nullable().optional().describe("Last year of the era; null or absent while it lasts"),
});

export const CalendarInput = z.object({
  months: z
    .array(z.object({ name: z.string().trim().min(1).max(60), days: z.number().int().min(1).max(400) }))
    .min(1)
    .max(24)
    .describe("The months of a year, in order, each with its own number of days"),
  weekdays: z.array(z.string().trim().min(1).max(40)).max(14).default([]).describe("Names of the week's days"),
  eras: z.array(EraInput).max(100).default([]).describe("Eras on the absolute year line, any order"),
});

/** Why this calendar cannot be saved: duplicate names, overlapping eras… Empty when it can. */
export function calendarIssues(calendar: Calendar): string[] {
  const issues: string[] = [];
  const monthNames = new Set<string>();
  for (const m of calendar.months) {
    const key = m.name.toLowerCase();
    if (monthNames.has(key)) issues.push(`Two months are called "${m.name}".`);
    monthNames.add(key);
  }
  const slugs = new Set<string>();
  for (const era of calendar.eras) {
    if (slugs.has(era.slug)) issues.push(`Two eras have the slug "${era.slug}".`);
    slugs.add(era.slug);
    if (era.endYear !== null && era.endYear < era.startYear) {
      issues.push(`Era "${era.slug}" ends (${era.endYear}) before it starts (${era.startYear}).`);
    }
  }
  const sorted = sortEras(calendar.eras);
  for (let i = 1; i < sorted.length; i++) {
    const before = sorted[i - 1];
    const era = sorted[i];
    if (before.endYear === null || before.endYear >= era.startYear) {
      issues.push(`Eras "${before.slug}" and "${era.slug}" overlap: an era must end before the next one starts.`);
    }
  }
  return issues;
}

export function sortEras(eras: readonly Era[]): Era[] {
  return [...eras].sort((a, b) => a.startYear - b.startYear);
}

/** Reads a calendar stored as JSON, filling what an older or hand-edited row lacks. */
export function readCalendar(raw: unknown): Calendar {
  const c = (raw ?? {}) as Partial<Calendar>;
  const months =
    Array.isArray(c.months) && c.months.length
      ? c.months.map((m) => ({ name: String(m.name), days: Number(m.days) || 1 }))
      : DEFAULT_CALENDAR.months;
  return {
    months,
    weekdays: Array.isArray(c.weekdays) ? c.weekdays.map(String) : [],
    eras: sortEras(
      Array.isArray(c.eras)
        ? c.eras.map((e) => ({
            slug: String(e.slug),
            name: String(e.name),
            abbreviation: e.abbreviation ? String(e.abbreviation) : null,
            startYear: Number(e.startYear),
            endYear: e.endYear === null || e.endYear === undefined ? null : Number(e.endYear),
          }))
        : []
    ),
  };
}

export function eraOfYear(calendar: Calendar, year: number): Era | null {
  return calendar.eras.find((e) => year >= e.startYear && (e.endYear === null || year <= e.endYear)) ?? null;
}

// ── Dates ────────────────────────────────────────────────────────────────────

/** A date on the world's calendar: an absolute year, and optionally a month (1-based) and a day. */
export interface LoreDate {
  year: number;
  month: number | null;
  day: number | null;
}

/**
 * A date as a caller writes it. `era` makes `year` count inside that era (year 1 is the era's
 * first year); without it `year` is absolute. `month` is its number (1-based) or its name.
 */
export const DateInput = z
  .object({
    era: z.string().max(MAX_SLUG).optional().describe("Era slug: `year` then counts from that era's first year (1)"),
    year: Year.describe("The year: absolute, or inside `era`"),
    month: z
      .union([z.number().int().min(1).max(24), z.string().trim().min(1).max(60)])
      .nullable()
      .optional()
      .describe("Month number (1-based) or name"),
    day: z.number().int().min(1).max(400).nullable().optional().describe("Day of the month (needs `month`)"),
  })
  .strict();
export type DateInputValue = z.infer<typeof DateInput>;

export class DateError extends Error {}

/** A written date → the stored one, checked against the calendar. Throws `DateError`. */
export function resolveDate(calendar: Calendar, input: DateInputValue, what = "date"): LoreDate {
  let year = input.year;
  if (input.era !== undefined) {
    const era = calendar.eras.find((e) => e.slug === input.era);
    if (!era) throw new DateError(`${what}: the calendar has no era "${input.era}".`);
    if (input.year < 1) throw new DateError(`${what}: a year inside an era starts at 1.`);
    year = era.startYear + input.year - 1;
    if (era.endYear !== null && year > era.endYear) {
      throw new DateError(`${what}: era "${era.slug}" lasts ${era.endYear - era.startYear + 1} years.`);
    }
    if (Math.abs(year) > MAX_YEAR) throw new DateError(`${what}: the year is out of range.`);
  }

  let month: number | null = null;
  if (input.month !== undefined && input.month !== null) {
    if (typeof input.month === "number") {
      month = input.month;
    } else {
      const wanted = input.month.toLowerCase();
      const index = calendar.months.findIndex((m) => m.name.toLowerCase() === wanted);
      if (index === -1) throw new DateError(`${what}: the calendar has no month "${input.month}".`);
      month = index + 1;
    }
    if (month > calendar.months.length) {
      throw new DateError(`${what}: the calendar has ${calendar.months.length} months, not ${month}.`);
    }
  }

  const day = input.day ?? null;
  if (day !== null) {
    if (month === null) throw new DateError(`${what}: a day needs its month.`);
    const length = calendar.months[month - 1].days;
    if (day > length) {
      throw new DateError(`${what}: ${calendar.months[month - 1].name} has ${length} days, not ${day}.`);
    }
  }
  return { year, month, day };
}

/** Sorts dates: year, then month, then day; a date with no month comes first in its year. */
export function compareDates(a: LoreDate, b: LoreDate): number {
  return a.year - b.year || (a.month ?? 0) - (b.month ?? 0) || (a.day ?? 0) - (b.day ?? 0);
}

/** A stored date, described for a reader: its era, the year inside it, the month's name and a label. */
export interface DescribedDate extends LoreDate {
  era: { slug: string; name: string; abbreviation: string | null } | null;
  /** The year counted inside its era (1 = the era's first year), or the absolute year without one. */
  eraYear: number;
  monthName: string | null;
  label: string;
}

export function describeDate(calendar: Calendar, date: LoreDate): DescribedDate {
  const era = eraOfYear(calendar, date.year);
  const eraYear = era ? date.year - era.startYear + 1 : date.year;
  const monthName = date.month ? (calendar.months[date.month - 1]?.name ?? `Month ${date.month}`) : null;
  const yearPart = era ? `${eraYear} ${era.abbreviation ?? era.name}` : `year ${date.year}`;
  const label = [date.day, monthName].filter((x) => x !== null).join(" ");
  return {
    ...date,
    era: era ? { slug: era.slug, name: era.name, abbreviation: era.abbreviation } : null,
    eraYear,
    monthName,
    label: label ? `${label}, ${yearPart}` : yearPart,
  };
}

/** Whether a calendar can still hold a stored date (after the calendar changed). */
export function fitsCalendar(calendar: Calendar, date: { month: number | null; day: number | null }): boolean {
  if (date.month === null) return true;
  const month = calendar.months[date.month - 1];
  if (!month) return false;
  return date.day === null || date.day <= month.days;
}

// ── The relation graph ───────────────────────────────────────────────────────

export const MAX_GRAPH_DEPTH = 4;
export const MAX_GRAPH_NODES = 300;

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
}

/**
 * Walks the graph from `start`, up to `depth` hops, in both directions of every edge.
 *
 * `edgesOf(ids)` returns every edge that touches one of `ids` (one query per hop in the route).
 * The walk stops adding nodes at `maxNodes`; `truncated` says it did. Only edges between two
 * returned nodes are returned, so a client never draws a line to a node it does not have.
 */
export async function walkGraph<E extends GraphEdge>(
  start: string,
  depth: number,
  edgesOf: (ids: string[]) => Promise<E[]>,
  maxNodes = MAX_GRAPH_NODES
): Promise<{ depths: Map<string, number>; edges: E[]; truncated: boolean }> {
  const depths = new Map<string, number>([[start, 0]]);
  const edges = new Map<string, E>();
  let frontier = [start];
  let truncated = false;

  for (let hop = 1; hop <= depth && frontier.length; hop++) {
    const found = await edgesOf(frontier);
    const next: string[] = [];
    for (const edge of found) {
      edges.set(edge.id, edge);
      for (const id of [edge.from, edge.to]) {
        if (depths.has(id)) continue;
        if (depths.size >= maxNodes) {
          truncated = true;
          continue;
        }
        depths.set(id, hop);
        next.push(id);
      }
    }
    frontier = next;
  }

  const kept = [...edges.values()].filter((e) => depths.has(e.from) && depths.has(e.to));
  return { depths, edges: kept, truncated };
}

/** An edge with its labels and where it is stored: kon-lore's own, or a kon-wiki page relation. */
export interface LabeledEdge extends GraphEdge {
  label: string;
  inverseLabel: string;
  symmetric: boolean;
  source: "lore" | "wiki";
}

const edgeKey = (from: string, to: string, label: string) => `${from}>${to}|${label.trim().toLowerCase()}`;

/**
 * The edges without the kon-wiki relations that repeat a kon-lore one: same two entities, same
 * label, same direction (either direction when the relation is symmetric). The lore one is kept,
 * since it has the note and the entity-typed relation type.
 */
export function dropWikiDuplicates<E extends LabeledEdge>(edges: E[]): E[] {
  const lore = new Set<string>();
  for (const e of edges) {
    if (e.source !== "lore") continue;
    lore.add(edgeKey(e.from, e.to, e.label));
    if (e.symmetric) lore.add(edgeKey(e.to, e.from, e.label));
  }
  return edges.filter(
    (e) =>
      e.source === "lore" ||
      !(lore.has(edgeKey(e.from, e.to, e.label)) || (e.symmetric && lore.has(edgeKey(e.to, e.from, e.label))))
  );
}

// ── Relation types every new world starts with ───────────────────────────────

export interface RelationTypeSeed {
  slug: string;
  label: string;
  inverseLabel: string;
  symmetric: boolean;
  fromTypes: EntityType[];
  toTypes: EntityType[];
}

/** The usual ones; a world adds, renames or removes them (`PUT/DELETE /relation-types/:slug`). */
export const DEFAULT_RELATION_TYPES: readonly RelationTypeSeed[] = [
  { slug: "child-of", label: "child of", inverseLabel: "parent of", symmetric: false, fromTypes: ["character"], toTypes: ["character"] },
  { slug: "sibling-of", label: "sibling of", inverseLabel: "sibling of", symmetric: true, fromTypes: ["character"], toTypes: ["character"] },
  { slug: "spouse-of", label: "spouse of", inverseLabel: "spouse of", symmetric: true, fromTypes: ["character"], toTypes: ["character"] },
  { slug: "member-of", label: "member of", inverseLabel: "has member", symmetric: false, fromTypes: ["character", "faction"], toTypes: ["faction"] },
  { slug: "leader-of", label: "leader of", inverseLabel: "led by", symmetric: false, fromTypes: ["character"], toTypes: ["faction", "place"] },
  { slug: "ally-of", label: "ally of", inverseLabel: "ally of", symmetric: true, fromTypes: [], toTypes: [] },
  { slug: "enemy-of", label: "enemy of", inverseLabel: "enemy of", symmetric: true, fromTypes: [], toTypes: [] },
  { slug: "located-in", label: "located in", inverseLabel: "contains", symmetric: false, fromTypes: [], toTypes: ["place"] },
  { slug: "owns", label: "owns", inverseLabel: "owned by", symmetric: false, fromTypes: ["character", "faction"], toTypes: ["item", "place"] },
  { slug: "took-part-in", label: "took part in", inverseLabel: "involved", symmetric: false, fromTypes: [], toTypes: ["event"] },
];
