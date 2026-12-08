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
  jsonb,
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

  /** Who or what sent it: user | koe | rule | agent */
  sourceKind: varchar("source_kind", { length: 16 }).notNull().default("user"),
  /** The source's own id (koe: the media id). Unique per source kind. */
  sourceId: varchar("source_id", { length: 128 }),
  /** The koe conversation it came from, if any */
  conversationId: varchar("conversation_id", { length: 64 }),
  /** The koe contact who sent it, if any */
  contactId: varchar("contact_id", { length: 64 }),
  /** none | waiting_review | applied | skipped | failed */
  applyState: varchar("apply_state", { length: 16 }).notNull().default("none"),
  applyError: text("apply_error"),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
  /** What each destination did: [{ target, outcome, detail }] */
  applied: jsonb("applied").$type<AppliedStep[]>(),
  /** Attempts in the same koe conversation (1 = the first photo) */
  attempt: smallint("attempt").notNull().default(1),
  /** vlkr's review.corrections as last seen: a higher count is a new correction */
  corrections: integer("corrections").notNull().default(0),
  /** What to tell a koe contact about the result (from the rule step) */
  intake: jsonb("intake").$type<IntakeSettings>(),
  /** When the koe answer for the result was queued (once per document) */
  answeredAt: timestamp("answered_at", { withTimezone: true }),

  createdBy: varchar("created_by", { length: 64 }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** What one destination did with a document. */
export interface AppliedStep {
  target: string;
  outcome: "applied" | "skipped" | "failed" | "suggested";
  detail?: string;
  entityType?: string;
  entityId?: string;
}

/** The rule step's settings for answering a koe contact (src/intake.ts). */
export interface IntakeSettings {
  reply: boolean;
  maxAttempts: number;
  teamId?: string | null;
  texts?: Partial<Record<"retry" | "handoff" | "review" | "ok", string>>;
  ruleId?: string | null;
}

/**
 * What to do with a document once it is read, per document type (src/destinations.ts). vlkr's
 * recipes say how to READ a type; a destination says what Kitsuden does with what was read.
 */
/** Destinations kept at most: a handful of targets for each document type an admin set up. Bounds `GET /destinations`. */
export const MAX_DESTINATIONS = 200;

export const vlkrDestinations = pgTable("vlkr_destinations", {
  id: uuid("id").primaryKey().defaultRandom(),
  documentType: varchar("document_type", { length: 64 }).notNull(),
  /** link | crm-contact | conta-payment | conta-expense */
  target: varchar("target", { length: 32 }).notNull(),
  /** vlkr field → destination field */
  fieldMap: jsonb("field_map").$type<Record<string, string>>().notNull().default({}),
  options: jsonb("options").$type<Record<string, unknown>>().notNull().default({}),
  /** wait: apply once a person corrected it; skip: never apply what needed review */
  onReview: varchar("on_review", { length: 16 }).notNull().default("wait"),
  enabled: boolean("enabled").notNull().default(true),
  /** The account recorded as the author of what the destination writes */
  actingUserId: varchar("acting_user_id", { length: 64 }),
  createdBy: varchar("created_by", { length: 64 }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A value sealed by the host (`ctx.secrets.seal`): never readable from a query. */
export interface SealedValue {
  v: number;
  kon: string;
  valueEncrypted: string;
  iv: string;
  authTag: string;
}

/** The connection to vlkr, set from the admin panel (one row, id 1). */
export const vlkrSettings = pgTable("vlkr_settings", {
  id: smallint("id").primaryKey().default(1),
  url: text("url"),
  apiSecret: jsonb("api_secret").$type<SealedValue | null>(),
  webhookEnabled: boolean("webhook_enabled").notNull().default(false),
  callbackUrl: text("callback_url"),
  webhookSecret: jsonb("webhook_secret").$type<SealedValue | null>(),
  inputRetentionDays: integer("input_retention_days").notNull().default(30),
  updatedBy: varchar("updated_by", { length: 64 }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type VlkrSettings = typeof vlkrSettings.$inferSelect;
export type VlkrDestination = typeof vlkrDestinations.$inferSelect;
export type VlkrDocument = typeof vlkrDocuments.$inferSelect;
export type NewVlkrDocument = typeof vlkrDocuments.$inferInsert;
