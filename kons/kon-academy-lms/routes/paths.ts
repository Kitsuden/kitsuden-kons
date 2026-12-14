/**
 * Personal paths (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * A learner asks for their own order of a course's modules, built by rules from their diagnostic
 * and profile (`services/paths.ts`), or by the AI with their consent (POST /ai/courses/:id/path in
 * routes/ai.ts). It is advice: it never changes the course for anyone, never opens a module and
 * never counts toward the certificate, whose rules stay the course's. The learner resets it to
 * the course's own order at any time. Academy administrators turn paths off per course and set
 * the thresholds of the recalibration that follows each quiz result.
 */
import { and, asc, eq } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import { courseTable, learnerPathTable, topicTable, type LearnerPath, type PathStep } from "../academy-lms.schema";
import { ACADEMY_EVENTS, type AcademyKit } from "../academy.kit";
import type { AcademyDb } from "../academy.db";
import { first } from "../academy.queries";
import { ADMINISTER, ANY_ACCOUNT, registry, validatedAsBefore } from "../operations";
import { Obj, ParamId } from "../schemas";
import { inStepWith, lockPath, pathModules, rulesPath, savePath } from "../services/paths";

type Registry = ReturnType<typeof registry>;
type Course = typeof courseTable.$inferSelect;

const PathSettings = z
  .object({
    enabled: z.boolean().optional().describe("Personal paths in this course (on by default)"),
    farGap: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Points below the passing score from which a result counts as far (default 20)"),
    aheadMargin: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Points above the passing score that move the learner ahead (default 20)"),
  })
  .strict();

const PATH_NOTE =
  " Advice only: it never opens a module, never marks anything as done and never counts toward the certificate, whose rules stay the course's.";

/**
 * A path as the learner reads it: each step with its module's title and, for reinforcement, the
 * material to use (the module's quiz for practice and its topics to explain again, which
 * POST /ai/quizzes/:id/practice and POST /ai/topics/:id/explanation write with consent).
 */
export async function describePath(db: AcademyDb, course: Course, path: LearnerPath | null) {
  const modules = await pathModules(db, course.id);
  const byId = new Map(modules.map((m) => [m.moduleId, m]));
  const own: PathStep[] = modules.map((m) => ({ kind: "module", moduleId: m.moduleId, status: "todo" }));
  const steps = path ? inStepWith(path.steps, modules) : own;
  const reinforced = [...new Set(steps.filter((s) => s.kind === "reinforce").map((s) => s.moduleId))];
  const topics = reinforced.length
    ? ((await db
        .select({ id: topicTable.id, moduleId: topicTable.moduleId, kind: topicTable.kind, active: topicTable.active })
        .from(topicTable)
        .orderBy(asc(topicTable.position), asc(topicTable.id))) as Array<{
        id: string;
        moduleId: string;
        kind: string | null;
        active: boolean;
      }>).filter((t) => t.active && t.kind !== "scene" && reinforced.includes(t.moduleId))
    : [];
  return {
    courseId: course.id,
    enabled: course.personalPaths,
    personal: Boolean(path),
    source: path?.source ?? "course",
    revision: path?.revision ?? 0,
    lastChange: path?.lastChange ?? null,
    countsTowardCertificate: false,
    steps: steps.map((s) => ({
      kind: s.kind,
      moduleId: s.moduleId,
      title: byId.get(s.moduleId)?.title ?? null,
      ...(s.kind === "module" ? { status: s.status ?? "todo" } : {}),
      ...(s.kind === "reinforce"
        ? {
            gap: s.gap ?? "close",
            note: s.note ?? null,
            practiceQuizId: byId.get(s.moduleId)?.quizId ?? null,
            topicIds: topics.filter((t) => t.moduleId === s.moduleId).map((t) => t.id),
          }
        : {}),
      reason: s.reason ?? null,
    })),
  };
}

export function registerPathRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, actorOf, withAcademyRole, canViewCourse, emit } = kit;

  async function readableCourse(actor: Awaited<ReturnType<typeof actorOf>>, id: string): Promise<Course | null> {
    const course = (await first(dbInstance, courseTable, eq(courseTable.id, id))) as Course | null;
    return course && (await canViewCourse(actor, course)) ? course : null;
  }

  const pathOf = async (userId: string, courseId: string) =>
    (await first(
      dbInstance,
      learnerPathTable,
      and(eq(learnerPathTable.userId, userId), eq(learnerPathTable.courseId, courseId))
    )) as LearnerPath | null;

  app.get(
    "/courses/:id/path",
    {
      id: "get-my-course-path",
      summary: "Your path through a course",
      description:
        "Your personal order of the course's modules, with reinforcement before the ones you struggle with (`gap` close or far, and the quiz and topics to work on), or the course's own order when you have none (`personal: false`). Modules the diagnostic placed come last as `known`." +
        PATH_NOTE +
        " 404 if you cannot read the course. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Course id") },
      output: { schema: Obj },
    },
    async (c) => {
      const actor = await actorOf(c);
      const course = await readableCourse(actor, c.req.param("id"));
      if (!course) return c.json({ error: "Course not found" }, 404);
      const path = course.personalPaths ? await pathOf(actor.id!, course.id) : null;
      return c.json(await describePath(dbInstance, course, path));
    }
  );

  app.post(
    "/courses/:id/path",
    {
      id: "build-my-course-path",
      summary: "Build your path through a course, by rules",
      description:
        "Builds (or builds again) your personal path by rules, with no AI: the modules your last diagnostic placed go last as `known`; a module it failed gets reinforcement first, `far` when you scored the course's far gap or more below the passing score, else `close` (if your profile says `advanced`, only the far ones). After each quiz result the path adjusts itself. For an order proposed by the AI: POST /ai/courses/:id/path." +
        PATH_NOTE +
        " 409 while personal paths are off in the course, 404 if you cannot read it. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Course id") },
      output: { schema: Obj },
      errors: ["KITSUDEN_E_CONFLICT"],
    },
    async (c) => {
      const actor = await actorOf(c);
      const course = await readableCourse(actor, c.req.param("id"));
      if (!course) return c.json({ error: "Course not found" }, 404);
      if (!course.personalPaths) return c.json({ error: "Personal paths are off in this course" }, 409);
      await lockPath(dbInstance, actor.id!, course.id);
      const steps = await rulesPath(dbInstance, actor.id!, course);
      const saved = await savePath(dbInstance, actor.id!, course.id, steps, { type: "built" });
      emit(ACADEMY_EVENTS.pathChanged, {
        userId: actor.id!,
        courseId: course.id,
        revision: String(saved.revision),
        change: "built",
      });
      return c.json(await describePath(dbInstance, course, saved));
    }
  );

  app.delete(
    "/courses/:id/path",
    {
      id: "reset-my-course-path",
      summary: "Go back to the course's own order",
      description:
        "Deletes your personal path: you follow the course's own order again, and quiz results no longer adjust anything until you build a path again. Your progress, results and certificate are untouched. Returns the course's order. 404 if you cannot read the course. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Course id") },
      output: { schema: Obj },
    },
    async (c) => {
      const actor = await actorOf(c);
      const course = await readableCourse(actor, c.req.param("id"));
      if (!course) return c.json({ error: "Course not found" }, 404);
      await lockPath(dbInstance, actor.id!, course.id);
      const gone = await dbInstance
        .delete(learnerPathTable)
        .where(and(eq(learnerPathTable.userId, actor.id!), eq(learnerPathTable.courseId, course.id)))
        .returning({ revision: learnerPathTable.revision });
      if (gone.length) {
        emit(ACADEMY_EVENTS.pathChanged, {
          userId: actor.id!,
          courseId: course.id,
          revision: "0",
          change: "reset",
        });
      }
      return c.json(await describePath(dbInstance, course, null));
    }
  );

  app.put(
    "/courses/:id/path-settings",
    {
      id: "put-course-path-settings",
      summary: "Personal paths in a course, and their thresholds",
      description:
        "Turns personal paths on or off in the course (on by default) and sets the recalibration after each quiz result: `farGap` (1-100, default 20) points below the passing score from which a failure counts as far, `aheadMargin` (1-100, default 20) points above it that move a learner ahead. Turning paths off keeps the learners' paths but stops showing and adjusting them. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: ParamId("Course id"), body: PathSettings, validatesHandler: true },
      output: { schema: Obj },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, PathSettings, input.body);
      if (valid instanceof Response) return valid;
      const id = c.req.param("id");
      const set: Partial<Course> = {};
      if (valid.enabled !== undefined) set.personalPaths = valid.enabled;
      if (valid.farGap !== undefined) set.pathFarGap = valid.farGap;
      if (valid.aheadMargin !== undefined) set.pathAheadMargin = valid.aheadMargin;
      const [row] = Object.keys(set).length
        ? ((await dbInstance.update(courseTable).set(set).where(eq(courseTable.id, id)).returning()) as Course[])
        : ((await dbInstance.select().from(courseTable).where(eq(courseTable.id, id)).limit(1)) as Course[]);
      if (!row) return c.json({ error: "Course not found" }, 404);
      return c.json({ courseId: row.id, enabled: row.personalPaths, farGap: row.pathFarGap, aheadMargin: row.pathAheadMargin });
    }
  );
}
