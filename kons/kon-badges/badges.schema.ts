import { boolean, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import type { BadgeRule } from "./badges.engine.js";

/**
 * Badges — the catalog and who earned what
 * ============================================================================
 *
 * `badges` is editorial (everyone reads it, administrators write it): no row security.
 * `badge_awards` is personal: row security lets the owner read their own; rules write as the
 * system, administrators through the routes. See migrations/0001_badges.sql.
 */
export const badges = pgTable("badges", {
  id: uuid("id").primaryKey().defaultRandom(),
  key: text("key").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  image: text("image"),
  color: text("color"),
  rule: jsonb("rule").$type<BadgeRule | null>(),
  active: boolean("active").notNull().default(true),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const badgeAwards = pgTable("badge_awards", {
  id: uuid("id").primaryKey().defaultRandom(),
  badgeId: uuid("badge_id")
    .notNull()
    .references(() => badges.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  subject: text("subject").notNull().default(""),
  source: text("source").notNull(),
  event: text("event"),
  reason: text("reason"),
  awardedBy: text("awarded_by"),
  awardedAt: timestamp("awarded_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Badge = typeof badges.$inferSelect;
export type BadgeAward = typeof badgeAwards.$inferSelect;
