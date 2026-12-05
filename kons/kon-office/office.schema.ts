/**
 * Office — Drizzle schema
 * ============================================================================
 *
 * Only to TYPE the queries. The table is created by `migrations/0000_initial.sql`
 * (kon.json: `schema.strategy = "sql"`), so this file and the migrations change together.
 */

import { pgTable, smallint, text, timestamp, varchar } from "drizzle-orm/pg-core";

/** The looks tallao's AgentDesk draws. The view picks one from the agent id when none is set. */
export const LOOKS = ["bot", "headphones", "cap", "glasses", "bun", "beanie"] as const;
export type Look = (typeof LOOKS)[number];

/** Desks on the floor: seats 0..MAX_SEAT, row by row. */
export const MAX_SEAT = 99;
/** Desk rows kept at most: one per agent the team arranged. Bounds `GET /desks`, which the floor reads whole. */
export const MAX_DESKS = 500;

export const officeDesks = pgTable("office_desks", {
  agentId: varchar("agent_id", { length: 64 }).primaryKey(),
  seat: smallint("seat"),
  look: varchar("look", { length: 32 }).$type<Look>(),
  updatedBy: text("updated_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type OfficeDesk = typeof officeDesks.$inferSelect;
export type NewOfficeDesk = typeof officeDesks.$inferInsert;
