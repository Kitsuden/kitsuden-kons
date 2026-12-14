/**
 * Spaced review: flashcards from the quizzes you passed
 * ============================================================================
 *
 * A card is a question of a quiz the learner PASSED (and that a recertification did not set
 * aside): its front is the question, its back the right answer and the explanation. Cards of a
 * quiz not passed yet would hand out its answers, so they do not exist until it is passed — and
 * a passed quiz cannot be retaken.
 *
 * Each review is graded 0-5 and moves the card with SM-2 (services/sm2.ts). A day with at least
 * one review keeps the streak alive.
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import {
  flashcardReviewTable,
  optionTable,
  questionTable,
  quizResultTable,
  quizTable,
  reviewDayTable,
} from "../academy-lms.schema";
import type { AcademyKit } from "../academy.kit";
import { ANY_ACCOUNT, registry, validatedAsBefore } from "../operations";
import { Obj } from "../schemas";
import { SM2_START, sm2, streakOf, utcDay } from "../services/sm2";

type Registry = ReturnType<typeof registry>;

const ReviewBody = z
  .object({
    quality: z
      .number()
      .int()
      .min(0)
      .max(5)
      .describe("How well you remembered: 0 (not at all) to 5 (perfectly). Below 3 starts the card again."),
  })
  .strict();

export function registerFlashcardRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, actorOf, canViewCourse, courseOfModule } = kit;

  /**
   * The cards the user may review: active questions of active quizzes they passed, in courses
   * they can still open. `questionIds` narrows it to some questions (one, for a review).
   */
  async function eligibleCards(
    actor: Awaited<ReturnType<typeof actorOf>>,
    filter: { courseId?: string; questionIds?: string[] }
  ) {
    const passed = await dbInstance
      .selectDistinct({ quizId: quizResultTable.quizId })
      .from(quizResultTable)
      .where(
        and(
          eq(quizResultTable.userId, actor.id!),
          eq(quizResultTable.passed, true),
          isNull(quizResultTable.supersededAt)
        )
      );
    if (passed.length === 0) return [];
    const quizzes = (
      await dbInstance
        .select()
        .from(quizTable)
        .where(
          inArray(
            quizTable.id,
            passed.map((p: { quizId: string }) => p.quizId)
          )
        )
    ).filter((q: typeof quizTable.$inferSelect) => q.active);

    // Course of each quiz, and whether the learner can still open it.
    const quizCourse = new Map<string, string>();
    for (const q of quizzes) {
      const course = await courseOfModule(q.moduleId);
      if (!course || !course.moduleActive) continue;
      if (filter.courseId && course.id !== filter.courseId) continue;
      if (!(await canViewCourse(actor, course))) continue;
      quizCourse.set(q.id, course.id);
    }
    if (quizCourse.size === 0) return [];

    const questions = (
      await dbInstance
        .select()
        .from(questionTable)
        .where(
          and(
            inArray(questionTable.quizId, [...quizCourse.keys()]),
            filter.questionIds ? inArray(questionTable.id, filter.questionIds) : sql`true`
          )
        )
        .orderBy(asc(questionTable.position))
    ).filter((q: typeof questionTable.$inferSelect) => q.active);
    if (questions.length === 0) return [];

    const options = await dbInstance
      .select()
      .from(optionTable)
      .where(
        inArray(
          optionTable.questionId,
          questions.map((q: typeof questionTable.$inferSelect) => q.id)
        )
      );
    const states = await dbInstance
      .select()
      .from(flashcardReviewTable)
      .where(
        and(
          eq(flashcardReviewTable.userId, actor.id!),
          inArray(
            flashcardReviewTable.questionId,
            questions.map((q: typeof questionTable.$inferSelect) => q.id)
          )
        )
      );

    return questions.map((q: typeof questionTable.$inferSelect) => {
      const right = options.find(
        (o: typeof optionTable.$inferSelect) => o.questionId === q.id && o.isCorrect
      );
      const state = states.find(
        (s: typeof flashcardReviewTable.$inferSelect) => s.questionId === q.id
      );
      return {
        questionId: q.id,
        quizId: q.quizId,
        courseId: quizCourse.get(q.quizId)!,
        front: q.text,
        back: { answer: right?.text ?? null, explanation: q.explanation ?? null },
        state: state
          ? {
              easeFactor: state.easeFactor,
              intervalDays: state.intervalDays,
              repetitions: state.repetitions,
              dueAt: state.dueAt,
              lastReviewedAt: state.lastReviewedAt,
            }
          : null,
      };
    });
  }

  async function streakFor(userId: string, now: Date) {
    const days = await dbInstance
      .select({ day: reviewDayTable.day })
      .from(reviewDayTable)
      .where(eq(reviewDayTable.userId, userId));
    return streakOf(
      days.map((d: { day: string }) => d.day),
      now
    );
  }

  app.get(
    "/flashcards/due",
    {
      id: "list-due-flashcards",
      summary: "Flashcards due for review",
      description:
        "The cards due now: questions of quizzes you passed, never reviewed or whose review date came. Each has the question (front), the right answer and its explanation (back) and its review state. Filter by courseId; `limit` 1-100 (default 20) and `offset` page it. `totalDue` counts all that are due and `hasMore` says whether more follow. Any signed-in account (an agent needs user:act or an academy-lms scope).",
      access: "session",
      permission: ANY_ACCOUNT,
      input: {
        query: z
          .object({
            courseId: z.string().max(64).optional().describe("Only cards of this course"),
            limit: z.coerce.number().int().min(1).max(100).default(20),
            offset: z.coerce.number().int().min(0).default(0).describe("Cards to skip"),
          })
          .passthrough(),
      },
      output: {
        schema: z.object({ cards: z.array(Obj), totalDue: z.number(), streak: Obj }).passthrough(),
      },
    },
    async (c, input) => {
      const actor = await actorOf(c);
      const q = (input.query ?? {}) as { courseId?: string; limit?: number; offset?: number };
      const limit = q.limit ?? 20;
      const offset = q.offset ?? 0;
      const now = new Date();
      const due = (await eligibleCards(actor, { courseId: q.courseId }))
        .filter((card) => !card.state || new Date(card.state.dueAt).getTime() <= now.getTime())
        // New cards last; among reviewed ones, the most overdue first.
        .sort((a, b) =>
          a.state && b.state
            ? new Date(a.state.dueAt).getTime() - new Date(b.state.dueAt).getTime()
            : a.state
              ? -1
              : b.state
                ? 1
                : 0
        );
      return c.json({
        cards: due.slice(offset, offset + limit),
        totalDue: due.length,
        hasMore: offset + limit < due.length,
        streak: await streakFor(actor.id!, now),
      });
    }
  );

  app.get(
    "/flashcards/streak",
    {
      id: "get-review-streak",
      summary: "My review streak",
      description:
        "Consecutive days (UTC) with at least one flashcard review: the current streak (alive while you reviewed today or yesterday), the longest, and whether you reviewed today. Any signed-in account (an agent needs user:act or an academy-lms scope).",
      access: "session",
      permission: ANY_ACCOUNT,
      output: {
        schema: z
          .object({ current: z.number(), longest: z.number(), reviewedToday: z.boolean() })
          .passthrough(),
      },
    },
    async (c) => {
      const actor = await actorOf(c);
      return c.json(await streakFor(actor.id!, new Date()));
    }
  );

  app.post(
    "/flashcards/:id/review",
    {
      id: "review-flashcard",
      summary: "Grade a flashcard review",
      description:
        "Records how well you remembered a card (quality 0-5) and schedules its next review with SM-2. The id is the question's. Only cards you may review: questions of quizzes you passed (404 otherwise). Returns the card's new state and your streak. Any signed-in account (an agent needs user:act or an academy-lms scope).",
      access: "session",
      permission: ANY_ACCOUNT,
      input: {
        params: z.object({ id: z.string().max(64).describe("Question id (the card)") }),
        body: ReviewBody,
        validatesHandler: true,
      },
      output: { schema: z.object({ success: z.literal(true), state: Obj, streak: Obj }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, ReviewBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const questionId = (input.params as { id: string }).id;

      const [card] = await eligibleCards(actor, { questionIds: [questionId] });
      if (!card) return c.json({ error: "Card not found" }, 404);

      const now = new Date();
      const next = sm2(card.state ?? SM2_START, valid.quality, now);
      const [state] = await dbInstance
        .insert(flashcardReviewTable)
        .values({
          userId: actor.id!,
          questionId,
          easeFactor: next.easeFactor,
          intervalDays: next.intervalDays,
          repetitions: next.repetitions,
          dueAt: next.dueAt,
          lastQuality: valid.quality,
          lastReviewedAt: now,
        })
        .onConflictDoUpdate({
          target: [flashcardReviewTable.userId, flashcardReviewTable.questionId],
          set: {
            easeFactor: next.easeFactor,
            intervalDays: next.intervalDays,
            repetitions: next.repetitions,
            dueAt: next.dueAt,
            lastQuality: valid.quality,
            lastReviewedAt: now,
          },
        })
        .returning();
      await dbInstance
        .insert(reviewDayTable)
        .values({ userId: actor.id!, day: utcDay(now), reviews: 1 })
        .onConflictDoUpdate({
          target: [reviewDayTable.userId, reviewDayTable.day],
          set: { reviews: sql`${reviewDayTable.reviews} + 1` },
        });

      return c.json({
        success: true,
        state: {
          questionId,
          easeFactor: state.easeFactor,
          intervalDays: state.intervalDays,
          repetitions: state.repetitions,
          dueAt: state.dueAt,
        },
        streak: await streakFor(actor.id!, now),
      });
    }
  );
}
