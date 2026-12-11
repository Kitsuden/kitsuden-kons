/**
 * The academy's daily reminders
 * ============================================================================
 *
 * Once a day, events for what is about to happen, so an automation rule or another kon (koe,
 * newsletter) can tell the learner:
 *
 *   academy-lms:certificate.expiring        a valid certificate expires in 30 days, and in 7
 *   academy-lms:learning-path.due-soon      an unfinished learning path is due in 3 days
 *
 * Each tick looks at a window of one day starting that many days after the tick, so a daily run
 * announces each date once. A missed day is not caught up (a reminder is useful on its day).
 */
import type { KonContext } from "@kitsuden/shared";
import { and, eq, gte, lt } from "drizzle-orm";

import { certificateTable, learningPathProgressTable } from "./academy-lms.schema";
import type { AcademyDb } from "./academy.db";
import { ACADEMY_EVENTS } from "./academy.kit";

const DAY_MS = 86_400_000;

const windowFrom = (at: Date, days: number) => {
  const from = new Date(at.getTime() + days * DAY_MS);
  return { from, to: new Date(from.getTime() + DAY_MS) };
};

export async function runAcademyReminders(ctx: KonContext, scheduledAt: Date): Promise<number> {
  const db = ctx.db.instance as AcademyDb;
  let sent = 0;

  for (const daysLeft of [30, 7]) {
    const { from, to } = windowFrom(scheduledAt, daysLeft);
    const expiring = await db
      .select({
        courseId: certificateTable.courseId,
        userId: certificateTable.userId,
        expiresAt: certificateTable.expiresAt,
      })
      .from(certificateTable)
      .where(
        and(
          eq(certificateTable.status, "valid"),
          gte(certificateTable.expiresAt, from),
          lt(certificateTable.expiresAt, to)
        )
      );
    for (const c of expiring) {
      ctx.events.emit(ACADEMY_EVENTS.certificateExpiring, {
        courseId: c.courseId,
        userId: c.userId,
        expiresAt: c.expiresAt?.toISOString() ?? null,
        daysLeft,
      });
      sent++;
    }
  }

  const { from, to } = windowFrom(scheduledAt, 3);
  const due = await db
    .select({
      learningPathId: learningPathProgressTable.learningPathId,
      userId: learningPathProgressTable.userId,
      dueDate: learningPathProgressTable.dueDate,
      completionPercent: learningPathProgressTable.completionPercent,
    })
    .from(learningPathProgressTable)
    .where(
      and(
        eq(learningPathProgressTable.completed, false),
        gte(learningPathProgressTable.dueDate, from),
        lt(learningPathProgressTable.dueDate, to)
      )
    );
  for (const p of due) {
    ctx.events.emit(ACADEMY_EVENTS.learningPathDueSoon, {
      learningPathId: p.learningPathId,
      userId: p.userId,
      dueDate: p.dueDate?.toISOString() ?? null,
      completionPercent: p.completionPercent,
    });
    sent++;
  }
  return sent;
}

export const academySchedules = [
  {
    id: "daily-reminders",
    cron: "0 6 * * *",
    description:
      "Emits academy-lms:certificate.expiring (30 and 7 days before) and academy-lms:learning-path.due-soon (3 days before).",
    run: async (ctx: KonContext, tick: { scheduledAt: Date }) => {
      const sent = await runAcademyReminders(ctx, tick.scheduledAt);
      if (sent) ctx.logger.info(`academy: ${sent} reminder event(s)`);
    },
  },
];
