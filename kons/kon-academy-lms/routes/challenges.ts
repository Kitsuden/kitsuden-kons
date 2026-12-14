/**
 * 1-vs-1 challenges, turn-based (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * Two learners of the same course answer the same questions, each in their own time, before a
 * deadline; the server grades both and says who won. Nothing is real time.
 *
 *   · OFF by default (`challengesEnabled` in the community settings). A learner plays only after
 *     joining, under a name they choose (`PUT /challenges/me`); nobody is challenged otherwise.
 *   · Only between players enrolled in the course (assigned, directly or by a group).
 *   · Invite → accept or decline (pending, until `challengeHours`) → both answer (active, a new
 *     `challengeHours`) → finished. A challenge past its deadline settles when next read: unaccepted
 *     ones expire; an accepted one goes to whoever answered (nobody: expired).
 *   · A daily limit of challenges each learner may start, one open challenge per pair and course.
 *   · The questions come without their solution; the answers are graded on the server and never
 *     sent back, not even to their author. The other player's score shows once it ended.
 *   · A participant may report the other (their name, their conduct); the academy's team
 *     dismisses the report, cancels the challenge or removes the player.
 *   · When a challenge ends with scores, `academy-lms:challenge.ended` is emitted for each
 *     participant (`result`: won, lost or tied), which a badge rule may name.
 *
 * Challenges, answers and reports are written only as the system (row security of 0019), after
 * these checks; participants read their challenges, the team reads them all.
 */
import { and, asc, count, desc, eq, gte, inArray, ne, or, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import {
  assignmentTable,
  challengeAnswerTable,
  challengePlayerTable,
  challengeReportTable,
  challengeTable,
  communitySettingsTable,
  courseTable,
  groupUserTable,
  moduleTable,
  optionTable,
  questionTable,
  quizTable,
  type Challenge,
} from "../academy-lms.schema";
import { ACADEMY_EVENTS, shuffled, type AcademyKit } from "../academy.kit";
import { first } from "../academy.queries";
import { ANY_ACCOUNT, MANAGE, registry, validatedAsBefore } from "../operations";
import { Obj, optionalPage, pageOf, pagedListing, ParamId, query } from "../schemas";

type Registry = ReturnType<typeof registry>;
type Question = typeof questionTable.$inferSelect;
type Option = typeof optionTable.$inferSelect;
type Player = typeof challengePlayerTable.$inferSelect;
type Report = typeof challengeReportTable.$inferSelect;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Statuses that still wait for someone. */
const OPEN = ["pending", "active"];

const JoinBody = z.object({ displayName: z.string().trim().min(1).max(40) }).strict();
const InviteBody = z
  .object({ opponent: z.string().min(1).max(64).describe("The player id (GET /courses/:id/challengers)") })
  .strict();
const AnswersBody = z
  .object({
    answers: z
      .record(z.string().min(1).max(64), z.string().min(1).max(64))
      .refine((a) => Object.keys(a).length <= 50, "At most 50 answers")
      .describe("{ questionId: optionId }"),
  })
  .strict();
const ReportBody = z.object({ reason: z.string().trim().min(1).max(1000) }).strict();
const ResolveBody = z
  .object({
    action: z
      .enum(["dismiss", "cancel", "remove"])
      .describe("dismiss the report, cancel the challenge, or remove the reported player from challenges"),
  })
  .strict();
const PlayersQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .passthrough();

export function registerChallengeRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, asSystem, actorOf, withAcademyRole, canViewCourse, assignedToCourse, withoutSolution, emit } = kit;

  /** Serializes the writes on one thing until the request transaction ends. */
  const lock = (key: string) =>
    dbInstance.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`academy:${key}`}))`);

  async function settings() {
    const row = await asSystem(() =>
      first(dbInstance, communitySettingsTable, eq(communitySettingsTable.id, "academy"))
    );
    return {
      enabled: row?.challengesEnabled ?? false,
      perDay: row?.challengesPerDay ?? 5,
      questions: row?.challengeQuestions ?? 5,
      hours: row?.challengeHours ?? 48,
    };
  }

  const playerOfUser = (userId: string) =>
    asSystem(() => first(dbInstance, challengePlayerTable, eq(challengePlayerTable.userId, userId))) as Promise<
      Player | null
    >;

  /** Enrolment is read as the system: another learner's assignments are not the caller's to read. */
  const enrolled = (userId: string, courseId: string) => asSystem(() => assignedToCourse(userId, courseId));

  /** Names of players by user id; someone who left shows as "Former player". */
  async function namesOf(userIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(userIds)];
    const rows = ids.length
      ? ((await asSystem(() =>
          dbInstance.select().from(challengePlayerTable).where(inArray(challengePlayerTable.userId, ids))
        )) as Player[])
      : [];
    return new Map(rows.map((r) => [r.userId, r.displayName]));
  }

  /** A challenge as one of its participants sees it: the other's score only once it ended. */
  function shownTo(ch: Challenge, me: string, names: Map<string, string>, myScore: number | null) {
    const mine = ch.challengerId === me;
    const other = mine ? ch.opponentId : ch.challengerId;
    const ended = ch.status === "finished" || ch.status === "expired";
    return {
      id: ch.id,
      courseId: ch.courseId,
      status: ch.status,
      role: mine ? "challenger" : "opponent",
      opponentName: names.get(other) ?? "Former player",
      questions: ch.questionIds.length,
      maxScore: ch.maxScore,
      deadline: ch.deadline,
      createdAt: ch.createdAt,
      acceptedAt: ch.acceptedAt,
      finishedAt: ch.finishedAt,
      answered: myScore != null,
      // Your own score as soon as you answered; the other's only once it ended.
      yourScore: (mine ? ch.challengerScore : ch.opponentScore) ?? myScore,
      ...(ended ? { opponentScore: mine ? ch.opponentScore : ch.challengerScore } : {}),
      result: ch.status === "finished" ? (ch.winnerId == null ? "tied" : ch.winnerId === me ? "won" : "lost") : null,
    };
  }

  /** Emits the end of a challenge for each participant, after the commit (the host's rule). */
  function announce(ch: Challenge) {
    for (const userId of [ch.challengerId, ch.opponentId]) {
      const score = userId === ch.challengerId ? ch.challengerScore : ch.opponentScore;
      emit(ACADEMY_EVENTS.challengeEnded, {
        challengeId: ch.id,
        courseId: ch.courseId,
        userId,
        result: ch.winnerId == null ? "tied" : ch.winnerId === userId ? "won" : "lost",
        score: String(score ?? 0),
        maxScore: String(ch.maxScore),
      });
    }
  }

  /** Grades a challenge both answered (or whose deadline passed), once. Run under the challenge's lock. */
  async function finish(ch: Challenge): Promise<Challenge> {
    const answers = (await asSystem(() =>
      dbInstance.select().from(challengeAnswerTable).where(eq(challengeAnswerTable.challengeId, ch.id))
    )) as Array<typeof challengeAnswerTable.$inferSelect>;
    const of = (userId: string) => answers.find((a) => a.userId === userId)?.score ?? null;
    const a = of(ch.challengerId);
    const b = of(ch.opponentId);
    if (a == null && b == null) {
      const [row] = (await asSystem(() =>
        dbInstance
          .update(challengeTable)
          .set({ status: "expired", finishedAt: new Date() })
          .where(and(eq(challengeTable.id, ch.id), eq(challengeTable.status, "active")))
          .returning()
      )) as Challenge[];
      return row ?? ch;
    }
    const sa = a ?? 0;
    const sb = b ?? 0;
    const winnerId = sa === sb ? null : sa > sb ? ch.challengerId : ch.opponentId;
    const [row] = (await asSystem(() =>
      dbInstance
        .update(challengeTable)
        .set({ status: "finished", challengerScore: sa, opponentScore: sb, winnerId, finishedAt: new Date() })
        .where(and(eq(challengeTable.id, ch.id), eq(challengeTable.status, "active")))
        .returning()
    )) as Challenge[];
    if (row) announce(row);
    return row ?? ch;
  }

  /** Settles a challenge whose deadline passed: an invitation expires, an accepted one is graded. */
  async function settled(ch: Challenge): Promise<Challenge> {
    if (!OPEN.includes(ch.status) || new Date(ch.deadline).getTime() > Date.now()) return ch;
    await lock(`challenge:${ch.id}`);
    const fresh = (await asSystem(() => first(dbInstance, challengeTable, eq(challengeTable.id, ch.id)))) as Challenge | null;
    if (!fresh || !OPEN.includes(fresh.status)) return fresh ?? ch;
    if (fresh.status === "active") return finish(fresh);
    const [row] = (await asSystem(() =>
      dbInstance
        .update(challengeTable)
        .set({ status: "expired", finishedAt: new Date() })
        .where(and(eq(challengeTable.id, fresh.id), eq(challengeTable.status, "pending")))
        .returning()
    )) as Challenge[];
    return row ?? fresh;
  }

  /** The caller's challenge, settled, or null (404): only its two participants reach it here. */
  async function myChallenge(actorId: string, id: string): Promise<Challenge | null> {
    const ch = (await asSystem(() => first(dbInstance, challengeTable, eq(challengeTable.id, id)))) as Challenge | null;
    if (!ch || (ch.challengerId !== actorId && ch.opponentId !== actorId)) return null;
    return settled(ch);
  }

  /** The score of someone's answers to a challenge, or null before they answered. */
  const scoreOf = async (challengeId: string, userId: string): Promise<number | null> => {
    const row = (await asSystem(() =>
      first(
        dbInstance,
        challengeAnswerTable,
        and(eq(challengeAnswerTable.challengeId, challengeId), eq(challengeAnswerTable.userId, userId))
      )
    )) as { score: number } | null;
    return row ? row.score : null;
  };

  async function optionsOf(questionIds: string[]): Promise<Option[]> {
    return questionIds.length
      ? ((await asSystem(() =>
          dbInstance.select().from(optionTable).where(inArray(optionTable.questionId, questionIds))
        )) as Option[])
      : [];
  }

  // ── Joining ─────────────────────────────────────────────────────────────────

  app.get(
    "/challenges/me",
    {
      id: "get-my-challenge-player",
      summary: "Whether you play challenges",
      description:
        "`joined` and the name you play under, and whether challenges are on in this academy. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      output: { schema: Obj },
    },
    async (c) => {
      const actor = await actorOf(c);
      const s = await settings();
      const me = await playerOfUser(actor.id!);
      return c.json({
        enabled: s.enabled,
        joined: !!me,
        displayName: me?.displayName ?? null,
        playerId: me?.id ?? null,
        perDay: s.perDay,
      });
    }
  );

  app.put(
    "/challenges/me",
    {
      id: "join-challenges",
      summary: "Play challenges, or change your name",
      description:
        "Lets other learners of your courses challenge you, under the name you choose (1-40 characters; not checked for being yours, so choose one you would show). Stored as written: the page that shows it must escape it. 409 while challenges are off. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { body: JoinBody, validatesHandler: true },
      errors: ["KITSUDEN_E_CONFLICT"],
      output: { schema: Obj },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, JoinBody, input.body);
      if (valid instanceof Response) return valid;
      if (!(await settings()).enabled) return c.json({ error: "Challenges are off in this academy" }, 409);
      const actor = await actorOf(c);
      const [row] = (await dbInstance
        .insert(challengePlayerTable)
        .values({ userId: actor.id!, displayName: valid.displayName })
        .onConflictDoUpdate({ target: challengePlayerTable.userId, set: { displayName: valid.displayName } })
        .returning()) as Player[];
      return c.json({ joined: true, displayName: row.displayName, playerId: row.id });
    }
  );

  app.delete(
    "/challenges/me",
    {
      id: "leave-challenges",
      summary: "Stop playing challenges",
      description:
        "Nobody can challenge you from then on; your open challenges are cancelled. Finished ones stay, under \"Former player\" for the others. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      output: { schema: Obj },
    },
    async (c) => {
      const actor = await actorOf(c);
      await lock(`challenge-player:${actor.id}`);
      await dbInstance.delete(challengePlayerTable).where(eq(challengePlayerTable.userId, actor.id!));
      const cancelled = await cancelOpenOf(actor.id!);
      return c.json({ joined: false, cancelled });
    }
  );

  /** Cancels every open challenge of a person (they left, or the team removed them). */
  async function cancelOpenOf(userId: string): Promise<number> {
    const rows = await asSystem(() =>
      dbInstance
        .update(challengeTable)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(
          and(
            inArray(challengeTable.status, OPEN),
            or(eq(challengeTable.challengerId, userId), eq(challengeTable.opponentId, userId))
          )
        )
        .returning({ id: challengeTable.id })
    );
    return rows.length;
  }

  app.get(
    "/courses/:id/challengers",
    {
      id: "list-course-challengers",
      summary: "Who you can challenge in a course",
      description:
        "The players enrolled in the course, by name and player id, without you (`limit` 1-100, default 50; `offset`). Empty unless you play challenges yourself; 409 while challenges are off, 404 if you cannot read the course. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Course id"), query: PlayersQuery },
      errors: ["KITSUDEN_E_CONFLICT"],
      output: { schema: z.object({ players: z.array(Obj), total: z.number() }).passthrough() },
    },
    async (c) => {
      const parsed = PlayersQuery.safeParse(c.req.query());
      if (!parsed.success) return c.json(parsed, 400);
      const { limit = 50, offset = 0 } = parsed.data;
      if (!(await settings()).enabled) return c.json({ error: "Challenges are off in this academy" }, 409);
      const actor = await actorOf(c);
      const course = await first(dbInstance, courseTable, eq(courseTable.id, c.req.param("id")));
      if (!course || !(await canViewCourse(actor, course))) return c.json({ error: "Course not found" }, 404);
      if (!(await playerOfUser(actor.id!))) return c.json({ players: [], total: 0, hasMore: false });
      // Players assigned to the course directly or through a group, as the system.
      const inCourse = sql`${challengePlayerTable.userId} IN (
        SELECT ${assignmentTable.userId} FROM ${assignmentTable}
          WHERE ${assignmentTable.courseId} = ${course.id} AND ${assignmentTable.userId} IS NOT NULL
        UNION
        SELECT ${groupUserTable.userId} FROM ${groupUserTable}
          JOIN ${assignmentTable} ON ${assignmentTable.groupId} = ${groupUserTable.groupId}
          WHERE ${assignmentTable.courseId} = ${course.id})`;
      const where = and(inCourse, ne(challengePlayerTable.userId, actor.id!));
      const { rows, total } = await asSystem(async () => {
        const [{ n }] = await dbInstance.select({ n: count() }).from(challengePlayerTable).where(where);
        const rows = (await dbInstance
          .select()
          .from(challengePlayerTable)
          .where(where)
          .orderBy(asc(challengePlayerTable.displayName), asc(challengePlayerTable.id))
          .limit(limit)
          .offset(offset)) as Player[];
        return { rows, total: Number(n) };
      });
      return c.json({
        players: rows.map((p) => ({ playerId: p.id, displayName: p.displayName })),
        total,
        hasMore: offset + rows.length < total,
      });
    }
  );

  // ── Playing ─────────────────────────────────────────────────────────────────

  app.post(
    "/courses/:id/challenges",
    {
      id: "create-challenge",
      summary: "Challenge another learner of a course",
      description:
        "Invites a player (`opponent`, a player id) enrolled in the course to answer the same questions, drawn at random from its quizzes. They have the academy's `challengeHours` to accept. Both must play challenges and be enrolled; at most the academy's `challengesPerDay` started a day, and one open challenge per pair and course. 409 while challenges are off, with too few questions or an open challenge between you; 429 over the daily limit. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { params: ParamId("Course id"), body: InviteBody, validatesHandler: true },
      output: { status: 201, schema: z.object({ challenge: Obj }) },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT", "KITSUDEN_E_RATE_LIMITED"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, InviteBody, input.body);
      if (valid instanceof Response) return valid;
      const s = await settings();
      if (!s.enabled) return c.json({ error: "Challenges are off in this academy" }, 409);
      const actor = await actorOf(c);
      const course = await first(dbInstance, courseTable, eq(courseTable.id, c.req.param("id")));
      if (!course || !(await canViewCourse(actor, course))) return c.json({ error: "Course not found" }, 404);
      const me = await playerOfUser(actor.id!);
      if (!me) return c.json({ error: "Join challenges first (PUT /challenges/me)" }, 409);
      const them = (await asSystem(() =>
        first(dbInstance, challengePlayerTable, eq(challengePlayerTable.id, valid.opponent))
      )) as Player | null;
      // Not a player, yourself, or not in this course: the same answer, so nobody learns who is enrolled.
      if (
        !them ||
        them.userId === actor.id ||
        !(await enrolled(actor.id!, course.id)) ||
        !(await enrolled(them.userId, course.id))
      ) {
        return c.json({ error: "Player not found in this course" }, 404);
      }

      await lock(`challenge-start:${actor.id}`);
      const [{ n: today }] = (await asSystem(() =>
        dbInstance
          .select({ n: count() })
          .from(challengeTable)
          .where(and(eq(challengeTable.challengerId, actor.id!), gte(challengeTable.createdAt, new Date(Date.now() - DAY))))
      )) as Array<{ n: number }>;
      if (Number(today) >= s.perDay) return c.json({ error: `At most ${s.perDay} challenges a day` }, 429);
      const pair = [actor.id!, them.userId].sort().join(":");
      await lock(`challenge-pair:${course.id}:${pair}`);
      const open = await asSystem(() =>
        first(
          dbInstance,
          challengeTable,
          and(
            eq(challengeTable.courseId, course.id),
            inArray(challengeTable.status, OPEN),
            or(
              and(eq(challengeTable.challengerId, actor.id!), eq(challengeTable.opponentId, them.userId)),
              and(eq(challengeTable.challengerId, them.userId), eq(challengeTable.opponentId, actor.id!))
            )
          )
        )
      );
      if (open && OPEN.includes((await settled(open as Challenge)).status)) {
        return c.json({ error: "You already have an open challenge with this player in this course" }, 409);
      }

      // Questions of the course's active quizzes that have a right option.
      const questions = (await asSystem(() =>
        dbInstance
          .select({ id: questionTable.id, score: questionTable.score })
          .from(questionTable)
          .innerJoin(quizTable, eq(quizTable.id, questionTable.quizId))
          .innerJoin(moduleTable, eq(moduleTable.id, quizTable.moduleId))
          .where(
            and(
              eq(moduleTable.courseId, course.id),
              eq(moduleTable.active, true),
              eq(quizTable.active, true),
              eq(questionTable.active, true),
              sql`EXISTS (SELECT 1 FROM ${optionTable} WHERE ${optionTable.questionId} = ${questionTable.id} AND ${optionTable.isCorrect})`
            )
          )
      )) as Array<{ id: string; score: number }>;
      if (questions.length < 3) return c.json({ error: "This course has too few quiz questions for a challenge" }, 409);
      const drawn = shuffled(questions).slice(0, s.questions);
      const [ch] = (await asSystem(() =>
        dbInstance
          .insert(challengeTable)
          .values({
            courseId: course.id,
            challengerId: actor.id!,
            opponentId: them.userId,
            questionIds: drawn.map((q) => q.id),
            maxScore: drawn.reduce((sum, q) => sum + q.score, 0),
            deadline: new Date(Date.now() + s.hours * HOUR),
          })
          .returning()
      )) as Challenge[];
      const names = new Map([[them.userId, them.displayName]]);
      return c.json({ challenge: shownTo(ch, actor.id!, names, null) }, 201);
    }
  );

  app.get(
    "/challenges",
    {
      id: "list-my-challenges",
      summary: "Your challenges",
      description:
        "The challenges you sent or received, newest first, with their status (pending, active, finished, declined, expired, cancelled), your score and, once it ended, the other's and the result. Never the answers. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { query: query({ ...optionalPage(200) }) },
      output: { schema: pagedListing("challenges", Obj) },
    },
    async (c, input) => {
      const { limit = 50, offset } = pageOf(input);
      const actor = await actorOf(c);
      const mine = or(eq(challengeTable.challengerId, actor.id!), eq(challengeTable.opponentId, actor.id!));
      const [{ n }] = (await asSystem(() =>
        dbInstance.select({ n: count() }).from(challengeTable).where(mine)
      )) as Array<{ n: number }>;
      const rows = (await asSystem(() =>
        dbInstance
          .select()
          .from(challengeTable)
          .where(mine)
          .orderBy(desc(challengeTable.createdAt), desc(challengeTable.id))
          .limit(limit)
          .offset(offset)
      )) as Challenge[];
      const settledRows: Challenge[] = [];
      for (const r of rows) settledRows.push(await settled(r));
      const names = await namesOf(settledRows.flatMap((r) => [r.challengerId, r.opponentId]));
      const answered = settledRows.length
        ? ((await asSystem(() =>
            dbInstance
              .select({ challengeId: challengeAnswerTable.challengeId, score: challengeAnswerTable.score })
              .from(challengeAnswerTable)
              .where(
                and(
                  eq(challengeAnswerTable.userId, actor.id!),
                  inArray(challengeAnswerTable.challengeId, settledRows.map((r) => r.id))
                )
              )
          )) as Array<{ challengeId: string; score: number }>)
        : [];
      const done = new Map(answered.map((a) => [a.challengeId, a.score]));
      const total = Number(n);
      return c.json({
        challenges: settledRows.map((r) => shownTo(r, actor.id!, names, done.get(r.id) ?? null)),
        total,
        hasMore: offset + rows.length < total,
      });
    }
  );

  app.get(
    "/challenges/:id",
    {
      id: "get-challenge",
      summary: "One of your challenges",
      description:
        "Status, deadline, your score and, once it ended, the other's and the result. 404 unless you take part in it. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: ParamId("Challenge id") },
      output: { schema: z.object({ challenge: Obj }) },
    },
    async (c) => {
      const actor = await actorOf(c);
      const ch = await myChallenge(actor.id!, c.req.param("id"));
      if (!ch) return c.json({ error: "Challenge not found" }, 404);
      const names = await namesOf([ch.challengerId, ch.opponentId]);
      return c.json({ challenge: shownTo(ch, actor.id!, names, await scoreOf(ch.id, actor.id!)) });
    }
  );

  /** The opponent's answer to an invitation, or the challenger taking it back. */
  function respond(
    id: string,
    summary: string,
    description: string,
    who: "opponent" | "challenger",
    to: "active" | "declined" | "cancelled"
  ) {
    app.post(
      `/challenges/:id/${id}` as "/challenges/:id/accept",
      {
        id: `${id}-challenge`,
        summary,
        description,
        access: "session",
        permission: ANY_ACCOUNT,
        input: { params: ParamId("Challenge id") },
        output: { schema: z.object({ challenge: Obj }) },
        errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      },
      async (c) => {
        const actor = await actorOf(c);
        await lock(`challenge:${c.req.param("id")}`);
        const ch = await myChallenge(actor.id!, c.req.param("id"));
        if (!ch) return c.json({ error: "Challenge not found" }, 404);
        if ((who === "opponent" ? ch.opponentId : ch.challengerId) !== actor.id) {
          return c.json({ error: `Only the ${who} can do this` }, 409);
        }
        if (ch.status !== "pending") return c.json({ error: `This challenge is ${ch.status}` }, 409);
        if (to === "active" && !(await settings()).enabled) {
          return c.json({ error: "Challenges are off in this academy" }, 409);
        }
        const hours = (await settings()).hours;
        const [row] = (await asSystem(() =>
          dbInstance
            .update(challengeTable)
            .set(
              to === "active"
                ? { status: "active", acceptedAt: new Date(), deadline: new Date(Date.now() + hours * HOUR) }
                : { status: to, finishedAt: new Date() }
            )
            .where(and(eq(challengeTable.id, ch.id), eq(challengeTable.status, "pending")))
            .returning()
        )) as Challenge[];
        if (!row) return c.json({ error: "This challenge changed; read it again" }, 409);
        const names = await namesOf([row.challengerId, row.opponentId]);
        return c.json({ challenge: shownTo(row, actor.id!, names, null) });
      }
    );
  }

  respond(
    "accept",
    "Accept a challenge",
    "Accepts a pending challenge sent to you: from then on both have the academy's `challengeHours` to answer. 409 if it is no longer pending. Only the invited player. Any signed-in account.",
    "opponent",
    "active"
  );
  respond(
    "decline",
    "Decline a challenge",
    "Declines a pending challenge sent to you. Only the invited player. Any signed-in account.",
    "opponent",
    "declined"
  );
  respond(
    "cancel",
    "Take back a challenge",
    "Cancels a challenge you sent while it is still pending. Only the player who sent it. Any signed-in account.",
    "challenger",
    "cancelled"
  );

  app.get(
    "/challenges/:id/questions",
    {
      id: "get-challenge-questions",
      summary: "The questions of an accepted challenge",
      description:
        "The challenge's questions with their options in a new order, never which is right. Only while it is active and before you answer. 404 unless you take part in it; 409 otherwise. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: ParamId("Challenge id") },
      output: { schema: z.object({ questions: z.array(Obj) }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c) => {
      const actor = await actorOf(c);
      const ch = await myChallenge(actor.id!, c.req.param("id"));
      if (!ch) return c.json({ error: "Challenge not found" }, 404);
      if (ch.status !== "active") return c.json({ error: `This challenge is ${ch.status}` }, 409);
      if ((await scoreOf(ch.id, actor.id!)) != null) return c.json({ error: "You already answered" }, 409);
      const ids = ch.questionIds;
      const questions = (await asSystem(() =>
        dbInstance.select().from(questionTable).where(inArray(questionTable.id, ids))
      )) as Question[];
      const options = await optionsOf(ids);
      return c.json({
        deadline: ch.deadline,
        questions: ids
          .map((id) => questions.find((q) => q.id === id))
          .filter((q): q is Question => !!q)
          .map((q) => ({
            id: q.id,
            text: q.text,
            fileId: q.fileId,
            options: shuffled(options.filter((o) => o.questionId === q.id)).map(withoutSolution),
          })),
      });
    }
  );

  app.post(
    "/challenges/:id/answers",
    {
      id: "answer-challenge",
      summary: "Answer a challenge",
      description:
        "Hands in your answers ({ questionId: optionId }) once, before the deadline. The server grades them against the challenge's questions; when both answered, the challenge ends and says who won. Returns your score, never which answers were right. 409 if it is not active or you already answered. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: ParamId("Challenge id"), body: AnswersBody, validatesHandler: true },
      output: { schema: z.object({ challenge: Obj }) },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, AnswersBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      await lock(`challenge:${c.req.param("id")}`);
      const ch = await myChallenge(actor.id!, c.req.param("id"));
      if (!ch) return c.json({ error: "Challenge not found" }, 404);
      if (ch.status !== "active") return c.json({ error: `This challenge is ${ch.status}` }, 409);
      if ((await scoreOf(ch.id, actor.id!)) != null) return c.json({ error: "You already answered" }, 409);

      const ids = ch.questionIds;
      const questions = (await asSystem(() =>
        dbInstance.select().from(questionTable).where(inArray(questionTable.id, ids))
      )) as Question[];
      const options = await optionsOf(ids);
      let score = 0;
      const kept: Record<string, string> = {};
      for (const q of questions) {
        const chosen = options.find((o) => o.questionId === q.id && o.id === valid.answers[q.id]);
        if (!chosen) continue;
        kept[q.id] = chosen.id;
        if (chosen.isCorrect) score += q.score;
      }
      await asSystem(() =>
        dbInstance.insert(challengeAnswerTable).values({ challengeId: ch.id, userId: actor.id!, answers: kept, score })
      );
      const both = (await asSystem(() =>
        dbInstance
          .select({ n: count() })
          .from(challengeAnswerTable)
          .where(eq(challengeAnswerTable.challengeId, ch.id))
      )) as Array<{ n: number }>;
      const now = Number(both[0].n) >= 2 ? await finish(ch) : ch;
      const names = await namesOf([now.challengerId, now.opponentId]);
      return c.json({ challenge: shownTo(now, actor.id!, names, score) });
    }
  );

  // ── Reports and moderation ──────────────────────────────────────────────────

  app.post(
    "/challenges/:id/report",
    {
      id: "report-challenge",
      summary: "Report a challenge to the academy's team",
      description:
        "Tells the academy's team something is wrong with the other player (their name, their conduct), in up to 1,000 characters. Once per challenge. 404 unless you take part in it. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: ParamId("Challenge id"), body: ReportBody, validatesHandler: true },
      output: { status: 201, schema: z.object({ report: Obj }) },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, ReportBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const ch = await myChallenge(actor.id!, c.req.param("id"));
      if (!ch) return c.json({ error: "Challenge not found" }, 404);
      const other = ch.challengerId === actor.id ? ch.opponentId : ch.challengerId;
      const [row] = (await asSystem(() =>
        dbInstance
          .insert(challengeReportTable)
          .values({ challengeId: ch.id, reporterId: actor.id!, reportedId: other, reason: valid.reason })
          .onConflictDoNothing()
          .returning()
      )) as Report[];
      if (!row) return c.json({ error: "You already reported this challenge" }, 409);
      return c.json({ report: { id: row.id, challengeId: row.challengeId, status: row.status, createdAt: row.createdAt } }, 201);
    }
  );

  app.get(
    "/challenge-reports",
    {
      id: "list-challenge-reports",
      summary: "Reports about challenges",
      description:
        "Reports learners filed, open ones first, with the names both players use and the challenge's course and status. Supervisors see those about learners of their groups; academy administrators, all. Academy team.",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: { query: query({ ...optionalPage(200) }) },
      output: { schema: pagedListing("reports", Obj) },
    },
    async (c, input) => {
      const { limit = 50, offset } = pageOf(input);
      // Row security decides which reports the caller reads (0019).
      const [{ n }] = await dbInstance.select({ n: count() }).from(challengeReportTable);
      const rows = (await dbInstance
        .select({ report: challengeReportTable, challenge: challengeTable })
        .from(challengeReportTable)
        .innerJoin(challengeTable, eq(challengeTable.id, challengeReportTable.challengeId))
        .orderBy(
          sql`CASE WHEN ${challengeReportTable.status} = 'open' THEN 0 ELSE 1 END`,
          desc(challengeReportTable.createdAt),
          desc(challengeReportTable.id)
        )
        .limit(limit)
        .offset(offset)) as Array<{ report: Report; challenge: Challenge }>;
      const names = await namesOf(rows.flatMap((r) => [r.report.reporterId, r.report.reportedId]));
      const total = Number(n);
      return c.json({
        reports: rows.map(({ report: r, challenge: ch }) => ({
          id: r.id,
          challengeId: r.challengeId,
          courseId: ch.courseId,
          challengeStatus: ch.status,
          reporterId: r.reporterId,
          reporterName: names.get(r.reporterId) ?? null,
          reportedId: r.reportedId,
          reportedName: names.get(r.reportedId) ?? null,
          reason: r.reason,
          status: r.status,
          createdAt: r.createdAt,
          resolvedAt: r.resolvedAt,
        })),
        total,
        hasMore: offset + rows.length < total,
      });
    }
  );

  app.post(
    "/challenge-reports/:id/resolve",
    {
      id: "resolve-challenge-report",
      summary: "Act on a report about a challenge",
      description:
        "`dismiss` closes the report; `cancel` also cancels the challenge if it is still open; `remove` takes the reported player out of challenges (their player row goes, their open challenges are cancelled; they may join again). Supervisors act on reports about learners of their groups; academy administrators, on all. Academy team.",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: { params: ParamId("Report id"), body: ResolveBody, validatesHandler: true },
      output: { schema: z.object({ report: Obj }) },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, ResolveBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      // Read under row security: a report the caller cannot see is not found.
      const report = (await first(
        dbInstance,
        challengeReportTable,
        eq(challengeReportTable.id, c.req.param("id"))
      )) as Report | null;
      if (!report) return c.json({ error: "Report not found" }, 404);
      if (report.status !== "open") return c.json({ error: `This report is ${report.status}` }, 409);
      let cancelled = 0;
      if (valid.action === "cancel") {
        const rows = await asSystem(() =>
          dbInstance
            .update(challengeTable)
            .set({ status: "cancelled", finishedAt: new Date() })
            .where(and(eq(challengeTable.id, report.challengeId), inArray(challengeTable.status, OPEN)))
            .returning({ id: challengeTable.id })
        );
        cancelled = rows.length;
      } else if (valid.action === "remove") {
        await asSystem(() =>
          dbInstance.delete(challengePlayerTable).where(eq(challengePlayerTable.userId, report.reportedId))
        );
        cancelled = await cancelOpenOf(report.reportedId);
      }
      const status = valid.action === "dismiss" ? "dismissed" : valid.action === "cancel" ? "cancelled" : "removed";
      const [row] = (await dbInstance
        .update(challengeReportTable)
        .set({ status, resolvedBy: actor.id ?? null, resolvedAt: new Date() })
        .where(and(eq(challengeReportTable.id, report.id), eq(challengeReportTable.status, "open")))
        .returning()) as Report[];
      if (!row) return c.json({ error: "This report changed; read it again" }, 409);
      return c.json({ report: { id: row.id, status: row.status, resolvedAt: row.resolvedAt, cancelled } });
    }
  );
}

