/**
 * Kon Blog — the tables of AI translation (migration 0016_ai_translation.sql)
 *
 * Re-exported by schema.local.ts, the kon's schema entry. See src/ai-translate.ts.
 */
import { date, index, integer, jsonb, pgTable, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";

import { blogPosts } from "./schema.local";

/** Who made an AI translation: the agent identity, what it ran on, the trace, when. */
export interface AiGeneratedBy {
  agentId: string;
  provider: string;
  model: string;
  traceId: string;
  at: string;
}

export const AI_TRANSLATION_KINDS = ["draft", "autosave"] as const;
export type AiTranslationKind = (typeof AI_TRANSLATION_KINDS)[number];
export const AI_TRANSLATION_STATUSES = ["queued", "running", "done", "failed", "skipped", "cancelled"] as const;
export type AiTranslationStatus = (typeof AI_TRANSLATION_STATUSES)[number];

/** One row (`id = 'blog'`): which agent translates, and the daily limit of model calls. */
export const blogAiSettings = pgTable("blog_ai_settings", {
  id: text("id").primaryKey().default("blog"),
  translatorAgentId: text("translator_agent_id"),
  dailyLimit: integer("daily_limit").notNull().default(200),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

/** Model calls per day. */
export const blogAiUsage = pgTable("blog_ai_usage", {
  day: date("day").primaryKey(),
  uses: integer("uses").notNull().default(0),
});

/** A bulk request: many posts × languages, one queue job per item. */
export const blogAiJobs = pgTable(
  "blog_ai_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestedBy: text("requested_by"),
    authorId: text("author_id").notNull(),
    locales: jsonb("locales").$type<string[]>().notNull(),
    total: integer("total").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [index("blog_ai_jobs_created_idx").on(t.createdAt)]
);

/** Every AI translation, single or bulk, and what came of it. */
export const blogAiTranslations = pgTable(
  "blog_ai_translations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jobId: uuid("job_id").references(() => blogAiJobs.id, { onDelete: "cascade" }),
    sourcePostId: uuid("source_post_id").references(() => blogPosts.id, { onDelete: "set null" }),
    targetLocale: varchar("target_locale", { length: 5 }).notNull(),
    kind: varchar("kind", { length: 10 }).notNull().$type<AiTranslationKind>(),
    status: varchar("status", { length: 12 }).notNull().default("queued").$type<AiTranslationStatus>(),
    targetPostId: uuid("target_post_id").references(() => blogPosts.id, { onDelete: "set null" }),
    autosaveId: uuid("autosave_id"),
    error: text("error"),
    generated: jsonb("generated").$type<AiGeneratedBy | null>(),
    calls: integer("calls").notNull().default(0),
    requestedBy: text("requested_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("blog_ai_translations_job_idx").on(t.jobId, t.createdAt),
    index("blog_ai_translations_source_idx").on(t.sourcePostId, t.createdAt),
    index("blog_ai_translations_target_idx").on(t.targetPostId, t.createdAt),
  ]
);

export type BlogAiSettings = typeof blogAiSettings.$inferSelect;
export type BlogAiJob = typeof blogAiJobs.$inferSelect;
export type BlogAiTranslation = typeof blogAiTranslations.$inferSelect;
