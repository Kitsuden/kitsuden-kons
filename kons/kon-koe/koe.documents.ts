/**
 * Answers about documents a contact sent, written by kon-vlkr
 * ============================================================================
 *
 * kon-vlkr reads the files contacts send (an ID card, a receipt) and decides what to tell them: send
 * another photo, a person will help you, received. It cannot write in koe itself: a message, a note
 * and a handoff go through koe's own rules (window, consent, bot silence) and koe's queues. So it
 * queues one job here, on `koe:document-replies`, open to kon-vlkr only, and koe does it:
 *
 *   reply     a text written by the bot, only while the bot holds the conversation (a person who
 *             took it over is never talked over); refused sends become part of the note
 *   note      an internal note for the team (never sent to the contact)
 *   handoff   from the bot to people (the team's queue, or `teamId`)
 *   summary   one line on what was read, kept on the file (`koe_media.summary`): koe's AI bot reads it in
 *             place of "[image]" and does not ask again for what it already has
 *
 * Idempotent: the reply carries a key per document, and the note is not written twice for one
 * document. The Postgres queue delivers at least once.
 */

import { asSystem, PermanentError, type QueueJob } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { and, eq } from "drizzle-orm";

import { dbOf, isString, newId } from "./koe.common";
import { handOff } from "./koe.flows";
import { koeConversations, koeMedia, koeNotes, type Conversation } from "./koe.schema";
import { send } from "./koe.send";
import { botMaySpeak } from "./koe.states";

/** The queue kon-vlkr writes to. */
export const DOCUMENT_REPLIES = "koe:document-replies";

export interface DocumentReply {
  /** The vlkr job: one answer per document. */
  jobId: string;
  conversationId: string;
  /** Text for the contact. Sent only if the bot holds the conversation. */
  reply?: string | null;
  /** Internal note for the team. */
  note?: string | null;
  /** Hand the conversation from the bot to people. */
  handoff?: boolean;
  teamId?: string | null;
  /** The file of this conversation the document is. With `summary`, koe keeps that line on the file. */
  mediaId?: string | null;
  /** One line on what was read in the file, IDs already masked: the AI bot reads it in place of "[image]". */
  summary?: string | null;
}

const KEY = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SUMMARY = 300;
const AUTHOR = { kind: "bot" as const, id: "kon-vlkr" };

export async function processDocumentReply(ctx: KonContext, job: QueueJob<DocumentReply>): Promise<{ replied: boolean; noted: boolean; handedOff: boolean }> {
  const p = job.payload ?? ({} as DocumentReply);
  if (!isString(p.jobId) || !KEY.test(p.jobId)) throw new PermanentError("document reply without a valid jobId");
  if (!isString(p.conversationId)) throw new PermanentError("document reply without conversationId");
  const reply = isString(p.reply) && p.reply.trim() ? p.reply.trim().slice(0, 4096) : null;
  let note = isString(p.note) && p.note.trim() ? p.note.trim().slice(0, 4000) : null;

  return asSystem(async () => {
    const db = dbOf(ctx);
    const [conv] = (await db.select().from(koeConversations).where(eq(koeConversations.id, p.conversationId)).limit(1)) as Conversation[];
    if (!conv) throw new PermanentError(`conversation ${p.conversationId} not found`);
    const out = { replied: false, noted: false, handedOff: false };

    // What was read, on the file itself (only a file of this conversation): the bot's next turn sees it.
    const summary = isString(p.summary) ? p.summary.replace(/\s+/g, " ").trim().slice(0, MAX_SUMMARY) : "";
    if (summary && isString(p.mediaId)) {
      await db.update(koeMedia).set({ summary }).where(and(eq(koeMedia.id, p.mediaId), eq(koeMedia.conversationId, conv.id)));
    }

    if (reply) {
      if (botMaySpeak(conv.state)) {
        try {
          // A goodbye before a handoff goes as the system, as koe's flows do: the bot's own message would
          // be dropped at delivery, once the conversation is no longer the bot's.
          const author = p.handoff ? { kind: "system" as const, id: "kon-vlkr" } : AUTHOR;
          await send({ ctx, db }, { conversationId: conv.id, author, kind: "text", body: reply, idempotencyKey: `vlkr:${p.jobId}:reply` });
          out.replied = true;
        } catch (err) {
          // The window closed, the contact opted out…: the team reads why in the note.
          const code = (err as { code?: string }).code ?? "ERROR";
          note = `${note ?? ""}${note ? "\n\n" : ""}(Reply not sent: ${code})`;
        }
      } else {
        note = `${note ?? ""}${note ? "\n\n" : ""}(No reply: the conversation is ${conv.state}, so only the team is told.)`;
      }
    }

    if (note) {
      const body = `[vlkr ${p.jobId}] ${note}`;
      const [seen] = (await db
        .select({ id: koeNotes.id })
        .from(koeNotes)
        .where(and(eq(koeNotes.conversationId, conv.id), eq(koeNotes.body, body)))
        .limit(1)) as Array<{ id: string }>;
      if (!seen) {
        await db.insert(koeNotes).values({ id: newId(), conversationId: conv.id, authorKind: "system", authorId: null, body });
        out.noted = true;
      }
    }

    if (p.handoff && conv.state === "bot") {
      await handOff(ctx, db, conv.id, { teamId: isString(p.teamId) ? p.teamId : null, reason: "The document could not be read" }, { kind: "system", id: "kon-vlkr" });
      out.handedOff = true;
    }
    return out;
  });
}
