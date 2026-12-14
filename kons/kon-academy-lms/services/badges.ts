/**
 * Badges — rules and how the academy applies them (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * A rule says which academy event earns a badge: `{ event, match, subject }`.
 *
 *   · `event`    one of `BADGE_EVENTS`: a module or a course completed, a quiz passed, a
 *                certificate issued, a level reached (`{ "level": "3" }`), a challenge ended
 *                (`{ "result": "won" }`).
 *   · `match`    payload values the event must carry, compared as text (`{ "courseId": "c1" }`).
 *                Empty: every such event.
 *   · `subject`  the payload key that tells awards apart (`moduleId`: one award per module).
 *                Without it, the badge is earned once.
 *
 * The academy listens to its own events (`listenToBadgeEvents`): the host delivers them after the
 * request committed, so a badge is never awarded for a write that rolled back. Each award is
 * made once per badge, person and subject, and emits `academy-lms:badge.awarded`.
 *
 * Badges live in the academy because only the academy awards them today. If another kon (a
 * Discord server, tournaments) needs them, they move to a kon of their own then.
 */
import type { KonContext } from "@kitsuden/shared";
import { and, eq, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import { badgeAwardTable, badgeTable, type Badge, type BadgeAward } from "../academy-lms.schema";
import type { AcademyDb } from "../academy.db";
import { ACADEMY_EVENTS } from "../academy.kit";

/** The academy events a rule may name. Every one of them carries `userId`. */
export const BADGE_EVENTS = [
  ACADEMY_EVENTS.moduleCompleted,
  ACADEMY_EVENTS.courseCompleted,
  ACADEMY_EVENTS.quizPassed,
  ACADEMY_EVENTS.certificateIssued,
  ACADEMY_EVENTS.levelReached,
  ACADEMY_EVENTS.challengeEnded,
] as const;

const PAYLOAD_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export const BadgeRuleSchema = z
  .object({
    event: z.enum(BADGE_EVENTS),
    match: z
      .record(z.string().regex(PAYLOAD_KEY, "match keys: payload field names"), z.string().max(200))
      .refine((m) => Object.keys(m).length <= 10, "At most 10 conditions")
      .default({}),
    subject: z.string().regex(PAYLOAD_KEY, "subject: a payload field name").optional(),
  })
  .strict();

export type BadgeRule = z.output<typeof BadgeRuleSchema>;

/** What an event earns under a rule: who, and for which subject. `null` when it earns nothing. */
export function earnedBy(rule: BadgeRule, event: string, payload: unknown): { userId: string; subject: string } | null {
  if (rule.event !== event) return null;
  if (!payload || typeof payload !== "object") return null;
  const data = payload as Record<string, unknown>;
  const userId = data.userId;
  if (typeof userId !== "string" || userId === "" || userId.length > 200) return null;
  for (const [key, value] of Object.entries(rule.match ?? {})) {
    const got = data[key];
    if (got === undefined || got === null || typeof got === "object" || String(got) !== value) return null;
  }
  let subject = "";
  if (rule.subject) {
    const got = data[rule.subject];
    if (got === undefined || got === null || typeof got === "object") return null;
    subject = String(got).slice(0, 200);
  }
  return { userId, subject };
}

/** Awards what `event` earns under every active rule on it. Run it as the system. */
export async function applyBadgeRules(
  db: AcademyDb,
  event: string,
  payload: unknown
): Promise<Array<{ badge: Badge; award: BadgeAward }>> {
  const candidates = await db
    .select()
    .from(badgeTable)
    .where(and(eq(badgeTable.active, true), sql`${badgeTable.rule} ->> 'event' = ${event}`));
  const made: Array<{ badge: Badge; award: BadgeAward }> = [];
  for (const badge of candidates) {
    const parsed = BadgeRuleSchema.safeParse(badge.rule);
    if (!parsed.success) continue;
    const earned = earnedBy(parsed.data, event, payload);
    if (!earned) continue;
    const [award] = await db
      .insert(badgeAwardTable)
      .values({ badgeId: badge.id, userId: earned.userId, subject: earned.subject, source: "rule", event })
      .onConflictDoNothing()
      .returning();
    if (award) made.push({ badge, award });
  }
  return made;
}

/** Buses already listened to: a kon reactivated runs `onStartup` again. */
const listening = new WeakSet<object>();

/**
 * Listens to the events a rule may name, once per bus. Each runs outside the request that
 * emitted it, as the system and in its own transaction.
 */
export function listenToBadgeEvents(ctx: KonContext): void {
  if (!ctx.events || listening.has(ctx.events)) return;
  listening.add(ctx.events);
  for (const event of BADGE_EVENTS) {
    ctx.events.on(event, (payload: unknown) => {
      const run = async () => {
        const db = ctx.db.instance as AcademyDb;
        const asSystem = ctx.db.asSystem ?? (<T>(f: () => Promise<T>) => f());
        try {
          const made = await asSystem(() =>
            db.transaction((tx) => applyBadgeRules(tx as unknown as AcademyDb, event, payload))
          );
          for (const { badge, award } of made) {
            ctx.events.emit(ACADEMY_EVENTS.badgeAwarded, {
              badgeId: badge.id,
              key: badge.key,
              userId: award.userId,
              subject: award.subject,
              source: "rule",
            });
          }
        } catch (err) {
          ctx.logger.error("[academy] could not apply badge rules", {
            event,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };
      void (ctx.db.background ? ctx.db.background(run) : run());
    });
  }
}
