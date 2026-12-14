/**
 * Open tasks graded against a rubric, and appeals
 * ============================================================================
 *
 * A module can have open-answer tasks besides its quiz. The learner submits an answer; a person
 * who manages them grades it criterion by criterion against the task's rubric. Rules that do not
 * depend on the route that is called:
 *
 *   · An AGENT never makes a grade final: what it sends is stored as a proposal, and a person
 *     confirms or changes it. The same for appeals: an agent cannot resolve one.
 *   · Nobody grades their own submission, nor resolves their own appeal.
 *   · A supervisor grades and resolves only for the learners of the groups they supervise (the
 *     row security of migration 0010 says the same).
 *
 * A learner may appeal a graded submission or a failed quiz result, once per item. Accepting an
 * appeal changes the grade (a submission) or passes the result (a quiz), and the course progress
 * is computed again.
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import {
  gradeAppealTable,
  moduleTable,
  openTaskTable,
  quizResultTable,
  quizTable,
  taskSubmissionTable,
  type RubricCriterion,
} from "../academy-lms.schema";
import { ACADEMY_EVENTS, type AcademyKit } from "../academy.kit";
import { managesAcademy } from "../academy.policy";
import { first } from "../academy.queries";
import { ADMINISTER, ANY_ACCOUNT, MANAGE, registry, validatedAsBefore } from "../operations";
import { Obj, optionalPage, pageOf, pagedListing, ParamId, query, Row, withRow } from "../schemas";

type Registry = ReturnType<typeof registry>;

const Criterion = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/)
      .describe("Short id of the criterion, unique in the rubric: `clarity`"),
    title: z.string().trim().min(1).max(200),
    description: z.string().max(2000).optional(),
    maxPoints: z.number().int().min(1).max(100),
  })
  .strict();

const Rubric = z
  .array(Criterion)
  .min(1)
  .max(20)
  .refine((r) => new Set(r.map((c) => c.id)).size === r.length, "Criterion ids must be unique");

const CreateTask = z
  .object({
    moduleId: z.string().max(64),
    title: z.string().trim().min(1).max(300),
    prompt: z.string().trim().min(1).max(20_000).describe("What the learner must do"),
    rubric: Rubric,
    minPassingScore: z.number().int().min(0).max(100).default(70),
    position: z.number().int().positive().optional(),
  })
  .strict();

const UpdateTask = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    prompt: z.string().trim().min(1).max(20_000).optional(),
    rubric: Rubric.optional(),
    minPassingScore: z.number().int().min(0).max(100).optional(),
    position: z.number().int().positive().optional(),
    active: z.boolean().optional(),
  })
  .strict();

const Submit = z
  .object({ answer: z.string().trim().min(1).max(50_000).describe("Your answer") })
  .strict();

const Grade = z
  .object({
    scores: z
      .record(z.string().max(40), z.number().int().min(0).max(100))
      .describe("Points per criterion id: { clarity: 8, accuracy: 10 }. Every criterion of the rubric."),
    feedback: z.string().max(10_000).optional().describe("What to tell the learner"),
  })
  .strict();

const OpenAppeal = z
  .object({
    submissionId: z.string().max(64).optional().describe("A graded task submission of yours"),
    quizResultId: z.string().max(64).optional().describe("A failed quiz result of yours"),
    reason: z.string().trim().min(1).max(5000).describe("Why the grade should be reviewed"),
  })
  .strict()
  .refine((b) => Boolean(b.submissionId) !== Boolean(b.quizResultId), {
    message: "Give either submissionId or quizResultId",
  });

const Resolve = z
  .object({
    decision: z.enum(["accepted", "rejected"]),
    resolution: z.string().trim().min(1).max(5000).describe("The answer the learner reads"),
    scores: z
      .record(z.string().max(40), z.number().int().min(0).max(100))
      .optional()
      .describe("For an accepted appeal of a task: the new points per criterion"),
  })
  .strict();

/** The score (0-100) of some points against a rubric, or the problem with them. */
export function scoreAgainst(
  rubric: RubricCriterion[],
  scores: Record<string, number>
): { score: number } | { error: string } {
  const ids = new Set(rubric.map((r) => r.id));
  for (const key of Object.keys(scores)) {
    if (!ids.has(key)) return { error: `Unknown criterion: ${key}` };
  }
  let got = 0;
  let max = 0;
  for (const r of rubric) {
    const v = scores[r.id];
    if (v === undefined) return { error: `Missing criterion: ${r.id}` };
    if (v > r.maxPoints) return { error: `Criterion ${r.id} is worth at most ${r.maxPoints}` };
    got += v;
    max += r.maxPoints;
  }
  return { score: max > 0 ? Math.round((got / max) * 100) : 0 };
}

export function registerTaskRoutes(app: Registry, kit: AcademyKit): void {
  const {
    dbInstance,
    actorOf,
    withAcademyRole,
    isAgentActor,
    outsideTheirGroups,
    canViewCourse,
    courseOfModule,
    recalculateCourseProgress,
    emit,
  } = kit;

  const taskById = (id: string) => first(dbInstance, openTaskTable, eq(openTaskTable.id, id));

  /** Serializes the writes on one thing until the request's transaction ends. */
  const lock = (key: string) =>
    dbInstance.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`academy:${key}`}))`);

  // ── Authoring (academy administrators, like the rest of the content) ───────

  app.post(
    "/tasks",
    {
      id: "create-task",
      summary: "Create an open task",
      description:
        "Adds an open-answer task to a module, with the rubric it is graded against (criteria with points) and the pass mark (percentage, default 70). Academy administrators (or a global admin) only.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { body: CreateTask, validatesHandler: true },
      output: { status: 201, schema: withRow("task") },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, CreateTask, input.body);
      if (valid instanceof Response) return valid;
      const mod = await first(dbInstance, moduleTable, eq(moduleTable.id, valid.moduleId));
      if (!mod) return c.json({ error: "Module not found" }, 404);
      const [task] = await dbInstance.insert(openTaskTable).values(valid).returning();
      return c.json({ success: true, task }, 201);
    }
  );

  app.put(
    "/tasks/:id",
    {
      id: "update-task",
      summary: "Update an open task",
      description:
        "Changes the given fields of a task (title, prompt, rubric, pass mark, position, active). Grades already given keep their score. Academy administrators (or a global admin) only.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: ParamId("Task id"), body: UpdateTask, validatesHandler: true },
      output: { schema: withRow("task") },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, UpdateTask, input.body);
      if (valid instanceof Response) return valid;
      if (Object.keys(valid).length === 0) return c.json({ error: "Nothing to update" }, 400);
      const [task] = await dbInstance
        .update(openTaskTable)
        .set({ ...valid, updatedAt: new Date() })
        .where(eq(openTaskTable.id, c.req.param("id")))
        .returning();
      if (!task) return c.json({ error: "Task not found" }, 404);
      return c.json({ success: true, task });
    }
  );

  app.delete(
    "/tasks/:id",
    {
      id: "delete-task",
      summary: "Delete an open task",
      description:
        "Deletes a task with its submissions and their appeals. To hide it and keep them, set active to false instead. Academy administrators (or a global admin) only.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: ParamId("Task id") },
      output: { schema: z.object({ success: z.literal(true), message: z.string() }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      sensitive: true,
    },
    async (c) => {
      const [task] = await dbInstance
        .delete(openTaskTable)
        .where(eq(openTaskTable.id, c.req.param("id")))
        .returning({ id: openTaskTable.id });
      if (!task) return c.json({ error: "Task not found" }, 404);
      return c.json({ success: true, message: "Task deleted" });
    }
  );

  // ── The learner ────────────────────────────────────────────────────────────

  app.get(
    "/tasks/:id",
    {
      id: "get-task",
      summary: "An open task and my submissions",
      description:
        "A task (prompt, rubric, pass mark) and your submissions to it with their grades. A task of a course you cannot open is a 404. Any signed-in account (an agent needs user:act or an academy-lms scope).",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: ParamId("Task id") },
      output: { schema: z.object({ task: Row, submissions: z.array(Obj) }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c) => {
      const actor = await actorOf(c);
      const task = await taskById(c.req.param("id"));
      const course = task ? await courseOfModule(task.moduleId) : null;
      const team = managesAcademy(actor);
      if (
        !task ||
        !course ||
        !(await canViewCourse(actor, course)) ||
        (!team && (!task.active || !course.moduleActive))
      ) {
        return c.json({ error: "Task not found" }, 404);
      }
      const submissions = await dbInstance
        .select()
        .from(taskSubmissionTable)
        .where(and(eq(taskSubmissionTable.taskId, task.id), eq(taskSubmissionTable.userId, actor.id!)))
        .orderBy(desc(taskSubmissionTable.submittedAt));
      return c.json({
        task,
        // A proposal is the graders' business until a person confirms it.
        submissions: submissions.map((s: typeof taskSubmissionTable.$inferSelect) => ({
          id: s.id,
          answer: s.answer,
          status: s.status,
          score: s.score,
          passed: s.passed,
          criteriaScores: s.criteriaScores,
          feedback: s.feedback,
          gradedAt: s.gradedAt,
          submittedAt: s.submittedAt,
        })),
      });
    }
  );

  app.post(
    "/tasks/:id/submissions",
    {
      id: "submit-task",
      summary: "Submit an answer to an open task",
      description:
        "Submits your answer to a task for grading. One at a time: 409 while an earlier one waits for its grade, and once you passed the task. Only tasks of courses you can open (404 otherwise). Any signed-in account (an agent needs user:act or an academy-lms scope).",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: ParamId("Task id"), body: Submit, validatesHandler: true },
      output: { status: 201, schema: withRow("submission") },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Submit, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const task = await taskById(c.req.param("id"));
      const course = task ? await courseOfModule(task.moduleId) : null;
      if (
        !task ||
        !task.active ||
        !course ||
        !course.moduleActive ||
        !(await canViewCourse(actor, course))
      ) {
        return c.json({ error: "Task not found" }, 404);
      }
      await lock(`task:${task.id}:${actor.id}`);
      const earlier = await dbInstance
        .select({ status: taskSubmissionTable.status, passed: taskSubmissionTable.passed })
        .from(taskSubmissionTable)
        .where(and(eq(taskSubmissionTable.taskId, task.id), eq(taskSubmissionTable.userId, actor.id!)));
      if (earlier.some((s: { passed: boolean | null }) => s.passed)) {
        return c.json({ error: "You already passed this task" }, 409);
      }
      if (earlier.some((s: { status: string }) => s.status === "submitted")) {
        return c.json({ error: "Your previous answer is waiting for its grade" }, 409);
      }
      const [submission] = await dbInstance
        .insert(taskSubmissionTable)
        .values({ taskId: task.id, userId: actor.id!, answer: valid.answer })
        .returning();
      emit(ACADEMY_EVENTS.taskSubmitted, {
        submissionId: submission.id,
        taskId: task.id,
        courseId: course.id,
        userId: actor.id,
      });
      return c.json({ success: true, submission }, 201);
    }
  );

  // ── Grading ────────────────────────────────────────────────────────────────

  app.get(
    "/submissions",
    {
      id: "list-task-submissions",
      summary: "Task submissions to grade",
      description:
        "Submissions of the learners you manage, oldest first, with the task's title and rubric and any grade an agent proposed. Filter by status (`submitted`, default, or `graded`), courseId or taskId. Academy managers (administrator, supervisor or a global admin); a supervisor sees the learners of their groups.",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: {
        query: z
          .object({
            status: z.enum(["submitted", "graded"]).default("submitted"),
            courseId: z.string().max(64).optional(),
            taskId: z.string().max(64).optional(),
            limit: z.coerce.number().int().min(1).max(200).default(50),
            offset: z.coerce.number().int().min(0).default(0),
          })
          .passthrough(),
      },
      output: { schema: z.object({ submissions: z.array(Obj), total: z.number() }).passthrough() },
    },
    async (c, input) => {
      const actor = await actorOf(c);
      const q = input.query as {
        status: string;
        courseId?: string;
        taskId?: string;
        limit: number;
        offset: number;
      };
      const rows = await dbInstance
        .select({
          submission: taskSubmissionTable,
          taskTitle: openTaskTable.title,
          rubric: openTaskTable.rubric,
          minPassingScore: openTaskTable.minPassingScore,
          courseId: moduleTable.courseId,
        })
        .from(taskSubmissionTable)
        .innerJoin(openTaskTable, eq(openTaskTable.id, taskSubmissionTable.taskId))
        .innerJoin(moduleTable, eq(moduleTable.id, openTaskTable.moduleId))
        .where(
          and(
            eq(taskSubmissionTable.status, q.status),
            q.courseId ? eq(moduleTable.courseId, q.courseId) : undefined,
            q.taskId ? eq(taskSubmissionTable.taskId, q.taskId) : undefined
          )
        )
        .orderBy(asc(taskSubmissionTable.submittedAt));
      // Row security narrows a supervisor to their learners; the same check in code keeps it
      // so where row security is not enforced.
      const mine: typeof rows = [];
      for (const r of rows) {
        if (!(await outsideTheirGroups(actor, { userIds: [r.submission.userId] }))) mine.push(r);
      }
      return c.json({
        submissions: mine.slice(q.offset, q.offset + q.limit).map((r) => ({
          ...r.submission,
          taskTitle: r.taskTitle,
          rubric: r.rubric,
          minPassingScore: r.minPassingScore,
          courseId: r.courseId,
        })),
        total: mine.length,
      });
    }
  );

  app.post(
    "/submissions/:id/grade",
    {
      id: "grade-task-submission",
      summary: "Grade a task submission",
      description:
        "Grades a submission against its task's rubric: points for every criterion, and feedback. From a person it is final: the score (percentage), whether it passed, and the course progress are computed. From an AGENT it is only a proposal, stored for a person to confirm (`proposal: true`). Not your own submission; a supervisor only for learners of their groups. Academy managers (administrator, supervisor or a global admin).",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: { params: ParamId("Submission id"), body: Grade, validatesHandler: true },
      output: { schema: z.object({ success: z.literal(true), submission: Obj }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Grade, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      await lock(`submission:${c.req.param("id")}`);
      const sub = await first(
        dbInstance,
        taskSubmissionTable,
        eq(taskSubmissionTable.id, c.req.param("id"))
      );
      if (!sub) return c.json({ error: "Submission not found" }, 404);
      if (sub.userId === actor.id) return c.json({ error: "You cannot grade your own submission" }, 403);
      const outside = await outsideTheirGroups(actor, { userIds: [sub.userId] });
      if (outside) return c.json({ error: outside }, 403);
      if (sub.status === "graded") {
        return c.json({ error: "Already graded: an appeal is the way to change it" }, 409);
      }
      const task = await taskById(sub.taskId);
      if (!task) return c.json({ error: "Task not found" }, 404);
      const scored = scoreAgainst(task.rubric, valid.scores);
      if ("error" in scored) return c.json({ error: scored.error }, 400);
      const now = new Date();

      if (isAgentActor(actor)) {
        const [proposed] = await dbInstance
          .update(taskSubmissionTable)
          .set({
            proposedScores: valid.scores,
            proposedFeedback: valid.feedback ?? null,
            proposedBy: actor.id ?? null,
            proposedAt: now,
            // An agent's proposal by MCP: not the academy's AI (routes/ai.ts marks its own).
            proposedOrigin: null,
            proposedGenerated: null,
          })
          .where(eq(taskSubmissionTable.id, sub.id))
          .returning();
        return c.json({
          success: true,
          proposal: true,
          proposedScore: scored.score,
          submission: proposed,
        });
      }

      const passed = scored.score >= task.minPassingScore;
      const [graded] = await dbInstance
        .update(taskSubmissionTable)
        .set({
          status: "graded",
          score: scored.score,
          passed,
          criteriaScores: valid.scores,
          feedback: valid.feedback ?? null,
          gradedBy: actor.id ?? null,
          gradedAt: now,
        })
        .where(eq(taskSubmissionTable.id, sub.id))
        .returning();
      const course = await courseOfModule(task.moduleId);
      if (course) await recalculateCourseProgress(sub.userId, course.id);
      emit(ACADEMY_EVENTS.taskGraded, {
        submissionId: sub.id,
        taskId: task.id,
        courseId: course?.id ?? null,
        userId: sub.userId,
        score: scored.score,
        passed,
      });
      return c.json({ success: true, proposal: false, submission: graded });
    }
  );

  // ── Appeals ────────────────────────────────────────────────────────────────

  app.post(
    "/appeals",
    {
      id: "open-appeal",
      summary: "Appeal a grade",
      description:
        "Asks a person to review one of your grades: a graded task submission, or a quiz result you failed. One appeal per item (409 for a second). Any signed-in account (an agent needs user:act or an academy-lms scope).",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { body: OpenAppeal, validatesHandler: true },
      output: { status: 201, schema: withRow("appeal") },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, OpenAppeal, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      let courseId: string | null = null;

      if (valid.submissionId) {
        const sub = await first(
          dbInstance,
          taskSubmissionTable,
          and(eq(taskSubmissionTable.id, valid.submissionId), eq(taskSubmissionTable.userId, actor.id!))
        );
        if (!sub) return c.json({ error: "Submission not found" }, 404);
        if (sub.status !== "graded") return c.json({ error: "Only a graded submission can be appealed" }, 409);
        const task = await taskById(sub.taskId);
        courseId = task ? ((await courseOfModule(task.moduleId))?.id ?? null) : null;
      } else {
        const result = await first(
          dbInstance,
          quizResultTable,
          and(eq(quizResultTable.id, valid.quizResultId!), eq(quizResultTable.userId, actor.id!))
        );
        if (!result) return c.json({ error: "Quiz result not found" }, 404);
        if (result.passed) return c.json({ error: "A passed result needs no appeal" }, 409);
        if (result.supersededAt) return c.json({ error: "This result was set aside" }, 409);
        const quiz = await first(dbInstance, quizTable, eq(quizTable.id, result.quizId));
        courseId = quiz ? ((await courseOfModule(quiz.moduleId))?.id ?? null) : null;
      }

      const target = valid.submissionId
        ? eq(gradeAppealTable.submissionId, valid.submissionId)
        : eq(gradeAppealTable.quizResultId, valid.quizResultId!);
      if (await first(dbInstance, gradeAppealTable, target)) {
        return c.json({ error: "This grade was already appealed" }, 409);
      }
      const [appeal] = await dbInstance
        .insert(gradeAppealTable)
        .values({
          userId: actor.id!,
          submissionId: valid.submissionId ?? null,
          quizResultId: valid.quizResultId ?? null,
          reason: valid.reason,
        })
        .onConflictDoNothing()
        .returning();
      if (!appeal) return c.json({ error: "This grade was already appealed" }, 409);
      emit(ACADEMY_EVENTS.appealOpened, { appealId: appeal.id, courseId, userId: actor.id });
      return c.json({ success: true, appeal }, 201);
    }
  );

  app.get(
    "/appeals/mine",
    {
      id: "list-my-appeals",
      summary: "My appeals",
      description:
        "Your appeals, newest first, with their status and the answer when resolved. Every one unless you send `limit` (1-500) and `offset` page it; `total` counts all and `hasMore` says whether more follow. Any signed-in account (an agent needs user:act or an academy-lms scope).",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { query: query({ ...optionalPage(500) }) },
      output: { schema: pagedListing("appeals", Obj) },
    },
    async (c, input) => {
      const actor = await actorOf(c);
      const { limit, offset } = pageOf(input);
      const all = await dbInstance
        .select({
          id: gradeAppealTable.id,
          submissionId: gradeAppealTable.submissionId,
          quizResultId: gradeAppealTable.quizResultId,
          reason: gradeAppealTable.reason,
          status: gradeAppealTable.status,
          resolution: gradeAppealTable.resolution,
          resolvedAt: gradeAppealTable.resolvedAt,
          createdAt: gradeAppealTable.createdAt,
        })
        .from(gradeAppealTable)
        .where(eq(gradeAppealTable.userId, actor.id!))
        .orderBy(desc(gradeAppealTable.createdAt), desc(gradeAppealTable.id));
      // One appeal per graded item a person owns: few, so the page is cut here.
      const appeals = limit === undefined ? all.slice(offset) : all.slice(offset, offset + limit);
      return c.json({ appeals, total: all.length, hasMore: offset + appeals.length < all.length });
    }
  );

  app.get(
    "/appeals",
    {
      id: "list-appeals",
      summary: "Appeals to resolve",
      description:
        "Appeals of the learners you manage, oldest first. Filter by status (`open`, default, `accepted`, `rejected`). Academy managers (administrator, supervisor or a global admin); a supervisor sees the learners of their groups.",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: {
        query: z
          .object({ status: z.enum(["open", "accepted", "rejected"]).default("open"), ...optionalPage(500) })
          .passthrough(),
      },
      output: { schema: pagedListing("appeals", Obj) },
    },
    async (c, input) => {
      const actor = await actorOf(c);
      const status = (input.query as { status: string }).status;
      const { limit, offset } = pageOf(input);
      const rows = await dbInstance
        .select()
        .from(gradeAppealTable)
        .where(eq(gradeAppealTable.status, status))
        .orderBy(asc(gradeAppealTable.createdAt), asc(gradeAppealTable.id));
      const mine: typeof rows = [];
      for (const r of rows) {
        if (!(await outsideTheirGroups(actor, { userIds: [r.userId] }))) mine.push(r);
      }
      // The page is cut after the group filter: cut before it, a supervisor's pages would skip appeals.
      const appeals = limit === undefined ? mine.slice(offset) : mine.slice(offset, offset + limit);
      return c.json({ appeals, total: mine.length, hasMore: offset + appeals.length < mine.length });
    }
  );

  app.post(
    "/appeals/:id/resolve",
    {
      id: "resolve-appeal",
      summary: "Resolve an appeal",
      description:
        "Accepts or rejects an open appeal with an answer for the learner. Accepting a task appeal needs the new points per criterion and regrades the submission; accepting a quiz appeal passes the result. Either way the course progress is computed again. A person only: an agent cannot resolve appeals (403). Not your own; a supervisor only for learners of their groups. Academy managers (administrator, supervisor or a global admin).",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: { params: ParamId("Appeal id"), body: Resolve, validatesHandler: true },
      output: { schema: z.object({ success: z.literal(true), appeal: Obj }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Resolve, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      if (isAgentActor(actor)) return c.json({ error: "A person resolves appeals, not an agent" }, 403);
      await lock(`appeal:${c.req.param("id")}`);
      const appeal = await first(dbInstance, gradeAppealTable, eq(gradeAppealTable.id, c.req.param("id")));
      if (!appeal) return c.json({ error: "Appeal not found" }, 404);
      if (appeal.userId === actor.id) return c.json({ error: "You cannot resolve your own appeal" }, 403);
      const outside = await outsideTheirGroups(actor, { userIds: [appeal.userId] });
      if (outside) return c.json({ error: outside }, 403);
      if (appeal.status !== "open") return c.json({ error: "This appeal is already resolved" }, 409);

      const now = new Date();
      let courseId: string | null = null;
      if (appeal.submissionId) {
        const sub = await first(dbInstance, taskSubmissionTable, eq(taskSubmissionTable.id, appeal.submissionId));
        const task = sub ? await taskById(sub.taskId) : undefined;
        if (!sub || !task) return c.json({ error: "Submission not found" }, 404);
        courseId = (await courseOfModule(task.moduleId))?.id ?? null;
        if (valid.decision === "accepted") {
          if (!valid.scores) return c.json({ error: "An accepted task appeal needs the new scores" }, 400);
          const scored = scoreAgainst(task.rubric, valid.scores);
          if ("error" in scored) return c.json({ error: scored.error }, 400);
          await dbInstance
            .update(taskSubmissionTable)
            .set({
              score: scored.score,
              passed: scored.score >= task.minPassingScore,
              criteriaScores: valid.scores,
              gradedBy: actor.id ?? null,
              gradedAt: now,
            })
            .where(eq(taskSubmissionTable.id, sub.id));
        }
      } else if (appeal.quizResultId) {
        const result = await first(dbInstance, quizResultTable, eq(quizResultTable.id, appeal.quizResultId));
        if (!result) return c.json({ error: "Quiz result not found" }, 404);
        const quiz = await first(dbInstance, quizTable, eq(quizTable.id, result.quizId));
        courseId = quiz ? ((await courseOfModule(quiz.moduleId))?.id ?? null) : null;
        if (valid.decision === "accepted") {
          await dbInstance
            .update(quizResultTable)
            .set({ passed: true })
            .where(eq(quizResultTable.id, result.id));
        }
      }

      const [resolved] = await dbInstance
        .update(gradeAppealTable)
        .set({
          status: valid.decision,
          resolution: valid.resolution,
          resolvedBy: actor.id ?? null,
          resolvedAt: now,
        })
        .where(and(eq(gradeAppealTable.id, appeal.id), eq(gradeAppealTable.status, "open")))
        .returning();
      if (!resolved) return c.json({ error: "This appeal is already resolved" }, 409);
      if (courseId && valid.decision === "accepted") {
        await recalculateCourseProgress(appeal.userId, courseId);
      }
      emit(ACADEMY_EVENTS.appealResolved, {
        appealId: appeal.id,
        courseId,
        userId: appeal.userId,
        decision: valid.decision,
      });
      return c.json({ success: true, appeal: resolved });
    }
  );
}

