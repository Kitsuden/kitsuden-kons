/**
 * Lore — operations (kon SDK, Kitsuden's docs/kons/README.md)
 * ============================================================================
 *
 *   GET    /api/lore/entity-types                                 types and their fields      (anyone)
 *   GET    /api/lore/worlds                                       every world                 (anyone)
 *   POST   /api/lore/worlds                                       create a world              (admin)
 *   GET    /api/lore/worlds/:world                                a world, calendar, counts   (anyone)
 *   PATCH  /api/lore/worlds/:world                                rename, describe            (admin)
 *   DELETE /api/lore/worlds/:world                                delete it and all it holds  (admin)
 *   PUT    /api/lore/worlds/:world/calendar                       months, weekdays, eras      (admin)
 *   GET    /api/lore/worlds/:world/relation-types                 its relation types          (anyone)
 *   PUT    /api/lore/worlds/:world/relation-types/:slug           create or change one        (admin)
 *   DELETE /api/lore/worlds/:world/relation-types/:slug           delete an unused one        (admin)
 *   GET    /api/lore/worlds/:world/entities                       list, by type or name       (anyone)
 *   POST   /api/lore/worlds/:world/entities                       create                      (team)
 *   GET    /api/lore/worlds/:world/entities/:slug                 one, with its relations     (anyone)
 *   PATCH  /api/lore/worlds/:world/entities/:slug                 change                      (team)
 *   DELETE /api/lore/worlds/:world/entities/:slug                 delete                      (team)
 *   GET    /api/lore/worlds/:world/entities/:slug/graph           nodes and edges, N hops     (anyone)
 *   POST   /api/lore/worlds/:world/relations                      relate two entities         (team)
 *   DELETE /api/lore/worlds/:world/relations/:id                  remove a relation           (team)
 *   GET    /api/lore/worlds/:world/timeline                       events, by entity or era    (anyone)
 *   POST   /api/lore/worlds/:world/timeline                       add an event                (team)
 *   GET    /api/lore/worlds/:world/timeline/:id                   one event                   (anyone)
 *   PATCH  /api/lore/worlds/:world/timeline/:id                   change an event             (team)
 *   DELETE /api/lore/worlds/:world/timeline/:id                   delete an event             (team)
 *
 * Rules for handlers (they run inside the request's transaction):
 *   · queries IN SERIES, never `Promise.all` over the request's connection;
 *   · a table of another kon (kon-wiki, kon-maps) is looked up only after `to_regclass` says it
 *     exists: a failed statement would abort the whole request.
 *
 * Relations come from two places. kon-lore's own (`lore_relations`) relate any two entities. When
 * both ends are entities linked to pages of one wiki, kon-wiki's page relations (`wiki_relations`,
 * kon-wiki 1.4) are read as well, marked `source: "wiki"`: they are edited in kon-wiki, never copied
 * here, and one that repeats a lore relation is shown once (`dropWikiDuplicates`).
 */

import {
  AppError,
  defineOperation,
  isUuid,
  operationsRouter,
  type AnyOperation,
} from "@kitsuden/kon-sdk";
import { z } from "@kitsuden/kon-sdk/zod";
import type { KonContext } from "@kitsuden/shared";
import { and, asc, count, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Hono } from "hono";

import {
  calendarIssues,
  CalendarInput,
  compareDates,
  DateError,
  DateInput,
  DEFAULT_CALENDAR,
  DEFAULT_RELATION_TYPES,
  describeDate,
  dropWikiDuplicates,
  ENTITY_FIELDS,
  ENTITY_TYPES,
  FIELD_SCHEMAS,
  fitsCalendar,
  MAX_GRAPH_DEPTH,
  MAX_GRAPH_NODES,
  MAX_SLUG,
  mergeFields,
  readCalendar,
  resolveDate,
  SLUG,
  slugOf,
  sortEras,
  walkGraph,
  type Calendar,
  type DateInputValue,
  type EntityType,
  type LabeledEdge,
  type LoreDate,
} from "./lore.engine.js";
import { LORE, LORE_WORLD, registerLorePolicy } from "./lore.policy.js";
import {
  loreEntities,
  loreEventEntities,
  loreEvents,
  loreRelations,
  loreRelationTypes,
  loreWorlds,
  type LoreEntity,
  type LoreEvent,
  type LoreRelationType,
  type LoreWorld,
} from "./lore.schema.js";

registerLorePolicy();

/** The kon's id: part of the fine scope of each operation (`kon:lore:<op>`). */
export const KON_ID = "kon-lore";

/** Edges read per hop of the graph: a hub with more than this many relations is cut. */
export const MAX_EDGES_PER_HOP = 2000;
/** People and places named by one event. */
export const MAX_EVENT_ENTITIES = 100;

// ── Schemas: those of the route, the OpenAPI and the MCP tool ─────────────────

const Slug = z.string().regex(SLUG, "slug: lowercase letters, numbers and hyphens").max(MAX_SLUG);

const pWorld = z.string().max(MAX_SLUG).describe("World slug");
const WorldParam = z.object({ world: pWorld });
const EntityParam = z.object({ world: pWorld, slug: z.string().max(MAX_SLUG).describe("Entity slug in that world") });
const TypeParam = z.object({ world: pWorld, slug: z.string().max(MAX_SLUG).describe("Relation type slug") });
const IdParam = z.object({ world: pWorld, id: z.string().max(64).describe("Id (uuid; anything else is a 404)") });

/** A database row: it carries `id`, and the rest as is. */
const Row = z.object({ id: z.string() }).passthrough();
const EntityRef = z.object({ id: z.string(), slug: z.string(), name: z.string(), type: z.string() });

const WikiPageInput = z
  .object({
    wiki: z.string().min(1).max(100).describe("kon-wiki wiki slug"),
    page: z.string().min(1).max(200).describe("Page slug in that wiki"),
  })
  .strict()
  .describe("A kon-wiki page to link; null unlinks. Needs kon-wiki installed.");
const MapMarkerInput = z
  .object({
    map: z.string().min(1).max(100).describe("kon-maps map slug"),
    marker: z.string().min(1).max(100).describe("Marker id on that map (from maps__get-map)"),
  })
  .strict()
  .describe("A kon-maps marker to link; null unlinks. Needs kon-maps installed.");

const Common = {
  name: z.string().trim().min(1).max(200),
  slug: Slug.optional().describe("Unique in the world. Made from the name when omitted."),
  summary: z.string().max(20_000).optional().describe("Plain text or Markdown; stored as sent"),
  wikiPage: WikiPageInput.nullable().optional(),
  mapMarker: MapMarkerInput.nullable().optional(),
};

/** One object per type, so the OpenAPI and the MCP tool show each type's own fields. */
const CreateEntity = z.discriminatedUnion(
  "type",
  ENTITY_TYPES.map((type) =>
    z
      .object({
        type: z.literal(type),
        ...Common,
        fields: FIELD_SCHEMAS[type].optional().describe(`The ${type}'s own fields (GET /entity-types)`),
      })
      .strict()
  ) as unknown as [z.ZodObject, z.ZodObject, ...z.ZodObject[]]
);

const EditEntity = z
  .object({
    name: Common.name.optional(),
    slug: Slug.optional().describe("New slug; links to the old one stop working"),
    summary: Common.summary,
    fields: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Fields to change: a key set to null is removed, a key left out is kept. The type cannot change."),
    wikiPage: Common.wikiPage,
    mapMarker: Common.mapMarker,
  })
  .strict();

const NewWorld = z
  .object({
    name: z.string().trim().min(1).max(200),
    slug: Slug.optional().describe("Made from the name when omitted"),
    description: z.string().max(5000).optional(),
    calendar: CalendarInput.optional().describe("Months, weekdays and eras. Twelve 30-day months and no eras when omitted."),
    relationTypes: z
      .boolean()
      .default(true)
      .describe("Start with the usual relation types (child of, member of, enemy of, located in…)"),
  })
  .strict();

const EditWorld = z
  .object({ name: z.string().trim().min(1).max(200).optional(), description: z.string().max(5000).optional() })
  .strict();

const RelationTypeInput = z
  .object({
    label: z.string().trim().min(1).max(80).describe('Read from the "from" entity: "child of"'),
    inverseLabel: z.string().trim().min(1).max(80).optional().describe('Read from the "to" entity: "parent of". Defaults to label.'),
    symmetric: z.boolean().optional().describe("Reads the same both ways (enemy of). Stored once per pair."),
    fromTypes: z.array(z.enum(ENTITY_TYPES)).max(5).optional().describe("Entity types allowed as `from`; empty = any"),
    toTypes: z.array(z.enum(ENTITY_TYPES)).max(5).optional().describe("Entity types allowed as `to`; empty = any"),
  })
  .strict();

const NewRelation = z
  .object({
    type: z.string().max(MAX_SLUG).describe("Relation type slug (GET /relation-types)"),
    from: z.string().max(MAX_SLUG).describe("Entity slug the label reads from"),
    to: z.string().max(MAX_SLUG).describe("Entity slug at the other end"),
    note: z.string().max(2000).optional(),
  })
  .strict();

const Involved = z
  .object({
    entity: z.string().max(MAX_SLUG).describe("Entity slug"),
    role: z.string().trim().max(80).optional().describe('What it was in the event: "victor", "site"…'),
  })
  .strict();

const EventFields = {
  title: z.string().trim().min(1).max(200),
  summary: z.string().max(20_000).optional(),
  start: DateInput.describe("When it starts"),
  end: DateInput.nullable().optional().describe("When it ends; null or absent for a single moment"),
  entity: z
    .string()
    .max(MAX_SLUG)
    .nullable()
    .optional()
    .describe("Slug of the `event` entity that tells it at length"),
  entities: z.array(Involved).max(MAX_EVENT_ENTITIES).optional().describe("Entities involved, each with an optional role"),
};
const NewEvent = z.object(EventFields).strict();
const EditEvent = z
  .object({
    ...EventFields,
    title: EventFields.title.optional(),
    start: EventFields.start.optional(),
    entities: EventFields.entities.describe("Replaces the whole list when given"),
  })
  .strict();

const DescribedDateOut = z
  .object({
    year: z.number().int(),
    month: z.number().int().nullable(),
    day: z.number().int().nullable(),
    eraYear: z.number().int(),
    monthName: z.string().nullable(),
    label: z.string(),
    era: z.object({ slug: z.string(), name: z.string(), abbreviation: z.string().nullable() }).nullable(),
  })
  .describe("A date on the world's calendar: absolute year, its era and the year inside it, and a label");

const EventOut = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  start: DescribedDateOut,
  end: DescribedDateOut.nullable(),
  entity: EntityRef.nullable(),
  entities: z.array(EntityRef.extend({ role: z.string() })),
});

const EntityOut = z
  .object({
    id: z.string(),
    type: z.string(),
    slug: z.string(),
    name: z.string(),
    summary: z.string(),
    fields: z.record(z.string(), z.unknown()),
    wikiPage: z
      .object({ id: z.string(), wiki: z.string().optional(), slug: z.string().optional(), title: z.string().optional(), missing: z.boolean().optional() })
      .nullable(),
    mapMarker: z
      .object({
        id: z.string(),
        map: z.string().optional(),
        title: z.string().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        missing: z.boolean().optional(),
      })
      .nullable(),
  })
  .passthrough();

const RelationOut = z.object({
  id: z.string().describe("A lore relation's uuid, or `wiki:<id>` for a kon-wiki page relation"),
  type: z.string(),
  source: z
    .enum(["lore", "wiki"])
    .describe("`lore`: kon-lore's own, removed with delete-relation; `wiki`: a kon-wiki page relation between the two entities' pages, edited in kon-wiki"),
  direction: z.enum(["out", "in"]).describe("`out`: this entity is `from`; `in`: it is `to`"),
  label: z.string().describe("The relation read from this entity"),
  entity: EntityRef.describe("The entity at the other end"),
  note: z.string(),
});

const RelationTypeOut = z.object({
  id: z.string(),
  slug: z.string(),
  label: z.string(),
  inverseLabel: z.string(),
  symmetric: z.boolean(),
  fromTypes: z.array(z.string()),
  toTypes: z.array(z.string()),
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const rowsOf = (r: unknown): Array<Record<string, unknown>> =>
  Array.isArray(r) ? (r as Array<Record<string, unknown>>) : ((r as { rows?: Array<Record<string, unknown>> })?.rows ?? []);

const list = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/** `\`, `%` and `_` taken literally in an ILIKE pattern. */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, (ch) => `\\${ch}`);

function invalid(message: string, issues?: unknown): never {
  throw AppError.validation(message, issues === undefined ? undefined : { issues });
}

function relationTypeOut(t: LoreRelationType) {
  return {
    id: t.id,
    slug: t.slug,
    label: t.label,
    inverseLabel: t.inverseLabel,
    symmetric: t.symmetric,
    fromTypes: t.fromTypes,
    toTypes: t.toTypes,
  };
}

const ref = (e: Pick<LoreEntity, "id" | "slug" | "name" | "type">) => ({ id: e.id, slug: e.slug, name: e.name, type: e.type });

/** An edge of the relation graph with what get-entity and entity-graph print. */
type RelationEdge = LabeledEdge & { type: string; note: string };

const loreEdge = (
  r: { id: string; fromId: string; toId: string; note: string },
  t: { slug: string; label: string; inverseLabel: string; symmetric: boolean }
): RelationEdge => ({
  id: r.id,
  from: r.fromId,
  to: r.toId,
  type: t.slug,
  label: t.label,
  inverseLabel: t.inverseLabel,
  symmetric: t.symmetric,
  note: r.note,
  source: "lore",
});

const dateOf = (year: number, month: number | null, day: number | null): LoreDate => ({ year, month, day });

export function loreOperations(ctx: KonContext): AnyOperation[] {
  // The request's transaction, resolved per request; typed here so rows are typed.
  const db = ctx.db.instance as unknown as PgDatabase<PgQueryResultHKT>;

  // ── Lookups ─────────────────────────────────────────────────────────────────

  async function worldOf(slug: string): Promise<LoreWorld> {
    const [world] = await db.select().from(loreWorlds).where(eq(loreWorlds.slug, slug)).limit(1);
    if (!world) throw AppError.notFound("World not found");
    return world;
  }

  async function entityOf(worldId: string, slug: string): Promise<LoreEntity> {
    const [entity] = await db
      .select()
      .from(loreEntities)
      .where(and(eq(loreEntities.worldId, worldId), eq(loreEntities.slug, slug)))
      .limit(1);
    if (!entity) throw AppError.notFound("Entity not found");
    return entity;
  }

  /** Entities of the world by slug; every slug must exist (422 names the missing ones). */
  async function entitiesBySlug(worldId: string, slugs: string[], what: string): Promise<Map<string, LoreEntity>> {
    const wanted = [...new Set(slugs)];
    if (!wanted.length) return new Map();
    const rows = await db
      .select()
      .from(loreEntities)
      .where(and(eq(loreEntities.worldId, worldId), inArray(loreEntities.slug, wanted)));
    const found = new Map(rows.map((e) => [e.slug, e]));
    const missing = wanted.filter((s) => !found.has(s));
    if (missing.length) invalid(`${what}: no entity ${missing.map((s) => `"${s}"`).join(", ")} in this world`);
    return found;
  }

  async function entitiesById(ids: string[]): Promise<Map<string, LoreEntity>> {
    const wanted = [...new Set(ids)];
    if (!wanted.length) return new Map();
    const rows = await db.select().from(loreEntities).where(inArray(loreEntities.id, wanted));
    return new Map(rows.map((e) => [e.id, e]));
  }

  /** Whether another kon's table is there. Asked first: querying a missing table aborts the request. */
  async function tableExists(name: string): Promise<boolean> {
    const rows = rowsOf(await db.execute(sql`SELECT to_regclass(${name}::text) IS NOT NULL AS ok`));
    return rows[0]?.ok === true;
  }

  async function wikiPageId(input: z.infer<typeof WikiPageInput>): Promise<string> {
    if (!(await tableExists("wiki_pages")) || !(await tableExists("wikis"))) {
      invalid("wikiPage: kon-wiki is not installed, so there is no page to link");
    }
    const rows = rowsOf(
      await db.execute(
        sql`SELECT p.id FROM wiki_pages p JOIN wikis w ON w.id = p.wiki_id WHERE w.slug = ${input.wiki} AND p.slug = ${input.page} LIMIT 1`
      )
    );
    if (!rows[0]) invalid(`wikiPage: no page "${input.page}" in wiki "${input.wiki}"`);
    return String(rows[0].id);
  }

  async function mapMarkerId(input: z.infer<typeof MapMarkerInput>): Promise<string> {
    if (!(await tableExists("map_markers")) || !(await tableExists("game_maps"))) {
      invalid("mapMarker: kon-maps is not installed, so there is no marker to link");
    }
    const rows = rowsOf(
      await db.execute(
        sql`SELECT m.id FROM map_markers m JOIN game_maps g ON g.id = m.map_id WHERE g.slug = ${input.map} AND m.id = ${input.marker} LIMIT 1`
      )
    );
    if (!rows[0]) invalid(`mapMarker: no marker "${input.marker}" on map "${input.map}"`);
    return String(rows[0].id);
  }

  /** The linked wiki pages and markers of these entities, read from kon-wiki and kon-maps if installed. */
  async function linksOf(entities: LoreEntity[]) {
    const pageIds = [...new Set(entities.map((e) => e.wikiPageId).filter((x): x is string => !!x))];
    const markerIds = [...new Set(entities.map((e) => e.mapMarkerId).filter((x): x is string => !!x))];
    const pages = new Map<string, { id: string; wiki: string; slug: string; title: string }>();
    const markers = new Map<string, { id: string; map: string; title: string; x: number; y: number }>();
    if (pageIds.length && (await tableExists("wiki_pages")) && (await tableExists("wikis"))) {
      const rows = rowsOf(
        await db.execute(
          sql`SELECT p.id, p.slug, p.title, w.slug AS wiki FROM wiki_pages p JOIN wikis w ON w.id = p.wiki_id WHERE p.id IN (${list(pageIds)})`
        )
      );
      for (const r of rows) {
        pages.set(String(r.id), { id: String(r.id), wiki: String(r.wiki), slug: String(r.slug), title: String(r.title) });
      }
    }
    if (markerIds.length && (await tableExists("map_markers")) && (await tableExists("game_maps"))) {
      const rows = rowsOf(
        await db.execute(
          sql`SELECT m.id, m.title, m.x, m.y, g.slug AS map FROM map_markers m JOIN game_maps g ON g.id = m.map_id WHERE m.id IN (${list(markerIds)})`
        )
      );
      for (const r of rows) {
        markers.set(String(r.id), { id: String(r.id), map: String(r.map), title: String(r.title), x: Number(r.x), y: Number(r.y) });
      }
    }
    return (e: LoreEntity) => ({
      wikiPage: e.wikiPageId ? (pages.get(e.wikiPageId) ?? { id: e.wikiPageId, missing: true }) : null,
      mapMarker: e.mapMarkerId ? (markers.get(e.mapMarkerId) ?? { id: e.mapMarkerId, missing: true }) : null,
    });
  }

  /**
   * kon-wiki page relations (kon-wiki 1.4) touching these entities, as edges between entities of
   * this world: both pages must be linked to an entity of the world. None when kon-wiki is older
   * or not installed.
   */
  async function wikiEdgesOf(worldId: string, ids: string[], onlyTypes: string[] | null): Promise<RelationEdge[]> {
    if (!ids.length || (onlyTypes && !onlyTypes.length)) return [];
    for (const table of ["wiki_relations", "wiki_relation_types", "wiki_pages"]) {
      if (!(await tableExists(table))) return [];
    }
    const typeFilter = onlyTypes ? sql`AND r.type IN (${list(onlyTypes)})` : sql``;
    const rows = rowsOf(
      await db.execute(sql`
        WITH mine AS (
          SELECT p.wiki_id, p.slug FROM lore_entities e JOIN wiki_pages p ON p.id = e.wiki_page_id
          WHERE e.world_id = ${worldId} AND e.id IN (${list(ids)})
        )
        SELECT r.id, r.type, t.label, t.inverse_label, fe.id AS from_id, te.id AS to_id
        FROM wiki_relations r
        JOIN wiki_relation_types t ON t.wiki_id = r.wiki_id AND t.slug = r.type
        JOIN wiki_pages fp ON fp.wiki_id = r.wiki_id AND fp.slug = r.from_slug
        JOIN wiki_pages tp ON tp.wiki_id = r.wiki_id AND tp.slug = r.to_slug
        JOIN lore_entities fe ON fe.world_id = ${worldId} AND fe.wiki_page_id = fp.id
        JOIN lore_entities te ON te.world_id = ${worldId} AND te.wiki_page_id = tp.id
        WHERE fe.id <> te.id
          AND EXISTS (SELECT 1 FROM mine m WHERE m.wiki_id = r.wiki_id AND (m.slug = r.from_slug OR m.slug = r.to_slug))
          ${typeFilter}
        ORDER BY r.created_at, r.id
        LIMIT ${MAX_EDGES_PER_HOP}`)
    );
    return rows.map((r) => ({
      id: `wiki:${String(r.id)}`,
      from: String(r.from_id),
      to: String(r.to_id),
      type: String(r.type),
      label: String(r.label),
      inverseLabel: String(r.inverse_label),
      symmetric: r.label === r.inverse_label,
      note: "",
      source: "wiki" as const,
    }));
  }

  async function entityOut(e: LoreEntity) {
    const links = await linksOf([e]);
    return {
      id: e.id,
      type: e.type,
      slug: e.slug,
      name: e.name,
      summary: e.summary,
      fields: e.fields ?? {},
      ...links(e),
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    };
  }

  function checkFields(type: EntityType, fields: unknown) {
    const read = FIELD_SCHEMAS[type].safeParse(fields ?? {});
    if (!read.success) invalid(`fields: not valid for a ${type}`, read.error.issues);
    return read.data as Record<string, unknown>;
  }

  async function slugFree(worldId: string, slug: string, except?: string): Promise<void> {
    const [taken] = await db
      .select({ id: loreEntities.id })
      .from(loreEntities)
      .where(and(eq(loreEntities.worldId, worldId), eq(loreEntities.slug, slug)))
      .limit(1);
    if (taken && taken.id !== except) throw AppError.conflict(`An entity with the slug "${slug}" already exists in this world`);
  }

  function dateIn(calendar: Calendar, input: DateInputValue, what: string): LoreDate {
    try {
      return resolveDate(calendar, input, what);
    } catch (err) {
      if (err instanceof DateError) invalid(err.message);
      throw err;
    }
  }

  /** Events with their dates described and the entities they name. */
  async function eventsOut(world: LoreWorld, events: LoreEvent[]) {
    const calendar = readCalendar(world.calendar);
    const ids = events.map((e) => e.id);
    const involved = ids.length
      ? await db.select().from(loreEventEntities).where(inArray(loreEventEntities.eventId, ids))
      : [];
    const entities = await entitiesById([
      ...involved.map((i) => i.entityId),
      ...events.map((e) => e.entityId).filter((x): x is string => !!x),
    ]);
    return events.map((e) => {
      const article = e.entityId ? entities.get(e.entityId) : undefined;
      return {
        id: e.id,
        title: e.title,
        summary: e.summary,
        start: describeDate(calendar, dateOf(e.startYear, e.startMonth, e.startDay)),
        end: e.endYear === null ? null : describeDate(calendar, dateOf(e.endYear, e.endMonth, e.endDay)),
        entity: article ? ref(article) : null,
        entities: involved
          .filter((i) => i.eventId === e.id)
          .map((i) => ({ entity: entities.get(i.entityId), role: i.role }))
          .filter((x): x is { entity: LoreEntity; role: string } => !!x.entity)
          .sort((a, b) => a.entity.name.localeCompare(b.entity.name))
          .map((x) => ({ ...ref(x.entity), role: x.role })),
      };
    });
  }

  async function eventOf(worldId: string, id: string): Promise<LoreEvent> {
    if (!isUuid(id)) throw AppError.notFound("Event not found");
    const [event] = await db
      .select()
      .from(loreEvents)
      .where(and(eq(loreEvents.worldId, worldId), eq(loreEvents.id, id)))
      .limit(1);
    if (!event) throw AppError.notFound("Event not found");
    return event;
  }

  /** The dates, the `event` entity and the involved entities of an event body, checked. */
  async function eventValues(
    world: LoreWorld,
    body: { start?: DateInputValue; end?: DateInputValue | null; entity?: string | null; entities?: z.infer<typeof Involved>[] },
    current?: LoreEvent
  ) {
    const calendar = readCalendar(world.calendar);
    const start = body.start
      ? dateIn(calendar, body.start, "start")
      : dateOf(current!.startYear, current!.startMonth, current!.startDay);
    const end =
      body.end === undefined
        ? current && current.endYear !== null
          ? dateOf(current.endYear, current.endMonth, current.endDay)
          : null
        : body.end === null
          ? null
          : dateIn(calendar, body.end, "end");
    if (end && compareDates(end, start) < 0) invalid("end: the event ends before it starts");

    let entityId: string | null | undefined;
    if (body.entity === null) entityId = null;
    else if (body.entity !== undefined) {
      const article = await entityOf(world.id, body.entity).catch(() => null);
      if (!article) invalid(`entity: no entity "${body.entity}" in this world`);
      if (article.type !== "event") invalid(`entity: "${body.entity}" is a ${article.type}, not an event`);
      entityId = article.id;
    }

    let involved: { entityId: string; role: string }[] | undefined;
    if (body.entities !== undefined) {
      const slugs = body.entities.map((i) => i.entity);
      const repeated = slugs.filter((s, i) => slugs.indexOf(s) !== i);
      if (repeated.length) invalid(`entities: "${repeated[0]}" is listed twice`);
      const found = await entitiesBySlug(world.id, slugs, "entities");
      involved = body.entities.map((i) => ({ entityId: found.get(i.entity)!.id, role: i.role ?? "" }));
    }

    return {
      dates: {
        startYear: start.year,
        startMonth: start.month,
        startDay: start.day,
        endYear: end?.year ?? null,
        endMonth: end?.month ?? null,
        endDay: end?.day ?? null,
      },
      entityId,
      involved,
    };
  }

  async function relationTypeOf(worldId: string, slug: string): Promise<LoreRelationType | null> {
    const [type] = await db
      .select()
      .from(loreRelationTypes)
      .where(and(eq(loreRelationTypes.worldId, worldId), eq(loreRelationTypes.slug, slug)))
      .limit(1);
    return type ?? null;
  }

  const fits = (allowed: string[], type: string) => allowed.length === 0 || allowed.includes(type);

  return [
    // ════════════════════════════════════════════════════════════════════════
    // ENTITY TYPES
    // ════════════════════════════════════════════════════════════════════════

    defineOperation({
      id: "list-entity-types",
      method: "GET",
      route: "/entity-types",
      summary: "List the entity types and their fields",
      description:
        "The five entity types (character, place, faction, item, event) and the typed fields each takes in `fields`: name, kind (text, integer, list, choice), description, length limit and allowed values. Every type also takes `custom` (up to 30 free text/number/yes-no fields). Dates are not fields: they are timeline events. Public.",
      access: "public",
      unpaginated: "Five types, fixed in the kon's code.",
      output: {
        schema: z.object({
          data: z.array(z.object({ type: z.string(), fields: z.array(z.object({ name: z.string(), kind: z.string() }).passthrough()) })),
        }),
      },
      handle: async () => ({
        data: ENTITY_TYPES.map((type) => ({ type, fields: ENTITY_FIELDS[type].map((f) => ({ ...f })) })),
      }),
    }),

    // ════════════════════════════════════════════════════════════════════════
    // WORLDS
    // ════════════════════════════════════════════════════════════════════════

    defineOperation({
      id: "list-worlds",
      method: "GET",
      route: "/worlds",
      summary: "List worlds",
      description: "Every world by name: id, slug, name, description. Read one with get-world for its calendar and counts. Public.",
      access: "public",
      unpaginated: "A site keeps one world or a handful: listed whole for a selector.",
      output: { schema: z.object({ docs: z.array(Row) }) },
      handle: async () => {
        const rows = await db
          .select({
            id: loreWorlds.id,
            slug: loreWorlds.slug,
            name: loreWorlds.name,
            description: loreWorlds.description,
            updatedAt: loreWorlds.updatedAt,
          })
          .from(loreWorlds)
          .orderBy(asc(loreWorlds.name), asc(loreWorlds.id));
        return { docs: rows };
      },
    }),

    defineOperation({
      id: "create-world",
      method: "POST",
      route: "/worlds",
      summary: "Create a world",
      description:
        "Creates a world: `name`, optional `slug` (made from the name), `description` and `calendar` (months with their days, weekdays, eras on an absolute year line; twelve 30-day months and no eras when omitted). It starts with the usual relation types (child of, sibling of, spouse of, member of, leader of, ally of, enemy of, located in, owns, took part in) unless `relationTypes` is false. 409 if the slug is taken, 422 if the calendar is inconsistent (overlapping eras, repeated names). Admin only (or an agent with lore-world:create).",
      access: "session",
      permission: { policy: { resource: LORE_WORLD, action: "create" } },
      input: { body: NewWorld },
      output: { status: 201, schema: z.object({ data: Row }) },
      errors: ["KITSUDEN_E_CONFLICT"],
      handle: async ({ body }) => {
        const slug = body.slug ?? slugOf(body.name);
        if (!SLUG.test(slug)) invalid("slug: give one; the name makes no usable slug");
        const calendar: Calendar = body.calendar
          ? { months: body.calendar.months, weekdays: body.calendar.weekdays, eras: sortEras(body.calendar.eras.map((e) => ({ ...e, abbreviation: e.abbreviation ?? null, endYear: e.endYear ?? null }))) }
          : DEFAULT_CALENDAR;
        const issues = calendarIssues(calendar);
        if (issues.length) invalid(`calendar: ${issues[0]}`, issues);

        const [taken] = await db.select({ id: loreWorlds.id }).from(loreWorlds).where(eq(loreWorlds.slug, slug)).limit(1);
        if (taken) throw AppError.conflict(`A world with the slug "${slug}" already exists`);

        const [world] = await db
          .insert(loreWorlds)
          .values({ slug, name: body.name, description: body.description ?? "", calendar })
          .returning();
        if (body.relationTypes) {
          await db.insert(loreRelationTypes).values(DEFAULT_RELATION_TYPES.map((t) => ({ ...t, worldId: world.id })));
        }
        return { data: world };
      },
    }),

    defineOperation({
      id: "get-world",
      method: "GET",
      route: "/worlds/:world",
      summary: "Read a world with its calendar and counts",
      description:
        "The world, its calendar (`months` with their days, `weekdays`, `eras` sorted by start year, each with `startYear` and `endYear` on the absolute year line, `endYear` null while it lasts) and how many entities of each type, relations and timeline events it holds. Public.",
      access: "public",
      input: { params: WorldParam },
      output: {
        schema: z.object({
          data: Row,
          counts: z.object({
            entities: z.record(z.string(), z.number().int()),
            relations: z.number().int(),
            events: z.number().int(),
          }),
        }),
      },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        const world = await worldOf(params.world);
        const byType = await db
          .select({ type: loreEntities.type, n: count() })
          .from(loreEntities)
          .where(eq(loreEntities.worldId, world.id))
          .groupBy(loreEntities.type);
        const [{ n: relations }] = await db.select({ n: count() }).from(loreRelations).where(eq(loreRelations.worldId, world.id));
        const [{ n: events }] = await db.select({ n: count() }).from(loreEvents).where(eq(loreEvents.worldId, world.id));
        const entities = Object.fromEntries(ENTITY_TYPES.map((t) => [t, 0])) as Record<string, number>;
        for (const r of byType) entities[r.type] = Number(r.n);
        return {
          data: { ...world, calendar: readCalendar(world.calendar) },
          counts: { entities, relations: Number(relations), events: Number(events) },
        };
      },
    }),

    defineOperation({
      id: "update-world",
      method: "PATCH",
      route: "/worlds/:world",
      summary: "Rename or describe a world",
      description: "Changes `name` and/or `description`. The slug and the calendar do not change here (the calendar: set-calendar). Admin only.",
      access: "session",
      permission: { policy: { resource: LORE_WORLD, action: "update" } },
      input: { params: WorldParam, body: EditWorld },
      output: { schema: z.object({ data: Row }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params, body }) => {
        const world = await worldOf(params.world);
        const [updated] = await db
          .update(loreWorlds)
          .set({ ...body, updatedAt: new Date() })
          .where(eq(loreWorlds.id, world.id))
          .returning();
        return { data: updated };
      },
    }),

    defineOperation({
      id: "delete-world",
      method: "DELETE",
      route: "/worlds/:world",
      summary: "Delete a world and everything in it",
      description:
        "Deletes the world with all its entities, relations, relation types and timeline events. Cannot be undone. Linked kon-wiki pages and kon-maps markers are not touched. Admin only.",
      access: "session",
      permission: { policy: { resource: LORE_WORLD, action: "delete" } },
      input: { params: WorldParam },
      output: { status: 204 },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        const world = await worldOf(params.world);
        await db.delete(loreWorlds).where(eq(loreWorlds.id, world.id));
        return null;
      },
    }),

    defineOperation({
      id: "set-calendar",
      method: "PUT",
      route: "/worlds/:world/calendar",
      summary: "Set a world's calendar: months, weekdays and eras",
      description:
        "Replaces the calendar: `months` (1-24, in order, each with its `days`), `weekdays` and `eras` (slug, name, abbreviation, `startYear`, `endYear` or null while it lasts, on one absolute year line; eras may not overlap and only the last may be open). Events keep their absolute years, so redrawing eras never moves an event; their era is derived when read. 422 if the calendar is inconsistent; 409 if an event's month or day would no longer exist (it lists them). Admin only.",
      access: "session",
      permission: { policy: { resource: LORE_WORLD, action: "update" } },
      sensitive: true,
      input: { params: WorldParam, body: CalendarInput },
      output: { schema: z.object({ data: Row }) },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async ({ params, body }) => {
        const world = await worldOf(params.world);
        const calendar: Calendar = {
          months: body.months,
          weekdays: body.weekdays,
          eras: sortEras(body.eras.map((e) => ({ ...e, abbreviation: e.abbreviation ?? null, endYear: e.endYear ?? null }))),
        };
        const issues = calendarIssues(calendar);
        if (issues.length) invalid(`calendar: ${issues[0]}`, issues);

        // Only events with a month can stop fitting: fewer months, or a shorter month.
        const dated = await db
          .select({
            title: loreEvents.title,
            startMonth: loreEvents.startMonth,
            startDay: loreEvents.startDay,
            endMonth: loreEvents.endMonth,
            endDay: loreEvents.endDay,
          })
          .from(loreEvents)
          .where(and(eq(loreEvents.worldId, world.id), sql`(${loreEvents.startMonth} IS NOT NULL OR ${loreEvents.endMonth} IS NOT NULL)`));
        const broken = dated.filter(
          (e) =>
            !fitsCalendar(calendar, { month: e.startMonth, day: e.startDay }) ||
            !fitsCalendar(calendar, { month: e.endMonth, day: e.endDay })
        );
        if (broken.length) {
          throw AppError.conflict(
            `${broken.length} event(s) would fall on a month or day this calendar does not have: ${broken
              .slice(0, 10)
              .map((e) => `"${e.title}"`)
              .join(", ")}. Change their dates first.`,
            { events: broken.slice(0, 50).map((e) => e.title) }
          );
        }

        const [updated] = await db
          .update(loreWorlds)
          .set({ calendar, updatedAt: new Date() })
          .where(eq(loreWorlds.id, world.id))
          .returning();
        return { data: updated };
      },
    }),

    // ════════════════════════════════════════════════════════════════════════
    // RELATION TYPES
    // ════════════════════════════════════════════════════════════════════════

    defineOperation({
      id: "list-relation-types",
      method: "GET",
      route: "/worlds/:world/relation-types",
      summary: "List a world's relation types",
      description:
        "The relation types of a world: slug, `label` (read from the `from` entity, \"child of\"), `inverseLabel` (read from the `to` entity, \"parent of\"), `symmetric`, and the entity types allowed at each end (`fromTypes`, `toTypes`; empty = any). Public.",
      access: "public",
      unpaginated: "The kinds of relation of one world: a few dozen at most.",
      input: { params: WorldParam },
      output: { schema: z.object({ data: z.array(RelationTypeOut) }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        const world = await worldOf(params.world);
        const rows = await db
          .select()
          .from(loreRelationTypes)
          .where(eq(loreRelationTypes.worldId, world.id))
          .orderBy(asc(loreRelationTypes.slug));
        return { data: rows.map(relationTypeOut) };
      },
    }),

    defineOperation({
      id: "save-relation-type",
      method: "PUT",
      route: "/worlds/:world/relation-types/:slug",
      summary: "Create or change a relation type",
      description:
        "Upsert by slug: 201 when it creates the type, 200 when it changes it. `label` reads from the `from` entity, `inverseLabel` (default: label) from the `to` entity. A `symmetric` type reads the same both ways and needs the same `fromTypes` and `toTypes`. 409 when the change would contradict relations already stored (switching `symmetric`, or narrowing the allowed types under existing relations). Admin only.",
      access: "session",
      permission: { policy: { resource: LORE_WORLD, action: "update" } },
      input: { params: TypeParam, body: RelationTypeInput },
      output: {
        schema: z.object({ data: RelationTypeOut }),
        otherStatuses: [201 as const],
        description: "Changed (200) or created (201)",
      },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async ({ params, body }, { c }) => {
        if (!SLUG.test(params.slug)) invalid("slug: lowercase letters, numbers and hyphens");
        const world = await worldOf(params.world);
        const existing = await relationTypeOf(world.id, params.slug);
        const next = {
          label: body.label,
          inverseLabel: body.inverseLabel ?? body.label,
          symmetric: body.symmetric ?? existing?.symmetric ?? false,
          fromTypes: [...new Set(body.fromTypes ?? existing?.fromTypes ?? [])],
          toTypes: [...new Set(body.toTypes ?? existing?.toTypes ?? [])],
        };
        if (next.symmetric) {
          const same = [...next.fromTypes].sort().join() === [...next.toTypes].sort().join();
          if (!same) invalid("a symmetric relation type needs the same fromTypes and toTypes");
          if (next.inverseLabel !== next.label) invalid("a symmetric relation type reads the same both ways: inverseLabel must equal label");
        }

        if (existing) {
          const [{ n: used }] = await db.select({ n: count() }).from(loreRelations).where(eq(loreRelations.typeId, existing.id));
          if (Number(used) > 0) {
            if (next.symmetric !== existing.symmetric) {
              throw AppError.conflict(`"${existing.slug}" has ${used} relation(s): it cannot switch between symmetric and directed`);
            }
            const textArray = (v: string[]) => (v.length ? sql`ARRAY[${list(v)}]::text[]` : sql`ARRAY[]::text[]`);
            const rows = rowsOf(
              await db.execute(sql`
                SELECT count(*)::int AS n FROM lore_relations r
                JOIN lore_entities a ON a.id = r.from_id
                JOIN lore_entities b ON b.id = r.to_id
                WHERE r.type_id = ${existing.id}
                  AND ((cardinality(${textArray(next.fromTypes)}) > 0 AND NOT a.type = ANY(${textArray(next.fromTypes)}))
                    OR (cardinality(${textArray(next.toTypes)}) > 0 AND NOT b.type = ANY(${textArray(next.toTypes)})))`)
            );
            const breaking = Number(rows[0]?.n ?? 0);
            if (breaking > 0) {
              throw AppError.conflict(`${breaking} relation(s) of "${existing.slug}" join entity types the new fromTypes/toTypes leave out`);
            }
          }
          const [updated] = await db.update(loreRelationTypes).set(next).where(eq(loreRelationTypes.id, existing.id)).returning();
          return c.json({ data: relationTypeOut(updated) }, 200);
        }
        const [created] = await db
          .insert(loreRelationTypes)
          .values({ ...next, worldId: world.id, slug: params.slug })
          .returning();
        return c.json({ data: relationTypeOut(created) }, 201);
      },
    }),

    defineOperation({
      id: "delete-relation-type",
      method: "DELETE",
      route: "/worlds/:world/relation-types/:slug",
      summary: "Delete an unused relation type",
      description: "Deletes a relation type no relation uses. 409 while relations use it: delete or retype them first. Admin only.",
      access: "session",
      permission: { policy: { resource: LORE_WORLD, action: "delete" } },
      input: { params: TypeParam },
      output: { status: 204 },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async ({ params }) => {
        const world = await worldOf(params.world);
        const type = await relationTypeOf(world.id, params.slug);
        if (!type) throw AppError.notFound("Relation type not found");
        const [{ n }] = await db.select({ n: count() }).from(loreRelations).where(eq(loreRelations.typeId, type.id));
        if (Number(n) > 0) throw AppError.conflict(`"${type.slug}" is used by ${n} relation(s)`);
        await db.delete(loreRelationTypes).where(eq(loreRelationTypes.id, type.id));
        return null;
      },
    }),

    // ════════════════════════════════════════════════════════════════════════
    // ENTITIES
    // ════════════════════════════════════════════════════════════════════════

    defineOperation({
      id: "list-entities",
      method: "GET",
      route: "/worlds/:world/entities",
      summary: "List the entities of a world",
      description:
        "Entities by name: id, type, slug, name, summary, fields, and their linked wiki page and map marker resolved as in get-entity (`missing: true` when the page or marker was deleted). `type` keeps one type, `q` matches words in the name. `limit` (1-200, default 50) and `offset` page them; `total` counts every match and `hasMore` says whether another page follows. Public.",
      access: "public",
      input: {
        params: WorldParam,
        query: z.object({
          type: z.enum(ENTITY_TYPES).optional(),
          q: z.string().max(100).optional().describe("Words in the name"),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          offset: z.coerce.number().int().min(0).default(0),
        }),
      },
      output: { schema: z.object({ docs: z.array(Row), total: z.number().int(), hasMore: z.boolean() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params, query }) => {
        const world = await worldOf(params.world);
        const where: SQL[] = [eq(loreEntities.worldId, world.id)];
        if (query.type) where.push(eq(loreEntities.type, query.type));
        if (query.q?.trim()) where.push(ilike(loreEntities.name, `%${escapeLike(query.q.trim())}%`));
        const rows = await db
          .select()
          .from(loreEntities)
          .where(and(...where))
          .orderBy(asc(loreEntities.name), asc(loreEntities.id))
          .limit(query.limit + 1)
          .offset(query.offset);
        const [{ n }] = await db.select({ n: count() }).from(loreEntities).where(and(...where));
        const page = rows.slice(0, query.limit);
        const links = await linksOf(page);
        return {
          docs: page.map((e) => ({ ...e, fields: e.fields ?? {}, ...links(e) })),
          total: Number(n),
          hasMore: rows.length > query.limit,
        };
      },
    }),

    defineOperation({
      id: "create-entity",
      method: "POST",
      route: "/worlds/:world/entities",
      summary: "Create an entity: a character, place, faction, item or event",
      description:
        "Creates an entity of `type` with `name`, optional `slug` (made from the name), `summary` and `fields` (the type's own fields; see list-entity-types). `wikiPage` ({ wiki, page }) links a kon-wiki page and `mapMarker` ({ map, marker }) a kon-maps marker; both must exist. 409 if the slug is taken in the world, 422 if a field or a link is not valid. Team (admin/editor), or an agent with lore:create.",
      access: "session",
      permission: { policy: { resource: LORE, action: "create" } },
      input: { params: WorldParam, body: CreateEntity },
      output: { status: 201, schema: z.object({ data: EntityOut }) },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async ({ params, body: rawBody }) => {
        const body = rawBody as {
          type: EntityType;
          name: string;
          slug?: string;
          summary?: string;
          fields?: Record<string, unknown>;
          wikiPage?: z.infer<typeof WikiPageInput> | null;
          mapMarker?: z.infer<typeof MapMarkerInput> | null;
        };
        const world = await worldOf(params.world);
        const slug = body.slug ?? slugOf(body.name);
        if (!SLUG.test(slug)) invalid("slug: give one; the name makes no usable slug");
        await slugFree(world.id, slug);
        const fields = checkFields(body.type, body.fields);
        const wikiPage = body.wikiPage ? await wikiPageId(body.wikiPage) : null;
        const mapMarker = body.mapMarker ? await mapMarkerId(body.mapMarker) : null;
        const [entity] = await db
          .insert(loreEntities)
          .values({
            worldId: world.id,
            type: body.type,
            slug,
            name: body.name,
            summary: body.summary ?? "",
            fields,
            wikiPageId: wikiPage,
            mapMarkerId: mapMarker,
          })
          .returning();
        return { data: await entityOut(entity) };
      },
    }),

    defineOperation({
      id: "get-entity",
      method: "GET",
      route: "/worlds/:world/entities/:slug",
      summary: "Read an entity with its relations",
      description:
        "The entity (type, fields, summary), its linked wiki page ({ id, wiki, slug, title }) and map marker ({ id, map, title, x, y }) — `missing: true` when the page or marker was deleted — and every relation it is part of, each read from this entity — kon-lore's own (`source: \"lore\"`) and, when this entity and the other are linked to pages of one wiki, kon-wiki's page relations between them (`source: \"wiki\"`, edited in kon-wiki; one that repeats a lore relation is listed once): `direction` out uses the type's label (\"child of\"), in uses its inverse (\"parent of\"). Its timeline: list-timeline with `entity`. Public.",
      access: "public",
      input: { params: EntityParam },
      output: { schema: z.object({ data: EntityOut, relations: z.array(RelationOut) }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        const world = await worldOf(params.world);
        const entity = await entityOf(world.id, params.slug);
        const rows = await db
          .select({ relation: loreRelations, type: loreRelationTypes })
          .from(loreRelations)
          .innerJoin(loreRelationTypes, eq(loreRelationTypes.id, loreRelations.typeId))
          .where(or(eq(loreRelations.fromId, entity.id), eq(loreRelations.toId, entity.id)))
          .limit(MAX_EDGES_PER_HOP);
        const edges = dropWikiDuplicates([
          ...rows.map(({ relation, type }) => loreEdge(relation, type)),
          ...(await wikiEdgesOf(world.id, [entity.id], null)),
        ]);
        const others = await entitiesById(edges.map((e) => (e.from === entity.id ? e.to : e.from)));
        const relations = edges
          .map((e) => {
            const out = e.from === entity.id;
            const other = others.get(out ? e.to : e.from);
            if (!other) return null;
            return {
              id: e.id,
              type: e.type,
              source: e.source,
              direction: out ? ("out" as const) : ("in" as const),
              label: out || e.symmetric ? e.label : e.inverseLabel,
              entity: ref(other),
              note: e.note,
            };
          })
          .filter((r): r is NonNullable<typeof r> => r !== null)
          .sort((a, b) => a.label.localeCompare(b.label) || a.entity.name.localeCompare(b.entity.name));
        return { data: await entityOut(entity), relations };
      },
    }),

    defineOperation({
      id: "update-entity",
      method: "PATCH",
      route: "/worlds/:world/entities/:slug",
      summary: "Change an entity",
      description:
        "Changes `name`, `slug`, `summary`, links and `fields`. `fields` merges: a key set to null is removed, a key left out is kept (the same one level down in `custom`), and the result must be valid for the entity's type, which never changes. `wikiPage`/`mapMarker` null unlink. 409 if the new slug is taken. Team (admin/editor), or an agent with lore:update.",
      access: "session",
      permission: { policy: { resource: LORE, action: "update" } },
      input: { params: EntityParam, body: EditEntity },
      output: { schema: z.object({ data: EntityOut }) },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async ({ params, body }) => {
        const world = await worldOf(params.world);
        const entity = await entityOf(world.id, params.slug);
        const change: Partial<typeof loreEntities.$inferInsert> = { updatedAt: new Date() };
        if (body.name !== undefined) change.name = body.name;
        if (body.summary !== undefined) change.summary = body.summary;
        if (body.slug !== undefined && body.slug !== entity.slug) {
          await slugFree(world.id, body.slug, entity.id);
          change.slug = body.slug;
        }
        if (body.fields !== undefined) change.fields = checkFields(entity.type, mergeFields(entity.fields ?? {}, body.fields));
        if (body.wikiPage !== undefined) change.wikiPageId = body.wikiPage ? await wikiPageId(body.wikiPage) : null;
        if (body.mapMarker !== undefined) change.mapMarkerId = body.mapMarker ? await mapMarkerId(body.mapMarker) : null;
        const [updated] = await db.update(loreEntities).set(change).where(eq(loreEntities.id, entity.id)).returning();
        return { data: await entityOut(updated) };
      },
    }),

    defineOperation({
      id: "delete-entity",
      method: "DELETE",
      route: "/worlds/:world/entities/:slug",
      summary: "Delete an entity",
      description:
        "Deletes the entity and its relations, and takes it off every timeline event that named it (an event it told at length keeps its date and loses the link). Linked wiki pages and map markers are not touched. Team (admin/editor), or an agent with lore:delete.",
      access: "session",
      permission: { policy: { resource: LORE, action: "delete" } },
      input: { params: EntityParam },
      output: { status: 204 },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        const world = await worldOf(params.world);
        const entity = await entityOf(world.id, params.slug);
        await db.delete(loreEntities).where(eq(loreEntities.id, entity.id));
        return null;
      },
    }),

    defineOperation({
      id: "entity-graph",
      method: "GET",
      route: "/worlds/:world/entities/:slug/graph",
      summary: "Read the relation graph around an entity",
      description: `Nodes and edges reachable from the entity in up to \`depth\` hops (1-${MAX_GRAPH_DEPTH}, default 1), following relations in both directions: kon-lore's own and, between entities linked to pages of one wiki, kon-wiki's page relations (\`source: "wiki"\`). \`types\` (comma-separated relation type slugs, lore or wiki) follows only those. Each node carries its \`depth\` (0 = the entity); each edge its \`from\`, \`to\`, type slug, \`label\` and \`inverseLabel\`. At most ${MAX_GRAPH_NODES} nodes: \`truncated\` says some were left out. Public.`,
      access: "public",
      input: {
        params: EntityParam,
        query: z.object({
          depth: z.coerce.number().int().min(1).max(MAX_GRAPH_DEPTH).default(1),
          types: z.string().max(1000).optional().describe("Only these relation types: slugs, comma-separated"),
        }),
      },
      output: {
        schema: z.object({
          root: z.string(),
          depth: z.number().int(),
          nodes: z.array(EntityRef.extend({ depth: z.number().int() })),
          edges: z.array(
            z.object({
              id: z.string(),
              from: z.string(),
              to: z.string(),
              type: z.string(),
              label: z.string(),
              source: z.enum(["lore", "wiki"]),
              inverseLabel: z.string(),
              symmetric: z.boolean(),
            })
          ),
          truncated: z.boolean(),
        }),
      },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params, query }) => {
        const world = await worldOf(params.world);
        const entity = await entityOf(world.id, params.slug);
        const types = await db.select().from(loreRelationTypes).where(eq(loreRelationTypes.worldId, world.id));
        const typesById = new Map(types.map((t) => [t.id, t]));
        const only = query.types
          ? query.types.split(",").map((s) => s.trim()).filter(Boolean)
          : null;
        const followed = only ? types.filter((t) => only.includes(t.slug)).map((t) => t.id) : null;

        let cut = false;
        const walk = await walkGraph<RelationEdge>(entity.id, query.depth, async (ids) => {
          const wiki = await wikiEdgesOf(world.id, ids, only);
          if (wiki.length === MAX_EDGES_PER_HOP) cut = true;
          if (followed && !followed.length) return wiki;
          const where = [
            eq(loreRelations.worldId, world.id),
            or(inArray(loreRelations.fromId, ids), inArray(loreRelations.toId, ids))!,
          ];
          if (followed) where.push(inArray(loreRelations.typeId, followed));
          const rows = await db
            .select()
            .from(loreRelations)
            .where(and(...where))
            .orderBy(asc(loreRelations.createdAt), asc(loreRelations.id))
            .limit(MAX_EDGES_PER_HOP);
          if (rows.length === MAX_EDGES_PER_HOP) cut = true;
          return [...rows.map((r) => loreEdge(r, typesById.get(r.typeId)!)), ...wiki];
        });
        const nodes = await entitiesById([...walk.depths.keys()]);
        return {
          root: entity.id,
          depth: query.depth,
          nodes: [...walk.depths.entries()]
            .map(([id, depth]) => {
              const e = nodes.get(id);
              return e ? { ...ref(e), depth } : null;
            })
            .filter((n): n is NonNullable<typeof n> => n !== null)
            .sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name)),
          edges: dropWikiDuplicates(walk.edges).map((e) => ({
            id: e.id,
            from: e.from,
            to: e.to,
            type: e.type,
            source: e.source,
            label: e.label,
            inverseLabel: e.inverseLabel,
            symmetric: e.symmetric,
          })),
          truncated: walk.truncated || cut,
        };
      },
    }),

    // ════════════════════════════════════════════════════════════════════════
    // RELATIONS
    // ════════════════════════════════════════════════════════════════════════

    defineOperation({
      id: "create-relation",
      method: "POST",
      route: "/worlds/:world/relations",
      summary: "Relate two entities",
      description:
        "Creates a relation of `type` (a relation type slug) from entity `from` to entity `to` (slugs), with an optional `note`. The type's label reads from `from` (\"Ysolde\" child of \"Aldric\"). A symmetric type is stored once per pair, whichever order it is given in. 422 if the type or an entity does not exist, an entity relates to itself, or an entity type is not allowed by the relation type; 409 if the relation already exists. Team (admin/editor), or an agent with lore:create.",
      access: "session",
      permission: { policy: { resource: LORE, action: "create" } },
      input: { params: WorldParam, body: NewRelation },
      output: {
        status: 201,
        schema: z.object({
          data: z.object({
            id: z.string(),
            type: z.string(),
            label: z.string(),
            inverseLabel: z.string(),
            from: EntityRef,
            to: EntityRef,
            note: z.string(),
          }),
        }),
      },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async ({ params, body }) => {
        const world = await worldOf(params.world);
        const type = await relationTypeOf(world.id, body.type);
        if (!type) invalid(`type: no relation type "${body.type}" in this world`);
        if (body.from === body.to) invalid("an entity cannot be related to itself");
        const found = await entitiesBySlug(world.id, [body.from, body.to], "relation");
        let from = found.get(body.from)!;
        let to = found.get(body.to)!;
        if (type.symmetric) {
          const ok =
            (fits(type.fromTypes, from.type) && fits(type.toTypes, to.type)) ||
            (fits(type.fromTypes, to.type) && fits(type.toTypes, from.type));
          if (!ok) invalid(`"${type.slug}" does not relate a ${from.type} and a ${to.type}`);
          // One row per pair: the lower id is always `from`.
          if (from.id > to.id) [from, to] = [to, from];
        } else {
          if (!fits(type.fromTypes, from.type)) invalid(`"${type.slug}" cannot start at a ${from.type} (allowed: ${type.fromTypes.join(", ")})`);
          if (!fits(type.toTypes, to.type)) invalid(`"${type.slug}" cannot end at a ${to.type} (allowed: ${type.toTypes.join(", ")})`);
        }
        const [exists] = await db
          .select({ id: loreRelations.id })
          .from(loreRelations)
          .where(and(eq(loreRelations.typeId, type.id), eq(loreRelations.fromId, from.id), eq(loreRelations.toId, to.id)))
          .limit(1);
        if (exists) throw AppError.conflict("That relation already exists");
        const [relation] = await db
          .insert(loreRelations)
          .values({ worldId: world.id, typeId: type.id, fromId: from.id, toId: to.id, note: body.note ?? "" })
          .returning();
        return {
          data: {
            id: relation.id,
            type: type.slug,
            label: type.label,
            inverseLabel: type.inverseLabel,
            from: ref(from),
            to: ref(to),
            note: relation.note,
          },
        };
      },
    }),

    defineOperation({
      id: "delete-relation",
      method: "DELETE",
      route: "/worlds/:world/relations/:id",
      summary: "Remove a relation",
      description: "Deletes one relation by id (get-entity and entity-graph return it). The entities stay. Team (admin/editor), or an agent with lore:delete.",
      access: "session",
      permission: { policy: { resource: LORE, action: "delete" } },
      input: { params: IdParam },
      output: { status: 204 },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        const world = await worldOf(params.world);
        if (!isUuid(params.id)) throw AppError.notFound("Relation not found");
        const gone = await db
          .delete(loreRelations)
          .where(and(eq(loreRelations.worldId, world.id), eq(loreRelations.id, params.id)))
          .returning({ id: loreRelations.id });
        if (!gone.length) throw AppError.notFound("Relation not found");
        return null;
      },
    }),

    // ════════════════════════════════════════════════════════════════════════
    // TIMELINE
    // ════════════════════════════════════════════════════════════════════════

    defineOperation({
      id: "list-timeline",
      method: "GET",
      route: "/worlds/:world/timeline",
      summary: "Read a world's timeline",
      description:
        "Timeline events in calendar order (year, month, day; an event without a month first in its year). Each has `start` and `end` described on the world's calendar (absolute `year`, its `era`, `eraYear` inside the era, `monthName`, a `label` such as \"4 Frostfall, 12 TA\"), the `event` entity that tells it, and the entities involved with their role. Filters: `entity` (slug: events naming it or told by it), `era` (slug: events overlapping it), `from`/`to` (absolute years: events overlapping that range). `limit` (1-500, default 100) and `offset` page them; `hasMore` says whether another page follows. Public.",
      access: "public",
      input: {
        params: WorldParam,
        query: z.object({
          entity: z.string().max(MAX_SLUG).optional().describe("Entity slug"),
          era: z.string().max(MAX_SLUG).optional().describe("Era slug"),
          from: z.coerce.number().int().optional().describe("First absolute year"),
          to: z.coerce.number().int().optional().describe("Last absolute year"),
          limit: z.coerce.number().int().min(1).max(500).default(100),
          offset: z.coerce.number().int().min(0).default(0),
        }),
      },
      output: { schema: z.object({ docs: z.array(EventOut), hasMore: z.boolean() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params, query }) => {
        const world = await worldOf(params.world);
        const calendar = readCalendar(world.calendar);
        const where: SQL[] = [eq(loreEvents.worldId, world.id)];

        let low = query.from ?? -Infinity;
        let high = query.to ?? Infinity;
        if (query.era) {
          const era = calendar.eras.find((e) => e.slug === query.era);
          if (!era) throw AppError.notFound(`No era "${query.era}" in this world's calendar`);
          low = Math.max(low, era.startYear);
          high = Math.min(high, era.endYear ?? Infinity);
        }
        if (Number.isFinite(high)) where.push(sql`${loreEvents.startYear} <= ${high}`);
        if (Number.isFinite(low)) where.push(sql`coalesce(${loreEvents.endYear}, ${loreEvents.startYear}) >= ${low}`);
        if (query.entity) {
          const entity = await entityOf(world.id, query.entity);
          where.push(
            or(
              eq(loreEvents.entityId, entity.id),
              inArray(
                loreEvents.id,
                db.select({ id: loreEventEntities.eventId }).from(loreEventEntities).where(eq(loreEventEntities.entityId, entity.id))
              )
            )!
          );
        }

        const rows = await db
          .select()
          .from(loreEvents)
          .where(and(...where))
          .orderBy(
            asc(loreEvents.startYear),
            sql`coalesce(${loreEvents.startMonth}, 0)`,
            sql`coalesce(${loreEvents.startDay}, 0)`,
            asc(loreEvents.title),
            asc(loreEvents.id)
          )
          .limit(query.limit + 1)
          .offset(query.offset);
        const docs = await eventsOut(world, rows.slice(0, query.limit));
        return { docs, hasMore: rows.length > query.limit };
      },
    }),

    defineOperation({
      id: "create-event",
      method: "POST",
      route: "/worlds/:world/timeline",
      summary: "Add an event to a world's timeline",
      description:
        "Adds an event with `title`, `summary`, `start` and optional `end`. A date is { year, month?, day?, era? }: with `era` the year counts inside that era (1 = its first year), without it the year is absolute; `month` is a number or the month's name; a day needs its month. `entity` names the `event` entity that tells it at length; `entities` lists those involved ({ entity, role }). 422 if a date does not exist in the calendar, the end is before the start, or an entity is unknown. Team (admin/editor), or an agent with lore:create.",
      access: "session",
      permission: { policy: { resource: LORE, action: "create" } },
      input: { params: WorldParam, body: NewEvent },
      output: { status: 201, schema: z.object({ data: EventOut }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params, body }) => {
        const world = await worldOf(params.world);
        const values = await eventValues(world, body);
        const [event] = await db
          .insert(loreEvents)
          .values({
            worldId: world.id,
            title: body.title,
            summary: body.summary ?? "",
            ...values.dates,
            entityId: values.entityId ?? null,
          })
          .returning();
        if (values.involved?.length) {
          await db.insert(loreEventEntities).values(values.involved.map((i) => ({ ...i, eventId: event.id })));
        }
        const [out] = await eventsOut(world, [event]);
        return { data: out };
      },
    }),

    defineOperation({
      id: "get-event",
      method: "GET",
      route: "/worlds/:world/timeline/:id",
      summary: "Read one timeline event",
      description: "One event, described as in list-timeline. Public.",
      access: "public",
      input: { params: IdParam },
      output: { schema: z.object({ data: EventOut }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        const world = await worldOf(params.world);
        const event = await eventOf(world.id, params.id);
        const [out] = await eventsOut(world, [event]);
        return { data: out };
      },
    }),

    defineOperation({
      id: "update-event",
      method: "PATCH",
      route: "/worlds/:world/timeline/:id",
      summary: "Change a timeline event",
      description:
        "Changes any of `title`, `summary`, `start`, `end` (null: a single moment), `entity` (null unlinks) and `entities` (replaces the whole list). Dates are checked as in create-event. Team (admin/editor), or an agent with lore:update.",
      access: "session",
      permission: { policy: { resource: LORE, action: "update" } },
      input: { params: IdParam, body: EditEvent },
      output: { schema: z.object({ data: EventOut }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params, body }) => {
        const world = await worldOf(params.world);
        const event = await eventOf(world.id, params.id);
        const values = await eventValues(world, body, event);
        const [updated] = await db
          .update(loreEvents)
          .set({
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.summary !== undefined ? { summary: body.summary } : {}),
            ...values.dates,
            ...(values.entityId !== undefined ? { entityId: values.entityId } : {}),
            updatedAt: new Date(),
          })
          .where(eq(loreEvents.id, event.id))
          .returning();
        if (values.involved) {
          await db.delete(loreEventEntities).where(eq(loreEventEntities.eventId, event.id));
          if (values.involved.length) {
            await db.insert(loreEventEntities).values(values.involved.map((i) => ({ ...i, eventId: event.id })));
          }
        }
        const [out] = await eventsOut(world, [updated]);
        return { data: out };
      },
    }),

    defineOperation({
      id: "delete-event",
      method: "DELETE",
      route: "/worlds/:world/timeline/:id",
      summary: "Delete a timeline event",
      description: "Deletes the event. The entities it named stay. Team (admin/editor), or an agent with lore:delete.",
      access: "session",
      permission: { policy: { resource: LORE, action: "delete" } },
      input: { params: IdParam },
      output: { status: 204 },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        const world = await worldOf(params.world);
        const event = await eventOf(world.id, params.id);
        await db.delete(loreEvents).where(eq(loreEvents.id, event.id));
        return null;
      },
    }),
  ];
}

export function createKonLore(ctx: KonContext): Hono {
  return operationsRouter(KON_ID, loreOperations(ctx), ctx);
}
