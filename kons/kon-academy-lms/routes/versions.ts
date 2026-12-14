/**
 * Course life cycle: draft, checklist, published versions
 * ============================================================================
 *
 * A new course is a draft: no learner sees it. Publishing runs the checklist and, when nothing
 * blocks, freezes the whole course (modules, topics, quizzes with their answers, tasks) as a new
 * version. A certificate records the version it was issued on, so editing the course later does
 * not change what an issued certificate certified: that version stays as it was published.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import { courseTable, courseVersionTable, type Course } from "../academy-lms.schema";
import { ACADEMY_EVENTS, type AcademyKit } from "../academy.kit";
import { ADMINISTER, MANAGE, registry } from "../operations";
import { Obj, ParamId } from "../schemas";

type Registry = ReturnType<typeof registry>;

export interface Checklist {
  ready: boolean;
  blockers: string[];
  warnings: string[];
}

type Tree = Awaited<ReturnType<AcademyKit["courseTree"]>>;

/** What must be true before a course is published, and what should be. */
export function courseChecklist(course: Course, modules: Tree): Checklist {
  const blockers: string[] = [];
  const warnings: string[] = [];
  if (!course.title?.trim()) blockers.push("The course has no title.");
  if (!course.description?.trim()) blockers.push("The course has no description.");
  if (!course.active) blockers.push("The course is deactivated.");
  if (!course.durationHours) warnings.push("The course has no duration in hours.");

  const active = modules.filter((m) => m.active);
  if (active.length === 0) blockers.push("The course has no active module.");
  for (const m of active) {
    const topics = m.topics.filter((t) => t.active);
    const tasks = m.tasks.filter((t) => t.active);
    const quiz = m.quiz && m.quiz.active ? m.quiz : null;
    if (topics.length === 0 && tasks.length === 0 && !quiz) {
      blockers.push(`Module "${m.title}" is empty: no active topic, quiz or task.`);
    }
    for (const t of topics) {
      if (!t.content?.trim() && !t.videoLocal && !t.videoYoutube && !t.externalVideo && !t.documentId) {
        blockers.push(`Topic "${t.title}" has no content.`);
      }
    }
    if (quiz) {
      const questions = quiz.questions.filter((q) => q.active);
      if (questions.length === 0) blockers.push(`Quiz "${quiz.title}" has no active question.`);
      for (const q of questions) {
        const options = (q.options ?? []) as { isCorrect?: boolean }[];
        if (options.length < 2) blockers.push(`Question "${q.text}" has fewer than two options.`);
        const right = options.filter((o) => o.isCorrect).length;
        if (right !== 1) {
          blockers.push(`Question "${q.text}" must have exactly one correct option (it has ${right}).`);
        }
        if (!("explanation" in q) || !q.explanation) {
          warnings.push(`Question "${q.text}" has no explanation: learners will only see right or wrong.`);
        }
      }
    }
    for (const t of tasks) {
      const rubric = Array.isArray(t.rubric) ? t.rubric : [];
      if (rubric.length === 0 || rubric.every((r) => !(r.maxPoints > 0))) {
        blockers.push(`Task "${t.title}" has no rubric with points.`);
      }
    }
  }
  return { ready: blockers.length === 0, blockers, warnings };
}

export function registerVersionRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, withAcademyRole, actorOf, courseTree, courseSnapshot, snapshotHash, emit } =
    kit;

  const loadCourse = async (id: string) =>
    (await dbInstance.select().from(courseTable).where(eq(courseTable.id, id)).limit(1))[0] as
      | Course
      | undefined;

  const lastVersion = async (courseId: string) =>
    (
      await dbInstance
        .select({
          version: courseVersionTable.version,
          contentHash: courseVersionTable.contentHash,
          publishedAt: courseVersionTable.publishedAt,
        })
        .from(courseVersionTable)
        .where(eq(courseVersionTable.courseId, courseId))
        .orderBy(desc(courseVersionTable.version))
        .limit(1)
    )[0] as { version: number; contentHash: string; publishedAt: Date | null } | undefined;

  app.get(
    "/courses/:id/checklist",
    {
      id: "get-course-checklist",
      summary: "Publication checklist of a course",
      description:
        "What blocks publishing the course (no active module, an empty module, a topic with no content, a question without exactly one correct option, a task without a rubric…) and what only warns (questions without an explanation, no duration). Academy managers (administrator, supervisor or a global admin).",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: { params: ParamId("Course id") },
      output: {
        schema: z
          .object({ ready: z.boolean(), blockers: z.array(z.string()), warnings: z.array(z.string()) })
          .passthrough(),
      },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const course = await loadCourse((input.params as { id: string }).id);
      if (!course) return c.json({ error: "Course not found" }, 404);
      return c.json(courseChecklist(course, await courseTree(course.id, true)));
    }
  );

  app.post(
    "/courses/:id/publish",
    {
      id: "publish-course",
      summary: "Publish a course",
      description:
        "Runs the checklist (422 with it when something blocks) and publishes the course: learners assigned to it can open it, and its content is frozen as a new version that certificates point to. Publishing an unchanged course creates no new version. Academy administrators (or a global admin) only.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: ParamId("Course id") },
      output: {
        schema: z
          .object({ success: z.literal(true), version: z.number(), newVersion: z.boolean(), checklist: Obj })
          .passthrough(),
      },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_VALIDATION"],
    },
    async (c, input) => {
      const actor = await actorOf(c);
      const courseId = (input.params as { id: string }).id;
      await dbInstance.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`academy:publish:${courseId}`}))`
      );
      const course = await loadCourse(courseId);
      if (!course) return c.json({ error: "Course not found" }, 404);

      const modules = await courseTree(course.id, true);
      const checklist = courseChecklist(course, modules);
      if (!checklist.ready) {
        return c.json({ error: "The course is not ready to publish", checklist }, 422);
      }

      const snapshot = await courseSnapshot(course);
      const hash = snapshotHash(snapshot);
      const last = await lastVersion(course.id);
      const now = new Date();

      let version: number;
      let newVersion: boolean;
      if (last && last.contentHash === hash) {
        version = last.version;
        newVersion = false;
      } else {
        version = Math.max(course.version, last?.version ?? 0) + 1;
        newVersion = true;
        await dbInstance.insert(courseVersionTable).values({
          courseId: course.id,
          version,
          snapshot,
          contentHash: hash,
          publishedBy: actor.id ?? null,
          publishedAt: now,
        });
      }
      await dbInstance
        .update(courseTable)
        .set({
          status: "published",
          version,
          publishedAt: newVersion || !course.publishedAt ? now : course.publishedAt,
          updatedAt: now,
        })
        .where(eq(courseTable.id, course.id));

      emit(ACADEMY_EVENTS.coursePublished, { courseId: course.id, version, newVersion });
      return c.json({ success: true, version, newVersion, contentHash: hash, checklist });
    }
  );

  app.post(
    "/courses/:id/unpublish",
    {
      id: "unpublish-course",
      summary: "Return a course to draft",
      description:
        "Takes the course back to draft: learners stop seeing it (their progress and certificates are kept). Its published versions stay. Academy administrators (or a global admin) only.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: ParamId("Course id") },
      output: { schema: z.object({ success: z.literal(true), message: z.string() }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const [course] = await dbInstance
        .update(courseTable)
        .set({ status: "draft", updatedAt: new Date() })
        .where(eq(courseTable.id, (input.params as { id: string }).id))
        .returning({ id: courseTable.id });
      if (!course) return c.json({ error: "Course not found" }, 404);
      return c.json({ success: true, message: "The course is a draft again" });
    }
  );

  app.get(
    "/courses/:id/versions",
    {
      id: "list-course-versions",
      unpaginated: "One row per time a person published this course by hand: a short history, read whole.",
      summary: "Published versions of a course",
      description:
        "The versions of a course (number, SHA-256 of its content, when and by whom it was published), newest first, and whether the course changed since its last version. Academy managers (administrator, supervisor or a global admin).",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: { params: ParamId("Course id") },
      output: {
        schema: z
          .object({ versions: z.array(Obj), status: z.string(), changedSinceLastVersion: z.boolean() })
          .passthrough(),
      },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const course = await loadCourse((input.params as { id: string }).id);
      if (!course) return c.json({ error: "Course not found" }, 404);
      const versions = await dbInstance
        .select({
          version: courseVersionTable.version,
          contentHash: courseVersionTable.contentHash,
          publishedAt: courseVersionTable.publishedAt,
          publishedBy: courseVersionTable.publishedBy,
        })
        .from(courseVersionTable)
        .where(eq(courseVersionTable.courseId, course.id))
        .orderBy(desc(courseVersionTable.version));
      const current = snapshotHash(await courseSnapshot(course));
      return c.json({
        versions,
        status: course.status,
        version: course.version,
        changedSinceLastVersion: versions.length === 0 || versions[0].contentHash !== current,
      });
    }
  );

  app.get(
    "/courses/:id/versions/:version",
    {
      id: "get-course-version",
      summary: "A published version of a course",
      description:
        "The course exactly as it was published in that version: modules, topics, quizzes with their correct options, tasks with their rubrics. Academy managers (administrator, supervisor or a global admin).",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: {
        params: z.object({
          id: z.string().max(64).describe("Course id"),
          version: z.coerce.number().int().min(1).describe("Version number"),
        }),
      },
      output: { schema: z.object({ version: Obj }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const { id, version } = input.params as { id: string; version: number };
      const [row] = await dbInstance
        .select()
        .from(courseVersionTable)
        .where(and(eq(courseVersionTable.courseId, id), eq(courseVersionTable.version, version)))
        .limit(1);
      if (!row) return c.json({ error: "Version not found" }, 404);
      return c.json({ version: row });
    }
  );
}
