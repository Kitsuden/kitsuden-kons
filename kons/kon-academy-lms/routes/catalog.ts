/**
 * Open catalog, self-enrolment and scene topics (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * A course is `assigned` (as before: only whoever it is assigned to sees it) or `open`: listed in
 * the catalog to anyone signed in, who may enrol themselves. Enrolling writes an ordinary
 * assignment marked `selfEnrolled`, so everything else (visibility, progress, certificates) works
 * as for an assigned course; a learner may undo only an enrolment they made.
 *
 * A topic of kind `scene` holds a tallao-stage scene. Its quiz is graded here, never in the
 * browser: passing it completes the topic and counts toward the course's progress.
 */
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import {
  assignmentTable,
  courseTable,
  sceneResultTable,
  topicProgressTable,
  topicTable,
} from "../academy-lms.schema";
import { ACADEMY_EVENTS, type AcademyKit } from "../academy.kit";
import { first } from "../academy.queries";
import { ANY_ACCOUNT, registry, validatedAsBefore } from "../operations";
import { Obj, ParamId, Row } from "../schemas";
import { gradeScene, sceneQuizOf } from "../services/scene";

type Registry = ReturnType<typeof registry>;

const CatalogQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).optional(),
    q: z.string().max(200).optional().describe("Words in the title or description"),
  })
  .passthrough();
const SceneAnswers = z
  .object({ answers: z.array(z.number().int().min(0).max(5)).min(1).max(20) })
  .strict();

/** The fields of a course a catalog shows. */
const listed = (c: typeof courseTable.$inferSelect) => ({
  id: c.id,
  title: c.title,
  description: c.description,
  coverColor: c.coverColor,
  mediaId: c.mediaId,
  durationHours: c.durationHours,
  courseType: c.courseType,
  language: c.language,
  publishedAt: c.publishedAt,
});

export function registerCatalogRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, actorOf, emit, assignedCourses, canViewCourse, courseOfModule, recalculateCourseProgress } = kit;

  const openCourse = async (id: string) => {
    const course = await first(dbInstance, courseTable, eq(courseTable.id, id));
    return course && course.active && course.status === "published" && course.enrollment === "open" ? course : null;
  };

  app.get(
    "/catalog",
    {
      id: "list-catalog",
      summary: "The open catalog",
      description:
        "Published, active courses open to self-enrolment, newest first, with `enrolled` (whether they are already yours, enrolled or assigned). `q` filters by words in the title or description; `limit` (1-100, default 50) and `offset` page it. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { query: CatalogQuery },
      output: { schema: z.object({ courses: z.array(Row), total: z.number() }).passthrough() },
    },
    async (c) => {
      const parsed = CatalogQuery.safeParse(c.req.query());
      if (!parsed.success) return c.json(parsed, 400);
      const { limit = 50, offset = 0, q } = parsed.data;
      const actor = await actorOf(c);
      const words = q?.trim() ? `%${q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
      const where = and(
        eq(courseTable.active, true),
        eq(courseTable.status, "published"),
        eq(courseTable.enrollment, "open"),
        words ? sql`(${courseTable.title} ILIKE ${words} OR ${courseTable.description} ILIKE ${words})` : sql`true`
      );
      const [{ total }] = await dbInstance.select({ total: count() }).from(courseTable).where(where);
      const rows = await dbInstance
        .select()
        .from(courseTable)
        .where(where)
        .orderBy(sql`${courseTable.publishedAt} DESC NULLS LAST`, asc(courseTable.id))
        .limit(limit)
        .offset(offset);
      const mine = new Set(await assignedCourses(actor.id!));
      return c.json({
        courses: rows.map((r: typeof courseTable.$inferSelect) => ({ ...listed(r), enrolled: mine.has(r.id) })),
        total: Number(total),
        hasMore: offset + rows.length < Number(total),
      });
    }
  );

  app.post(
    "/courses/:id/enroll",
    {
      id: "enroll-in-course",
      summary: "Enrol yourself in an open course",
      description:
        "Adds an open course of the catalog to your courses. A course that is not open, published and active is a 404. Enrolling again, or in a course already assigned to you, changes nothing (`already: true`). Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: ParamId("Course id") },
      output: { status: 201, otherStatuses: [200], schema: z.object({ enrolled: z.literal(true) }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      idempotent: true,
    },
    async (c) => {
      const actor = await actorOf(c);
      const course = await openCourse(c.req.param("id"));
      if (!course) return c.json({ error: "Course not found" }, 404);
      if ((await assignedCourses(actor.id!)).includes(course.id)) return c.json({ enrolled: true, already: true });
      const [assignment] = await dbInstance
        .insert(assignmentTable)
        .values({ courseId: course.id, userId: actor.id!, assignedById: actor.id!, selfEnrolled: true })
        .returning();
      emit(ACADEMY_EVENTS.assignmentCreated, {
        courseId: course.id,
        userId: actor.id,
        groupId: null,
        learningPathId: null,
      });
      return c.json({ enrolled: true, already: false, assignment }, 201);
    }
  );

  app.delete(
    "/courses/:id/enroll",
    {
      id: "leave-course",
      summary: "Leave a course you enrolled in",
      description:
        "Undoes your own enrolment in an open course. A course assigned to you by someone else stays (409); your progress and certificates are kept. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: ParamId("Course id") },
      output: { schema: z.object({ enrolled: z.literal(false) }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c) => {
      const actor = await actorOf(c);
      const courseId = c.req.param("id");
      const rows = await dbInstance
        .select()
        .from(assignmentTable)
        .where(and(eq(assignmentTable.courseId, courseId), eq(assignmentTable.userId, actor.id!)));
      if (rows.length === 0) return c.json({ error: "You are not enrolled in this course" }, 404);
      const own = rows.filter((r: typeof assignmentTable.$inferSelect) => r.selfEnrolled);
      if (own.length === 0) return c.json({ error: "This course was assigned to you: only who assigned it can remove it" }, 409);
      await dbInstance.delete(assignmentTable).where(
        inArray(
          assignmentTable.id,
          own.map((r: typeof assignmentTable.$inferSelect) => r.id)
        )
      );
      const stillAssigned = (await assignedCourses(actor.id!)).includes(courseId);
      return c.json({ enrolled: false, stillAssigned });
    }
  );

  app.post(
    "/topics/:id/scene-answers",
    {
      id: "answer-scene",
      summary: "Answer the questions of a scene topic",
      description: `Grades your answers to a scene topic's questions (\`answers[i]\`: the index, from 0, of the option you chose for question \`i\`). Returns the score and, per question, whether you were right, the right option and its explanation. Passing (70% or more) completes the topic and counts toward the course's progress. Only topics of courses you can open (404 otherwise); 409 for a topic that is not a scene with questions. Any signed-in account.`,
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: ParamId("Topic id"), body: SceneAnswers, validatesHandler: true },
      output: { schema: z.object({ percent: z.number(), passed: z.boolean(), questions: z.array(Obj) }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, SceneAnswers, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const topic = await first(dbInstance, topicTable, eq(topicTable.id, c.req.param("id")));
      const course = topic ? await courseOfModule(topic.moduleId) : null;
      if (!topic || !course || !topic.active || !course.moduleActive || !(await canViewCourse(actor, course))) {
        return c.json({ error: "Topic not found" }, 404);
      }
      if (topic.kind !== "scene" || sceneQuizOf(topic.scene).length === 0) {
        return c.json({ error: "This topic is not a scene with questions" }, 409);
      }
      const grade = gradeScene(topic.scene, valid.answers);
      if ("error" in grade) return c.json({ error: grade.error }, 400);
      await dbInstance.insert(sceneResultTable).values({
        userId: actor.id!,
        topicId: topic.id,
        scorePercent: grade.percent,
        passed: grade.passed,
        answers: valid.answers,
      });
      if (grade.passed) {
        const now = new Date();
        await dbInstance
          .insert(topicProgressTable)
          .values({ userId: actor.id!, topicId: topic.id, completed: true, completedAt: now })
          .onConflictDoUpdate({
            target: [topicProgressTable.userId, topicProgressTable.topicId],
            set: { completed: true, completedAt: now },
          });
        await recalculateCourseProgress(actor.id!, course.id);
      }
      return c.json({ ...grade, completed: grade.passed });
    }
  );
}
