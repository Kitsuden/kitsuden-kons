/**
 * What every group of academy routes shares
 * ============================================================================
 *
 * The routes used to be one file of 5,500 lines whose helpers were closures inside
 * `academyOperations`. They live here now, built once per kon context, and each file in
 * `routes/` receives them: who the actor is, what a learner may see, how progress is computed,
 * how a certificate is issued.
 */
import { sceneForLearner } from "./services/scene";
import { createHash, randomBytes, randomInt } from "node:crypto";

import { can, isAgent, requireUser, type KonRouteContext } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";

import {
  additionalFileTable,
  assignmentTable,
  certificateTable,
  courseProgressTable,
  courseTable,
  groupUserTable,
  moduleProgressTable,
  moduleTable,
  openTaskTable,
  optionTable,
  questionTable,
  quizResultTable,
  quizTable,
  taskSubmissionTable,
  topicProgressTable,
  topicTable,
  userProfileTable,
  type Course,
  type Module,
  type OpenTask,
  type Quiz,
  type Topic,
} from "./academy-lms.schema";
import type { AcademyDb } from "./academy.db";
import { administersAcademy, agentManagesAcademy, managesAcademy } from "./academy.policy";
import type { AcademyActor, AcademyRole } from "./academy.policy";
import { all, first } from "./academy.queries";
import { canonicalJson, certificateHash } from "./services/credential";

/** The events this kon emits (kon.json `events.emits`). */
export const ACADEMY_EVENTS = {
  assignmentCreated: "academy-lms:assignment.created",
  learnerErased: "academy-lms:learner.erased",
  badgeAwarded: "academy-lms:badge.awarded",
  badgeRevoked: "academy-lms:badge.revoked",
  quizPassed: "academy-lms:quiz.passed",
  moduleCompleted: "academy-lms:module.completed",
  courseCompleted: "academy-lms:course.completed",
  coursePublished: "academy-lms:course.published",
  certificateIssued: "academy-lms:certificate.issued",
  certificateRevoked: "academy-lms:certificate.revoked",
  certificateExpiring: "academy-lms:certificate.expiring",
  learningPathDueSoon: "academy-lms:learning-path.due-soon",
  taskSubmitted: "academy-lms:task.submitted",
  taskGraded: "academy-lms:task.graded",
  appealOpened: "academy-lms:appeal.opened",
  appealResolved: "academy-lms:appeal.resolved",
  levelReached: "academy-lms:level.reached",
  challengeEnded: "academy-lms:challenge.ended",
  pathChanged: "academy-lms:path.changed",
} as const;

export type AcademyEvent = (typeof ACADEMY_EVENTS)[keyof typeof ACADEMY_EVENTS];

/** Fisher-Yates with the crypto generator: the order of the options gives nothing away. */
export function shuffled<T>(list: readonly T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The course as a learner may see it: published and active. */
/** Fails closed: a course object read without its status counts as a draft. */
export const isPublished = (course: { status?: string | null }) => course.status === "published";

export type IssueResult =
  | { ok: true; certificate: typeof certificateTable.$inferSelect; course: Course; reissued: boolean; created: boolean }
  | { ok: false; status: 403 | 404; error: string };

export function academyKit(ctx: KonContext) {
  const { db } = ctx;
  const dbInstance = db.instance as AcademyDb;
  /** As the system, inside the request's RLS transaction (see KonDatabase). */
  const asSystem = db.asSystem ?? (<T>(fn: () => Promise<T>) => fn());

  /**
   * Emits a kon event. The host delivers it after the request commits, never for a write that
   * rolled back. Not public: only this kon, the core (automation rules) and declared subscribers
   * hear it, because the payloads name learners.
   */
  function emit(event: AcademyEvent, payload: Record<string, unknown>): void {
    try {
      ctx.events?.emit(event, payload);
    } catch (err) {
      ctx.logger?.warn?.(`academy: could not emit ${event}: ${String(err)}`);
    }
  }

  // ── Who is asking ──────────────────────────────────────────────────────────

  /** Role in the academy, only if the profile exists and is active. */
  async function academyRoleOf(userId: string): Promise<AcademyRole | null> {
    const [profile] = await dbInstance
      .select({ role: userProfileTable.trainingRole, active: userProfileTable.active })
      .from(userProfileTable)
      .where(eq(userProfileTable.userId, userId))
      .limit(1);
    return profile?.active ? profile.role : null;
  }

  /** The session user with their academy role. 401 if there is no session. */
  async function actorOf(c: KonRouteContext): Promise<AcademyActor> {
    const user = requireUser(c);
    return { ...user, academyRole: await academyRoleOf(user.id) } as AcademyActor;
  }

  /**
   * The operation's `before`: adds the academy role to the request's user, so the policy's
   * `manage`/`administer` see it (the session only carries the global role).
   */
  const withAcademyRole: MiddlewareHandler = async (c, next) => {
    const user = (c.get as (k: string) => unknown)("user") as { id?: string } | undefined;
    if (user?.id) {
      (c.set as (k: string, v: unknown) => void)("user", {
        ...user,
        academyRole: await academyRoleOf(user.id),
      });
    }
    await next();
  };

  /** A person decides; an agent only proposes (grades, appeal resolutions). */
  const isAgentActor = (actor: AcademyActor) => isAgent(actor as never);

  /**
   * Can this actor act on these students and groups? The admin, anyone; the supervisor, only
   * the students and groups they supervise (`academy_supervises_*`, migration 0004, so the
   * application and RLS say the same thing). Returns the rejection reason, or `null`.
   */
  async function outsideTheirGroups(
    actor: AcademyActor,
    target: { userIds?: (string | null | undefined)[]; groupIds?: (string | null | undefined)[] }
  ): Promise<string | null> {
    // A managing agent has no groups: its scope covers every learner (academy.policy.ts).
    if (administersAcademy(actor) || agentManagesAcademy(actor)) return null;
    for (const groupId of target.groupIds ?? []) {
      if (!groupId) continue;
      const r = (await dbInstance.execute(
        sql`SELECT academy_supervises_group(${groupId}) AS ok`
      )) as unknown as { rows: { ok: boolean }[] };
      if (!r.rows[0]?.ok) return "You can only assign to groups you supervise";
    }
    for (const userId of target.userIds ?? []) {
      if (!userId) continue;
      const r = (await dbInstance.execute(
        sql`SELECT academy_supervises_user(${userId}) AS ok`
      )) as unknown as { rows: { ok: boolean }[] };
      if (!r.rows[0]?.ok) return "You can only act on students of the groups you supervise";
    }
    return null;
  }

  // ── What a learner may see ─────────────────────────────────────────────────

  /** Courses assigned to the user: directly or through their groups. */
  async function assignedCourses(userId: string): Promise<string[]> {
    const direct = await dbInstance
      .select({ courseId: assignmentTable.courseId })
      .from(assignmentTable)
      .where(eq(assignmentTable.userId, userId));
    const byGroup = await dbInstance
      .select({ courseId: assignmentTable.courseId })
      .from(assignmentTable)
      .innerJoin(groupUserTable, eq(groupUserTable.groupId, assignmentTable.groupId))
      .where(eq(groupUserTable.userId, userId));
    return [...new Set([...direct, ...byGroup].map((a) => a.courseId))];
  }

  async function assignedToCourse(userId: string, courseId: string): Promise<boolean> {
    return (await assignedCourses(userId)).includes(courseId);
  }

  /**
   * Can this actor see the course content? Whoever manages it, yes; a student, only if
   * assigned and the course is active AND published (a draft is the authors' only). The routes
   * answer 404 rather than 403: whether a course exists is none of the business of whoever does
   * not have it.
   */
  async function canViewCourse(
    actor: AcademyActor,
    course: { id: string; active?: boolean | null; status?: string | null }
  ): Promise<boolean> {
    const assigned = managesAcademy(actor) || (await assignedToCourse(actor.id!, course.id));
    return can(
      actor,
      "view",
      { id: course.id, assigned, active: course.active ?? true, published: isPublished(course) },
      "academy-course"
    );
  }

  /** Course of a module, with a single query. */
  async function courseOfModule(moduleId: string) {
    const [row] = await dbInstance
      .select({
        id: courseTable.id,
        active: courseTable.active,
        status: courseTable.status,
        allowPlacement: courseTable.allowPlacement,
        moduleActive: moduleTable.active,
      })
      .from(moduleTable)
      .innerJoin(courseTable, eq(courseTable.id, moduleTable.courseId))
      .where(eq(moduleTable.id, moduleId))
      .limit(1);
    return row ?? null;
  }

  /** An option as a student sees it: WITHOUT `isCorrect`. */
  const withoutSolution = (o: typeof optionTable.$inferSelect) => ({
    id: o.id,
    questionId: o.questionId,
    text: o.text,
    position: o.position,
  });

  /**
   * Modules → topics (+files) → quiz → questions → options, and tasks, of a course, with flat
   * queries (the schema declares no `relations()`).
   *
   * `forTeam = false` is the STUDENT view: no drafts (`active` false), no `isCorrect` in the
   * options and no `explanation` in the questions (both are shown only after an attempt), and the
   * options in a new order when the quiz shuffles.
   */
  async function courseTree(courseId: string, forTeam: boolean, moduleOnly?: string) {
    const modules = (
      await dbInstance
        .select()
        .from(moduleTable)
        .where(
          moduleOnly
            ? and(eq(moduleTable.courseId, courseId), eq(moduleTable.id, moduleOnly))
            : eq(moduleTable.courseId, courseId)
        )
        .orderBy(asc(moduleTable.position))
    ).filter((m: Module) => forTeam || m.active);
    const moduleIds = modules.map((m: Module) => m.id);

    const topics = moduleIds.length
      ? (
          await dbInstance
            .select()
            .from(topicTable)
            .where(inArray(topicTable.moduleId, moduleIds))
            .orderBy(asc(topicTable.position))
        ).filter((t: Topic) => forTeam || t.active)
      : [];
    const topicIds = topics.map((t: Topic) => t.id);
    const files = topicIds.length
      ? await dbInstance
          .select()
          .from(additionalFileTable)
          .where(inArray(additionalFileTable.topicId, topicIds))
          .orderBy(asc(additionalFileTable.position))
      : [];

    const quizzes = moduleIds.length
      ? (
          await dbInstance.select().from(quizTable).where(inArray(quizTable.moduleId, moduleIds))
        ).filter((q: Quiz) => forTeam || q.active)
      : [];
    const quizIds = quizzes.map((q: Quiz) => q.id);
    const questions = quizIds.length
      ? (
          await dbInstance
            .select()
            .from(questionTable)
            .where(inArray(questionTable.quizId, quizIds))
            .orderBy(asc(questionTable.position))
        ).filter((p: typeof questionTable.$inferSelect) => forTeam || p.active)
      : [];
    const questionIds = questions.map((p: typeof questionTable.$inferSelect) => p.id);
    const options = questionIds.length
      ? await dbInstance
          .select()
          .from(optionTable)
          .where(inArray(optionTable.questionId, questionIds))
          .orderBy(asc(optionTable.position))
      : [];
    const tasks = moduleIds.length
      ? (
          await dbInstance
            .select()
            .from(openTaskTable)
            .where(inArray(openTaskTable.moduleId, moduleIds))
            .orderBy(asc(openTaskTable.position))
        ).filter((t: OpenTask) => forTeam || t.active)
      : [];

    return modules.map((m: Module) => {
      const quiz = quizzes.find((q: Quiz) => q.moduleId === m.id);
      return {
        ...m,
        topics: topics
          .filter((t: Topic) => t.moduleId === m.id)
          .map((t: Topic) => ({
            ...t,
            // A learner never receives the answers of a scene's quiz: the kon grades it.
            scene: forTeam ? t.scene : sceneForLearner(t.scene),
            files: files.filter((a: typeof additionalFileTable.$inferSelect) => a.topicId === t.id),
          })),
        tasks: tasks.filter((t: OpenTask) => t.moduleId === m.id),
        quiz: quiz
          ? {
              ...quiz,
              questions: questions
                .filter((p: typeof questionTable.$inferSelect) => p.quizId === quiz.id)
                .map((p: typeof questionTable.$inferSelect) => {
                  const own = options.filter(
                    (o: typeof optionTable.$inferSelect) => o.questionId === p.id
                  );
                  if (forTeam) return { ...p, options: own };
                  const { explanation: _hidden, ...question } = p;
                  return {
                    ...question,
                    options: (quiz.shuffleOptions ? shuffled(own) : own).map(withoutSolution),
                  };
                }),
            }
          : null,
      };
    });
  }

  // ── Progress ───────────────────────────────────────────────────────────────

  /**
   * A student's progress in a course: completed active topics + passed active quizzes (not set
   * aside by a recertification) + passed active tasks, over the total. Complete when nothing is
   * missing. Returns whether it is complete and whether this call completed it.
   */
  async function recalculateCourseProgress(
    userId: string,
    courseId: string
  ): Promise<{ completed: boolean; newlyCompleted: boolean }> {
    const modules = (await all(dbInstance, moduleTable, eq(moduleTable.courseId, courseId))).filter(
      (m) => m.active
    );
    const moduleIds = modules.map((m) => m.id);
    const topics = moduleIds.length
      ? (await all(dbInstance, topicTable, inArray(topicTable.moduleId, moduleIds))).filter((t) => t.active)
      : [];
    const quizzes = moduleIds.length
      ? (await all(dbInstance, quizTable, inArray(quizTable.moduleId, moduleIds))).filter((q) => q.active)
      : [];
    const tasks = moduleIds.length
      ? (await all(dbInstance, openTaskTable, inArray(openTaskTable.moduleId, moduleIds))).filter((t) => t.active)
      : [];
    const topicIds = topics.map((t) => t.id);
    const quizIds = quizzes.map((q) => q.id);
    const taskIds = tasks.map((t) => t.id);
    const doneTopicIds = topicIds.length
      ? (
          await all(
            dbInstance,
            topicProgressTable,
            and(
              eq(topicProgressTable.userId, userId),
              inArray(topicProgressTable.topicId, topicIds),
              eq(topicProgressTable.completed, true)
            )
          )
        ).map((p) => p.topicId)
      : [];
    const passedQuizIds = quizIds.length
      ? new Set(
          (
            await all(
              dbInstance,
              quizResultTable,
              and(
                eq(quizResultTable.userId, userId),
                inArray(quizResultTable.quizId, quizIds),
                eq(quizResultTable.passed, true),
                isNull(quizResultTable.supersededAt)
              )
            )
          ).map((r) => r.quizId)
        )
      : new Set<string>();
    const passedTaskIds = taskIds.length
      ? new Set(
          (
            await all(
              dbInstance,
              taskSubmissionTable,
              and(
                eq(taskSubmissionTable.userId, userId),
                inArray(taskSubmissionTable.taskId, taskIds),
                eq(taskSubmissionTable.passed, true)
              )
            )
          ).map((s) => s.taskId)
        )
      : new Set<string>();
    const doneTopics = new Set(doneTopicIds);
    const total = topicIds.length + quizIds.length + taskIds.length;
    const facts = doneTopics.size + passedQuizIds.size + passedTaskIds.size;
    const progressPercentage = total > 0 ? Math.round((facts / total) * 100) : 0;
    const completed = total > 0 && facts >= total;
    const before = await first(
      dbInstance,
      courseProgressTable,
      and(eq(courseProgressTable.userId, userId), eq(courseProgressTable.courseId, courseId))
    );
    const now = new Date();
    const [progressRow] = await dbInstance
      .insert(courseProgressTable)
      .values({
        userId,
        courseId,
        progressPercent: progressPercentage,
        completed,
        completedAt: completed ? now : null,
      })
      .onConflictDoUpdate({
        target: [courseProgressTable.userId, courseProgressTable.courseId],
        set: {
          progressPercent: progressPercentage,
          completed,
          // The first time it is completed; not overwritten on recalculation.
          completedAt: completed ? sql`coalesce(${courseProgressTable.completedAt}, now())` : null,
          updatedAt: now,
        },
      })
      .returning({ id: courseProgressTable.id });
    // Each module whose active topics, quizzes and tasks are all done, recorded once: the first
    // time is the one that says "module completed".
    const doneModules = modules.filter((m) => {
      const own = <T extends { moduleId: string; id: string }>(rows: T[]) => rows.filter((r) => r.moduleId === m.id);
      const items = own(topics).length + own(quizzes).length + own(tasks).length;
      return (
        items > 0 &&
        own(topics).every((t) => doneTopics.has(t.id)) &&
        own(quizzes).every((q) => passedQuizIds.has(q.id)) &&
        own(tasks).every((t) => passedTaskIds.has(t.id))
      );
    });
    if (progressRow && doneModules.length) {
      const fresh = await dbInstance
        .insert(moduleProgressTable)
        .values(doneModules.map((m) => ({ courseProgressId: progressRow.id, moduleId: m.id })))
        .onConflictDoNothing({ target: [moduleProgressTable.courseProgressId, moduleProgressTable.moduleId] })
        .returning({ moduleId: moduleProgressTable.moduleId });
      for (const { moduleId } of fresh) emit(ACADEMY_EVENTS.moduleCompleted, { courseId, moduleId, userId });
    }
    const newlyCompleted = completed && !before?.completed;
    if (newlyCompleted) emit(ACADEMY_EVENTS.courseCompleted, { courseId, userId });
    return { completed, newlyCompleted };
  }

  // ── Versions ───────────────────────────────────────────────────────────────

  /** The course and its whole tree, as the authors see it: what a version freezes. */
  async function courseSnapshot(course: Course) {
    const modules = await courseTree(course.id, true);
    return {
      course: {
        id: course.id,
        title: course.title,
        description: course.description,
        durationHours: course.durationHours,
        courseType: course.courseType,
        certificateValidityDays: course.certificateValidityDays,
        allowPlacement: course.allowPlacement,
      },
      // Timestamps out: a version is what the course says, not when rows were touched.
      modules: JSON.parse(
        JSON.stringify(modules, (k, v) =>
          k === "createdAt" || k === "updatedAt" || k === "uploadedAt" ? undefined : v
        )
      ),
    };
  }

  const snapshotHash = (snapshot: unknown) =>
    createHash("sha256").update(canonicalJson(snapshot)).digest("hex");

  // ── Certificates ───────────────────────────────────────────────────────────

  /** Unpredictable certificate code: 140 bits. */
  const certificateCode = () => {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const chunk = (n: number) =>
      Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join("");
    return `CERT-${chunk(8)}-${chunk(8)}-${chunk(12)}`;
  };

  const DAY_MS = 86_400_000;

  /** `valid`, `revoked`, `expired` — the stored status, or expired once past `expiresAt`. */
  function certificateState(
    cert: { status: string; expiresAt: Date | null },
    now: Date = new Date()
  ): "valid" | "revoked" | "expired" {
    if (cert.status === "revoked") return "revoked";
    if (cert.status === "expired") return "expired";
    if (cert.expiresAt && cert.expiresAt.getTime() <= now.getTime()) return "expired";
    return "valid";
  }

  /**
   * Issues the user's certificate of a course, or returns the one they have.
   *
   *   · not completed, or survey not done → 403
   *   · revoked → 403 (only a person in the academy can lift it: revoking is final here)
   *   · expired, and the course completed again after it was issued → the same row is issued
   *     again: new code (the old one is kept in `previousCodes` and verifies as replaced), new
   *     dates, hash and course version
   *   · expired and not completed again → 403: recertify first
   */
  async function issueCertificate(
    user: { id: string; name?: string | null; email?: string | null },
    courseId: string
  ): Promise<IssueResult> {
    const course = await first(dbInstance, courseTable, eq(courseTable.id, courseId));
    if (!course) return { ok: false, status: 404, error: "Course not found" };

    const progress = await first(
      dbInstance,
      courseProgressTable,
      and(
        eq(courseProgressTable.userId, user.id),
        eq(courseProgressTable.courseId, courseId),
        eq(courseProgressTable.completed, true),
        eq(courseProgressTable.surveyCompleted, true)
      )
    );
    if (!progress) {
      return {
        ok: false,
        status: 403,
        error:
          "Not eligible for a certificate. You must complete the course and the satisfaction survey.",
      };
    }

    // Serialize issuing per (user, course): two parallel requests would both insert.
    await dbInstance.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`academy:certificate:${user.id}:${courseId}`}))`
    );

    const existing = await first(
      dbInstance,
      certificateTable,
      and(eq(certificateTable.userId, user.id), eq(certificateTable.courseId, courseId))
    );
    const now = new Date();
    const state = existing ? certificateState(existing, now) : null;

    if (existing && state === "revoked") {
      return { ok: false, status: 403, error: "This certificate was revoked" };
    }
    if (existing && state === "valid") {
      return { ok: true, certificate: existing, course, reissued: false, created: false };
    }
    if (existing && state === "expired") {
      const issued = existing.issuedAt ?? existing.generatedAt;
      const completedAgain =
        progress.completedAt && issued && progress.completedAt.getTime() > issued.getTime();
      if (!completedAgain) {
        return {
          ok: false,
          status: 403,
          error: "This certificate expired. Recertify: answer the course's quizzes again.",
        };
      }
    }

    const code = certificateCode();
    const expiresAt = course.certificateValidityDays
      ? new Date(now.getTime() + course.certificateValidityDays * DAY_MS)
      : null;
    // Capped: the certificate freezes it, the PDF and the credential render it.
    const rawName = user.name || user.email || null;
    const userName = rawName ? rawName.slice(0, 200) : null;
    const contentHash = certificateHash({
      code,
      userId: user.id,
      userName,
      courseId,
      courseName: course.title,
      courseVersion: course.version,
      completedAt: progress.completedAt ? progress.completedAt.toISOString() : null,
      issuedAt: now.toISOString(),
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
    });
    const values = {
      code,
      status: "valid",
      issuedAt: now,
      expiresAt,
      contentHash,
      courseVersion: course.version,
      revokedAt: null,
      revokedReason: null,
      revokedBy: null,
      dataJson: {
        userName,
        courseName: course.title,
        completedAt: progress.completedAt,
        durationHours: course.durationHours,
      },
    };

    let certificate: typeof certificateTable.$inferSelect;
    if (existing) {
      [certificate] = await dbInstance
        .update(certificateTable)
        .set({ ...values, previousCodes: [...(existing.previousCodes ?? []), existing.code] })
        .where(eq(certificateTable.id, existing.id))
        .returning();
    } else {
      [certificate] = await dbInstance
        .insert(certificateTable)
        .values({ userId: user.id, courseId, ...values })
        .returning();
    }

    emit(ACADEMY_EVENTS.certificateIssued, {
      courseId,
      userId: user.id,
      courseVersion: course.version,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      reissued: Boolean(existing),
    });
    return { ok: true, certificate, course, reissued: Boolean(existing), created: !existing };
  }

  return {
    ctx,
    dbInstance,
    asSystem,
    emit,
    academyRoleOf,
    actorOf,
    withAcademyRole,
    isAgentActor,
    outsideTheirGroups,
    assignedCourses,
    assignedToCourse,
    canViewCourse,
    courseOfModule,
    withoutSolution,
    courseTree,
    recalculateCourseProgress,
    courseSnapshot,
    snapshotHash,
    certificateCode,
    certificateState,
    issueCertificate,
  };
}

export type AcademyKit = ReturnType<typeof academyKit>;
