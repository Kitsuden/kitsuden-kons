/**
 * kon-vlkr — keeping the mirror in step with vlkr, and acting on results
 * ============================================================================
 *
 *   follow   every job the kon sends is looked at again after 3 s, 10 s, 25 s… up to about 8 minutes
 *            (`followJob`, delayed `vlkr:sync` jobs), until it is done: no webhook, no public
 *            address, no shared secret needed. A CPU read is done by the first or second look.
 *   webhook  optional (src/connection.ts): vlkr POSTs `done` and `corrected` to /api/vlkr/webhook
 *            (signed); the route queues `vlkr:sync` and answers at once. Corrections made in Studio
 *            through this kon are synced by the proxy itself.
 *   resync   the `resync` schedule (every 5 minutes) queues the same job for documents still pending
 *            or running after 2 minutes, and for those waiting for a correction made elsewhere
 *   sync     the `vlkr:sync` job reads `GET /v1/jobs/{id}` (the truth, never the webhook body),
 *            updates the row and then, once per change:
 *              · emits `vlkr:document.read` when the job became done, `vlkr:document.corrected` when a
 *                person corrected it again
 *              · applies the document to its destinations (src/destinations.ts)
 *              · answers the koe contact who sent it (src/intake.ts → koe's queue)
 *
 * "Once per change" is a conditional UPDATE that only one job wins (state → done, corrections → n,
 * answered_at → now), so two syncs of the same job (the webhook and the schedule) never emit twice.
 */
import { asSystem, PermanentError, queue, type QueueJob } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { and, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";

import { fetchJob, JOB_ID, VlkrError } from "./client";
import { connectionOf } from "./connection";
import { applyDocument, destinationsFor } from "./destinations";
import { eventFields, fieldsOf } from "./events";
import { answerFor, KOE_REPLIES } from "./intake";
import { vlkrDocuments, type VlkrDocument } from "./schema";

export const QUEUE_SYNC = "vlkr:sync";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle instance of the host
type Db = any;

const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v: unknown) => (typeof v === "boolean" ? v : null);

/**
 * When to look at a job the kon sent, counted from the previous look: about 8 minutes in all. A CPU
 * read is done in seconds; a GPU or vision tier in a minute or two. Past the last, the schedule.
 */
export const FOLLOW_DELAYS_MS = [3_000, 7_000, 15_000, 30_000, 60_000, 120_000, 240_000];

/** Look at a job again after the `step`-th delay (from submitting: step 0). Once per job and step. */
export async function followJob(jobId: string, step = 0): Promise<void> {
  if (!JOB_ID.test(jobId) || step < 0 || step >= FOLLOW_DELAYS_MS.length) return;
  await queue.dispatch(QUEUE_SYNC, "follow", { jobId, step }, { attempts: 3, delayMs: FOLLOW_DELAYS_MS[step], dedupeKey: `${jobId}:follow:${step}`, reason: "vlkr follow" });
}

/** Queue a sync of one job (from the webhook, the schedule or an operation). */
export function queueSync(jobId: string, why: string) {
  return queue.dispatch(QUEUE_SYNC, "job", { jobId }, { attempts: 5, dedupeKey: `${jobId}:${why}`, reason: `vlkr ${why}` });
}

async function rowOf(db: Db, jobId: string): Promise<VlkrDocument | null> {
  const [row] = (await db.select().from(vlkrDocuments).where(eq(vlkrDocuments.jobId, jobId)).limit(1)) as VlkrDocument[];
  return row ?? null;
}

function emit(ctx: KonContext, name: string, data: Record<string, unknown>): void {
  try {
    ctx.events.emit(name, data);
  } catch (e) {
    ctx.logger.warn("vlkr_emit_failed", { event: name, error: String(e) });
  }
}

const docPayload = (d: VlkrDocument) => ({
  jobId: d.jobId,
  documentType: d.documentType,
  sourceKind: d.sourceKind,
  conversationId: d.conversationId,
  contactId: d.contactId,
  entityType: d.entityType,
  entityId: d.entityId,
});

export interface SyncOutcome {
  found: boolean;
  events: string[];
  /** The job's state in vlkr after this sync (pending, running, done, failed). */
  state?: string;
  applied?: string;
  answered?: boolean;
}

/** Brings one document up to date with vlkr and acts on what changed. Idempotent. */
export async function syncJob(ctx: KonContext, jobId: string): Promise<SyncOutcome> {
  if (!JOB_ID.test(jobId)) return { found: false, events: [] };
  const db = ctx.db.instance as Db;
  const before = await asSystem(() => rowOf(db, jobId));
  // Only documents sent through Kitsuden are followed.
  if (!before) return { found: false, events: [] };

  const job = await fetchJob(await connectionOf(ctx), jobId);
  if (!job) {
    // vlkr forgot it (its data was cleaned): it will never finish.
    if (before.state === "pending" || before.state === "running") {
      await asSystem(() => db.update(vlkrDocuments).set({ state: "failed", error: "vlkr does not know this job any more", updatedAt: new Date() }).where(eq(vlkrDocuments.jobId, jobId)));
    }
    return { found: false, events: [] };
  }

  const result = (job.result && typeof job.result === "object" ? job.result : {}) as Record<string, unknown>;
  const route = (result.route ?? {}) as Record<string, unknown>;
  const cost = (result.cost ?? {}) as Record<string, unknown>;
  const review = (job.review && typeof job.review === "object" ? job.review : null) as Record<string, unknown> | null;
  const state = str(job.state) ?? before.state;
  const corrections = review ? Math.max(num(review.corrections) ?? 1, 1) : 0;

  // 1. Everything but the transitions.
  await asSystem(() =>
    db
      .update(vlkrDocuments)
      .set({
        filename: str(job.filename) ?? before.filename,
        documentType: str(job.document_type) ?? before.documentType,
        status: str(job.status) ?? str(result.status) ?? before.status,
        needsReview: bool(job.needs_review) ?? bool(result.needs_review) ?? before.needsReview,
        backend: str(job.backend) ?? str(route.backend) ?? before.backend,
        tier: num(route.tier) ?? before.tier,
        confidence: num(result.confidence) ?? before.confidence,
        processingTimeMs: num(result.timing_ms) ?? before.processingTimeMs,
        leftServer: bool(cost.left_server) ?? before.leftServer,
        error: str(job.error),
        reviewed: before.reviewed || review !== null,
        updatedAt: new Date(),
      })
      .where(eq(vlkrDocuments.jobId, jobId))
  );

  // 2. The transitions, each won by one job only.
  const finished = state === "done" || state === "failed";
  const became = finished
    ? ((await asSystem(() => db.update(vlkrDocuments).set({ state }).where(and(eq(vlkrDocuments.jobId, jobId), ne(vlkrDocuments.state, state))).returning({ id: vlkrDocuments.id }))) as unknown[]).length > 0
    : false;
  if (!finished && state !== before.state) {
    await asSystem(() => db.update(vlkrDocuments).set({ state }).where(and(eq(vlkrDocuments.jobId, jobId), inArray(vlkrDocuments.state, ["pending", "running"]))));
  }
  const corrected =
    corrections > 0 &&
    ((await asSystem(() => db.update(vlkrDocuments).set({ corrections }).where(and(eq(vlkrDocuments.jobId, jobId), lt(vlkrDocuments.corrections, corrections))).returning({ id: vlkrDocuments.id }))) as unknown[]).length > 0;

  let doc = (await asSystem(() => rowOf(db, jobId)))!;
  const out: SyncOutcome = { found: true, events: [], state };
  const read = fieldsOf(job, "read");
  const final = fieldsOf(job, "final");

  if (became && state === "done") {
    emit(ctx, "vlkr:document.read", { ...docPayload(doc), status: doc.status, needsReview: doc.needsReview, confidence: doc.confidence, fields: eventFields(doc.documentType, read), attempt: doc.attempt });
    out.events.push("vlkr:document.read");
  }
  if (corrected) {
    emit(ctx, "vlkr:document.corrected", { ...docPayload(doc), status: doc.status, fields: eventFields(doc.documentType, final), corrections });
    out.events.push("vlkr:document.corrected");
  }

  // 3. Destinations.
  if (state === "done") {
    let applyWith: Record<string, string> | null = null;
    let afterReview = false;
    if (corrected) {
      // A correction always applies again, with the final fields: the targets are idempotent.
      applyWith = final;
      afterReview = doc.status !== "ok";
    } else if (doc.applyState === "none" && doc.status === "ok") {
      applyWith = doc.reviewed ? final : read;
    } else if (doc.applyState === "none" && doc.status === "review") {
      if (doc.reviewed) {
        applyWith = final;
        afterReview = true;
      } else if ((await asSystem(() => destinationsFor(ctx, doc.documentType))).some((d) => d.onReview !== "skip")) {
        // Waits for a person, since a destination takes reviewed documents.
        await asSystem(() =>
          db.update(vlkrDocuments).set({ applyState: "waiting_review", updatedAt: new Date() }).where(and(eq(vlkrDocuments.jobId, jobId), eq(vlkrDocuments.applyState, "none")))
        );
        out.applied = "waiting_review";
      }
    }
    if (applyWith) {
      const r = await applyDocument(ctx, doc, applyWith, afterReview);
      out.applied = r.state;
      doc = (await asSystem(() => rowOf(db, jobId)))!;
      if (r.state === "applied") emit(ctx, "vlkr:document.applied", { ...docPayload(doc), results: r.results });
      if (r.state === "failed") emit(ctx, "vlkr:document.apply-failed", { ...docPayload(doc), error: r.error, results: r.results });
    }
  }

  // 4. The koe contact's answer, once.
  if (finished && doc.sourceKind === "koe" && !doc.answeredAt) {
    const answer = answerFor(ctx, doc, doc.reviewed ? final : read);
    if (answer) {
      await queue.dispatch(KOE_REPLIES, "answer", answer, { attempts: 5, dedupeKey: `vlkr:${jobId}`, reason: "vlkr document answer" });
      await asSystem(() => db.update(vlkrDocuments).set({ answeredAt: new Date() }).where(and(eq(vlkrDocuments.jobId, jobId), isNull(vlkrDocuments.answeredAt))));
      out.answered = true;
    }
  }
  return out;
}

/** The `vlkr:sync` queue. */
export async function processSync(ctx: KonContext, job: QueueJob<{ jobId?: unknown; step?: unknown }>): Promise<SyncOutcome> {
  const jobId = job.payload?.jobId;
  if (typeof jobId !== "string" || !JOB_ID.test(jobId)) throw new PermanentError("vlkr:sync without a valid jobId");
  const step = job.payload?.step;
  let out: SyncOutcome;
  try {
    out = await syncJob(ctx, jobId);
  } catch (e) {
    if (e instanceof VlkrError && e.permanent) throw new PermanentError(e.message);
    // vlkr down for a moment: the next look (or the schedule) tries again.
    if (typeof step === "number" && step + 1 < FOLLOW_DELAYS_MS.length) {
      await followJob(jobId, step + 1);
      return { found: false, events: [] };
    }
    throw e;
  }
  // Still being read: look again later.
  if (typeof step === "number" && out.found && (out.state === "pending" || out.state === "running")) await followJob(jobId, step + 1);
  return out;
}

/** How old a pending document must be before the schedule looks at it again. */
const STALE_MS = 2 * 60_000;
/** Documents waiting for a correction are looked at for this long. */
const REVIEW_WINDOW_MS = 14 * 24 * 3600_000;

/** The `resync` schedule: what a lost webhook would have told. */
export async function resyncTick(ctx: KonContext, tick: { scheduledAt: Date }): Promise<void> {
  const db = ctx.db.instance as Db;
  const stale = new Date(tick.scheduledAt.getTime() - STALE_MS);
  const recent = new Date(tick.scheduledAt.getTime() - REVIEW_WINDOW_MS);
  const rows = (await asSystem(() =>
    db
      .select({ jobId: vlkrDocuments.jobId })
      .from(vlkrDocuments)
      .where(
        and(
          lt(vlkrDocuments.updatedAt, stale),
          or(inArray(vlkrDocuments.state, ["pending", "running"]), and(eq(vlkrDocuments.applyState, "waiting_review"), gt(vlkrDocuments.createdAt, recent)))
        )
      )
      .orderBy(sql`${vlkrDocuments.updatedAt} ASC`)
      .limit(100)
  )) as Array<{ jobId: string }>;
  for (const r of rows) await queueSync(r.jobId, `resync-${tick.scheduledAt.getTime()}`);
}
