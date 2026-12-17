/**
 * What every koe module shares: the kon's id, its queues, the context and small helpers
 * ============================================================================
 */

import type { KonContext } from "@kitsuden/shared";
import { createId } from "@paralleldrive/cuid2";
import { sql, type SQL } from "drizzle-orm";

export const KON_ID = "kon-koe";
/** Event and channel prefix: `koe:conversation.created`, `kon:koe:inbox`. */
export const SHORT = "koe";

/** Queues (Postgres outbox, at least once: every handler is idempotent). */
export const QUEUES = {
  /** One webhook body to normalize and apply. */
  inbound: "koe-inbound",
  /** One outbound message to deliver. */
  outbound: "koe-outbound",
  /** Download an inbound media file before its URL expires; convert outbound media. */
  media: "koe-media",
  /** One bot turn (flow or AI) for one inbound message. */
  bot: "koe-bot",
  /** Replies kon-assistant sends back for channel bots. */
  botReplies: "koe-bot-replies",
  /** Notices and web push for people. */
  notify: "koe-notify",
  /** Tell a registered channel's kon that its channel was deleted (log the session out). */
  disconnect: "koe-disconnect",
  /** Campaign batches, sequence steps, reminders. */
  automation: "koe-automation",
} as const;

/**
 * The queue kon-assistant listens to for channel turns (see kon-assistant's chat.channel.ts). Before kon-assistant
 * 2.0 it was kon-chat's `chat-channel-turns`; kon-assistant still drains that name for one version.
 */
export const ASSISTANT_CHANNEL_QUEUE = "assistant:channel-turns";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the host's Drizzle instance
export type Db = any;

export const newId = (): string => createId();

/** The context, kept by index.ts at mount so queue handlers and startup hooks reach the same one. */
let current: KonContext | null = null;
export function setKoeContext(ctx: KonContext): void {
  current = ctx;
}
export function koeContext(): KonContext {
  if (!current) throw new Error("kon-koe is not mounted");
  return current;
}

export function dbOf(ctx: KonContext): Db {
  return ctx.db.instance;
}

/** Emits a koe event after the request commits (docs/kons/events.md). Never throws. */
export function emit(ctx: KonContext, event: string, data: Record<string, unknown>): void {
  try {
    ctx.events.emit(`${SHORT}:${event}`, data);
  } catch (err) {
    ctx.logger.warn(`koe: event ${event} not emitted`, { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Preview line for the inbox list. */
export function previewOf(kind: string, body: string | null | undefined): string {
  const text = (body ?? "").replace(/\s+/g, " ").trim();
  const label: Record<string, string> = {
    image: "📷 Image",
    video: "🎬 Video",
    audio: "🎵 Audio",
    voice: "🎤 Voice note",
    document: "📄 Document",
    sticker: "Sticker",
    location: "📍 Location",
    contacts: "👤 Contact",
    template: "Template",
    reaction: "Reaction",
  };
  if (text) return text.slice(0, 160);
  return label[kind] ?? kind;
}

/** Status ranks: a status only replaces a lower one (they arrive out of order). `failed` wins over `sent`. */
export const STATUS_RANK: Record<string, number> = { received: 0, queued: 1, sent: 2, delivered: 3, read: 4, failed: 5 };

export const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/**
 * Web chat takes a visitor's email or phone as typed: nobody checked it. A contact known ONLY through web
 * chat (it has identities, all of them on web-chat channels) carries an email or phone that is a claim,
 * and is neither joined to another channel's person by it nor used to look up that person's orders or
 * deals (audit 2026-11-19). A contact with no identity was written by the team, and one with an identity
 * on another channel came through a provider that vouches for the address (WhatsApp's number…).
 */
export function knownOnlyThroughWebchat(contactId: SQL | string): SQL {
  const id = typeof contactId === "string" ? sql`${contactId}` : contactId;
  return sql`(EXISTS (SELECT 1 FROM koe_identities i WHERE i.contact_id = ${id})
    AND NOT EXISTS (SELECT 1 FROM koe_identities i JOIN koe_channels ch ON ch.id = i.channel_id
                     WHERE i.contact_id = ${id} AND ch.kind <> 'webchat'))`;
}
