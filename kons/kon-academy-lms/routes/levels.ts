/**
 * Levels and ranks (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * Levels come from the community points (100 per course completed, 10 per quiz passed, over all
 * time; `services/points.ts`). OFF by default, like the ranking. Academy administrators turn them
 * on and keep the tiers (a name and the points each starts at). A learner reads their own level;
 * others see it only in the ranking, which a learner joins by choice. Reaching a level emits
 * `academy-lms:level.reached` (`services/levels.ts`), which a badge rule may name.
 */
import { eq } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import { communitySettingsTable } from "../academy-lms.schema";
import { type AcademyKit } from "../academy.kit";
import { first } from "../academy.queries";
import { ADMINISTER, ANY_ACCOUNT, registry, validatedAsBefore } from "../operations";
import { Obj } from "../schemas";
import { levelFor, POINTS, pointsOf, tiersOf, TiersSchema } from "../services/points";

type Registry = ReturnType<typeof registry>;

const LevelsBody = z
  .object({ enabled: z.boolean().optional(), tiers: TiersSchema.nullable().optional() })
  .strict()
  .describe("`tiers: null` goes back to the default tiers");

export function registerLevelRoutes(app: Registry, kit: AcademyKit): void {
  const { dbInstance, asSystem, actorOf, withAcademyRole } = kit;

  async function levelSettings() {
    const row = await asSystem(() =>
      first(dbInstance, communitySettingsTable, eq(communitySettingsTable.id, "academy"))
    );
    return { enabled: row?.levelsEnabled ?? false, tiers: tiersOf(row?.levelTiers), custom: row?.levelTiers != null };
  }

  const numbered = (tiers: Array<{ name: string; minPoints: number }>) =>
    tiers.map((t, i) => ({ level: i + 1, name: t.name, minPoints: t.minPoints }));

  app.get(
    "/levels",
    {
      id: "get-levels",
      summary: "The academy's levels and how points are earned",
      description: `Whether levels are on (off by default), the tiers (level, name, points it starts at) and the points per course completed (${POINTS.course}) and quiz passed (${POINTS.quiz}). Any signed-in account.`,
      access: "session",
      permission: ANY_ACCOUNT,
      output: { schema: Obj },
    },
    async (c) => {
      const s = await levelSettings();
      return c.json({ enabled: s.enabled, tiers: numbered(s.tiers), custom: s.custom, points: POINTS });
    }
  );

  app.put(
    "/levels",
    {
      id: "put-levels",
      summary: "Turn levels on or off, or change their tiers",
      description:
        "`enabled` turns levels on or off. `tiers` is the list of levels, 1 to 20: a name (1-40 characters) and the points it starts at, the first at 0 and each next one higher; `null` goes back to the default tiers. Turning levels on announces, as learners earn points, each level they reach (`academy-lms:level.reached`). Academy administrators.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { body: LevelsBody, validatesHandler: true },
      output: { schema: Obj },
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, LevelsBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const values = {
        ...(valid.enabled !== undefined ? { levelsEnabled: valid.enabled } : {}),
        ...(valid.tiers !== undefined ? { levelTiers: valid.tiers } : {}),
        updatedBy: actor.id ?? null,
        updatedAt: new Date(),
      };
      await dbInstance
        .insert(communitySettingsTable)
        .values({ id: "academy", ...values })
        .onConflictDoUpdate({ target: communitySettingsTable.id, set: values });
      const s = await levelSettings();
      return c.json({ enabled: s.enabled, tiers: numbered(s.tiers), custom: s.custom, points: POINTS });
    }
  );

  app.get(
    "/me/level",
    {
      id: "get-my-level",
      summary: "Your level",
      description:
        "Your points over all time (courses completed and quizzes passed), your level and its name, and the next level with the points still to go (`next: null` at the top). 409 while levels are off. Only you see it; others see a level only in the ranking, if you join it. Any signed-in account.",
      access: "session",
      permission: ANY_ACCOUNT,
      errors: ["KITSUDEN_E_CONFLICT"],
      output: { schema: Obj },
    },
    async (c) => {
      const s = await levelSettings();
      if (!s.enabled) return c.json({ error: "Levels are off in this academy" }, 409);
      const actor = await actorOf(c);
      const mine = (await pointsOf(dbInstance, [actor.id!], null)).get(actor.id!)!;
      return c.json({ ...mine, ...levelFor(mine.points, s.tiers) });
    }
  );
}
