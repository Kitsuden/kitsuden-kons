/**
 * Badges: the catalog and the awards (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 *   · Catalog. Academy administrators create badges; each one is earned by hand or by a rule on
 *     an academy event (services/badges.ts), for example one badge per module completed.
 *     Everyone reads the active catalog; the rules and switched-off badges are the
 *     administrators'.
 *   · Awards. A learner reads their own. An administrator awards by hand (once per subject),
 *     revokes, and reads anyone's. Erasing a learner deletes their awards (routes/privacy.ts).
 */
import { and, count, desc, eq } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import { badgeAwardTable, badgeTable, type Badge } from "../academy-lms.schema";
import { ACADEMY_EVENTS, type AcademyKit } from "../academy.kit";
import { first } from "../academy.queries";
import { ADMINISTER, ANY_ACCOUNT, registry, validatedAsBefore } from "../operations";
import { Obj, optionalPage, pageOf, pagedListing, query } from "../schemas";
import { BadgeRuleSchema } from "../services/badges";

type Registry = ReturnType<typeof registry>;

const Key = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "key: lowercase letters, numbers and hyphens (≤ 64)")
  .describe("The badge's key");
const KeyParam = z.object({ id: Key });
const IdParam = z.object({ id: z.string().min(1).max(64).describe("Award id") });
const UserParam = z.object({ id: z.string().min(1).max(64).describe("The person's account id") });
const Image = z
  .string()
  .max(500)
  .regex(/^\/[^/]/, "image: a path on this site (/media/…), never an outside address")
  .nullable();
const Color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "color: #rrggbb").nullable();

const CreateBody = z
  .object({
    key: Key,
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).optional(),
    image: Image.optional(),
    color: Color.optional(),
    rule: BadgeRuleSchema.nullable().optional().describe("The academy event that earns it; null: only by hand"),
    active: z.boolean().optional(),
  })
  .strict();
const UpdateBody = CreateBody.omit({ key: true }).partial().strict();
const AwardBody = z
  .object({
    badge: Key,
    userId: z.string().min(1).max(64),
    subject: z.string().max(200).optional().describe("Tells awards of one badge apart; '' (default): once"),
    reason: z.string().max(500).optional(),
  })
  .strict();

/** What everyone sees of a badge; the rule only for administrators. */
function shown(b: Badge, admin: boolean) {
  return {
    id: b.id,
    key: b.key,
    name: b.name,
    description: b.description,
    image: b.image,
    color: b.color,
    ...(admin ? { active: b.active, rule: b.rule, createdAt: b.createdAt, updatedAt: b.updatedAt } : {}),
  };
}

export function registerBadgeRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, asSystem, actorOf, withAcademyRole, emit } = kit;

  const badgeByKey = (key: string) => first(dbInstance, badgeTable, eq(badgeTable.key, key));

  /** One person's awards, newest first; a page when `limit` comes (without it, all of them). */
  async function awardsOf(userId: string, page: { limit?: number; offset: number }) {
    const mine = eq(badgeAwardTable.userId, userId);
    const selected = dbInstance
      .select({ award: badgeAwardTable, badge: badgeTable })
      .from(badgeAwardTable)
      .innerJoin(badgeTable, eq(badgeTable.id, badgeAwardTable.badgeId))
      .where(mine)
      // The id breaks ties, so pages neither repeat nor skip an award.
      .orderBy(desc(badgeAwardTable.awardedAt), desc(badgeAwardTable.id))
      .offset(page.offset)
      .$dynamic();
    const rows = await (page.limit === undefined ? selected : selected.limit(page.limit + 1));
    const hasMore = page.limit !== undefined && rows.length > page.limit;
    const shownRows = hasMore ? rows.slice(0, page.limit) : rows;
    const total =
      page.limit === undefined
        ? page.offset + shownRows.length
        : Number((await dbInstance.select({ n: count() }).from(badgeAwardTable).where(mine))[0].n);
    return { awards: shownRows.map(awardShown), total, hasMore };
  }

  function awardShown({ award, badge }: { award: typeof badgeAwardTable.$inferSelect; badge: Badge }) {
    return {
      id: award.id,
      subject: award.subject,
      source: award.source,
      event: award.event,
      reason: award.reason,
      awardedAt: award.awardedAt,
      badge: shown(badge, false),
    };
  }

  // ── Catalog ──────────────────────────────────────────────────────────────────

  app.get(
    "/badges",
    {
      id: "list-badges",
      summary: "The academy's badges",
      description: "The active badges: key, name, description, image and color, without their rules. Public.",
      access: "public",
      unpaginated: "The badges academy administrators create by hand: a short catalogue, read whole.",
      output: { schema: z.object({ badges: z.array(Obj) }).passthrough() },
    },
    async (c) => {
      const rows = await dbInstance
        .select()
        .from(badgeTable)
        .where(eq(badgeTable.active, true))
        .orderBy(badgeTable.name);
      return c.json({ badges: rows.map((b) => shown(b, false)) });
    }
  );

  app.get(
    "/badges/all",
    {
      id: "list-all-badges",
      summary: "Every badge, with its rule",
      description:
        "Every badge, switched off ones included, with its rule and how many people earned it. Academy administrators.",
      access: "session",
      unpaginated: "The badges academy administrators create by hand: a short catalogue, read whole.",
      permission: ADMINISTER,
      before: [withAcademyRole],
      output: { schema: z.object({ badges: z.array(Obj) }).passthrough() },
    },
    async (c) => {
      const rows = await dbInstance.select().from(badgeTable).orderBy(badgeTable.name);
      const counts = await dbInstance
        .select({ badgeId: badgeAwardTable.badgeId, n: count() })
        .from(badgeAwardTable)
        .groupBy(badgeAwardTable.badgeId);
      const awarded = new Map(counts.map((r) => [r.badgeId, Number(r.n)]));
      return c.json({ badges: rows.map((b) => ({ ...shown(b, true), awarded: awarded.get(b.id) ?? 0 })) });
    }
  );

  app.post(
    "/badges",
    {
      id: "create-badge",
      summary: "Create a badge",
      description:
        "A badge with a unique `key`. With a `rule` (`{ event, match, subject }`, the event one of academy-lms:module.completed, course.completed, quiz.passed or certificate.issued) the academy awards it when that event happens; without one, only by hand. `image` is a path on this site. 409 if the key exists. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { body: CreateBody, validatesHandler: true },
      output: { status: 201, schema: Obj },
      errors: ["KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, CreateBody, input.body);
      if (valid instanceof Response) return valid;
      if (await badgeByKey(valid.key)) return c.json({ error: "A badge with this key exists" }, 409);
      const actor = await actorOf(c);
      const [badge] = await dbInstance
        .insert(badgeTable)
        .values({
          key: valid.key,
          name: valid.name,
          description: valid.description ?? "",
          image: valid.image ?? null,
          color: valid.color ?? null,
          rule: valid.rule ?? null,
          active: valid.active ?? true,
          createdBy: actor.id ?? null,
        })
        .returning();
      return c.json(shown(badge, true), 201);
    }
  );

  app.put(
    "/badges/:id",
    {
      id: "update-badge",
      summary: "Change a badge",
      description:
        "Changes the name, description, image, color or rule, or switches it off (`active: false`: no longer shown or earned). Awards already made stay. `:id` is the badge's key. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: KeyParam, body: UpdateBody, validatesHandler: true },
      output: { schema: Obj },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, UpdateBody, input.body);
      if (valid instanceof Response) return valid;
      const badge = await badgeByKey(c.req.param("id"));
      if (!badge) return c.json({ error: "Badge not found" }, 404);
      const [updated] = await dbInstance
        .update(badgeTable)
        .set({ ...valid, updatedAt: new Date() })
        .where(eq(badgeTable.id, badge.id))
        .returning();
      return c.json(shown(updated, true));
    }
  );

  app.delete(
    "/badges/:id",
    {
      id: "delete-badge",
      summary: "Delete a badge and its awards",
      description:
        "Deletes the badge and every award of it. To keep the awards, switch it off with `active: false` instead. `:id` is the badge's key. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      sensitive: true,
      input: { params: KeyParam },
      output: { schema: Obj },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c) => {
      const badge = await badgeByKey(c.req.param("id"));
      if (!badge) return c.json({ error: "Badge not found" }, 404);
      const awards = await asSystem(() =>
        dbInstance.delete(badgeAwardTable).where(eq(badgeAwardTable.badgeId, badge.id)).returning({ id: badgeAwardTable.id })
      );
      await dbInstance.delete(badgeTable).where(eq(badgeTable.id, badge.id));
      return c.json({ ok: true, awards: awards.length });
    }
  );

  // ── Awards ───────────────────────────────────────────────────────────────────

  app.get(
    "/me/badges",
    {
      id: "list-my-badges",
      summary: "My badges",
      description: "The badges the caller earned, newest first, with what earned each. Every one unless you send `limit` (1-500) and `offset` page it; `total` counts all and `hasMore` says whether more follow. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { query: query({ ...optionalPage(500) }) },
      output: { schema: pagedListing("awards", Obj) },
    },
    async (c, input) => {
      const actor = await actorOf(c);
      return c.json(await awardsOf(actor.id!, pageOf(input)));
    }
  );

  app.get(
    "/people/:id/badges",
    {
      id: "list-person-badges",
      summary: "A person's badges",
      description: "The badges one person earned, newest first. Every one unless you send `limit` (1-500) and `offset` page it; `total` counts all and `hasMore` says whether more follow. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: UserParam, query: query({ ...optionalPage(500) }) },
      output: { schema: pagedListing("awards", Obj) },
    },
    async (c, input) => c.json(await awardsOf(c.req.param("id"), pageOf(input)))
  );

  app.post(
    "/badge-awards",
    {
      id: "award-badge",
      summary: "Award a badge by hand",
      description:
        "Gives `badge` (its key) to `userId`, once per `subject` (default ''). For what no rule covers. 201 with the award, or 200 with `already: true`. 404 for an unknown or switched-off badge. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { body: AwardBody, validatesHandler: true },
      output: { status: 201, otherStatuses: [200], schema: Obj },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, AwardBody, input.body);
      if (valid instanceof Response) return valid;
      const badge = await badgeByKey(valid.badge);
      if (!badge || !badge.active) return c.json({ error: "Badge not found" }, 404);
      const actor = await actorOf(c);
      const subject = valid.subject ?? "";
      const [award] = await dbInstance
        .insert(badgeAwardTable)
        .values({
          badgeId: badge.id,
          userId: valid.userId,
          subject,
          source: "manual",
          reason: valid.reason ?? null,
          awardedBy: actor.id ?? null,
        })
        .onConflictDoNothing()
        .returning();
      if (!award) {
        const existing = await first(
          dbInstance,
          badgeAwardTable,
          and(
            eq(badgeAwardTable.badgeId, badge.id),
            eq(badgeAwardTable.userId, valid.userId),
            eq(badgeAwardTable.subject, subject)
          )
        );
        return c.json({ award: existing, already: true }, 200);
      }
      emit(ACADEMY_EVENTS.badgeAwarded, { badgeId: badge.id, key: badge.key, userId: award.userId, subject, source: "manual" });
      return c.json({ award, already: false }, 201);
    }
  );

  app.delete(
    "/badge-awards/:id",
    {
      id: "revoke-badge-award",
      summary: "Revoke an award",
      description: "Takes one award back. Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: IdParam },
      output: { schema: Obj },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c) => {
      const [gone] = await dbInstance
        .delete(badgeAwardTable)
        .where(eq(badgeAwardTable.id, c.req.param("id")))
        .returning();
      if (!gone) return c.json({ error: "Award not found" }, 404);
      emit(ACADEMY_EVENTS.badgeRevoked, { badgeId: gone.badgeId, userId: gone.userId, subject: gone.subject });
      return c.json({ ok: true });
    }
  );
}
