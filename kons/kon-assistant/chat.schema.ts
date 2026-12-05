import { boolean, integer, jsonb, numeric, pgTable, smallint, text, timestamp } from "drizzle-orm/pg-core";

/**
 * kon-assistant (kon-chat until 2.0) — the conversational face of the core's agents
 * ============================================================================
 *
 * A bot is a channel to one agent identity of the core: the agent brings the model, its prompt, its scopes and
 * its tools. The bot decides who talks to it (`team`, some `members` of it, `public`, or `channel`: another kon's
 * customer conversations, such as koe's WhatsApp inbox, through a queue), which tool group it may use
 * (`toolset`: a team bot's, or a channel bot's read-only one), what it knows (documents → chunks), what it may
 * spend and its limits. A channel turn keeps no conversation here (the other kon owns it): only its cost, in
 * `chat_channel_turns`.
 * The tables keep their `chat_*` names from kon-chat: they are internal, and renaming them would move data for
 * nothing. Row-level security is in the migration. `chat_chunks.embedding_vec` exists only where pgvector does, so it is
 * read and written with SQL, not through this schema.
 */

/** One piece of a message, in the order it happened. */
export type MessagePart =
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; input?: Record<string, unknown>; ok?: boolean }
  | { type: "approval"; toolCallId: string; name: string; proposalId: string }
  | { type: "source"; documentId: string; title: string; attachment: boolean };

/** What a core filter (`processors`) stopped: `KonAgentResult.blocked`. */
export interface Blocked {
  processor: string;
  reason: string;
  where: "message" | "answer";
}

export const chatBots = pgTable("chat_bots", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  agentId: text("agent_id").notNull(),
  audience: text("audience").$type<"team" | "public" | "channel">().notNull().default("team"),
  toolset: text("toolset"),
  greeting: text("greeting"),
  members: jsonb("members").$type<string[]>().notNull().default([]),
  allowedOrigins: jsonb("allowed_origins").$type<string[]>().notNull().default([]),
  dailyLimit: integer("daily_limit").notNull().default(500),
  userDailyLimit: integer("user_daily_limit").notNull().default(200),
  visitorHourlyLimit: integer("visitor_hourly_limit").notNull().default(30),
  priceInPerMillion: numeric("price_in_per_million", { precision: 12, scale: 4 }).notNull().default("0"),
  priceOutPerMillion: numeric("price_out_per_million", { precision: 12, scale: 4 }).notNull().default("0"),
  dailyBudgetUsd: numeric("daily_budget_usd", { precision: 12, scale: 2 }),
  active: boolean("active").notNull().default(true),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const chatConversations = pgTable("chat_conversations", {
  id: text("id").primaryKey(),
  botId: text("bot_id").notNull(),
  userId: text("user_id"),
  visitorKey: text("visitor_key"),
  forkedFrom: text("forked_from"),
  messageCount: integer("message_count").notNull().default(0),
  /** What the messages before the recent ones said, written by the bot's agent (0005). Sent as context. */
  summary: text("summary"),
  /** The newest message the summary covers (its `created_at`); later ones are not in it. */
  summaryThrough: timestamp("summary_through", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  lastAt: timestamp("last_at", { withTimezone: true }).defaultNow().notNull(),
});

export const chatDocuments = pgTable("chat_documents", {
  id: text("id").primaryKey(),
  botId: text("bot_id").notNull(),
  /** Set for an attachment: only that conversation searches it. */
  conversationId: text("conversation_id"),
  title: text("title").notNull(),
  content: text("content").notNull(),
  chunkCount: integer("chunk_count").notNull().default(0),
  embedded: boolean("embedded").notNull().default(false),
  /** When the core's knowledge (`ctx.knowledge`) indexed it (0005). NULL: only in `chat_chunks`, or not yet. */
  knowledgeIndexedAt: timestamp("knowledge_indexed_at", { withTimezone: true }),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const chatChunks = pgTable("chat_chunks", {
  id: text("id").primaryKey(),
  documentId: text("document_id").notNull(),
  botId: text("bot_id").notNull(),
  conversationId: text("conversation_id"),
  ordinal: integer("ordinal").notNull(),
  text: text("text").notNull(),
  embedding: jsonb("embedding").$type<number[] | null>(),
  /** The core's model that made the vector (`<model>/<dimensions>`); NULL before 0004 or without a vector. */
  embeddingModel: text("embedding_model"),
});

export const chatMessages = pgTable("chat_messages", {
  id: text("id").primaryKey(),
  conversationId: text("conversation_id").notNull(),
  botId: text("bot_id").notNull(),
  role: text("role").$type<"user" | "assistant">().notNull(),
  content: text("content").notNull(),
  parts: jsonb("parts").$type<MessagePart[]>().notNull().default([]),
  sources: jsonb("sources").$type<Array<{ documentId: string; title: string }>>().notNull().default([]),
  toolCalls: jsonb("tool_calls").$type<string[]>().notNull().default([]),
  traceId: text("trace_id"),
  tokensIn: integer("tokens_in"),
  tokensOut: integer("tokens_out"),
  costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
  feedback: smallint("feedback"),
  feedbackComment: text("feedback_comment"),
  feedbackAt: timestamp("feedback_at", { withTimezone: true }),
  /** A filter of the core stopped the run (0005): the content is its refusal, not the model's answer. */
  blocked: jsonb("blocked").$type<Blocked | null>(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/**
 * One turn a channel bot answered for another kon (koe). No text is kept: that kon owns the conversation.
 * The row is what limits, budget and usage count, and what makes a repeated queue job a no-op
 * (unique per reply queue and the other kon's message id).
 */
export const chatChannelTurns = pgTable("chat_channel_turns", {
  id: text("id").primaryKey(),
  botId: text("bot_id").notNull(),
  replyQueue: text("reply_queue").notNull(),
  refConversationId: text("ref_conversation_id").notNull(),
  refMessageId: text("ref_message_id").notNull(),
  status: text("status").$type<"running" | "answered" | "handoff" | "failed" | "refused">().notNull().default("running"),
  error: text("error"),
  sources: jsonb("sources").$type<Array<{ documentId: string; title: string }>>().notNull().default([]),
  toolCalls: jsonb("tool_calls").$type<string[]>().notNull().default([]),
  traceId: text("trace_id"),
  tokensIn: integer("tokens_in"),
  tokensOut: integer("tokens_out"),
  costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
  /** A filter of the core stopped the run (0005). */
  blocked: jsonb("blocked").$type<Blocked | null>(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});
