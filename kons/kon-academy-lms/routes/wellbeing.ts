/**
 * The break notice (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * Suggests a break from TIME SIGNALS ONLY, never from what the learner writes or anything else:
 * the academy infers no emotion (the EU AI Act forbids emotion recognition in education). The
 * signals:
 *
 *   · a long session: studying `session_minutes` or more with no pause of `break_minutes`;
 *   · late at night: between `late_start_hour` and `late_end_hour`, in the learner's time zone;
 *   · many failed attempts: `failed_attempts` failed quiz results or more in `failed_window_minutes`.
 *
 * Academy administrators set the thresholds and may turn it off. A learner turns the notices off
 * for themselves; then nothing about their sessions is recorded. A notice reaches the academy's
 * team only while the learner chooses to share it, and only the last one (signals and time).
 */
import { and, count, desc, eq, gt } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import {
  communitySettingsTable,
  learnerWellbeingTable,
  quizResultTable,
  wellbeingNoticeTable,
} from "../academy-lms.schema";
import { type AcademyKit } from "../academy.kit";
import { first } from "../academy.queries";
import { ADMINISTER, ANY_ACCOUNT, MANAGE, registry, validatedAsBefore } from "../operations";
import { Obj, optionalPage, pagedListing, pageOf, query } from "../schemas";

type Registry = ReturnType<typeof registry>;
type Wellbeing = typeof learnerWellbeingTable.$inferSelect;
type Signal =
  | { signal: "long-session"; minutes: number }
  | { signal: "late-night"; hour: number }
  | { signal: "failed-attempts"; count: number; minutes: number };

/** An IANA time zone the runtime knows. */
const validZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return /^[A-Za-z0-9_+/-]{1,64}$/.test(zone);
  } catch {
    return false;
  }
};

const Choices = z
  .object({
    notices: z.boolean().optional().describe("Break notices for you (on by default)"),
    shareWithTeam: z.boolean().optional().describe("Let the academy's team see your last notice (off by default)"),
    timeZone: z
      .string()
      .max(64)
      .refine(validZone, "Not a time zone")
      .nullable()
      .optional()
      .describe("Your IANA time zone, e.g. Europe/Madrid, for the late-night signal (UTC when unset)"),
  })
  .strict();

const Thresholds = z
  .object({
    enabled: z.boolean().optional(),
    sessionMinutes: z.number().int().min(30).max(600).optional().describe("A session this long suggests a break (default 120)"),
    breakMinutes: z.number().int().min(5).max(120).optional().describe("A pause this long ends a session (default 15)"),
    lateStartHour: z.number().int().min(0).max(23).optional().describe("Late night starts at this hour (default 23)"),
    lateEndHour: z.number().int().min(0).max(23).optional().describe("And ends at this hour (default 5)"),
    failedAttempts: z.number().int().min(2).max(50).optional().describe("Failed quiz results that suggest a break (default 5)"),
    failedWindowMinutes: z.number().int().min(5).max(240).optional().describe("Within this many minutes (default 30)"),
  })
  .strict();

const SUGGESTIONS: Record<Signal["signal"], string> = {
  "long-session": "You have been studying for a long time without a pause: a short break helps you remember.",
  "late-night": "It is late where you are: what you study after some sleep tends to stay longer.",
  "failed-attempts": "Several attempts in a short time: a pause, or going back over the topics, may help more than another try now.",
};

/** The hour (0-23) at `at` in `zone`. */
const hourIn = (at: Date, zone: string): number =>
  Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: zone }).format(at)) % 24;

/** Whether `hour` is in [start, end), across midnight when start > end. */
export const isLate = (hour: number, start: number, end: number): boolean =>
  start === end ? false : start < end ? hour >= start && hour < end : hour >= start || hour < end;

export function registerWellbeingRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, asSystem, actorOf, withAcademyRole } = kit;

  async function thresholds() {
    const row = await asSystem(() =>
      first(dbInstance, communitySettingsTable, eq(communitySettingsTable.id, "academy"))
    );
    return {
      enabled: row?.wellbeingEnabled ?? true,
      sessionMinutes: row?.sessionMinutes ?? 120,
      breakMinutes: row?.breakMinutes ?? 15,
      lateStartHour: row?.lateStartHour ?? 23,
      lateEndHour: row?.lateEndHour ?? 5,
      failedAttempts: row?.failedAttempts ?? 5,
      failedWindowMinutes: row?.failedWindowMinutes ?? 30,
    };
  }

  const mine = async (userId: string) =>
    (await first(dbInstance, learnerWellbeingTable, eq(learnerWellbeingTable.userId, userId))) as Wellbeing | null;

  /** The signals now, from the clock and the quiz results: nothing else is read. */
  async function signalsOf(userId: string, row: Wellbeing | null, t: Awaited<ReturnType<typeof thresholds>>, now: Date) {
    const signals: Signal[] = [];
    if (row?.sessionStartedAt && row.lastActivityAt) {
      const idle = now.getTime() - row.lastActivityAt.getTime();
      const minutes = Math.floor((row.lastActivityAt.getTime() - row.sessionStartedAt.getTime()) / 60_000);
      if (idle < t.breakMinutes * 60_000 && minutes >= t.sessionMinutes) signals.push({ signal: "long-session", minutes });
    }
    const hour = hourIn(now, row?.timeZone ?? "UTC");
    if (row?.lastActivityAt && now.getTime() - row.lastActivityAt.getTime() < t.breakMinutes * 60_000 && isLate(hour, t.lateStartHour, t.lateEndHour)) {
      signals.push({ signal: "late-night", hour });
    }
    const [{ n }] = await dbInstance
      .select({ n: count() })
      .from(quizResultTable)
      .where(
        and(
          eq(quizResultTable.userId, userId),
          eq(quizResultTable.passed, false),
          gt(quizResultTable.takenAt, new Date(now.getTime() - t.failedWindowMinutes * 60_000))
        )
      );
    if (Number(n) >= t.failedAttempts) {
      signals.push({ signal: "failed-attempts", count: Number(n), minutes: t.failedWindowMinutes });
    }
    return signals;
  }

  const shown = (row: Wellbeing | null, t: Awaited<ReturnType<typeof thresholds>>, signals: Signal[]) => ({
    enabled: t.enabled,
    notices: row?.notices ?? true,
    shareWithTeam: row?.shareWithTeam ?? false,
    timeZone: row?.timeZone ?? null,
    sessionStartedAt: row?.sessionStartedAt ?? null,
    lastActivityAt: row?.lastActivityAt ?? null,
    thresholds: t,
    signals,
    suggestions: signals.map((s) => SUGGESTIONS[s.signal]),
  });

  app.get(
    "/me/wellbeing",
    {
      id: "get-my-wellbeing",
      summary: "Your break notices",
      description:
        "Your choices (notices on or off, sharing with the team, time zone), your study clock and the break suggestions that apply now: a long session, late at night, or many failed quiz attempts in a short time. Built from times and counts only: nothing you write is read, and no emotion is inferred. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      output: { schema: Obj },
    },
    async (c) => {
      const actor = await actorOf(c);
      const t = await thresholds();
      const row = await mine(actor.id!);
      const on = t.enabled && (row?.notices ?? true);
      return c.json(shown(row, t, on ? await signalsOf(actor.id!, row, t, new Date()) : []));
    }
  );

  app.put(
    "/me/wellbeing",
    {
      id: "put-my-wellbeing",
      summary: "Turn your break notices on or off, or share them",
      description:
        "`notices: false` turns your break notices off and forgets your study clock; nothing about your sessions is recorded until you turn them on. `shareWithTeam: true` lets your supervisors and the academy's administrators see your LAST notice (which signals and when, nothing else); `false` deletes it from their view. `timeZone` (IANA, e.g. Europe/Madrid) places the late-night signal. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      input: { body: Choices, validatesHandler: true },
      output: { schema: Obj },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Choices, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const set: Partial<Wellbeing> = { updatedAt: new Date() };
      if (valid.notices !== undefined) set.notices = valid.notices;
      if (valid.notices === false) {
        set.sessionStartedAt = null;
        set.lastActivityAt = null;
      }
      if (valid.shareWithTeam !== undefined) set.shareWithTeam = valid.shareWithTeam;
      if (valid.timeZone !== undefined) set.timeZone = valid.timeZone;
      const [row] = (await dbInstance
        .insert(learnerWellbeingTable)
        .values({ userId: actor.id!, ...set })
        .onConflictDoUpdate({ target: learnerWellbeingTable.userId, set })
        .returning()) as Wellbeing[];
      if (!row.shareWithTeam || !row.notices) {
        await dbInstance.delete(wellbeingNoticeTable).where(eq(wellbeingNoticeTable.userId, actor.id!));
      }
      return c.json(shown(row, await thresholds(), []));
    }
  );

  app.post(
    "/me/study-activity",
    {
      id: "record-my-study-activity",
      summary: "Say you are studying, and get any break suggestion",
      description:
        "The learning page calls it while you study (every few minutes is enough). It moves your study clock (a pause longer than the academy's `breakMinutes` starts a new session) and returns the break suggestions that apply now, like GET /me/wellbeing. With your notices off, or the academy's off, it records nothing and returns no suggestion. If you share your notices with the team, a suggestion is kept as your last notice. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      before: [withAcademyRole],
      output: { schema: Obj },
    },
    async (c) => {
      const actor = await actorOf(c);
      const t = await thresholds();
      const before = await mine(actor.id!);
      if (!t.enabled || before?.notices === false) return c.json(shown(before, t, []));
      const now = new Date();
      const paused = !before?.lastActivityAt || now.getTime() - before.lastActivityAt.getTime() >= t.breakMinutes * 60_000;
      const clock = { sessionStartedAt: paused ? now : before!.sessionStartedAt ?? now, lastActivityAt: now, updatedAt: now };
      const [row] = (await dbInstance
        .insert(learnerWellbeingTable)
        .values({ userId: actor.id!, ...clock })
        .onConflictDoUpdate({ target: learnerWellbeingTable.userId, set: clock })
        .returning()) as Wellbeing[];
      const signals = await signalsOf(actor.id!, row, t, now);
      if (signals.length && row.shareWithTeam) {
        await dbInstance
          .insert(wellbeingNoticeTable)
          .values({ userId: actor.id!, signals, noticedAt: now })
          .onConflictDoUpdate({ target: wellbeingNoticeTable.userId, set: { signals, noticedAt: now } });
      }
      return c.json(shown(row, t, signals));
    }
  );

  app.get(
    "/wellbeing-settings",
    {
      id: "get-wellbeing-settings",
      summary: "The academy's break-notice thresholds",
      description: "Whether break notices are on in the academy and their thresholds. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      output: { schema: Obj },
    },
    async (c) => c.json(await thresholds())
  );

  app.put(
    "/wellbeing-settings",
    {
      id: "put-wellbeing-settings",
      summary: "Set the break-notice thresholds",
      description:
        "Turns break notices on or off for the academy (on by default) and sets their thresholds: `sessionMinutes` (30-600, default 120) of study with no pause of `breakMinutes` (5-120, default 15); late night from `lateStartHour` to `lateEndHour` (0-23, default 23 to 5) in each learner's time zone; `failedAttempts` (2-50, default 5) failed quiz results in `failedWindowMinutes` (5-240, default 30). Time signals only: the academy infers no emotion. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { body: Thresholds, validatesHandler: true },
      output: { schema: Obj },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, Thresholds, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const set: Partial<typeof communitySettingsTable.$inferInsert> = { updatedBy: actor.id!, updatedAt: new Date() };
      if (valid.enabled !== undefined) set.wellbeingEnabled = valid.enabled;
      for (const key of ["sessionMinutes", "breakMinutes", "lateStartHour", "lateEndHour", "failedAttempts", "failedWindowMinutes"] as const) {
        if (valid[key] !== undefined) set[key] = valid[key];
      }
      await asSystem(() =>
        dbInstance
          .insert(communitySettingsTable)
          .values({ id: "academy", ...set })
          .onConflictDoUpdate({ target: communitySettingsTable.id, set })
      );
      return c.json(await thresholds());
    }
  );

  app.get(
    "/wellbeing-notices",
    {
      id: "list-wellbeing-notices",
      summary: "Break notices learners chose to share",
      description:
        "The last break notice of each learner who chose to share theirs (which signals, and when), newest first. A learner who does not share is never listed. Supervisors see learners of their groups; academy administrators, all. Academy team.",
      access: "session",
      permission: MANAGE,
      before: [withAcademyRole],
      input: { query: query({ ...optionalPage(200) }) },
      output: { schema: pagedListing("notices", Obj) },
    },
    async (c, input) => {
      const { limit = 50, offset } = pageOf(input);
      // Row security decides whose notices the caller reads (0020).
      const [{ n }] = await dbInstance.select({ n: count() }).from(wellbeingNoticeTable);
      const rows = (await dbInstance
        .select()
        .from(wellbeingNoticeTable)
        .orderBy(desc(wellbeingNoticeTable.noticedAt), desc(wellbeingNoticeTable.userId))
        .limit(limit)
        .offset(offset)) as Array<typeof wellbeingNoticeTable.$inferSelect>;
      const total = Number(n);
      return c.json({ notices: rows, total, hasMore: offset + rows.length < total });
    }
  );
}
