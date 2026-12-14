/**
 * A learner's personal data: export and erasure (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 *   · Export: every row of this kon that belongs to one person, as JSON. A learner downloads
 *     their own; an academy administrator downloads anyone's.
 *   · Erasure: an academy administrator deletes everything of one person, except what others
 *     must still be able to rely on, which is anonymized instead:
 *       - certificates keep their code, course, dates, state and hash (a verifier can still
 *         check them) but lose the owner and the name;
 *       - satisfaction surveys keep their ratings for the course's statistics but lose the
 *         owner and their free text;
 *       - a question about a topic that others answered stays, hidden, as "[deleted]" without
 *         its author, so the answers keep their thread.
 *     Records where the person acted on OTHERS (a grade they gave, a course they assigned,
 *     a version they published) are not theirs as a learner and stay.
 *
 * Both run as the system after the route authorized them: some of these tables are readable by
 * their owner only (consents, AI items) or by the system only (AI usage).
 */
import { randomBytes } from "node:crypto";

import { and, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import {
  activityLogTable,
  aiConsentTable,
  aiLearnerItemTable,
  aiUsageTable,
  assignmentTable,
  badgeAwardTable,
  certificateTable,
  challengeAnswerTable,
  challengePlayerTable,
  challengeReportTable,
  challengeTable,
  courseProgressTable,
  diagnosticAttemptTable,
  feedbackTable,
  flashcardReviewTable,
  gradeAppealTable,
  groupSupervisorTable,
  groupUserTable,
  learnerLevelTable,
  learnerPathTable,
  learnerWellbeingTable,
  learnerProfileTable,
  learningPathAssignmentTable,
  learningPathProgressTable,
  quizResultTable,
  rankingEntryTable,
  reviewDayTable,
  satisfactionSurveyTable,
  sceneResultTable,
  taskSubmissionTable,
  topicPostTable,
  topicProgressTable,
  userAnswerTable,
  userProfileTable,
  wellbeingNoticeTable,
} from "../academy-lms.schema";
import type { KonContext } from "@kitsuden/shared";

import type { AcademyDb } from "../academy.db";
import { ACADEMY_EVENTS, type AcademyKit } from "../academy.kit";
import { ADMINISTER, ANY_ACCOUNT, registry } from "../operations";
import { Obj } from "../schemas";

type Registry = ReturnType<typeof registry>;

/**
 * Deletes and anonymizes one person's rows (see the header). Run it as the system: the caller
 * authorized it, or the core deleted the account. Returns the counts per table.
 */
export async function eraseLearner(
  db: AcademyDb,
  userId: string
): Promise<{ deleted: Record<string, number>; anonymized: Record<string, number> }> {
  const deleted: Record<string, number> = {};
  const anonymized: Record<string, number> = {};
  // Certificates first: they stay, so they lose their owner before anything else goes.
  const erasedAs = `erased:${randomBytes(9).toString("base64url")}`;
  const certs = await db
    .update(certificateTable)
    .set({
      userId: erasedAs,
      dataJson: sql`CASE WHEN ${certificateTable.dataJson} IS NULL THEN NULL
        ELSE (${certificateTable.dataJson} - 'userName' - 'name' - 'email') || '{"erased": true}'::jsonb END`,
    })
    .where(eq(certificateTable.userId, userId))
    .returning({ id: certificateTable.id });
  anonymized.certificates = certs.length;
  const surveys = await db
    .update(satisfactionSurveyTable)
    .set({ userId: null, learned: "", courseComments: "", recommendation: null })
    .where(eq(satisfactionSurveyTable.userId, userId))
    .returning({ id: satisfactionSurveyTable.id });
  anonymized.satisfaction_surveys = surveys.length;
  // A question others answered stays, hidden and without its author, so their answers keep
  // their thread; everything else the person wrote goes below.
  const questions = await db
    .update(topicPostTable)
    .set({ userId: erasedAs, authorName: null, body: "[deleted]", status: "hidden", updatedAt: new Date() })
    .where(
      and(
        eq(topicPostTable.userId, userId),
        isNull(topicPostTable.parentId),
        sql`EXISTS (SELECT 1 FROM topic_posts a WHERE a.parent_id = ${topicPostTable.id} AND a.user_id <> ${userId})`
      )
    )
    .returning({ id: topicPostTable.id });
  anonymized.topic_posts = questions.length;
  // A challenge is also the other player's: it stays, with this person's side made anonymous
  // (their answers go with OWNED). A report they filed or that names them stays for the team.
  let challenges = 0;
  for (const [column, set] of [
    [challengeTable.challengerId, { challengerId: erasedAs }],
    [challengeTable.opponentId, { opponentId: erasedAs }],
    [challengeTable.winnerId, { winnerId: erasedAs }],
  ] as const) {
    const rows = await db.update(challengeTable).set(set).where(eq(column, userId)).returning({ id: challengeTable.id });
    if (column !== challengeTable.winnerId) challenges += rows.length;
  }
  anonymized.academy_challenges = challenges;
  const filed = await db
    .update(challengeReportTable)
    .set({ reporterId: erasedAs })
    .where(eq(challengeReportTable.reporterId, userId))
    .returning({ id: challengeReportTable.id });
  const named = await db
    .update(challengeReportTable)
    .set({ reportedId: erasedAs })
    .where(eq(challengeReportTable.reportedId, userId))
    .returning({ id: challengeReportTable.id });
  anonymized.academy_challenge_reports = filed.length + named.length;
  // Appeals before submissions and results (they point to them); the rest in any order.
  for (const t of OWNED) {
    const gone = await db.delete(t.table).where(eq(t.column, userId)).returning({ one: sql`1` });
    deleted[t.name] = gone.length;
  }
  return { deleted, anonymized };
}

/** The core's event for a deleted account (docs/kons/events.md in the core). */
export const ACCOUNT_DELETED = "auth:user.deleted";

const listening = new WeakSet<object>();

/**
 * When the core deletes an account, the academy erases that person's part the same way as
 * `DELETE /people/:id/data`, outside the request that deleted it, as the system and in one
 * transaction, then says so with `academy-lms:learner.erased`. Once per bus.
 */
export function listenToAccountDeletion(ctx: KonContext): void {
  if (!ctx.events || listening.has(ctx.events)) return;
  listening.add(ctx.events);
  ctx.events.on(ACCOUNT_DELETED, (payload: unknown) => {
    const userId = (payload as { userId?: unknown } | null)?.userId;
    if (typeof userId !== "string" || !userId) return;
    const run = async () => {
      const db = ctx.db.instance as AcademyDb;
      const asSystem = ctx.db.asSystem ?? (<T>(f: () => Promise<T>) => f());
      try {
        const result = await asSystem(() => db.transaction((tx) => eraseLearner(tx as unknown as AcademyDb, userId)));
        ctx.events.emit(ACADEMY_EVENTS.learnerErased, { userId });
        ctx.logger.info("[academy] a deleted account's data was erased", { userId, ...result });
      } catch (err) {
        ctx.logger.error("[academy] could not erase a deleted account's data", {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    void (ctx.db.background ? ctx.db.background(run) : run());
  });
}

/** At most this many rows of one table go in an export. */
const EXPORT_ROWS = 10_000;

/**
 * Every table of the kon with rows that belong to one person, and the column that says whose.
 * `module_progress` goes with `course_progress` (it cascades), `ai_usage` keys on `subject`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle tables of different shapes
const OWNED: Array<{ name: string; table: any; column: any }> = [
  { name: "training_user_profiles", table: userProfileTable, column: userProfileTable.userId },
  { name: "group_users", table: groupUserTable, column: groupUserTable.userId },
  { name: "group_supervisors", table: groupSupervisorTable, column: groupSupervisorTable.supervisorId },
  { name: "assignments", table: assignmentTable, column: assignmentTable.userId },
  { name: "learning_path_assignments", table: learningPathAssignmentTable, column: learningPathAssignmentTable.userId },
  { name: "learning_path_progress", table: learningPathProgressTable, column: learningPathProgressTable.userId },
  { name: "course_progress", table: courseProgressTable, column: courseProgressTable.userId },
  { name: "topic_progress", table: topicProgressTable, column: topicProgressTable.userId },
  { name: "user_answers", table: userAnswerTable, column: userAnswerTable.userId },
  { name: "quiz_results", table: quizResultTable, column: quizResultTable.userId },
  { name: "feedback", table: feedbackTable, column: feedbackTable.userId },
  { name: "flashcard_reviews", table: flashcardReviewTable, column: flashcardReviewTable.userId },
  { name: "review_days", table: reviewDayTable, column: reviewDayTable.userId },
  { name: "grade_appeals", table: gradeAppealTable, column: gradeAppealTable.userId },
  { name: "task_submissions", table: taskSubmissionTable, column: taskSubmissionTable.userId },
  { name: "scene_results", table: sceneResultTable, column: sceneResultTable.userId },
  { name: "academy_activity_log", table: activityLogTable, column: activityLogTable.userId },
  { name: "ai_consents", table: aiConsentTable, column: aiConsentTable.userId },
  { name: "ai_learner_items", table: aiLearnerItemTable, column: aiLearnerItemTable.userId },
  { name: "ai_usage", table: aiUsageTable, column: aiUsageTable.subject },
  { name: "ranking_entries", table: rankingEntryTable, column: rankingEntryTable.userId },
  { name: "academy_badge_awards", table: badgeAwardTable, column: badgeAwardTable.userId },
  { name: "academy_learner_levels", table: learnerLevelTable, column: learnerLevelTable.userId },
  { name: "academy_diagnostic_attempts", table: diagnosticAttemptTable, column: diagnosticAttemptTable.userId },
  { name: "academy_learner_profiles", table: learnerProfileTable, column: learnerProfileTable.userId },
  { name: "academy_challenge_players", table: challengePlayerTable, column: challengePlayerTable.userId },
  { name: "academy_challenge_answers", table: challengeAnswerTable, column: challengeAnswerTable.userId },
  { name: "academy_learner_paths", table: learnerPathTable, column: learnerPathTable.userId },
  { name: "academy_wellbeing_notices", table: wellbeingNoticeTable, column: wellbeingNoticeTable.userId },
  { name: "academy_learner_wellbeing", table: learnerWellbeingTable, column: learnerWellbeingTable.userId },
  // Last: a question of theirs that others answered was anonymized first and is no longer theirs.
  { name: "topic_posts", table: topicPostTable, column: topicPostTable.userId },
];
/** Kept, anonymized, on erasure. */
const ANONYMIZED = [
  { name: "certificates", table: certificateTable, column: certificateTable.userId },
  { name: "satisfaction_surveys", table: satisfactionSurveyTable, column: satisfactionSurveyTable.userId },
];

const UserParam = z.object({ id: z.string().min(1).max(64).describe("The person's account id") });
const EraseQuery = z
  .object({ confirm: z.string().max(64).describe("The same account id again, to confirm") })
  .passthrough();

export function registerPrivacyRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, asSystem, actorOf, withAcademyRole, emit } = kit;

  async function exportOf(userId: string) {
    return asSystem(async () => {
      const tables: Record<string, unknown[]> = {};
      const truncated: string[] = [];
      for (const t of [...OWNED, ...ANONYMIZED]) {
        const rows = await dbInstance
          .select()
          .from(t.table)
          .where(eq(t.column, userId))
          .limit(EXPORT_ROWS + 1);
        if (rows.length > EXPORT_ROWS) truncated.push(t.name);
        tables[t.name] = rows.slice(0, EXPORT_ROWS);
      }
      // Rows with two people: the challenges they played, the reports they filed.
      for (const [name, rows] of [
        [
          "academy_challenges",
          await dbInstance
            .select()
            .from(challengeTable)
            .where(or(eq(challengeTable.challengerId, userId), eq(challengeTable.opponentId, userId)))
            .limit(EXPORT_ROWS + 1),
        ],
        [
          "academy_challenge_reports",
          await dbInstance
            .select()
            .from(challengeReportTable)
            .where(eq(challengeReportTable.reporterId, userId))
            .limit(EXPORT_ROWS + 1),
        ],
      ] as const) {
        if (rows.length > EXPORT_ROWS) truncated.push(name);
        tables[name] = rows.slice(0, EXPORT_ROWS);
      }
      return {
        kon: "kon-academy-lms",
        userId,
        exportedAt: new Date().toISOString(),
        tables,
        ...(truncated.length ? { truncated } : {}),
      };
    });
  }

  app.get(
    "/me/data-export",
    {
      id: "export-my-data",
      summary: "Download everything the academy holds about you",
      description:
        "Every row of the academy that belongs to you, by table, as JSON: profile, groups, assignments, progress, answers and results, feedback, surveys, certificates, reviews, tasks and appeals, scene results, activity, AI consent, AI items and AI usage, community posts, ranking, badges, level, diagnostics, learner profile, challenges and the reports you filed, personal paths, break-notice choices and any notice you shared. At most 10,000 rows a table (`truncated` lists any cut). Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      output: { schema: Obj },
    },
    async (c) => {
      const actor = await actorOf(c);
      return c.json(await exportOf(actor.id!));
    }
  );

  app.get(
    "/people/:id/data-export",
    {
      id: "export-person-data",
      summary: "Download everything the academy holds about a person",
      description:
        "The same export as GET /me/data-export, for any account id (an access request made to the academy). Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: UserParam },
      output: { schema: Obj },
    },
    async (c) => c.json(await exportOf(c.req.param("id")))
  );

  app.delete(
    "/people/:id/data",
    {
      id: "erase-person-data",
      summary: "Erase a person's data from the academy",
      description:
        "Deletes every row of the academy that belongs to the person (profile, groups, assignments, progress, answers, results, feedback, reviews, tasks, appeals, scene results, activity, AI consent, items and usage, ranking entry, questions and answers). Certificates stay verifiable by their code but lose the owner and the name; satisfaction surveys keep their ratings but lose the owner and their free text; a question about a topic that others answered stays hidden as \"[deleted]\" without its author. What the person did to others (grades given, courses assigned) stays. Cannot be undone: pass `confirm` with the same id. Returns what was deleted and anonymized per table. The account itself is the core's: this erases the academy's part only. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      sensitive: true,
      input: { params: UserParam, query: EraseQuery },
      output: { schema: z.object({ deleted: Obj, anonymized: Obj }).passthrough() },
      errors: ["KITSUDEN_E_BAD_REQUEST", "KITSUDEN_E_FORBIDDEN"],
    },
    async (c) => {
      const userId = c.req.param("id");
      if (c.req.query("confirm") !== userId) {
        return c.json({ error: "Pass confirm with the same account id: this cannot be undone" }, 400);
      }
      const actor = await actorOf(c);
      if (actor.id === userId) {
        return c.json({ error: "Another administrator erases your own data, not you" }, 403);
      }
      const result = await asSystem(() => eraseLearner(dbInstance, userId));
      emit(ACADEMY_EVENTS.learnerErased, { userId });
      return c.json({ userId, ...result });
    }
  );

}
