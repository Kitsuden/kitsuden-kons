/**
 * kon-vlkr — documents that arrive through koe (WhatsApp, Messenger, Instagram, web chat)
 * ============================================================================
 *
 * Switched on by a RULE, not by code, so each business decides on which channel and when:
 *
 *   WHEN koe:media.ready  IF kind is image or document (and the channel is "WhatsApp sales"…)
 *   THEN kon-vlkr:read-media { documentType: "cedula" }
 *
 * The step queues `vlkr:submit` (one job per file: a re-run of the rule sends nothing new). Once vlkr
 * has read it (src/sync.ts), the contact gets ONE answer, through koe's own queue
 * (`koe:document-replies`, which applies koe's rules: the bot never talks over a person):
 *
 *   unreadable, attempt < max   "send another photo"            + a note with the reason
 *   unreadable, attempt = max   "a person will help you"        + a note + handoff to people
 *   review                      "received, we are checking it"  + a note with the Studio link
 *   ok                          "received"                      + a note with the fields and what was applied
 *
 * With `reply: false` only the notes are written. The texts are the rule's (`retryText`…), with
 * Spanish defaults below.
 */
import type { KonContext } from "@kitsuden/shared";
import { and, desc, eq, gte, isNotNull } from "drizzle-orm";

import { trimSlash } from "./connection";
import { eventFields } from "./events";
import { vlkrDocuments, type IntakeSettings, type VlkrDocument } from "./schema";

/** koe's queue for these answers (kon-koe/koe.documents.ts), open to kon-vlkr only. */
export const KOE_REPLIES = "koe:document-replies";

export const DEFAULT_TEXTS: Required<NonNullable<IntakeSettings["texts"]>> = {
  retry: "La foto salió borrosa o cortada. ¿Puedes enviar otra, con buena luz y el documento completo?",
  handoff: "Gracias. Una persona del equipo te ayudará.",
  review: "Recibido, lo estamos revisando.",
  ok: "Listo, recibimos tu documento.",
};

/** The files vlkr reads. A voice note or a sticker is not a document. */
export function isReadable(kind: unknown, mime: unknown): boolean {
  if (kind !== "image" && kind !== "document") return false;
  return typeof mime === "string" && (mime.startsWith("image/") || mime === "application/pdf");
}

/**
 * Attempt number for a new document in a koe conversation: 1 + the unreadable documents of the
 * same type sent there in the last 24 hours, counted back from the newest until one that was read.
 */
export async function nextAttempt(ctx: KonContext, conversationId: string, documentType: string | null): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle instance of the host
  const db = ctx.db.instance as any;
  const since = new Date(Date.now() - 24 * 3600_000);
  const rows = (await db
    .select({ state: vlkrDocuments.state, status: vlkrDocuments.status, documentType: vlkrDocuments.documentType })
    .from(vlkrDocuments)
    .where(and(eq(vlkrDocuments.conversationId, conversationId), isNotNull(vlkrDocuments.conversationId), gte(vlkrDocuments.createdAt, since)))
    .orderBy(desc(vlkrDocuments.createdAt))
    .limit(20)) as Array<{ state: string; status: string | null; documentType: string | null }>;
  let n = 1;
  for (const r of rows) {
    if ((r.documentType ?? null) !== (documentType ?? null)) continue;
    if (r.state === "failed" || r.status === "unreadable") n++;
    else break;
  }
  return n;
}

export interface KoeAnswer {
  jobId: string;
  conversationId: string;
  reply: string | null;
  note: string;
  handoff: boolean;
  teamId: string | null;
  /** The koe file this document is, and one line on what was read in it: koe shows it to its AI bot
   *  in place of "[image]", so the bot does not ask for what it already has. IDs stay masked. */
  mediaId: string | null;
  summary: string;
}

const MAX_SUMMARY = 300;

function studioLink(ctx: KonContext, jobId: string): string {
  const site = (ctx.config as { siteUrl?: string } | undefined)?.siteUrl;
  return `${site ? trimSlash(site) : ""}/api/vlkr/studio/review/${jobId}`;
}

/** What to tell the contact and the team about a document that is done (or failed). */
export function answerFor(ctx: KonContext, doc: VlkrDocument, fields: Record<string, string>): KoeAnswer | null {
  if (doc.sourceKind !== "koe" || !doc.conversationId || !doc.intake) return null;
  const s = doc.intake;
  const texts = { ...DEFAULT_TEXTS, ...(s.texts ?? {}) };
  const max = Math.min(Math.max(Math.floor(s.maxAttempts || 2), 1), 5);
  const label = doc.documentType ?? "document";
  const base = { jobId: doc.jobId, conversationId: doc.conversationId, teamId: s.teamId ?? null, mediaId: doc.sourceId ?? null };
  const summary = (text: string) => (text.length > MAX_SUMMARY ? `${text.slice(0, MAX_SUMMARY - 1)}…` : text);
  const say = (text: string) => (s.reply ? text : null);

  if (doc.state === "failed" || doc.status === "unreadable") {
    const why = doc.error ? ` (${doc.error.slice(0, 200)})` : "";
    if (doc.attempt < max) {
      return { ...base, reply: say(texts.retry), note: `The ${label} could not be read${why}. Attempt ${doc.attempt} of ${max}: the contact was asked for another photo.`, handoff: false, summary: `${label} sent, but it could not be read (attempt ${doc.attempt} of ${max})` };
    }
    return { ...base, reply: say(texts.handoff), note: `The ${label} could not be read after ${doc.attempt} attempts${why}. Handed to the team.`, handoff: true, summary: `${label} sent, but it could not be read after ${doc.attempt} attempts` };
  }
  if (doc.state !== "done") return null;

  const pairs = Object.entries(eventFields(doc.documentType, fields)).map(([k, v]) => `${k}: ${v}`);
  const shown = pairs.join("\n");
  const inline = pairs.length ? ` (${pairs.join("; ")})` : "";
  if (doc.status === "review") {
    return { ...base, reply: say(texts.review), note: `The ${label} was read but needs a person to check it: ${studioLink(ctx, doc.jobId)}${shown ? `\n\n${shown}` : ""}`, handoff: false, summary: summary(`${label} received and read; a person is checking it${inline}`) };
  }
  const applied = (doc.applied ?? []).map((a) => `• ${a.target}: ${a.outcome}${a.detail ? ` — ${a.detail}` : ""}`).join("\n");
  return { ...base, reply: say(texts.ok), note: `The ${label} was read.${shown ? `\n\n${shown}` : ""}${applied ? `\n\n${applied}` : ""}`, handoff: false, summary: summary(`${label} received and read${inline}`) };
}
