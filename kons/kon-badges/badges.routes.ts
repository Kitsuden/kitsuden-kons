/**
 * Badges — operations (kon SDK) and the event listener
 * ============================================================================
 *
 *   GET    /api/badges/badges                    the catalog                              (anyone)
 *   GET    /api/badges/badges/:key               one badge and how many earned it         (anyone)
 *   POST   /api/badges/badges                    create a badge, with or without a rule   (admin)
 *   PATCH  /api/badges/badges/:key               change it, its rule, or switch it off    (admin)
 *   DELETE /api/badges/badges/:key               delete it and its awards                 (admin)
 *   GET    /api/badges/me/awards                 what I earned                            (signed in)
 *   POST   /api/badges/awards                    award a badge by hand                    (admin, or an agent with its scope)
 *   DELETE /api/badges/awards/:id                revoke an award                          (admin)
 *   GET    /api/badges/users/:userId/awards      what a person earned (export)            (admin)
 *   DELETE /api/badges/users/:userId/awards      erase what a person earned               (admin)
 *
 * Rules (badges.engine.ts) are applied by `listenToRules`: the kon listens to every event an
 * active badge's rule names, and awards the badge, as the system, in its own transaction, after
 * the emitting request committed. An event of another kon arrives only if that kon shares it
 * with kon-badges (`events.subscribers["kon-badges"]` in its kon.json).
 *
 * Handlers run inside the request's transaction: queries in series, never `Promise.all`. Row
 * security lets a person read their own awards only; every other read or write of awards runs as
 * the system, after the operation's permission let the caller in.
 */
import { AppError, defineOperation, operationsRouter, type AnyOperation } from "@kitsuden/engine";
import { z } from "@kitsuden/engine/zod";
import type { KonContext } from "@kitsuden/shared";
import { and, asc, count, desc, eq, like, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Hono } from "hono";

import { BadgeRuleSchema, earnedBy, type BadgeRule } from "./badges.engine.js";
import { BADGES, isBadgesAdmin, registerBadgesPolicy } from "./badges.policy.js";
import { badgeAwards, badges, type Badge, type BadgeAward } from "./badges.schema.js";

registerBadgesPolicy();

export const KON_ID = "kon-badges";

export const BADGE_EVENTS = {
  awarded: "badges:badge.awarded",
  revoked: "badges:badge.revoked",
} as const;

/**
 * Events that erase a person's awards. kon-academy-lms erasing a learner erases the badges earned
 * in the academy (those whose event is `academy-lms:…`), not the others. The core deleting the
 * account (`auth:user.deleted`) erases all of them, the ones awarded by hand included: the
 * prefix `""` means every award of the person.
 */
export const ERASURE_EVENTS: Readonly<Record<string, string>> = {
  "academy-lms:learner.erased": "academy-lms:",
  "auth:user.deleted": "",
};

const Key = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "key: lowercase letters, numbers and hyphens (≤ 64)")
  .describe("The badge's key");
const KeyParam = z.object({ key: Key });
const UserParam = z.object({ userId: z.string().min(1).max(200).describe("Account id") });
const IdParam = z.object({ id: z.string().max(64).describe("Award id") });
const Image = z
  .string()
  .max(500)
  .regex(/^\/[^/]/, "image: a path on this site (/media/…), never an outside address")
  .nullable();
const Color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "color: #rrggbb").nullable();

const Row = z.object({ id: z.string() }).passthrough();

const CreateBody = z
  .object({
    key: Key,
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).optional(),
    image: Image.optional(),
    color: Color.optional(),
    rule: BadgeRuleSchema.nullable().optional().describe("The event that earns it; null: only by hand"),
    active: z.boolean().optional(),
  })
  .strict();
const UpdateBody = CreateBody.omit({ key: true }).partial().strict();
const AwardBody = z
  .object({
    badge: Key,
    userId: z.string().min(1).max(200),
    subject: z.string().max(200).optional().describe("Tells awards of one badge apart; '' (default): once"),
    reason: z.string().max(500).optional(),
  })
  .strict();
const EraseQuery = z
  .object({ confirm: z.string().max(200).describe("The same account id again") })
  .passthrough();

type Db = PgDatabase<PgQueryResultHKT>;

/** What everyone sees of a badge; the rule only for administrators. */
function shown(b: Badge, admin: boolean) {
  return {
    id: b.id,
    key: b.key,
    name: b.name,
    description: b.description,
    image: b.image,
    color: b.color,
    active: b.active,
    ...(admin ? { rule: b.rule, createdAt: b.createdAt, updatedAt: b.updatedAt } : {}),
  };
}

// ── Listening to rules ────────────────────────────────────────────────────────

/** Events already listened to, per event bus: a kon reactivated runs `onStartup` again. */
const listening = new WeakMap<object, Set<string>>();

/** Awards what `event` earns under every active rule on it. As the system. */
export async function applyRules(db: Db, event: string, payload: unknown): Promise<Array<{ badge: Badge; award: BadgeAward }>> {
  const candidates = (await db
    .select()
    .from(badges)
    .where(and(eq(badges.active, true), sql`${badges.rule} ->> 'event' = ${event}`))) as Badge[];
  const made: Array<{ badge: Badge; award: BadgeAward }> = [];
  for (const badge of candidates) {
    const parsed = BadgeRuleSchema.safeParse(badge.rule);
    if (!parsed.success) continue;
    const earned = earnedBy(parsed.data, event, payload);
    if (!earned) continue;
    const [award] = await db
      .insert(badgeAwards)
      .values({ badgeId: badge.id, userId: earned.userId, subject: earned.subject, source: "rule", event })
      .onConflictDoNothing({ target: [badgeAwards.badgeId, badgeAwards.userId, badgeAwards.subject] })
      .returning();
    if (award) made.push({ badge, award });
  }
  return made;
}

/** Erases the awards a kon's erasure event covers. As the system. */
export async function eraseFor(db: Db, prefix: string, payload: unknown): Promise<number> {
  const userId = (payload as { userId?: unknown } | null)?.userId;
  if (typeof userId !== "string" || !userId) return 0;
  const gone = await db
    .delete(badgeAwards)
    .where(
      prefix
        ? and(eq(badgeAwards.userId, userId), like(badgeAwards.event, `${prefix}%`))
        : eq(badgeAwards.userId, userId)
    )
    .returning({ id: badgeAwards.id });
  return gone.length;
}

/**
 * Listens to `event` once per bus. The handler runs outside the emitting request (`background`),
 * as the system, in its own transaction.
 */
export function listenTo(ctx: KonContext, event: string): void {
  let seen = listening.get(ctx.events);
  if (!seen) {
    seen = new Set();
    listening.set(ctx.events, seen);
  }
  if (seen.has(event)) return;
  seen.add(event);
  ctx.events.on(event, (payload: unknown) => {
    const run = async () => {
      const db = ctx.db.instance as unknown as Db;
      const asSystem = ctx.db.asSystem ?? (<T>(f: () => Promise<T>) => f());
      try {
        // `""` (every award) is a prefix too: test for the entry, not for its truth.
        if (Object.hasOwn(ERASURE_EVENTS, event)) {
          const prefix = ERASURE_EVENTS[event];
          const n = await asSystem(() => eraseFor(db, prefix, payload));
          if (n) ctx.logger.info("[badges] awards erased", { event, count: n });
        }
        const made = await asSystem(() =>
          db.transaction ? db.transaction((tx) => applyRules(tx as unknown as Db, event, payload)) : applyRules(db, event, payload)
        );
        for (const { badge, award } of made) {
          ctx.events.emit(BADGE_EVENTS.awarded, {
            badgeId: badge.id,
            key: badge.key,
            userId: award.userId,
            subject: award.subject,
            source: "rule",
          });
        }
      } catch (err) {
        ctx.logger.error("[badges] could not apply an event", {
          event,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    void (ctx.db.background ? ctx.db.background(run) : run());
  });
}

/** At startup: every event an active rule names, and the erasure events. */
export async function listenToRules(ctx: KonContext): Promise<void> {
  for (const event of Object.keys(ERASURE_EVENTS)) listenTo(ctx, event);
  const db = ctx.db.instance as unknown as Db;
  const rows = (await db
    .selectDistinct({ event: sql<string>`${badges.rule} ->> 'event'` })
    .from(badges)
    .where(and(eq(badges.active, true), sql`${badges.rule} IS NOT NULL`))) as Array<{ event: string | null }>;
  for (const { event } of rows) if (event) listenTo(ctx, event);
}

// ── Operations ─────────────────────────────────────────────────────────────────

export function badgesOperations(ctx: KonContext): AnyOperation[] {
  const db = ctx.db.instance as unknown as Db;
  const asSystem = ctx.db.asSystem ?? (<T>(f: () => Promise<T>) => f());

  async function badgeOf(key: string): Promise<Badge> {
    const [badge] = (await db.select().from(badges).where(eq(badges.key, key)).limit(1)) as Badge[];
    if (!badge) throw AppError.notFound("Badge not found");
    return badge;
  }

  const MANAGE = { policy: { resource: BADGES, action: "manage" } } as const;
  const EARN = { policy: { resource: BADGES, action: "earn" } } as const;

  return [
    defineOperation({
      id: "list-badges",
      method: "GET",
      route: "/badges",
      summary: "The badges that can be earned",
      description:
        "Every active badge, by name: key, name, description, image (a path on this site) and color. An administrator also gets inactive ones and each badge's `rule` (the event that earns it).",
      access: "optional",
      output: { schema: z.object({ badges: z.array(Row) }) },
      handle: async (_input, { user }) => {
        const admin = isBadgesAdmin(user);
        const rows = (await db
          .select()
          .from(badges)
          .where(admin ? undefined : eq(badges.active, true))
          .orderBy(asc(badges.name), asc(badges.key))) as Badge[];
        return { badges: rows.map((b) => shown(b, admin)) };
      },
    }),

    defineOperation({
      id: "get-badge",
      method: "GET",
      route: "/badges/:key",
      summary: "One badge and how many earned it",
      description: "The badge and `awarded`, how many awards it has. 404 for an unknown or inactive badge (inactive: administrators only).",
      access: "optional",
      input: { params: KeyParam },
      output: { schema: z.object({ badge: Row, awarded: z.number() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }, { user }) => {
        const admin = isBadgesAdmin(user);
        const badge = await badgeOf(params.key);
        if (!badge.active && !admin) throw AppError.notFound("Badge not found");
        // Others' awards are not readable as the caller: the count only, as the system.
        const [{ n }] = await asSystem(() =>
          db.select({ n: count() }).from(badgeAwards).where(eq(badgeAwards.badgeId, badge.id))
        );
        return { badge: shown(badge, admin), awarded: Number(n) };
      },
    }),

    defineOperation({
      id: "create-badge",
      method: "POST",
      route: "/badges",
      summary: "Create a badge",
      description:
        "A badge, earned by hand (`rule: null`) or by an event: `rule: { event, match, subject }`. `event` is a kon event (`academy-lms:module.completed`) whose kon shares it with kon-badges; `match` lists payload values it must carry (as text); `subject` names the payload field that tells awards apart (`moduleId`: one per module). The kon starts listening at once. 409 if the key is taken.",
      access: "session",
      permission: MANAGE,
      input: { body: CreateBody },
      output: { status: 201, schema: z.object({ badge: Row }) },
      errors: ["KITSUDEN_E_CONFLICT"],
      handle: async ({ body }, { user }) => {
        const [taken] = await db.select({ id: badges.id }).from(badges).where(eq(badges.key, body.key)).limit(1);
        if (taken) throw AppError.conflict("A badge with this key exists");
        const [badge] = (await db
          .insert(badges)
          .values({ ...body, rule: (body.rule ?? null) as BadgeRule | null, createdBy: user?.id ?? null })
          .returning()) as Badge[];
        if (badge.rule && badge.active) listenTo(ctx, badge.rule.event);
        return { badge: shown(badge, true) };
      },
    }),

    defineOperation({
      id: "update-badge",
      method: "PATCH",
      route: "/badges/:key",
      summary: "Change a badge",
      description:
        "Changes the name, description, image, color or rule, or switches it off (`active: false`: no longer shown or earned; awards stay). Awards already made stay as they are.",
      access: "session",
      permission: MANAGE,
      input: { params: KeyParam, body: UpdateBody },
      output: { schema: z.object({ badge: Row }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params, body }) => {
        const badge = await badgeOf(params.key);
        const [updated] = (await db
          .update(badges)
          .set({ ...body, ...(body.rule !== undefined ? { rule: body.rule as BadgeRule | null } : {}), updatedAt: new Date() })
          .where(eq(badges.id, badge.id))
          .returning()) as Badge[];
        if (updated.rule && updated.active) listenTo(ctx, updated.rule.event);
        return { badge: shown(updated, true) };
      },
    }),

    defineOperation({
      id: "delete-badge",
      method: "DELETE",
      route: "/badges/:key",
      summary: "Delete a badge and its awards",
      description: "Deletes the badge and every award of it. To keep the awards, switch it off instead (PATCH `active: false`).",
      access: "session",
      permission: MANAGE,
      sensitive: true,
      input: { params: KeyParam },
      output: { schema: z.object({ ok: z.literal(true), awards: z.number() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        const badge = await badgeOf(params.key);
        const awards = await asSystem(() =>
          db.delete(badgeAwards).where(eq(badgeAwards.badgeId, badge.id)).returning({ id: badgeAwards.id })
        );
        await db.delete(badges).where(eq(badges.id, badge.id));
        return { ok: true as const, awards: awards.length };
      },
    }),

    defineOperation({
      id: "list-my-awards",
      method: "GET",
      route: "/me/awards",
      summary: "The badges I earned",
      description: "Your awards, newest first, each with its badge (key, name, image, color) and `subject`.",
      access: "session",
      permission: EARN,
      output: { schema: z.object({ awards: z.array(Row) }) },
      handle: async (_input, { user }) => ({ awards: await awardsOf(String(user!.id)) }),
    }),

    defineOperation({
      id: "award-badge",
      method: "POST",
      route: "/awards",
      summary: "Award a badge by hand",
      description:
        "Gives `badge` (its key) to `userId`, once per `subject` (default ''). For what no rule covers: a tournament's winner, a moderator's thanks. An agent of another kon (a Discord bot) awards with the scope `kon:badges:award-badge`. 201 with the award, or 200 with `already: true`. 404 for an unknown or inactive badge.",
      access: "session",
      permission: MANAGE,
      input: { body: AwardBody },
      output: { status: 201, schema: z.object({ award: Row }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ body }, { user, c }) => {
        const badge = await badgeOf(body.badge);
        if (!badge.active) throw AppError.notFound("Badge not found");
        const subject = body.subject ?? "";
        // Authorized above (an administrator, or an agent with this operation's scope); awards
        // are written only by the system under row security.
        const [award] = (await asSystem(() => db
          .insert(badgeAwards)
          .values({
            badgeId: badge.id,
            userId: body.userId,
            subject,
            source: "manual",
            reason: body.reason ?? null,
            awardedBy: user?.id ?? null,
          })
          .onConflictDoNothing({ target: [badgeAwards.badgeId, badgeAwards.userId, badgeAwards.subject] })
          .returning())) as BadgeAward[];
        if (!award) {
          const [existing] = await asSystem(() =>
            db
              .select()
              .from(badgeAwards)
              .where(and(eq(badgeAwards.badgeId, badge.id), eq(badgeAwards.userId, body.userId), eq(badgeAwards.subject, subject)))
              .limit(1)
          );
          return c.json({ award: existing, already: true }, 200);
        }
        ctx.events.emit(BADGE_EVENTS.awarded, { badgeId: badge.id, key: badge.key, userId: award.userId, subject, source: "manual" });
        return { award };
      },
    }),

    defineOperation({
      id: "revoke-award",
      method: "DELETE",
      route: "/awards/:id",
      summary: "Revoke an award",
      description: "Deletes one award. A rule may award it again on its next event.",
      access: "session",
      permission: MANAGE,
      input: { params: IdParam },
      output: { schema: z.object({ ok: z.literal(true) }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        if (!/^[0-9a-f-]{36}$/i.test(params.id)) throw AppError.notFound("Award not found");
        const [gone] = (await asSystem(() =>
          db.delete(badgeAwards).where(eq(badgeAwards.id, params.id)).returning()
        )) as BadgeAward[];
        if (!gone) throw AppError.notFound("Award not found");
        const [badge] = (await db.select().from(badges).where(eq(badges.id, gone.badgeId)).limit(1)) as Badge[];
        ctx.events.emit(BADGE_EVENTS.revoked, { badgeId: gone.badgeId, key: badge?.key ?? null, userId: gone.userId, subject: gone.subject });
        return { ok: true as const };
      },
    }),

    defineOperation({
      id: "list-user-awards",
      method: "GET",
      route: "/users/:userId/awards",
      summary: "What a person earned",
      description: "Every award of one account, newest first, with how it was earned (`source`, `event`, `reason`). Also an access request's export.",
      access: "session",
      permission: MANAGE,
      input: { params: UserParam },
      output: { schema: z.object({ awards: z.array(Row) }) },
      handle: async ({ params }) => ({ awards: await asSystem(() => awardsOf(params.userId, true)) }),
    }),

    defineOperation({
      id: "erase-user-awards",
      method: "DELETE",
      route: "/users/:userId/awards",
      summary: "Erase what a person earned",
      description: "Deletes every award of one account. Cannot be undone: pass `confirm` with the same id.",
      access: "session",
      permission: MANAGE,
      sensitive: true,
      input: { params: UserParam, query: EraseQuery },
      output: { schema: z.object({ deleted: z.number() }) },
      errors: ["KITSUDEN_E_BAD_REQUEST"],
      handle: async ({ params, query }) => {
        if (query.confirm !== params.userId) {
          throw AppError.badRequest("Pass confirm with the same account id: this cannot be undone");
        }
        const gone = await asSystem(() =>
          db.delete(badgeAwards).where(eq(badgeAwards.userId, params.userId)).returning({ id: badgeAwards.id })
        );
        return { deleted: gone.length };
      },
    }),
  ];

  async function awardsOf(userId: string, full = false) {
    const rows = (await db
      .select({ award: badgeAwards, badge: badges })
      .from(badgeAwards)
      .innerJoin(badges, eq(badges.id, badgeAwards.badgeId))
      .where(eq(badgeAwards.userId, userId))
      .orderBy(desc(badgeAwards.awardedAt), asc(badgeAwards.id))) as Array<{ award: BadgeAward; badge: Badge }>;
    return rows.map(({ award, badge }) => ({
      id: award.id,
      subject: award.subject,
      awardedAt: award.awardedAt,
      badge: { key: badge.key, name: badge.name, description: badge.description, image: badge.image, color: badge.color },
      ...(full ? { source: award.source, event: award.event, reason: award.reason, awardedBy: award.awardedBy } : {}),
    }));
  }
}

export function createKonBadges(ctx: KonContext): Hono {
  return operationsRouter(KON_ID, badgesOperations(ctx), ctx);
}
