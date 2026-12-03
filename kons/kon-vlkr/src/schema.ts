/**
 * kon-vlkr — Schema
 *
 * Mirror/link table: each row references a vlkr job. vlkr keeps the document and its result (the
 * source of truth); here only what Kitsuden needs is stored: who sent it (which decides who may see
 * it), its state and verdict for DataExplorer, and an optional link to any Kitsuden record.
 */
import {
  boolean,
  doublePrecision,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const vlkrDocuments = pgTable("vlkr_documents", {
  id: uuid("id").primaryKey().defaultRandom(),

  /** vlkr job id (32-char hex) — correlation key */
  jobId: varchar("job_id", { length: 64 }).notNull().unique(),

  filename: text("filename"),
  documentType: varchar("document_type", { length: 64 }),
  /** pending | running | done | failed */
  state: varchar("state", { length: 16 }).notNull().default("pending"),
  /** ok | review | unreadable (null until done) */
  status: varchar("status", { length: 16 }),
  needsReview: boolean("needs_review"),
  backend: varchar("backend", { length: 64 }),
  tier: smallint("tier"),
  confidence: doublePrecision("confidence"),
  processingTimeMs: integer("processing_time_ms"),
  /** The document left the vlkr server (external API or remote worker). */
  leftServer: boolean("left_server"),
  error: text("error"),

  /** Optional polymorphic link to any Kitsuden record */
  entityType: varchar("entity_type", { length: 64 }),
  entityId: varchar("entity_id", { length: 64 }),

  /** Marked when the document went through human review in VLKR Studio */
  reviewed: boolean("reviewed").notNull().default(false),

  createdBy: varchar("created_by", { length: 64 }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type VlkrDocument = typeof vlkrDocuments.$inferSelect;
export type NewVlkrDocument = typeof vlkrDocuments.$inferInsert;
