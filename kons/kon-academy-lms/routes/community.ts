/**
 * Community: questions per topic or per course, forum categories and an opt-in ranking (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 *   · Questions. Learners of a course ask about a topic and answer each other (one level); the
 *     question's author or the academy's team marks the answer that solved it. The team hides
 *     what should not be there; a hidden post keeps its place in the thread, without its text,
 *     for learners. On by default; an administrator can turn it off. A question may also be about
 *     a whole course (`/courses/:id/questions`) and name one of the categories administrators keep.
 *   · Ranking. OFF by default. When an administrator turns it on, it lists only the learners who
 *     chose to appear in it, under the name they chose: points are 100 per course completed and
 *     10 per quiz passed in the period. Nobody is ranked without asking to be.
 */
import type { Context } from "hono";
import { and, asc, count, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import {
  communitySettingsTable,
  courseTable,
  forumCategoryTable,
  groupUserTable,
  rankingEntryTable,
  topicPostTable,
  topicTable,
  type ForumCategory,
  type TopicPost,
} from "../academy-lms.schema";
import { type AcademyKit } from "../academy.kit";
import { managesAcademy } from "../academy.policy";
import { first } from "../academy.queries";
import { ADMINISTER, ANY_ACCOUNT, MANAGE, registry, validatedAsBefore } from "../operations";
import { Obj, ParamId, Row } from "../schemas";
import { levelFor, pointsOf, tiersOf } from "../services/points";

type Registry = ReturnType<typeof registry>;

/** Posts one account may write in an hour (the academy's team has no limit). */
const POSTS_PER_HOUR = 20;
const REMOVED = "[removed by moderation]";

const Body = z.object({ body: z.string().trim().min(1).max(5000) }).strict();
const AskBody = z
  .object({
    body: z.string().trim().min(1).max(5000),
    categoryId: z.string().min(1).max(64).nullable().optional().describe("A forum category (GET /forum/categories)"),
  })
  .strict();
const CategoryBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).optional(),
    position: z.number().int().min(1).max(10_000).optional(),
    active: z.boolean().optional(),
  })
  .strict();
const CategoryUpdate = CategoryBody.partial().strict();
const Moderation = z.object({ status: z.enum(["visible", "hidden"]) }).strict();
const SettingsBody = z
  .object({
    questionsEnabled: z.boolean().optional(),
    rankingEnabled: z.boolean().optional(),
    challengesEnabled: z.boolean().optional(),
    challengesPerDay: z.number().int().min(1).max(50).optional().describe("Challenges one learner may start a day"),
    challengeQuestions: z.number().int().min(3).max(20).optional().describe("Questions in a challenge"),
    challengeHours: z.number().int().min(1).max(168).optional().describe("Hours to accept, then to answer"),
  })
  .strict();

/** What the settings routes answer: the switches and the challenge limits (levels have their own route). */
const publicSettings = ({ tiers: _tiers, ...rest }: { tiers: unknown } & Record<string, unknown>) => rest;
const JoinBody = z.object({ displayName: z.string().trim().min(1).max(40) }).strict();
const ThreadQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).optional(),
    categoryId: z.string().min(1).max(64).optional().describe("Only the questions of this category"),
  })
  .passthrough();
const RankingQuery = z
  .object({
    period: z.enum(["30", "90", "365", "all"]).optional().describe("Days counted (default 90)"),
    groupId: z.string().max(64).optional().describe("Only the members of this group"),
  })
  .passthrough();

export function registerCommunityRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, asSystem, actorOf, withAcademyRole, canViewCourse, courseOfModule } = kit;

  async function settingsOf() {
    const row = await asSystem(() =>
      first(dbInstance, communitySettingsTable, eq(communitySettingsTable.id, "academy"))
    );
    return {
      questionsEnabled: row?.questionsEnabled ?? true,
      rankingEnabled: row?.rankingEnabled ?? false,
      levelsEnabled: row?.levelsEnabled ?? false,
      tiers: tiersOf(row?.levelTiers),
      challengesEnabled: row?.challengesEnabled ?? false,
      challengesPerDay: row?.challengesPerDay ?? 5,
      challengeQuestions: row?.challengeQuestions ?? 5,
      challengeHours: row?.challengeHours ?? 48,
    };
  }

  /** The topic, if the caller may read it: active, in an active module of a course they can see. */
  async function readableTopic(actor: Awaited<ReturnType<typeof actorOf>>, topicId: string) {
    const topic = await first(dbInstance, topicTable, eq(topicTable.id, topicId));
    if (!topic) return null;
    const course = await courseOfModule(topic.moduleId);
    if (!course || !(await canViewCourse(actor, course))) return null;
    if (!managesAcademy(actor) && (!topic.active || !course.moduleActive)) return null;
    return topic;
  }

  /** The course, if the caller may read it (assigned, or on the academy's team). */
  async function readableCourse(actor: Awaited<ReturnType<typeof actorOf>>, courseId: string) {
    const course = await first(dbInstance, courseTable, eq(courseTable.id, courseId));
    if (!course || !(await canViewCourse(actor, course))) return null;
    return course;
  }

  /** A category a question may name: an active one (any one, for the academy's team). */
  async function usableCategory(actor: Awaited<ReturnType<typeof actorOf>>, id: string | null | undefined) {
    if (!id) return { ok: true as const, id: null };
    const row = (await first(dbInstance, forumCategoryTable, eq(forumCategoryTable.id, id))) as ForumCategory | null;
    if (!row || (!row.active && !managesAcademy(actor))) return { ok: false as const };
    return { ok: true as const, id: row.id };
  }

  /** What a reader receives of a post. */
  const shown = (p: TopicPost, actorId: string, team: boolean) => {
    const hidden = p.status === "hidden" && !team;
    return {
      id: p.id,
      topicId: p.topicId,
      courseId: p.courseId,
      categoryId: p.categoryId,
      parentId: p.parentId,
      body: hidden ? REMOVED : p.body,
      authorName: hidden ? null : p.authorName,
      byTeam: p.byTeam,
      status: p.status,
      accepted: p.accepted,
      mine: p.userId === actorId,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  };

  async function overLimit(actor: Awaited<ReturnType<typeof actorOf>>) {
    if (managesAcademy(actor)) return false;
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const [{ n }] = await dbInstance
      .select({ n: count() })
      .from(topicPostTable)
      .where(and(eq(topicPostTable.userId, actor.id!), gte(topicPostTable.createdAt, since)));
    return Number(n) >= POSTS_PER_HOUR;
  }

  // ── Settings ─────────────────────────────────────────────────────────────────

  app.get(
    "/community/settings",
    {
      id: "get-community-settings",
      summary: "Whether questions and the ranking are on",
      description:
        "`questionsEnabled` (on by default), `rankingEnabled`, `levelsEnabled` and `challengesEnabled` (off by default), and the challenge limits (per day, questions, hours). Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      output: { schema: Obj },
    },
    async (c) => c.json(publicSettings(await settingsOf()))
  );

  app.put(
    "/community/settings",
    {
      id: "put-community-settings",
      summary: "Turn questions or the ranking on or off",
      description:
        "Turns questions (`questionsEnabled`), the ranking (`rankingEnabled`) or 1-vs-1 challenges (`challengesEnabled`) on or off, and sets the challenge limits: `challengesPerDay` (1-50, default 5) one learner may start, `challengeQuestions` (3-20, default 5) and `challengeHours` (1-168, default 48) to accept and then to answer. Turning questions off hides every thread without deleting it. Levels: PUT /levels. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { body: SettingsBody, validatesHandler: true },
      output: { schema: Obj },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, SettingsBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const values = { ...valid, updatedBy: actor.id ?? null, updatedAt: new Date() };
      await dbInstance
        .insert(communitySettingsTable)
        .values({ id: "academy", ...values })
        .onConflictDoUpdate({ target: communitySettingsTable.id, set: values });
      return c.json(publicSettings(await settingsOf()));
    }
  );

  // ── Questions per topic ──────────────────────────────────────────────────────

  app.get(
    "/topics/:id/questions",
    {
      id: "list-topic-questions",
      summary: "The questions about a topic, with their answers",
      description:
        "Questions newest first (`limit` 1-100, default 50; `offset`), each with its answers: the accepted one first, then oldest first. A hidden post keeps its place without its text or author for learners. 404 if you cannot read the topic; an empty list with `enabled: false` when questions are off. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Topic id"), query: ThreadQuery },
      output: { schema: z.object({ questions: z.array(Row), total: z.number() }).passthrough() },
    },
    async (c) => {
      const parsed = ThreadQuery.safeParse(c.req.query());
      if (!parsed.success) return c.json(parsed, 400);
      const actor = await actorOf(c);
      const topic = await readableTopic(actor, c.req.param("id"));
      if (!topic) return c.json({ error: "Topic not found" }, 404);
      const team = managesAcademy(actor);
      if (!(await settingsOf()).questionsEnabled && !team) {
        return c.json({ enabled: false, questions: [], total: 0, hasMore: false });
      }
      return c.json(
        await thread(and(eq(topicPostTable.topicId, topic.id), isNull(topicPostTable.parentId)), parsed.data, actor)
      );
    }
  );

  /** One page of questions matching `roots`, each with its answers (the accepted one first). */
  async function thread(
    roots: ReturnType<typeof and>,
    page: { limit?: number; offset?: number; categoryId?: string },
    actor: Awaited<ReturnType<typeof actorOf>>
  ) {
    const { limit = 50, offset = 0, categoryId } = page;
    const team = managesAcademy(actor);
    const where = and(roots, categoryId ? eq(topicPostTable.categoryId, categoryId) : undefined);
    const [{ n }] = await dbInstance.select({ n: count() }).from(topicPostTable).where(where);
    const questions = (await dbInstance
      .select()
      .from(topicPostTable)
      .where(where)
      .orderBy(desc(topicPostTable.createdAt), desc(topicPostTable.id))
      .limit(limit)
      .offset(offset)) as TopicPost[];
    const answers = questions.length
      ? ((await dbInstance
          .select()
          .from(topicPostTable)
          .where(inArray(topicPostTable.parentId, questions.map((q) => q.id)))
          .orderBy(desc(topicPostTable.accepted), asc(topicPostTable.createdAt), asc(topicPostTable.id))) as TopicPost[])
      : [];
    const total = Number(n);
    return {
      enabled: true,
      questions: questions.map((q) => ({
        ...shown(q, actor.id!, team),
        answers: answers.filter((a) => a.parentId === q.id).map((a) => shown(a, actor.id!, team)),
      })),
      total,
      hasMore: offset + questions.length < total,
    };
  }

  // ── Questions about a whole course, and forum categories ────────────────────

  app.get(
    "/courses/:id/questions",
    {
      id: "list-course-questions",
      summary: "The questions about a course, with their answers",
      description:
        "Questions about the course as a whole (not about one topic), newest first (`limit` 1-100, default 50; `offset`; `categoryId` narrows them), each with its answers: the accepted one first, then oldest first. A hidden post keeps its place without its text or author for learners. 404 if you cannot read the course; an empty list with `enabled: false` when questions are off. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Course id"), query: ThreadQuery },
      output: { schema: z.object({ questions: z.array(Row), total: z.number() }).passthrough() },
    },
    async (c) => {
      const parsed = ThreadQuery.safeParse(c.req.query());
      if (!parsed.success) return c.json(parsed, 400);
      const actor = await actorOf(c);
      const course = await readableCourse(actor, c.req.param("id"));
      if (!course) return c.json({ error: "Course not found" }, 404);
      if (!(await settingsOf()).questionsEnabled && !managesAcademy(actor)) {
        return c.json({ enabled: false, questions: [], total: 0, hasMore: false });
      }
      const roots = and(eq(topicPostTable.courseId, course.id), isNull(topicPostTable.topicId), isNull(topicPostTable.parentId));
      return c.json(await thread(roots, parsed.data, actor));
    }
  );

  app.post(
    "/courses/:id/questions",
    {
      id: "ask-course-question",
      summary: "Ask a question about a course",
      description: `Asks a question about the course as a whole, optionally in a category. Learners of the course and the academy's team answer it, the author or the team accepts an answer, the team moderates it, as with questions per topic. Up to 5,000 characters; at most ${POSTS_PER_HOUR} posts an hour. Stored as written: the page that shows it must escape it. 404 if you cannot read the course or the category, 409 when questions are off. Any signed-in account.`,
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Course id"), body: AskBody, validatesHandler: true },
      errors: ["KITSUDEN_E_CONFLICT"],
      output: { status: 201, schema: z.object({ post: Obj }) },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, AskBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const course = await readableCourse(actor, c.req.param("id"));
      if (!course) return c.json({ error: "Course not found" }, 404);
      if (!(await settingsOf()).questionsEnabled) return c.json({ error: "Questions are off in this academy" }, 409);
      const category = await usableCategory(actor, valid.categoryId);
      if (!category.ok) return c.json({ error: "Category not found" }, 404);
      return writePost(c, valid.body, { topicId: null, courseId: course.id, categoryId: category.id }, null);
    }
  );

  const shownCategory = (r: ForumCategory, team: boolean) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    position: r.position,
    ...(team ? { active: r.active, createdAt: r.createdAt, updatedAt: r.updatedAt } : {}),
  });

  app.get(
    "/forum/categories",
    {
      id: "list-forum-categories",
      summary: "The forum's categories",
      description:
        "The active categories a question may name, in order (the academy's team also sees switched-off ones, with `active`). Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      unpaginated: "The categories academy administrators create by hand: a short list, read whole.",
      output: { schema: z.object({ categories: z.array(Obj) }).passthrough() },
    },
    async (c) => {
      const actor = await actorOf(c);
      const team = managesAcademy(actor);
      const rows = (await dbInstance
        .select()
        .from(forumCategoryTable)
        .where(team ? undefined : eq(forumCategoryTable.active, true))
        .orderBy(asc(forumCategoryTable.position), asc(forumCategoryTable.name))) as ForumCategory[];
      return c.json({ categories: rows.map((r) => shownCategory(r, team)) });
    }
  );

  app.post(
    "/forum/categories",
    {
      id: "create-forum-category",
      summary: "Create a forum category",
      description: "A name (1-80 characters), a description (up to 500) and a position. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { body: CategoryBody, validatesHandler: true },
      output: { status: 201, schema: z.object({ category: Obj }) },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, CategoryBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const [row] = (await dbInstance
        .insert(forumCategoryTable)
        .values({ ...valid, description: valid.description ?? "", createdBy: actor.id ?? null })
        .returning()) as ForumCategory[];
      return c.json({ category: shownCategory(row, true) }, 201);
    }
  );

  app.put(
    "/forum/categories/:id",
    {
      id: "update-forum-category",
      summary: "Change a forum category",
      description: "Renames, describes, moves or switches a category on or off (`active`); a category switched off takes no new questions and keeps its old ones. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: ParamId("Category id"), body: CategoryUpdate, validatesHandler: true },
      output: { schema: z.object({ category: Obj }) },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, CategoryUpdate, input.body);
      if (valid instanceof Response) return valid;
      const [row] = (await dbInstance
        .update(forumCategoryTable)
        .set({ ...valid, updatedAt: new Date() })
        .where(eq(forumCategoryTable.id, c.req.param("id")))
        .returning()) as ForumCategory[];
      if (!row) return c.json({ error: "Category not found" }, 404);
      return c.json({ category: shownCategory(row, true) });
    }
  );

  app.delete(
    "/forum/categories/:id",
    {
      id: "delete-forum-category",
      summary: "Delete a forum category",
      description: "Deletes the category; its questions stay, without a category. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: ParamId("Category id") },
      output: { schema: Obj },
    },
    async (c) => {
      const gone = await dbInstance
        .delete(forumCategoryTable)
        .where(eq(forumCategoryTable.id, c.req.param("id")))
        .returning({ id: forumCategoryTable.id });
      if (!gone.length) return c.json({ error: "Category not found" }, 404);
      return c.json({ ok: true });
    }
  );

  async function writePost(
    c: Context,
    body: string,
    about: { topicId: string | null; courseId: string | null; categoryId?: string | null },
    parentId: string | null
  ) {
    const actor = await actorOf(c);
    if (await overLimit(actor)) {
      return c.json({ error: `At most ${POSTS_PER_HOUR} posts an hour` }, 429);
    }
    const [post] = (await dbInstance
      .insert(topicPostTable)
      .values({
        topicId: about.topicId,
        courseId: about.courseId,
        categoryId: about.categoryId ?? null,
        parentId,
        userId: actor.id!,
        authorName: String(actor.name ?? "").slice(0, 120) || null,
        byTeam: managesAcademy(actor),
        body,
      })
      .returning()) as TopicPost[];
    return c.json({ post: shown(post, actor.id!, true) }, 201);
  }

  app.post(
    "/topics/:id/questions",
    {
      id: "ask-topic-question",
      summary: "Ask a question about a topic",
      description: `Asks a question other learners of the course and the academy's team can answer. Up to 5,000 characters; at most ${POSTS_PER_HOUR} posts an hour. Stored as written: the page that shows it must escape it. 404 if you cannot read the topic, 409 when questions are off. Any signed-in account.`,
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Topic id"), body: AskBody, validatesHandler: true },
      errors: ["KITSUDEN_E_CONFLICT"],
      output: { status: 201, schema: z.object({ post: Obj }) },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, AskBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const topic = await readableTopic(actor, c.req.param("id"));
      if (!topic) return c.json({ error: "Topic not found" }, 404);
      if (!(await settingsOf()).questionsEnabled) return c.json({ error: "Questions are off in this academy" }, 409);
      const category = await usableCategory(actor, valid.categoryId);
      if (!category.ok) return c.json({ error: "Category not found" }, 404);
      const course = await courseOfModule(topic.moduleId);
      return writePost(c, valid.body, { topicId: topic.id, courseId: course?.id ?? null, categoryId: category.id }, null);
    }
  );

  /** A post, if the caller may read what it is about: its topic, or its course for a course question. */
  async function readablePost(actor: Awaited<ReturnType<typeof actorOf>>, id: string) {
    const post = (await first(dbInstance, topicPostTable, eq(topicPostTable.id, id))) as TopicPost | null;
    if (!post) return null;
    if (post.topicId) return (await readableTopic(actor, post.topicId)) ? post : null;
    return post.courseId && (await readableCourse(actor, post.courseId)) ? post : null;
  }

  app.post(
    "/topic-posts/:id/answers",
    {
      id: "answer-topic-question",
      summary: "Answer a question about a topic or a course",
      description: `Answers a question about a topic or a course (not an answer: threads are one level deep). Same limits as asking. 404 if you cannot read its topic or course or the question is hidden, 409 when questions are off. Any signed-in account.`,
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Question id"), body: Body, validatesHandler: true },
      errors: ["KITSUDEN_E_CONFLICT"],
      output: { status: 201, schema: z.object({ post: Obj }) },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Body, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const question = await readablePost(actor, c.req.param("id"));
      if (!question || (question.status === "hidden" && !managesAcademy(actor))) {
        return c.json({ error: "Question not found" }, 404);
      }
      if (question.parentId) return c.json({ error: "Answer the question, not an answer" }, 422);
      if (!(await settingsOf()).questionsEnabled) return c.json({ error: "Questions are off in this academy" }, 409);
      return writePost(c, valid.body, { topicId: question.topicId, courseId: question.courseId }, question.id);
    }
  );

  app.put(
    "/topic-posts/:id",
    {
      id: "edit-topic-post",
      summary: "Edit your question or answer",
      description: "Rewrites the text of your own post. A hidden post stays hidden. The author only.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Post id"), body: Body, validatesHandler: true },
      output: { schema: z.object({ post: Obj }) },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Body, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const post = await readablePost(actor, c.req.param("id"));
      if (!post || post.userId !== actor.id) return c.json({ error: "Post not found" }, 404);
      const [updated] = (await dbInstance
        .update(topicPostTable)
        .set({ body: valid.body, updatedAt: new Date() })
        .where(and(eq(topicPostTable.id, post.id), eq(topicPostTable.userId, actor.id!)))
        .returning()) as TopicPost[];
      return c.json({ post: shown(updated, actor.id!, true) });
    }
  );

  app.delete(
    "/topic-posts/:id",
    {
      id: "delete-topic-post",
      summary: "Delete a question or answer",
      description:
        "The author deletes their post; the academy's team deletes any it supervises. A question with answers by others is hidden instead, so their answers keep their context (`hidden: true`).",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Post id") },
      output: { schema: Obj },
    },
    async (c) => {
      const actor = await actorOf(c);
      const post = await readablePost(actor, c.req.param("id"));
      const team = managesAcademy(actor);
      if (!post || (post.userId !== actor.id && !team)) return c.json({ error: "Post not found" }, 404);
      const [{ n }] = await dbInstance
        .select({ n: count() })
        .from(topicPostTable)
        .where(and(eq(topicPostTable.parentId, post.id), sql`${topicPostTable.userId} <> ${post.userId}`));
      if (Number(n) > 0) {
        const hidden = await dbInstance
          .update(topicPostTable)
          .set({ status: "hidden", updatedAt: new Date() })
          .where(eq(topicPostTable.id, post.id))
          .returning({ id: topicPostTable.id });
        if (!hidden.length) return c.json({ error: "Post not found" }, 404);
        return c.json({ ok: true, hidden: true });
      }
      const gone = await dbInstance
        .delete(topicPostTable)
        .where(eq(topicPostTable.id, post.id))
        .returning({ id: topicPostTable.id });
      if (!gone.length) return c.json({ error: "Post not found" }, 404);
      return c.json({ ok: true });
    }
  );

  app.post(
    "/topic-posts/:id/moderate",
    {
      id: "moderate-topic-post",
      summary: "Hide or show a question or answer",
      description:
        "Sets `status` to `hidden` or `visible` without touching the text. Academy managers; a supervisor only for posts by learners of their groups (404 otherwise).",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: { params: ParamId("Post id"), body: Moderation, validatesHandler: true },
      output: { schema: z.object({ post: Obj }) },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Moderation, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      // Row security decides which posts a supervisor may change.
      const [post] = (await dbInstance
        .update(topicPostTable)
        .set({ status: valid.status, updatedAt: new Date() })
        .where(eq(topicPostTable.id, c.req.param("id")))
        .returning()) as TopicPost[];
      if (!post) return c.json({ error: "Post not found" }, 404);
      return c.json({ post: shown(post, actor.id!, true) });
    }
  );

  app.post(
    "/topic-posts/:id/accept",
    {
      id: "accept-topic-answer",
      summary: "Mark the answer that solved a question",
      description:
        "Marks one visible answer as the accepted one (and no other). The question's author or the academy's team.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Answer id") },
      output: { schema: z.object({ post: Obj }) },
    },
    async (c) => {
      const actor = await actorOf(c);
      const answer = await readablePost(actor, c.req.param("id"));
      if (!answer || !answer.parentId || answer.status === "hidden") return c.json({ error: "Answer not found" }, 404);
      const question = (await first(dbInstance, topicPostTable, eq(topicPostTable.id, answer.parentId))) as TopicPost | null;
      if (!question || (question.userId !== actor.id && !managesAcademy(actor))) {
        return c.json({ error: "Only the question's author or the academy's team accepts an answer" }, 403);
      }
      // Authorized above; the answers are other people's rows.
      const post = await asSystem(async () => {
        await dbInstance
          .update(topicPostTable)
          .set({ accepted: false })
          .where(and(eq(topicPostTable.parentId, question.id), eq(topicPostTable.accepted, true)));
        const [row] = (await dbInstance
          .update(topicPostTable)
          .set({ accepted: true })
          .where(eq(topicPostTable.id, answer.id))
          .returning()) as TopicPost[];
        return row;
      });
      return c.json({ post: shown(post, actor.id!, managesAcademy(actor)) });
    }
  );

  // ── Ranking ──────────────────────────────────────────────────────────────────

  app.get(
    "/ranking",
    {
      id: "get-ranking",
      summary: "The ranking of the learners who chose to appear in it",
      description:
        "Off by default (409 until an administrator turns it on). Only learners who joined it (PUT /ranking/me) appear, under the name they chose. With levels on, each entry also carries its `level` and `levelName` (over all time). Points: 100 per course completed and 10 per quiz passed in the `period` (30, 90 (default), 365 days or `all`). The top 20, plus `you` (your place, if you joined). `groupId` limits it to a group you belong to (or any group, for the academy's team). Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { query: RankingQuery },
      errors: ["KITSUDEN_E_CONFLICT"],
      output: { schema: z.object({ entries: z.array(Row) }).passthrough() },
    },
    async (c) => {
      const parsed = RankingQuery.safeParse(c.req.query());
      if (!parsed.success) return c.json(parsed, 400);
      const { period = "90", groupId } = parsed.data;
      if (!(await settingsOf()).rankingEnabled) return c.json({ error: "The ranking is off in this academy" }, 409);
      const actor = await actorOf(c);
      if (groupId && !managesAcademy(actor)) {
        const member = await first(
          dbInstance,
          groupUserTable,
          and(eq(groupUserTable.groupId, groupId), eq(groupUserTable.userId, actor.id!))
        );
        if (!member) return c.json({ error: "Group not found" }, 404);
      }
      const since = period === "all" ? null : new Date(Date.now() - Number(period) * 24 * 60 * 60 * 1000);
      const settings = await settingsOf();
      const levels = { enabled: settings.levelsEnabled, tiers: settings.tiers };
      // Other learners' rows: read as the system, after the checks above, and only totals leave.
      const rows = await asSystem(async () => {
        let entries = (await dbInstance.select().from(rankingEntryTable)) as Array<typeof rankingEntryTable.$inferSelect>;
        if (groupId) {
          const members = new Set(
            ((await dbInstance
              .select({ userId: groupUserTable.userId })
              .from(groupUserTable)
              .where(eq(groupUserTable.groupId, groupId))) as Array<{ userId: string }>).map((m) => m.userId)
          );
          entries = entries.filter((e) => members.has(e.userId));
        }
        if (!entries.length) return [];
        const ids = entries.map((e) => e.userId);
        const inPeriod = await pointsOf(dbInstance, ids, since);
        // Levels count every point ever earned, whatever the period.
        const ever = levels.enabled ? (since ? await pointsOf(dbInstance, ids, null) : inPeriod) : null;
        return entries
          .map((e) => {
            const p = inPeriod.get(e.userId)!;
            const level = ever ? levelFor(ever.get(e.userId)!.points, levels.tiers) : null;
            return {
              userId: e.userId,
              displayName: e.displayName,
              courses: p.courses,
              quizzes: p.quizzes,
              points: p.points,
              joinedAt: e.joinedAt,
              ...(level ? { level: level.level, levelName: level.name } : {}),
            };
          })
          .sort((a, b) => b.points - a.points || (a.joinedAt?.getTime() ?? 0) - (b.joinedAt?.getTime() ?? 0) || a.userId.localeCompare(b.userId));
      });
      // Equal points share a place.
      let place = 0;
      const ranked = rows.map((r, i) => {
        if (i === 0 || rows[i - 1].points !== r.points) place = i + 1;
        return {
          rank: place,
          displayName: r.displayName,
          points: r.points,
          courses: r.courses,
          quizzes: r.quizzes,
          ...("level" in r ? { level: r.level, levelName: r.levelName } : {}),
          you: r.userId === actor.id,
        };
      });
      const mine = ranked.find((r) => r.you) ?? null;
      return c.json({ period, groupId: groupId ?? null, entries: ranked.slice(0, 20), you: mine, joined: Boolean(mine), total: ranked.length });
    }
  );

  app.put(
    "/ranking/me",
    {
      id: "join-ranking",
      summary: "Appear in the ranking",
      description:
        "Joins the ranking under `displayName` (1-40 characters, shown to every learner), or changes it. 409 while the ranking is off. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { body: JoinBody, validatesHandler: true },
      errors: ["KITSUDEN_E_CONFLICT"],
      output: { schema: Obj },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, JoinBody, input.body);
      if (valid instanceof Response) return valid;
      if (!(await settingsOf()).rankingEnabled) return c.json({ error: "The ranking is off in this academy" }, 409);
      const actor = await actorOf(c);
      await dbInstance
        .insert(rankingEntryTable)
        .values({ userId: actor.id!, displayName: valid.displayName })
        .onConflictDoUpdate({ target: rankingEntryTable.userId, set: { displayName: valid.displayName } });
      return c.json({ joined: true, displayName: valid.displayName });
    }
  );

  app.delete(
    "/ranking/me",
    {
      id: "leave-ranking",
      summary: "Leave the ranking",
      description: "Removes you from the ranking; nothing else changes. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      output: { schema: Obj },
    },
    async (c) => {
      const actor = await actorOf(c);
      await dbInstance.delete(rankingEntryTable).where(eq(rankingEntryTable.userId, actor.id!));
      return c.json({ joined: false });
    }
  );
}
