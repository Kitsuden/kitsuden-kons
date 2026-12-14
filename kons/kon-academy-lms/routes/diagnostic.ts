/**
 * The initial diagnostic of a course (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * A course may offer an entry exam: a few questions drawn at random from each module's quiz.
 * The server grades it per module against that quiz's passing score, and a module passed is
 * marked as known the way placement does: its topics complete, flagged `viaPlacement`, so a
 * report tells them from topics read. The quiz itself stays to be taken.
 *
 *   · Off per course; an academy administrator turns it on and sets the attempts (1-5) and the
 *     questions per module (1-10).
 *   · The learner never receives the right answers: the questions come without `isCorrect`, the
 *     result says only the percent and passed per module. The questions served are kept with the
 *     attempt, so the answers are graded against them and nothing else.
 *   · One open attempt at a time: starting again returns the same questions.
 *   · Attempts are written only by the system (row security of 0016): the learner reads them.
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import {
  courseTable,
  diagnosticAttemptTable,
  moduleTable,
  optionTable,
  questionTable,
  quizTable,
  topicProgressTable,
  topicTable,
  type DiagnosticAttempt,
} from "../academy-lms.schema";
import { shuffled, type AcademyKit } from "../academy.kit";
import { first } from "../academy.queries";
import { ADMINISTER, ANY_ACCOUNT, registry, validatedAsBefore } from "../operations";
import { Obj, ParamId } from "../schemas";

type Registry = ReturnType<typeof registry>;
type Question = typeof questionTable.$inferSelect;
type Option = typeof optionTable.$inferSelect;

const Settings = z
  .object({
    enabled: z.boolean().optional(),
    attempts: z.number().int().min(1).max(5).optional().describe("Attempts a learner has (default 1)"),
    questionsPerModule: z.number().int().min(1).max(10).optional().describe("Questions drawn from each module's quiz (default 3)"),
  })
  .strict();

const Answers = z
  .object({
    answers: z
      .record(z.string().min(1).max(64), z.string().min(1).max(64))
      .refine((a) => Object.keys(a).length <= 200, "At most 200 answers")
      .describe("{ questionId: optionId }"),
  })
  .strict();

export function registerDiagnosticRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, asSystem, actorOf, withAcademyRole, canViewCourse, recalculateCourseProgress, withoutSolution } = kit;

  /** Serializes the writes on one thing until the request transaction ends. */
  const lock = (key: string) =>
    dbInstance.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`academy:${key}`}))`);

  async function readableCourse(actor: Awaited<ReturnType<typeof actorOf>>, id: string) {
    const course = await first(dbInstance, courseTable, eq(courseTable.id, id));
    return course && (await canViewCourse(actor, course)) ? course : null;
  }

  /** The active modules of a course that have an active quiz, in order, with the quiz. */
  async function quizzedModules(courseId: string) {
    return (await dbInstance
      .select({ moduleId: moduleTable.id, title: moduleTable.title, quizId: quizTable.id, minPassingScore: quizTable.minPassingScore })
      .from(moduleTable)
      .innerJoin(quizTable, eq(quizTable.moduleId, moduleTable.id))
      .where(and(eq(moduleTable.courseId, courseId), eq(moduleTable.active, true), eq(quizTable.active, true)))
      .orderBy(asc(moduleTable.position), asc(moduleTable.id))) as Array<{
      moduleId: string;
      title: string;
      quizId: string;
      minPassingScore: number;
    }>;
  }

  async function optionsOf(questionIds: string[]): Promise<Option[]> {
    return questionIds.length
      ? ((await dbInstance.select().from(optionTable).where(inArray(optionTable.questionId, questionIds))) as Option[])
      : [];
  }

  /** The exam of an attempt as the learner sees it: per module, the questions without their solution. */
  async function examOf(attempt: DiagnosticAttempt) {
    const ids = attempt.questionIds;
    const questions = ids.length
      ? ((await dbInstance.select().from(questionTable).where(inArray(questionTable.id, ids))) as Question[])
      : [];
    const options = await optionsOf(questions.map((q) => q.id));
    const modules = await quizzedModules(attempt.courseId);
    const byQuiz = new Map(modules.map((m) => [m.quizId, m]));
    const out = new Map<string, { moduleId: string; title: string; questions: unknown[] }>();
    for (const id of ids) {
      const q = questions.find((x) => x.id === id);
      const m = q ? byQuiz.get(q.quizId) : undefined;
      if (!q || !m) continue;
      const entry = out.get(m.moduleId) ?? { moduleId: m.moduleId, title: m.title, questions: [] };
      entry.questions.push({
        id: q.id,
        text: q.text,
        fileId: q.fileId,
        options: shuffled(options.filter((o) => o.questionId === q.id)).map(withoutSolution),
      });
      out.set(m.moduleId, entry);
    }
    return { attempt: { id: attempt.id, startedAt: attempt.startedAt }, modules: [...out.values()] };
  }

  async function attemptsOf(userId: string, courseId: string) {
    return (await dbInstance
      .select()
      .from(diagnosticAttemptTable)
      .where(and(eq(diagnosticAttemptTable.userId, userId), eq(diagnosticAttemptTable.courseId, courseId)))
      .orderBy(asc(diagnosticAttemptTable.startedAt))) as DiagnosticAttempt[];
  }

  app.put(
    "/courses/:id/diagnostic-settings",
    {
      id: "put-course-diagnostic-settings",
      summary: "Offer an initial diagnostic in a course",
      description:
        "Turns the course's entry exam on or off (`enabled`, off by default) and sets the attempts each learner has (`attempts`, 1-5, default 1) and the questions drawn from each module's quiz (`questionsPerModule`, 1-10, default 3). Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: ParamId("Course id"), body: Settings, validatesHandler: true },
      output: { schema: Obj },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Settings, input.body);
      if (valid instanceof Response) return valid;
      const [row] = await dbInstance
        .update(courseTable)
        .set({
          ...(valid.enabled !== undefined ? { diagnosticEnabled: valid.enabled } : {}),
          ...(valid.attempts !== undefined ? { diagnosticAttempts: valid.attempts } : {}),
          ...(valid.questionsPerModule !== undefined ? { diagnosticQuestions: valid.questionsPerModule } : {}),
          updatedAt: new Date(),
        })
        .where(eq(courseTable.id, c.req.param("id")))
        .returning();
      if (!row) return c.json({ error: "Course not found" }, 404);
      return c.json({
        courseId: row.id,
        enabled: row.diagnosticEnabled,
        attempts: row.diagnosticAttempts,
        questionsPerModule: row.diagnosticQuestions,
      });
    }
  );

  app.get(
    "/courses/:id/diagnostic",
    {
      id: "get-course-diagnostic",
      summary: "The course's diagnostic and your attempts",
      description:
        "Whether the course offers an initial diagnostic, the attempts you have and have used, your open attempt (if any) and the result of your last one: percent and passed per module, never which answers were right. 404 if you cannot read the course. Any signed-in account.",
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
      const mine = await attemptsOf(actor.id!, course.id);
      const done = mine.filter((a) => a.submittedAt);
      const open = mine.find((a) => !a.submittedAt) ?? null;
      const last = done.at(-1) ?? null;
      return c.json({
        enabled: course.diagnosticEnabled,
        attempts: course.diagnosticAttempts,
        attemptsUsed: done.length,
        attemptsLeft: Math.max(0, course.diagnosticAttempts - done.length),
        open: open ? { id: open.id, startedAt: open.startedAt } : null,
        last: last ? { id: last.id, submittedAt: last.submittedAt, results: last.results, placedModules: last.placedModules } : null,
      });
    }
  );

  app.post(
    "/courses/:id/diagnostic",
    {
      id: "start-course-diagnostic",
      summary: "Start the course's initial diagnostic",
      description:
        "Draws questions at random from each module's quiz and returns them per module, with their options in a new order and without which is right. An open attempt is returned as it is (200), never drawn again. 409 when the course offers no diagnostic, has no quiz questions, or you used your attempts. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Course id") },
      output: { status: 201, otherStatuses: [200], schema: Obj },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c) => {
      const actor = await actorOf(c);
      const course = await readableCourse(actor, c.req.param("id"));
      if (!course) return c.json({ error: "Course not found" }, 404);
      if (!course.diagnosticEnabled) return c.json({ error: "This course offers no diagnostic" }, 409);
      await lock(`diagnostic:${actor.id}:${course.id}`);
      const mine = await attemptsOf(actor.id!, course.id);
      const open = mine.find((a) => !a.submittedAt);
      if (open) return c.json(await examOf(open));
      if (mine.length >= course.diagnosticAttempts) {
        return c.json({ error: "You have used the attempts of this diagnostic" }, 409);
      }
      const modules = await quizzedModules(course.id);
      const questions = modules.length
        ? ((await dbInstance
            .select()
            .from(questionTable)
            .where(and(inArray(questionTable.quizId, modules.map((m) => m.quizId)), eq(questionTable.active, true)))) as Question[])
        : [];
      // A question with no right option cannot tell anything.
      const options = await optionsOf(questions.map((q) => q.id));
      const gradable = new Set(options.filter((o) => o.isCorrect).map((o) => o.questionId));
      const drawn: string[] = [];
      for (const m of modules) {
        const pool = questions.filter((q) => q.quizId === m.quizId && gradable.has(q.id));
        drawn.push(...shuffled(pool).slice(0, course.diagnosticQuestions).map((q) => q.id));
      }
      if (!drawn.length) return c.json({ error: "This course has no quiz questions to draw from" }, 409);
      const [attempt] = (await asSystem(() =>
        dbInstance.insert(diagnosticAttemptTable).values({ userId: actor.id!, courseId: course.id, questionIds: drawn }).returning()
      )) as DiagnosticAttempt[];
      return c.json(await examOf(attempt), 201);
    }
  );

  app.post(
    "/diagnostic-attempts/:id/answers",
    {
      id: "submit-course-diagnostic",
      summary: "Hand in your diagnostic",
      description:
        "Grades your answers ({ questionId: optionId }) on the server against the questions you were given: per module, the percent of its points and whether it reaches that module's quiz passing score. Each module passed is marked as known: its topics complete (`viaPlacement`), and your progress is computed again. Returns the result per module, never which answers were right. 409 once handed in. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Attempt id"), body: Answers, validatesHandler: true },
      output: { schema: Obj },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Answers, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const id = c.req.param("id");
      await lock(`diagnostic-attempt:${id}`);
      const attempt = (await first(
        dbInstance,
        diagnosticAttemptTable,
        and(eq(diagnosticAttemptTable.id, id), eq(diagnosticAttemptTable.userId, actor.id!))
      )) as DiagnosticAttempt | null;
      const course = attempt ? await readableCourse(actor, attempt.courseId) : null;
      if (!attempt || !course) return c.json({ error: "Attempt not found" }, 404);
      if (attempt.submittedAt) return c.json({ error: "This diagnostic was already handed in" }, 409);

      const served = attempt.questionIds;
      const questions = served.length
        ? ((await dbInstance.select().from(questionTable).where(inArray(questionTable.id, served))) as Question[])
        : [];
      const options = await optionsOf(questions.map((q) => q.id));
      const modules = await quizzedModules(course.id);
      const results: Array<{ moduleId: string; title: string; percent: number; passed: boolean }> = [];
      for (const m of modules) {
        const mine = questions.filter((q) => q.quizId === m.quizId);
        if (!mine.length) continue;
        let got = 0;
        let max = 0;
        for (const q of mine) {
          max += q.score;
          const right = options.find((o) => o.questionId === q.id && o.isCorrect);
          // Only an option of this question counts.
          const chosen = options.find((o) => o.questionId === q.id && o.id === valid.answers[q.id]);
          if (right && chosen && right.id === chosen.id) got += q.score;
        }
        const percent = max > 0 ? Math.round((got / max) * 100) : 0;
        results.push({ moduleId: m.moduleId, title: m.title, percent, passed: max > 0 && percent >= m.minPassingScore });
      }

      // A module passed is known: its active topics complete, as placement does.
      let placedTopics = 0;
      const passed = results.filter((r) => r.passed).map((r) => r.moduleId);
      if (passed.length) {
        const topics = (await dbInstance
          .select({ id: topicTable.id })
          .from(topicTable)
          .where(and(inArray(topicTable.moduleId, passed), eq(topicTable.active, true)))) as Array<{ id: string }>;
        const done = new Set(
          ((await dbInstance
            .select({ topicId: topicProgressTable.topicId })
            .from(topicProgressTable)
            .where(and(eq(topicProgressTable.userId, actor.id!), eq(topicProgressTable.completed, true)))) as Array<{
            topicId: string;
          }>).map((r) => r.topicId)
        );
        for (const t of topics) {
          if (done.has(t.id)) continue;
          await dbInstance
            .insert(topicProgressTable)
            .values({ userId: actor.id!, topicId: t.id, completed: true, completedAt: new Date(), viaPlacement: true })
            .onConflictDoUpdate({
              target: [topicProgressTable.userId, topicProgressTable.topicId],
              set: { completed: true, completedAt: new Date(), viaPlacement: true },
            });
          placedTopics++;
        }
      }
      const stored = results.map(({ moduleId, percent, passed: p }) => ({ moduleId, percent, passed: p }));
      const [handedIn] = (await asSystem(() =>
        dbInstance
          .update(diagnosticAttemptTable)
          .set({ submittedAt: new Date(), results: stored, placedModules: passed.length })
          .where(and(eq(diagnosticAttemptTable.id, attempt.id), isNull(diagnosticAttemptTable.submittedAt)))
          .returning({ id: diagnosticAttemptTable.id })
      )) as Array<{ id: string }>;
      if (!handedIn) return c.json({ error: "This diagnostic was already handed in" }, 409);
      if (placedTopics) await recalculateCourseProgress(actor.id!, course.id);
      return c.json({ id: attempt.id, results, placedModules: passed.length, placedTopics });
    }
  );
}

