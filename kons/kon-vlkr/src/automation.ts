/**
 * kon-vlkr — rule steps (docs/automation.md)
 * ============================================================================
 *
 *   kon-vlkr:read-media      read a file a koe contact sent and answer them (src/intake.ts).
 *                            Fire it on `koe:media.ready`.
 *   kon-vlkr:read-document   read a koe file WITHOUT answering anyone, optionally linked to a record.
 *   kon-vlkr:link-document   link a document to a record (`vlkr:document.*` events carry jobId).
 *
 * Steps run after the triggering request committed, as the system; the rule's owner is recorded as
 * the sender of what a step sends, so they see the document.
 */
import { asSystem, queue } from "@kitsuden/kon-sdk";
import type { AutomationHandlerDefinition, AutomationHandlerInput, KonContext } from "@kitsuden/shared";
import { eq } from "drizzle-orm";

import { JOB_ID } from "./client";
import { isReadable } from "./intake";
import { vlkrDocuments, type IntakeSettings } from "./schema";
import { QUEUE_SUBMIT, type KoeMediaJob } from "./submit";

const DOC_TYPE = /^[A-Za-z0-9_.-]{1,64}$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const ENTITY_TYPE = /^[A-Za-z0-9_.-]{1,64}$/;
const PLACEHOLDER = /\{\{\s*[A-Za-z0-9_.-]+\s*\}\}/;
const isPlaceholder = (v: unknown) => typeof v === "string" && PLACEHOLDER.test(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

const text = (c: Record<string, unknown>, key: string, max: number) =>
  c[key] === undefined || (typeof c[key] === "string" && (c[key] as string).length <= max) ? null : `${key} must be a text of up to ${max} characters`;

function documentTypeError(c: Record<string, unknown>): string | null {
  if (c.documentType === undefined || isPlaceholder(c.documentType)) return null;
  return typeof c.documentType === "string" && DOC_TYPE.test(c.documentType) ? null : "documentType: letters, digits, _ . - (up to 64), such as cedula";
}

/** The koe file the step acts on: config.mediaId, else the event's. */
function mediaOf(input: AutomationHandlerInput) {
  const data = input.event?.data ?? {};
  const mediaId = input.config.mediaId ?? data.mediaId;
  const conversationId = input.config.conversationId ?? data.conversationId;
  if (!isStr(mediaId) || !ID.test(mediaId)) throw new Error("No file: set config.mediaId, or fire the rule on koe:media.ready");
  if (!isStr(conversationId) || !ID.test(conversationId)) throw new Error("No conversation: set config.conversationId, or fire the rule on koe:media.ready");
  return { mediaId, conversationId, contactId: isStr(data.contactId) ? data.contactId : null, kind: data.kind, mime: data.mime };
}

async function queueKoeFile(input: AutomationHandlerInput, intake: IntakeSettings | null, entity: { type: string; id: string } | null) {
  const m = mediaOf(input);
  // The event says what the file is; a voice note or a sticker is skipped before anything is queued.
  if (m.kind !== undefined && !isReadable(m.kind, m.mime)) return { queued: false, skipped: `not a document (${String(m.kind)}, ${String(m.mime)})` };
  const payload: KoeMediaJob = {
    mediaId: m.mediaId,
    conversationId: m.conversationId,
    contactId: m.contactId,
    documentType: isStr(input.config.documentType) ? input.config.documentType.toLowerCase() : null,
    intake,
    actorUserId: input.actorUserId,
  };
  if (entity) payload.entity = entity;
  const r = await queue.dispatch(QUEUE_SUBMIT, "koe-media", payload, { attempts: 5, dedupeKey: `koe:${m.mediaId}`, reason: `rule ${input.rule.name}` });
  return { queued: true, jobId: r.id, deduplicated: r.deduplicated ?? false, mediaId: m.mediaId };
}

function intakeOf(input: AutomationHandlerInput): IntakeSettings {
  const c = input.config;
  const texts: NonNullable<IntakeSettings["texts"]> = {};
  for (const [key, field] of [["retry", "retryText"], ["handoff", "handoffText"], ["review", "reviewText"], ["ok", "okText"]] as const) {
    if (isStr(c[field])) texts[key] = (c[field] as string).slice(0, 1000);
  }
  const max = Number(c.maxAttempts ?? 2);
  return {
    reply: c.reply === undefined ? true : c.reply === true || c.reply === "true",
    maxAttempts: Number.isInteger(max) && max >= 1 && max <= 5 ? max : 2,
    teamId: isStr(c.teamId) ? c.teamId : null,
    texts,
    ruleId: input.rule.id,
  };
}

export function vlkrActionHandlers(): AutomationHandlerDefinition[] {
  return [
    {
      id: "read-media",
      label: "Read a document a contact sent (and answer them)",
      description:
        "Fire it on koe:media.ready. Sends the photo or PDF to vlkr with a recipe (`documentType`), then answers the contact in the conversation: another photo if it was unreadable (up to `maxAttempts`, then a person takes over), received if it was read. A person holding the conversation is never talked over: then only internal notes. What was read goes to the document type's destinations.",
      config: {
        documentType: "vlkr recipe: cedula, factura, comprobante…",
        reply: "true (default): answer the contact; false: only internal notes",
        maxAttempts: "Unreadable photos before a person takes over (1-5, default 2)",
        teamId: "koe team to hand off to (default: the conversation's)",
        retryText: "Text asking for another photo",
        handoffText: "Text when a person takes over",
        reviewText: "Text when a person must check what was read",
        okText: "Text when it was read",
        mediaId: "koe media id. Default: the event's mediaId",
        conversationId: "koe conversation id. Default: the event's conversationId",
      },
      validate: (c) => {
        const max = c.maxAttempts;
        if (max !== undefined && !isPlaceholder(max) && !(Number.isInteger(Number(max)) && Number(max) >= 1 && Number(max) <= 5)) return "maxAttempts must be 1 to 5";
        if (c.reply !== undefined && ![true, false, "true", "false"].includes(c.reply as never)) return "reply must be true or false";
        return documentTypeError(c) ?? text(c, "teamId", 100) ?? text(c, "retryText", 1000) ?? text(c, "handoffText", 1000) ?? text(c, "reviewText", 1000) ?? text(c, "okText", 1000) ?? text(c, "mediaId", 128) ?? text(c, "conversationId", 128);
      },
      run: (input) => asSystem(() => queueKoeFile(input, intakeOf(input), null)),
      preview: async (input) => {
        const data = input.event?.data ?? {};
        return { would: "read the file and answer the contact", mediaId: input.config.mediaId ?? data.mediaId ?? null, readable: data.kind === undefined ? null : isReadable(data.kind, data.mime), documentType: input.config.documentType ?? null, ...intakeOf(input) };
      },
    },
    {
      id: "read-document",
      label: "Read a document a contact sent (no answer)",
      description: "Sends a koe file to vlkr with a recipe and records it, without writing to the contact. Optionally links it to a record (`entityType` + `entityId`). Its result arrives as vlkr:document.read.",
      config: {
        documentType: "vlkr recipe: cedula, factura, comprobante…",
        entityType: "Optional: type of the record to link (crm-contact, conta-project…)",
        entityId: "Optional: id of that record",
        mediaId: "koe media id. Default: the event's mediaId",
        conversationId: "koe conversation id. Default: the event's conversationId",
      },
      validate: (c) => {
        if ((c.entityType === undefined) !== (c.entityId === undefined)) return "give entityType and entityId together";
        if (isStr(c.entityType) && !isPlaceholder(c.entityType) && !ENTITY_TYPE.test(c.entityType)) return "entityType: letters, digits, _ . -";
        return documentTypeError(c) ?? text(c, "entityId", 64) ?? text(c, "mediaId", 128) ?? text(c, "conversationId", 128);
      },
      run: (input) =>
        asSystem(() => queueKoeFile(input, null, isStr(input.config.entityType) && isStr(input.config.entityId) ? { type: input.config.entityType, id: input.config.entityId } : null)),
      preview: async (input) => ({ would: "read the file without answering", mediaId: input.config.mediaId ?? input.event?.data?.mediaId ?? null, documentType: input.config.documentType ?? null }),
    },
    {
      id: "link-document",
      label: "Link a document to a record",
      description: "Links a vlkr document to any Kitsuden record. The document is config.jobId or the event's jobId (vlkr:document.* events). A link a person set is replaced only with `replace: true`.",
      config: {
        entityType: "Type of the record (crm-contact, conta-invoice…)",
        entityId: "Id of the record. Placeholders work: {{event.contactId}}",
        jobId: "vlkr job id. Default: the event's jobId",
        replace: "true: replace an existing link",
      },
      validate: (c) => {
        if (!isStr(c.entityType) || (!isPlaceholder(c.entityType) && !ENTITY_TYPE.test(c.entityType))) return "entityType is required (letters, digits, _ . -)";
        if (!isStr(c.entityId) || c.entityId.length > 64) return "entityId is required (up to 64 characters)";
        return text(c, "jobId", 64);
      },
      run: (input, ctx: KonContext) =>
        asSystem(async () => {
          const jobId = input.config.jobId ?? input.event?.data?.jobId;
          if (!isStr(jobId) || !JOB_ID.test(jobId)) throw new Error("No document: set config.jobId, or fire the rule on a vlkr:document.* event");
          const entityType = String(input.config.entityType);
          const entityId = String(input.config.entityId);
          if (!ENTITY_TYPE.test(entityType) || entityId.length > 64) throw new Error("Invalid entityType or entityId");
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle instance of the host
          const db = ctx.db.instance as any;
          const [doc] = (await db.select().from(vlkrDocuments).where(eq(vlkrDocuments.jobId, jobId)).limit(1)) as Array<{ entityId: string | null }>;
          if (!doc) throw new Error(`Document ${jobId} not found`);
          const replace = input.config.replace === true || input.config.replace === "true";
          if (doc.entityId && !replace) return { linked: false, reason: "already linked" };
          await db.update(vlkrDocuments).set({ entityType, entityId, updatedAt: new Date() }).where(eq(vlkrDocuments.jobId, jobId));
          return { linked: true, entityType, entityId };
        }),
      preview: async (input) => ({ would: "link the document", jobId: input.config.jobId ?? input.event?.data?.jobId ?? null, entityType: input.config.entityType, entityId: input.config.entityId }),
    },
  ];
}

/**
 * The rule that switches on document intake through koe, ready to save as an action (the core's `/api/actions`)
 * (README, "Documents through koe"). Change the recipe, the channel condition and the texts.
 */
export const READ_IDS_ON_WHATSAPP_RULE = {
  name: "Read ID cards sent on WhatsApp",
  type: "rule",
  trigger: "event",
  triggerConfig: {
    eventName: "koe:media.ready",
    conditions: [
      { field: "channelKind", op: "eq", value: "whatsapp" },
      { field: "kind", op: "in", value: ["image", "document"] },
    ],
  },
  config: {
    steps: [{ handler: "kon-vlkr:read-media", config: { documentType: "cedula", maxAttempts: 2 } }],
  },
} as const;
