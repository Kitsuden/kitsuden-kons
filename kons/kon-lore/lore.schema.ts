import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { Calendar, EntityFields, EntityType, Visibility } from "./lore.engine.js";

/**
 * Lore — worlds, typed entities, typed relations and a timeline
 * ============================================================================
 *
 * EDITORIAL content, like kon-wiki and kon-maps: the team writes it and everyone reads it, except
 * what the team keeps to itself (`visibility: "team"`, drafts). No owner columns and no row
 * security: the routes apply that rule (lore.routes.ts), there is nothing personal to isolate.
 *
 * Every row hangs off a WORLD, and slugs are unique inside their world, not across the
 * installation: two worlds can each have a "capital". Deleting a world deletes everything in it
 * (ON DELETE CASCADE); deleting an entity deletes its relations and its place in events.
 *
 * Links to the other kons are plain ids with NO foreign key: `wiki_page_id` (kon-wiki's
 * `wiki_pages.id`) and `map_marker_id` (kon-maps' `map_markers.id`). Those kons may not be
 * installed, and a kon never owns another kon's table. The routes check the id exists when it
 * is set; a page or marker deleted later reads back as `missing`.
 */

export const loreWorlds = pgTable(
  "lore_worlds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").default("").notNull(),
    /** Months, weekdays and eras (lore.engine.ts → Calendar). */
    calendar: jsonb("calendar").$type<Calendar>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("lore_worlds_slug_idx").on(t.slug)]
);

export const loreEntities = pgTable(
  "lore_entities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    worldId: uuid("world_id").notNull(),
    /** character | place | faction | item | event (a CHECK in the migration). */
    type: text("type").$type<EntityType>().notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    summary: text("summary").default("").notNull(),
    /** The type's own fields, validated by lore.engine.ts → FIELD_SCHEMAS. */
    fields: jsonb("fields").$type<EntityFields>().default({}).notNull(),
    /** kon-wiki `wiki_pages.id`. No FK: kon-wiki is optional. */
    wikiPageId: text("wiki_page_id"),
    /** kon-maps `map_markers.id`. No FK: kon-maps is optional. */
    mapMarkerId: text("map_marker_id"),
    /** public | team (a CHECK in the migration). `team`: the team only. */
    visibility: text("visibility").$type<Visibility>().default("public").notNull(),
    /** Not finished: the team only, whatever `visibility` says. */
    draft: boolean("is_draft").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("lore_entities_world_slug_idx").on(t.worldId, t.slug),
    index("lore_entities_world_type_idx").on(t.worldId, t.type, t.name),
  ]
);

export const loreRelationTypes = pgTable(
  "lore_relation_types",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    worldId: uuid("world_id").notNull(),
    slug: text("slug").notNull(),
    /** Read from the `from` entity: "child of". */
    label: text("label").notNull(),
    /** Read from the `to` entity: "parent of". The same as `label` when symmetric. */
    inverseLabel: text("inverse_label").notNull(),
    /** "enemy of" reads the same both ways: stored once, never twice in opposite order. */
    symmetric: boolean("is_symmetric").default(false).notNull(),
    /** Entity types allowed at each end; empty = any. */
    fromTypes: text("from_types").array().default([]).notNull(),
    toTypes: text("to_types").array().default([]).notNull(),
  },
  (t) => [uniqueIndex("lore_relation_types_world_slug_idx").on(t.worldId, t.slug)]
);

export const loreRelations = pgTable(
  "lore_relations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    worldId: uuid("world_id").notNull(),
    typeId: uuid("type_id").notNull(),
    fromId: uuid("from_id").notNull(),
    toId: uuid("to_id").notNull(),
    note: text("note").default("").notNull(),
    /** public | team. A public relation is still hidden from the public when an end is. */
    visibility: text("visibility").$type<Visibility>().default("public").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("lore_relations_unique_idx").on(t.typeId, t.fromId, t.toId),
    index("lore_relations_from_idx").on(t.fromId),
    index("lore_relations_to_idx").on(t.toId),
  ]
);

export const loreEvents = pgTable(
  "lore_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    worldId: uuid("world_id").notNull(),
    title: text("title").notNull(),
    summary: text("summary").default("").notNull(),
    /** Absolute year on the world's line; the era is derived from it when read. */
    startYear: integer("start_year").notNull(),
    startMonth: smallint("start_month"),
    startDay: smallint("start_day"),
    endYear: integer("end_year"),
    endMonth: smallint("end_month"),
    endDay: smallint("end_day"),
    /** The `event` entity that tells this event at length, if there is one. */
    entityId: uuid("entity_id"),
    /** public | team. */
    visibility: text("visibility").$type<Visibility>().default("public").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("lore_events_world_start_idx").on(t.worldId, t.startYear, t.startMonth, t.startDay)]
);

export const loreEventEntities = pgTable(
  "lore_event_entities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id").notNull(),
    entityId: uuid("entity_id").notNull(),
    /** What the entity was in the event: "victor", "site", "signatory"… Free text. */
    role: text("role").default("").notNull(),
  },
  (t) => [
    uniqueIndex("lore_event_entities_unique_idx").on(t.eventId, t.entityId),
    index("lore_event_entities_entity_idx").on(t.entityId),
  ]
);

export type LoreWorld = typeof loreWorlds.$inferSelect;
export type LoreEntity = typeof loreEntities.$inferSelect;
export type LoreRelationType = typeof loreRelationTypes.$inferSelect;
export type LoreRelation = typeof loreRelations.$inferSelect;
export type LoreEvent = typeof loreEvents.$inferSelect;
export type LoreEventEntity = typeof loreEventEntities.$inferSelect;
