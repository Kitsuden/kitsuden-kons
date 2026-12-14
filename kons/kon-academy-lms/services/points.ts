/**
 * Community points and the levels they make (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * Points are counted, never stored: 100 per course completed and 10 per quiz passed (each quiz
 * once; a result set aside by a recertification does not count). The ranking counts them over a
 * period; levels count them over all time.
 *
 * A level is a tier of the academy's list: a name and the points it starts at. The first tier
 * starts at 0, and each next one at more points than the last. Levels are numbered from 1.
 */
import { and, count, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import { courseProgressTable, quizResultTable } from "../academy-lms.schema";
import type { AcademyDb } from "../academy.db";

export const POINTS = { course: 100, quiz: 10 } as const;

export type Points = { courses: number; quizzes: number; points: number };

/** Each person's points, since `since` (null: all time). Run it where the rows are readable. */
export async function pointsOf(db: AcademyDb, userIds: string[], since: Date | null): Promise<Map<string, Points>> {
  const out = new Map<string, Points>();
  if (!userIds.length) return out;
  const courses = (await db
    .select({ userId: courseProgressTable.userId, n: count() })
    .from(courseProgressTable)
    .where(
      and(
        inArray(courseProgressTable.userId, userIds),
        eq(courseProgressTable.completed, true),
        since ? gte(courseProgressTable.completedAt, since) : undefined
      )
    )
    .groupBy(courseProgressTable.userId)) as Array<{ userId: string; n: number }>;
  const quizzes = (await db
    .select({ userId: quizResultTable.userId, n: sql<number>`count(DISTINCT ${quizResultTable.quizId})` })
    .from(quizResultTable)
    .where(
      and(
        inArray(quizResultTable.userId, userIds),
        eq(quizResultTable.passed, true),
        isNull(quizResultTable.supersededAt),
        since ? gte(quizResultTable.takenAt, since) : undefined
      )
    )
    .groupBy(quizResultTable.userId)) as Array<{ userId: string; n: number }>;
  const of = (list: Array<{ userId: string; n: number }>, id: string) => Number(list.find((r) => r.userId === id)?.n ?? 0);
  for (const id of userIds) {
    const c = of(courses, id);
    const q = of(quizzes, id);
    out.set(id, { courses: c, quizzes: q, points: c * POINTS.course + q * POINTS.quiz });
  }
  return out;
}

// ── Levels ───────────────────────────────────────────────────────────────────

export type Tier = { name: string; minPoints: number };

export const DEFAULT_TIERS: Tier[] = [
  { name: "Newcomer", minPoints: 0 },
  { name: "Learner", minPoints: 100 },
  { name: "Practitioner", minPoints: 300 },
  { name: "Expert", minPoints: 700 },
  { name: "Master", minPoints: 1500 },
];

export const TiersSchema = z
  .array(
    z
      .object({
        name: z.string().trim().min(1).max(40),
        minPoints: z.number().int().min(0).max(1_000_000),
      })
      .strict()
  )
  .min(1)
  .max(20)
  .refine((tiers) => tiers[0]?.minPoints === 0, "The first level starts at 0 points")
  .refine(
    (tiers) => tiers.every((t, i) => i === 0 || t.minPoints > tiers[i - 1].minPoints),
    "Each level starts at more points than the one before"
  );

/** The academy's tiers, or the default ones when it has none (or an invalid list). */
export function tiersOf(stored: unknown): Tier[] {
  const parsed = TiersSchema.safeParse(stored);
  return parsed.success ? parsed.data : DEFAULT_TIERS;
}

export type Level = {
  level: number;
  name: string;
  minPoints: number;
  next: { level: number; name: string; minPoints: number; pointsToGo: number } | null;
};

/** The level `points` reach under `tiers`. */
export function levelFor(points: number, tiers: Tier[]): Level {
  let i = 0;
  while (i + 1 < tiers.length && points >= tiers[i + 1].minPoints) i++;
  const nextTier = tiers[i + 1];
  return {
    level: i + 1,
    name: tiers[i].name,
    minPoints: tiers[i].minPoints,
    next: nextTier
      ? { level: i + 2, name: nextTier.name, minPoints: nextTier.minPoints, pointsToGo: nextTier.minPoints - points }
      : null,
  };
}
