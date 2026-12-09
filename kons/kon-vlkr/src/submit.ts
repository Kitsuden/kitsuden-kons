/**
 * kon-vlkr — sending documents to vlkr from code, rules, agents and koe
 * ============================================================================
 *
 *   submitDocument(ctx, input)   from another kon's code (no HTTP): bytes or a storage key
 *   queue `vlkr:submit`          for kon-koe and automation rules (`core:enqueue`): a koe file by id
 *   operation submit-document    for people and agents: base64 (see routes.ts)
 *
 * Every document is recorded in the mirror with where it came from (`source_kind`, `source_id`,
 * `conversation_id`). A source id is sent only once: a retried job, or a rule that runs twice, finds
 * the document already there.
 */
import { asSystem, PermanentError, type QueueJob } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { and, eq } from "drizzle-orm";

import { submitToVlkr, VlkrError, type Metadata } from "./client";
import { connectionOf } from "./connection";
import { isReadable, nextAttempt } from "./intake";
import { vlkrDocuments, type IntakeSettings } from "./schema";
import { followJob, queueSync } from "./sync";

export const QUEUE_SUBMIT = "vlkr:submit";
/** Biggest file the kon sends (vlkr has its own limit too). */
export const MAX_BYTES = 20 * 1024 * 1024;

const SOURCE_KINDS = ["user", "koe", "rule", "agent"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
const DOC_TYPE = /^[A-Za-z0-9_.-]{1,64}$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface SubmitDocumentInput {
  /** The file. Or `storageKey`: a key in this installation's storage (from code only, never from a request). */
  bytes?: Buffer | Uint8Array;
  storageKey?: string;
  filename: string;
  mime: string;
  /** vlkr's recipe: cedula, factura, comprobante… */
  documentType?: string | null;
  source?: { kind: SourceKind; id?: string | null };
  /** Who sent it: decides who may see it. Null: only operators. */
  createdBy?: string | null;
  entity?: { type: string; id: string } | null;
  conversationId?: string | null;
  contactId?: string | null;
  intake?: IntakeSettings | null;
  attempt?: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle instance of the host
type Db = any;

/** Sends one document to vlkr and records it. Answers its job id; `created: false` when that source was already sent. */
export async function submitDocument(ctx: KonContext, input: SubmitDocumentInput): Promise<{ jobId: string; created: boolean }> {
  const db = ctx.db.instance as Db;
  const kind: SourceKind = input.source?.kind ?? "user";
  if (!SOURCE_KINDS.includes(kind)) throw new TypeError(`Unknown source kind ${kind}`);
  const sourceId = input.source?.id ?? null;
  if (sourceId !== null && !ID.test(sourceId)) throw new TypeError("Invalid source id");
  const documentType = input.documentType ? input.documentType.toLowerCase() : null;
  if (documentType && !DOC_TYPE.test(documentType)) throw new TypeError("Invalid document type");

  if (sourceId) {
    const [seen] = (await asSystem(() =>
      db.select({ jobId: vlkrDocuments.jobId }).from(vlkrDocuments).where(and(eq(vlkrDocuments.sourceKind, kind), eq(vlkrDocuments.sourceId, sourceId))).limit(1)
    )) as Array<{ jobId: string }>;
    if (seen) return { jobId: seen.jobId, created: false };
  }

  let bytes: Buffer | null = input.bytes ? Buffer.from(input.bytes) : null;
  if (!bytes && input.storageKey) bytes = await ctx.storage.get(input.storageKey);
  if (!bytes || !bytes.length) throw new TypeError("No file: give bytes or an existing storageKey");
  if (bytes.length > MAX_BYTES) throw new TypeError(`The file is larger than ${MAX_BYTES / 1024 / 1024} MB`);

  const metadata: Metadata = { source: kind };
  if (sourceId) metadata.source_id = sourceId;
  if (input.conversationId) metadata.conversation_id = input.conversationId;
  if (input.entity) {
    metadata.entity_type = input.entity.type;
    metadata.entity_id = input.entity.id;
  }
  const answer = await submitToVlkr(await connectionOf(ctx), {
    bytes,
    filename: (input.filename || "document").slice(0, 200),
    mime: input.mime || "application/octet-stream",
    documentType,
    metadata,
    idempotencyKey: sourceId ? `kitsuden-${kind}-${sourceId}` : undefined,
  });

  const values = {
    jobId: answer.job_id,
    filename: (input.filename || "document").slice(0, 500),
    documentType,
    state: answer.state,
    createdBy: input.createdBy ?? null,
    sourceKind: kind,
    sourceId,
    conversationId: input.conversationId ?? null,
    contactId: input.contactId ?? null,
    entityType: input.entity?.type ?? null,
    entityId: input.entity?.id ?? null,
    intake: input.intake ?? null,
    attempt: Math.min(Math.max(Math.floor(input.attempt ?? 1), 1), 100),
  };
  // The same job may already be in the mirror (vlkr answered an idempotent replay): fill in where it came from.
  await asSystem(() =>
    db
      .insert(vlkrDocuments)
      .values(values)
      .onConflictDoUpdate({
        target: vlkrDocuments.jobId,
        set: { sourceKind: kind, sourceId, conversationId: values.conversationId, contactId: values.contactId, intake: values.intake, updatedAt: new Date() },
      })
  );
  // The kon follows its own jobs: no webhook needed.
  if (answer.state !== "done" && answer.state !== "failed") await followJob(answer.job_id);
  else await queueSync(answer.job_id, "submitted");
  return { jobId: answer.job_id, created: true };
}

/** A koe file to read, as the rule step (or kon-koe) queues it. */
export interface KoeMediaJob {
  mediaId: string;
  conversationId: string;
  contactId?: string | null;
  kind?: string;
  mime?: string;
  documentType?: string | null;
  intake?: IntakeSettings | null;
  /** The account that answers for the rule: recorded as the sender, so they see it. */
  actorUserId?: string | null;
  /** A record to link it to (rule step read-document). */
  entity?: { type: string; id: string } | null;
}

const KOE_MEDIA = "../../kon-koe/koe.media";

/** The `vlkr:submit` queue. Job names: `koe-media`. */
export async function processSubmit(ctx: KonContext, job: QueueJob<KoeMediaJob>): Promise<unknown> {
  if (job.name !== "koe-media") throw new PermanentError(`unknown vlkr:submit job ${job.name}`);
  const p = job.payload ?? ({} as KoeMediaJob);
  if (typeof p.mediaId !== "string" || !ID.test(p.mediaId)) throw new PermanentError("koe-media without a valid mediaId");
  if (typeof p.conversationId !== "string" || !ID.test(p.conversationId)) throw new PermanentError("koe-media without a valid conversationId");

  let readMedia: (id: string) => Promise<{ bytes: Buffer; mime: string; filename: string | null; kind: string; conversationId: string | null } | null>;
  try {
    ({ readMedia } = (await import(/* @vite-ignore */ KOE_MEDIA)) as { readMedia: typeof readMedia });
  } catch {
    throw new PermanentError("kon-koe is not installed");
  }
  const media = await readMedia(p.mediaId);
  if (!media) throw new PermanentError(`koe file ${p.mediaId} is not ready or does not exist`);
  if (media.conversationId && media.conversationId !== p.conversationId) throw new PermanentError("the file belongs to another conversation");
  if (!isReadable(media.kind, media.mime)) return { skipped: `not a document (${media.kind}, ${media.mime})` };

  const documentType = p.documentType ? p.documentType.toLowerCase() : null;
  const attempt = await asSystem(() => nextAttempt(ctx, p.conversationId, documentType));
  try {
    return await submitDocument(ctx, {
      bytes: media.bytes,
      filename: media.filename ?? `${p.mediaId}.${media.mime === "application/pdf" ? "pdf" : "jpg"}`,
      mime: media.mime,
      documentType,
      source: { kind: "koe", id: p.mediaId },
      createdBy: p.actorUserId ?? null,
      conversationId: p.conversationId,
      contactId: p.contactId ?? null,
      intake: p.intake ?? null,
      entity: p.entity && typeof p.entity.type === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(p.entity.type) && typeof p.entity.id === "string" && p.entity.id.length <= 64 ? p.entity : null,
      attempt,
    });
  } catch (e) {
    if (e instanceof VlkrError && e.permanent) throw new PermanentError(e.message);
    throw e;
  }
}
