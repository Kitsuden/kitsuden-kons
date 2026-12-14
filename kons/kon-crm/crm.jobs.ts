/**
 * Jobs an agent does in the CRM: a brief, a follow-up bundle, a steward's sweep
 * ============================================================================
 *
 * docs/plans/crm-agents.md in the core. Each job is a few operations a model can pick among, and each one is
 * deterministic: the numbers and the lists come from rules, a model only writes the prose on top.
 *
 *   get-deal-brief       Before a meeting: the deal, its stage and what the next stage needs, its people, the
 *                        last activities and emails, open tasks, pending suggestions, documents, and what needs
 *                        attention. One read instead of ten.
 *   propose-deal-update  After a meeting or an email: ONE bundle (a note, the next task, a stage move,
 *                        observations). The operation is sensitive, so an agent's bundle becomes one proposal a
 *                        person approves in a click or part by part (each top-level key is a field of the core's
 *                        ledger). It runs in one transaction: a part that fails leaves nothing written.
 *   list-stale-deals     The steward's sweep: open deals with no activity for N days, or longer in their stage
 *                        than the stage's estimate.
 *   schedule-recheck     The steward comes back to a record later: a task in its own inbox, and at its date the
 *                        event `crm:recheck:due` (which can wake the agent).
 *
 * Where the meeting text comes from (koe, an email, a paste) is the caller's business: the bundle takes text.
 * A brief does not read kon-koe conversations: that would be a read across kons, which the core does not offer.
 */

import { AppError } from "@kitsuden/kon-sdk";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import { accessOf, hiddenFieldKeys } from "./crm.access";
import { dbDe, userOf } from "./crm.context";
import type { CrmDb } from "./crm.db";
import { activityKinds } from "./crm.entities";
import { emitCrm } from "./crm.events";
import { Observe, checkObservation, observe } from "./crm.evidence";
import { moveDeal, validateStageTransition } from "./crm.moves";
import {
  crmActivities,
  crmCompanies,
  crmContacts,
  crmDealContacts,
  crmDeals,
  crmDocuments,
  crmObservations,
  crmPipelines,
  crmPipelineStages,
  crmStageTransitions,
} from "./crm.schema";
import { dueState } from "./crm.work";
import { EDIT, VIEW, type registry } from "./operations";

const DayMs = 86_400_000;
const Output = z.object({}).passthrough();
const ParamId = z.object({ id: z.string().min(1).max(100).describe("Deal id") });

/** The queue a recheck waits on, in this kon's namespace (`crm:recheck`). */
export const RECHECK_QUEUE = "recheck";

const BriefQuery = z
  .object({ activities: z.string().optional().describe("How many recent activities, 1-50 (default 10)") })
  .passthrough();

const StaleQuery = z
  .object({
    days: z.string().optional().describe("Days without activity, 1-365 (default 14)"),
    pipelineId: z.string().optional(),
    assignedTo: z.string().optional(),
    limit: z.string().optional().describe("1-200 (default 50)"),
    offset: z.string().optional().describe("Rows to skip (default 0)"),
  })
  .passthrough();

const Recheck = z
  .object({
    entityType: z.enum(["deal", "contact", "company"]),
    entityId: z.string().min(1).max(100),
    inDays: z.number().int().min(1).max(90).optional().describe("Come back in this many days"),
    at: z.string().datetime({ offset: true }).optional().describe("Or at this moment, at most 90 days ahead"),
    reason: z.string().trim().min(3).max(500).describe("What to look at then: it becomes the task's subject"),
  })
  .refine((b) => (b.inDays === undefined) !== (b.at === undefined), "Give `inDays` or `at`, one of them");

const Bundle = z
  .object({
    note: z
      .object({
        type: z.enum(["note", "call", "meeting", "email"]).optional().describe("What happened. Default `note`"),
        subject: z.string().trim().min(1).max(300),
        text: z.string().trim().min(1).max(20_000).describe("What was said or agreed, in your words"),
        occurredAt: z.string().datetime({ offset: true }).optional().describe("When it happened. Default now"),
        source: z.string().trim().max(200).optional().describe("Where the text came from: `koe:<conversation>`, `email:<id>`, `paste`"),
      })
      .optional()
      .describe("Logged as a done activity on the deal"),
    nextTask: z
      .object({
        subject: z.string().trim().min(1).max(300),
        dueDate: z.string().datetime({ offset: true }),
        assignedTo: z.string().max(100).optional().describe("Default: the deal's owner"),
        kind: z.string().max(60).optional().describe("The installation's own kind, see `list-activity-kinds`"),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
      })
      .optional()
      .describe("The next step, as an open task on the deal"),
    moveTo: z
      .object({ stageId: z.string().min(1).max(100), reason: z.string().trim().max(500).optional() })
      .optional()
      .describe("A stage of the deal's own pipeline; its entry requirements apply"),
    observations: z
      .array(Observe)
      .min(1)
      .max(20)
      .optional()
      .describe("Facts about the deal's people or company, by the evidence rules of `record-observation`"),
  })
  .refine((b) => b.note || b.nextTask || b.moveTo || b.observations, "Send at least one of note, nextTask, moveTo, observations");

const name = (first: string | null, last: string | null) => [first, last].filter(Boolean).join(" ") || null;

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && raw !== undefined && raw !== "" ? Math.min(Math.max(Math.floor(n), min), max) : fallback;
}

/** Whole days from `since` to now; null without a date. */
export function daysSince(since: Date | string | null | undefined, now = new Date()): number | null {
  if (!since) return null;
  return Math.max(0, Math.floor((now.getTime() - new Date(since).getTime()) / DayMs));
}

export interface Attention {
  idleDays: number | null;
  daysInStage: number | null;
  estimatedDays: number | null;
  openTasks: number;
  lateTasks: number;
  nextStageBlocked: boolean;
  pendingSuggestions: number;
}

/** What a brief flags, as short stable codes: the same deal always gets the same list. */
export function attentionOf(a: Attention, idleLimit = 14): string[] {
  const out: string[] = [];
  if (a.idleDays !== null && a.idleDays >= idleLimit) out.push("no-recent-activity");
  if (a.estimatedDays !== null && a.daysInStage !== null && a.daysInStage > a.estimatedDays) out.push("over-stage-estimate");
  if (a.openTasks === 0) out.push("no-next-step");
  if (a.lateTasks > 0) out.push("late-tasks");
  if (a.nextStageBlocked) out.push("next-stage-requirements");
  if (a.pendingSuggestions > 0) out.push("suggestions-to-review");
  return out;
}

async function dealOr404(db: CrmDb, id: string) {
  const [deal] = await db.select().from(crmDeals).where(eq(crmDeals.id, id));
  if (!deal) throw AppError.notFound("Deal not found");
  return deal;
}

export function jobOperations(routes: ReturnType<typeof registry>): void {
  routes.get(
    "/deals/:id/brief",
    {
      id: "get-deal-brief",
      summary: "Brief a deal before a meeting",
      description:
        "Everything needed to prepare a meeting, in one read: `deal`, `pipeline`, `stage` (with `daysInStage` and its `estimatedDays`), `nextStage` with whether the deal meets its entry requirements, `contact`, `company`, `people` (with their `role`), `recentActivities` (newest first, emails included), `openTasks` (with `dueState`), `suggestions` (observations waiting for a person), `documents`, and `attention`: codes for what needs looking at (`no-recent-activity`, `over-stage-estimate`, `no-next-step`, `late-tasks`, `next-stage-requirements`, `suggestions-to-review`). Write your brief from this; do not guess what it does not say. Your access applies as everywhere (no notes or amounts if you may not read them). 404 if the deal does not exist or you cannot see it. Requires CRM view access.",
      access: "session",
      permission: VIEW,
      input: { params: ParamId, query: BriefQuery },
      output: { schema: Output },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const db = dbDe(c);
      const deal = await dealOr404(db, input.params.id);
      const recent = clampInt(input.query.activities, 10, 1, 50);

      const [pipeline] = await db.select({ id: crmPipelines.id, name: crmPipelines.name }).from(crmPipelines).where(eq(crmPipelines.id, deal.pipelineId));
      const stages = await db
        .select({
          id: crmPipelineStages.id,
          name: crmPipelineStages.name,
          order: crmPipelineStages.order,
          probability: crmPipelineStages.probability,
          estimatedDays: crmPipelineStages.estimatedDays,
        })
        .from(crmPipelineStages)
        .where(eq(crmPipelineStages.pipelineId, deal.pipelineId))
        .orderBy(asc(crmPipelineStages.order));
      const index = stages.findIndex((s) => s.id === deal.stageId);
      const stage = index >= 0 ? stages[index]! : null;
      const next = index >= 0 ? (stages[index + 1] ?? null) : null;

      let enteredStageAt: Date | null = null;
      if (deal.currentTransitionId) {
        const [t] = await db.select({ enteredAt: crmStageTransitions.enteredAt }).from(crmStageTransitions).where(eq(crmStageTransitions.id, deal.currentTransitionId));
        enteredStageAt = t?.enteredAt ?? null;
      }
      const daysInStage = daysSince(enteredStageAt ?? deal.createdAt);
      const nextCheck = next ? await validateStageTransition(deal.id, next.id, db) : null;

      const [contact] = deal.contactId ? await db.select().from(crmContacts).where(eq(crmContacts.id, deal.contactId)) : [];
      const [company] = deal.companyId ? await db.select().from(crmCompanies).where(eq(crmCompanies.id, deal.companyId)) : [];
      const people = await db
        .select({
          contactId: crmDealContacts.contactId,
          role: crmDealContacts.role,
          firstName: crmContacts.firstName,
          lastName: crmContacts.lastName,
          email: crmContacts.email,
          jobTitle: crmContacts.jobTitle,
        })
        .from(crmDealContacts)
        .innerJoin(crmContacts, eq(crmContacts.id, crmDealContacts.contactId))
        .where(eq(crmDealContacts.dealId, deal.id));

      const recentActivities = await db
        .select()
        .from(crmActivities)
        .where(and(eq(crmActivities.dealId, deal.id), or(sql`${crmActivities.type} <> 'task'`, isNotNull(crmActivities.completedAt))))
        .orderBy(desc(sql`coalesce(${crmActivities.completedAt}, ${crmActivities.createdAt})`))
        .limit(recent);
      const tasks = await db
        .select()
        .from(crmActivities)
        .where(and(eq(crmActivities.dealId, deal.id), eq(crmActivities.type, "task"), isNull(crmActivities.completedAt)))
        .orderBy(asc(crmActivities.dueDate))
        .limit(50);
      const openTasks = tasks.map((t) => ({ ...t, dueState: dueState(t.dueDate, t.completedAt) }));

      // Suggestions on the deal's people and company; a hidden custom field's value is the field, so it goes.
      const who: SQL[] = [];
      const contactIds = [...new Set([deal.contactId, ...people.map((p) => p.contactId)].filter((v): v is string => !!v))];
      if (contactIds.length) who.push(and(eq(crmObservations.entityType, "contact"), inArray(crmObservations.entityId, contactIds))!);
      if (deal.companyId) who.push(and(eq(crmObservations.entityType, "company"), eq(crmObservations.entityId, deal.companyId))!);
      let suggestions = who.length
        ? await db
            .select()
            .from(crmObservations)
            .where(and(eq(crmObservations.status, "suggested"), or(...who)))
            .orderBy(desc(crmObservations.observedAt))
            .limit(50)
        : [];
      const hidden = await hiddenFieldKeys(db, await accessOf(db));
      if (hidden.size) suggestions = suggestions.filter((s) => !(s.field.startsWith("custom.") && hidden.has(s.field.slice(7))));

      const documents = await db
        .select({ id: crmDocuments.id, name: crmDocuments.name, documentType: crmDocuments.documentType, uploadedAt: crmDocuments.uploadedAt })
        .from(crmDocuments)
        .where(eq(crmDocuments.dealId, deal.id))
        .orderBy(desc(crmDocuments.uploadedAt))
        .limit(50);

      const idleDays = daysSince(deal.lastActivityAt ?? deal.createdAt);
      const attention = attentionOf({
        idleDays,
        daysInStage,
        estimatedDays: stage?.estimatedDays ?? null,
        openTasks: openTasks.length,
        lateTasks: openTasks.filter((t) => t.dueState === "late").length,
        nextStageBlocked: !!nextCheck && !nextCheck.canMove,
        pendingSuggestions: suggestions.length,
      });

      return c.json({
        data: {
          deal,
          pipeline: pipeline ?? null,
          stage: stage ? { ...stage, daysInStage, enteredAt: enteredStageAt } : null,
          nextStage: next ? { ...next, requirements: nextCheck } : null,
          contact: contact ?? null,
          company: company ?? null,
          people: people.map((p) => ({ ...p, name: name(p.firstName, p.lastName) })),
          recentActivities,
          openTasks,
          suggestions,
          documents,
          idleDays,
          attention,
        },
      });
    }
  );

  routes.get(
    "/stale-deals",
    {
      id: "list-stale-deals",
      summary: "List open deals nobody is moving",
      description:
        "Open deals with no activity for `days` (default 14), or longer in their stage than the stage's `estimatedDays`, the longest idle first. Each comes with `idleDays`, `daysInStage`, `estimatedDays` and `reasons` (`idle`, `over-stage-estimate`). Filters: `pipelineId`, `assignedTo`. Pages with `limit` and `offset`; `hasMore` says there are more. No amounts. What to do about each is yours to propose: a task, a `schedule-recheck`, or a note for its owner. Requires CRM view access.",
      access: "session",
      permission: VIEW,
      input: { query: StaleQuery },
      output: { schema: Output },
    },
    async (c, input) => {
      const db = dbDe(c);
      const days = clampInt(input.query.days, 14, 1, 365);
      const limit = clampInt(input.query.limit, 50, 1, 200);
      const offset = clampInt(input.query.offset, 0, 0, 1_000_000);
      const lastTouch = sql`coalesce(${crmDeals.lastActivityAt}, ${crmDeals.createdAt})`;
      const enteredStage = sql`coalesce(${crmStageTransitions.enteredAt}, ${crmDeals.createdAt})`;
      const idle = sql<boolean>`${lastTouch} < now() - make_interval(days => ${days})`;
      const overdue = sql<boolean>`(${crmPipelineStages.estimatedDays} IS NOT NULL AND ${enteredStage} < now() - make_interval(days => ${crmPipelineStages.estimatedDays}))`;
      const filters: SQL[] = [eq(crmDeals.status, "open"), or(idle, overdue)!];
      if (input.query.pipelineId) filters.push(eq(crmDeals.pipelineId, input.query.pipelineId));
      if (input.query.assignedTo) filters.push(eq(crmDeals.assignedTo, input.query.assignedTo));
      const rows = await db
        .select({
          id: crmDeals.id,
          title: crmDeals.title,
          pipelineId: crmDeals.pipelineId,
          stageId: crmDeals.stageId,
          stageName: crmPipelineStages.name,
          assignedTo: crmDeals.assignedTo,
          lastActivityAt: crmDeals.lastActivityAt,
          createdAt: crmDeals.createdAt,
          enteredStageAt: crmStageTransitions.enteredAt,
          estimatedDays: crmPipelineStages.estimatedDays,
          idle,
          overdue,
        })
        .from(crmDeals)
        .leftJoin(crmPipelineStages, eq(crmPipelineStages.id, crmDeals.stageId))
        .leftJoin(crmStageTransitions, eq(crmStageTransitions.id, crmDeals.currentTransitionId))
        .where(and(...filters))
        .orderBy(asc(lastTouch), asc(crmDeals.id))
        .limit(limit + 1)
        .offset(offset);
      const hasMore = rows.length > limit;
      return c.json({
        hasMore,
        data: rows.slice(0, limit).map(({ idle: isIdle, overdue: isOverdue, ...r }) => ({
          ...r,
          idleDays: daysSince(r.lastActivityAt ?? r.createdAt),
          daysInStage: daysSince(r.enteredStageAt ?? r.createdAt),
          reasons: [...(isIdle ? ["idle"] : []), ...(isOverdue ? ["over-stage-estimate"] : [])],
        })),
        days,
      });
    }
  );

  routes.post(
    "/rechecks",
    {
      id: "schedule-recheck",
      summary: "Come back to a record later",
      description:
        "Leaves a task for yourself on the record (`reason` is its subject, due `inDays` or `at`, at most 90 days ahead), and at that moment the CRM announces `crm:recheck:due` `{ activityId, entityType, entityId }`, which can wake an agent. Whoever is woken checks that the task is still open (a person may have done it) and completes it when done. One open recheck per record and caller: a second one answers the first with `scheduled: false`. 404 if the record does not exist or you cannot see it. Requires CRM edit access.",
      access: "session",
      permission: EDIT,
      input: { body: Recheck },
      output: { schema: Output, status: 201 },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input, h) => {
      const db = dbDe(c);
      const body = input.body as z.infer<typeof Recheck>;
      const me = userOf(c)?.id ?? null;
      const dueAt = body.at ? new Date(body.at) : new Date(Date.now() + body.inDays! * DayMs);
      const delayMs = dueAt.getTime() - Date.now();
      if (delayMs < 0 || delayMs > 90 * DayMs + 60_000) throw AppError.validation("`at` must be in the next 90 days");

      const link: { dealId?: string; contactId?: string; companyId?: string } = {};
      if (body.entityType === "deal") {
        const deal = await dealOr404(db, body.entityId);
        Object.assign(link, { dealId: deal.id, contactId: deal.contactId ?? undefined, companyId: deal.companyId ?? undefined });
      } else {
        const t = body.entityType === "contact" ? crmContacts : crmCompanies;
        const [row] = await db.select({ id: t.id }).from(t).where(eq(t.id, body.entityId));
        if (!row) throw AppError.notFound(body.entityType === "contact" ? "Contact not found" : "Company not found");
        link[body.entityType === "contact" ? "contactId" : "companyId"] = row.id;
      }

      const column = body.entityType === "deal" ? crmActivities.dealId : body.entityType === "contact" ? crmActivities.contactId : crmActivities.companyId;
      const [open] = await db
        .select()
        .from(crmActivities)
        .where(
          and(
            eq(column, body.entityId),
            eq(crmActivities.type, "task"),
            isNull(crmActivities.completedAt),
            sql`${crmActivities.metadata} ->> 'recheck' = 'true'`,
            me ? eq(crmActivities.createdBy, me) : isNull(crmActivities.createdBy)
          )
        )
        .limit(1);
      if (open) return c.json({ data: open, scheduled: false }, 201);

      const queue = h.ctx.queue;
      if (!queue) throw AppError.badRequest("This Kitsuden has no job queue for kons: a recheck cannot be scheduled");
      const [task] = await db
        .insert(crmActivities)
        .values({
          type: "task",
          subject: body.reason,
          ...link,
          assignedTo: me,
          createdBy: me,
          dueDate: dueAt,
          metadata: { recheck: true, entityType: body.entityType, entityId: body.entityId },
        })
        .returning();
      const job = await queue.add(
        RECHECK_QUEUE,
        "due",
        { activityId: task!.id, entityType: body.entityType, entityId: body.entityId },
        { delayMs, dedupeKey: `recheck:${task!.id}`, attempts: 3, reason: "A recheck an agent or person scheduled" }
      );
      return c.json({ data: task, scheduled: true, jobId: job.id, dueAt: dueAt.toISOString() }, 201);
    }
  );

  routes.post(
    "/deals/:id/updates",
    {
      id: "propose-deal-update",
      summary: "Update a deal after a meeting or an email, in one bundle",
      description:
        "One bundle with any of: `note` (logged as a done activity: what happened, in your words, and its `source`), `nextTask` (an open task with its due date), `moveTo` (a stage of the same pipeline; its entry requirements apply, 400 with the check if unmet), `observations` (facts about the deal's people or company, weighed like `record-observation`). It is SENSITIVE: from an agent it usually becomes one proposal (202) a person approves whole or part by part; each top-level key is one part. Send what you can support from the text you were given and nothing else; give each part its evidence in `_evidence` (`field` is the key: `note`, `moveTo`…). Every part is checked before anything is written, and all of it is written in one transaction: if any part fails, nothing is written. 404 if the deal does not exist. Requires CRM edit access.",
      access: "session",
      permission: EDIT,
      sensitive: true,
      input: { params: ParamId, body: Bundle },
      output: { schema: Output, status: 201 },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input, h) => {
      const db = dbDe(c);
      const body = input.body as z.infer<typeof Bundle>;
      const me = userOf(c)?.id ?? null;
      const deal = await dealOr404(db, input.params.id);

      if (body.nextTask?.kind) {
        const kinds = await activityKinds(db);
        if (kinds.length > 0 && !kinds.some((k) => k.key === body.nextTask!.kind)) {
          throw AppError.validation(`Unknown activity kind: ${body.nextTask.kind}. Offered: ${kinds.map((k) => k.key).join(", ")}`);
        }
      }
      const allowedEntities = new Set<string>(
        [deal.contactId && `contact:${deal.contactId}`, deal.companyId && `company:${deal.companyId}`].filter((v): v is string => !!v)
      );
      if (body.observations?.length) {
        const extra = await db.select({ contactId: crmDealContacts.contactId }).from(crmDealContacts).where(eq(crmDealContacts.dealId, deal.id));
        for (const p of extra) allowedEntities.add(`contact:${p.contactId}`);
        const outside = body.observations.filter((o) => !allowedEntities.has(`${o.entityType}:${o.entityId}`));
        if (outside.length) throw AppError.validation("An observation is about someone who is not on this deal: record it with record-observation");
        for (const o of body.observations) await checkObservation(db, o);
      }
      // Every part is checked before anything is written, so a refused part leaves nothing behind even where the
      // request is not one transaction; the writes below can still fail on the database, and the request's
      // transaction undoes them then.
      if (body.moveTo) {
        const [target] = await db
          .select({ pipelineId: crmPipelineStages.pipelineId })
          .from(crmPipelineStages)
          .where(eq(crmPipelineStages.id, body.moveTo.stageId));
        if (!target || target.pipelineId !== deal.pipelineId) throw AppError.validation("Target stage not found in this pipeline");
        if (body.moveTo.stageId !== deal.stageId) {
          const check = await validateStageTransition(deal.id, body.moveTo.stageId, db);
          if (!check.canMove) throw AppError.badRequest("Validation failed", check);
        }
      }

      const done: Record<string, unknown> = {};
      if (body.note) {
        const at = body.note.occurredAt ? new Date(body.note.occurredAt) : new Date();
        const [note] = await db
          .insert(crmActivities)
          .values({
            type: body.note.type ?? "note",
            subject: body.note.subject,
            description: body.note.text,
            dealId: deal.id,
            contactId: deal.contactId,
            companyId: deal.companyId,
            createdBy: me,
            completedAt: at,
            completedBy: me,
            metadata: body.note.source ? { source: body.note.source } : {},
          })
          .returning();
        done.note = note;
      }
      if (body.nextTask) {
        const [task] = await db
          .insert(crmActivities)
          .values({
            type: "task",
            subject: body.nextTask.subject,
            dealId: deal.id,
            contactId: deal.contactId,
            companyId: deal.companyId,
            assignedTo: body.nextTask.assignedTo ?? deal.assignedTo ?? me,
            createdBy: me,
            dueDate: new Date(body.nextTask.dueDate),
            kind: body.nextTask.kind,
            priority: body.nextTask.priority,
          })
          .returning();
        done.nextTask = task;
      }
      if (body.observations?.length) {
        done.observations = [];
        for (const o of body.observations) (done.observations as unknown[]).push(await observe(db, o, me));
      }
      if (body.note || body.nextTask) {
        await db.update(crmDeals).set({ lastActivityAt: new Date() }).where(eq(crmDeals.id, deal.id));
      }
      // Last: a move runs the stage's actions, which read the deal as it is after the rest.
      if (body.moveTo) {
        const moved = await moveDeal(db, {
          dealId: deal.id,
          targetStageId: body.moveTo.stageId,
          userId: me,
          moveReason: body.moveTo.reason,
        });
        done.moveTo = { moved: !moved.already, stageId: moved.deal.stageId, transition: moved.transition ?? null, automation: moved.automation ?? null };
      }
      emitCrm("deal:updated-by-bundle", { dealId: deal.id, parts: Object.keys(done) });
      return c.json({ data: done }, 201);
    }
  );
}
