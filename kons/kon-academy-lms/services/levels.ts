/**
 * Levels reached — said once, after the commit (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * A learner's points change when they complete a course or pass a quiz. The academy listens to
 * those two events of its own (the host delivers them after the request committed) and, while
 * levels are on, compares the learner's level with the last one announced to them
 * (`academy_learner_levels`). Each level above it emits `academy-lms:level.reached`, which a badge
 * rule may name (`{ "event": "academy-lms:level.reached", "match": { "level": "3" } }`).
 *
 * A lock per learner keeps two deliveries from announcing the same level twice. A level is never
 * taken back: points that drop (a recertification) or tiers an administrator raises leave the
 * mark where it was, and the next level is announced when it is reached.
 */
import type { KonContext } from "@kitsuden/shared";
import { eq, sql } from "drizzle-orm";

import { communitySettingsTable, learnerLevelTable } from "../academy-lms.schema";
import type { AcademyDb } from "../academy.db";
import { ACADEMY_EVENTS } from "../academy.kit";
import { first } from "../academy.queries";
import { levelFor, pointsOf, tiersOf, type Tier } from "./points";

/** What earns points, and so may raise a level. */
export const LEVEL_SOURCES = [ACADEMY_EVENTS.courseCompleted, ACADEMY_EVENTS.quizPassed] as const;

export type Reached = { userId: string; level: number; name: string; points: number };

/**
 * The levels `userId` reached since the last one announced, recorded as announced. Empty while
 * levels are off. Run it as the system, in a transaction.
 */
export async function levelsReached(db: AcademyDb, userId: string): Promise<Reached[]> {
  const settings = await first(db, communitySettingsTable, eq(communitySettingsTable.id, "academy"));
  if (!settings?.levelsEnabled) return [];
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`academy:level:${userId}`}))`);
  const tiers: Tier[] = tiersOf(settings.levelTiers);
  const points = (await pointsOf(db, [userId], null)).get(userId)?.points ?? 0;
  const now = levelFor(points, tiers);
  const mark = await first(db, learnerLevelTable, eq(learnerLevelTable.userId, userId));
  const from = mark?.level ?? 1;
  if (now.level <= from) return [];
  await db
    .insert(learnerLevelTable)
    .values({ userId, level: now.level, points, reachedAt: new Date() })
    .onConflictDoUpdate({
      target: learnerLevelTable.userId,
      set: { level: now.level, points, reachedAt: new Date() },
    });
  const out: Reached[] = [];
  for (let level = from + 1; level <= now.level; level++) {
    out.push({ userId, level, name: tiers[level - 1].name, points });
  }
  return out;
}

const listening = new WeakSet<object>();

/** Listens to what earns points, once per bus; each delivery runs as the system in its own transaction. */
export function listenToLevelEvents(ctx: KonContext): void {
  if (!ctx.events || listening.has(ctx.events)) return;
  listening.add(ctx.events);
  for (const event of LEVEL_SOURCES) {
    ctx.events.on(event, (payload: unknown) => {
      const userId = (payload as { userId?: unknown } | null)?.userId;
      if (typeof userId !== "string" || !userId || userId.length > 200) return;
      const run = async () => {
        const db = ctx.db.instance as AcademyDb;
        const asSystem = ctx.db.asSystem ?? (<T>(f: () => Promise<T>) => f());
        try {
          const reached = await asSystem(() =>
            db.transaction((tx) => levelsReached(tx as unknown as AcademyDb, userId))
          );
          for (const r of reached) {
            // A string, as badge rules compare: `{ "level": "3" }`.
            ctx.events.emit(ACADEMY_EVENTS.levelReached, { userId: r.userId, level: String(r.level), name: r.name });
          }
        } catch (err) {
          ctx.logger.error("[academy] could not compute a level", {
            event,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };
      void (ctx.db.background ? ctx.db.background(run) : run());
    });
  }
}
