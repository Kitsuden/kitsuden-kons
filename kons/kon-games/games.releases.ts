/**
 * `games:patch`: a game's new patch as part of a content release
 * ============================================================================
 *
 * A release (the core's `/api/releases`, docs/releases.md there) ships a patch day together:
 * the game's `currentPatch`, the patch notes, the tier list, the guide pages. This kind is the
 * game's side: `set-patch` with `{ version }` moves `currentPatch` when the release publishes,
 * and the release's revert puts the previous one back. Sites compare it with a post's
 * `gamePatch`, so the "this guide is for an older patch" notice flips in the same instant.
 *
 * `ctx.releases` arrived with the core's content releases; an older host does not have it and
 * the kind is simply not offered.
 */
import { eq, or } from "drizzle-orm";
import type { KonContext } from "@kitsuden/shared";

import { games } from "./games.schema";

/** The part of a release item this kind reads. */
interface Item {
  ref: string;
  action: string;
  payload: Record<string, unknown>;
}

/** `ctx.releases` as the core gives it (structural: older hosts lack the type). */
interface Releases {
  kind(definition: {
    kind: string;
    label: string;
    actions: string[];
    describe(item: Omit<Item, "id">): Promise<{ title: string } | null>;
    apply(item: Item, tools: { tx: unknown }): Promise<unknown>;
    revert(
      item: Item,
      snapshot: unknown,
      tools: { tx: unknown },
    ): Promise<void>;
    afterPublish?(item: Item): void | Promise<void>;
    afterRevert?(item: Item): void | Promise<void>;
  }): void;
}

const IS_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The game a release names, by slug or id. */
const byRef = (ref: string) =>
  IS_UUID.test(ref)
    ? or(eq(games.id, ref), eq(games.slug, ref))
    : eq(games.slug, ref);

/** `version` as `currentPatch` stores it: trimmed, at most 40 characters. */
export function patchVersion(payload: Record<string, unknown>): string {
  const v = typeof payload.version === "string" ? payload.version.trim() : "";
  if (!v || v.length > 40)
    throw new Error(
      'set-patch needs `version`: 1 to 40 characters ("5.3", "Season 4")',
    );
  return v;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the kon's drizzle instance or the release's tx
type Db = any;

export function registerGamePatchKind(ctx: KonContext, dbInstance: Db): void {
  const releases = (ctx as unknown as { releases?: Releases }).releases;
  if (!releases) return;
  releases.kind({
    kind: "patch",
    label: "Game patch (currentPatch)",
    actions: ["set-patch"],
    describe: async ({ ref, payload }) => {
      const version = patchVersion(payload);
      const [game] = await dbInstance
        .select({ title: games.title })
        .from(games)
        .where(byRef(ref))
        .limit(1);
      return game ? { title: `${game.title} → ${version}` } : null;
    },
    apply: async (item, { tx }) => {
      const t = tx as Db;
      const [game] = await t
        .select({ id: games.id, currentPatch: games.currentPatch })
        .from(games)
        .where(byRef(item.ref))
        .limit(1);
      if (!game) throw new Error(`Game ${item.ref} no longer exists`);
      await t
        .update(games)
        .set({
          currentPatch: patchVersion(item.payload),
          updatedAt: new Date(),
        })
        .where(eq(games.id, game.id));
      return { id: game.id, currentPatch: game.currentPatch ?? null };
    },
    revert: async (_item, snapshot, { tx }) => {
      const before = (snapshot ?? {}) as {
        id?: string;
        currentPatch?: string | null;
      };
      if (!before.id) return;
      await (tx as Db)
        .update(games)
        .set({
          currentPatch: before.currentPatch ?? null,
          updatedAt: new Date(),
        })
        .where(eq(games.id, before.id));
    },
    // Lists and pages are cached by the kon: a site asking after commit gets the new patch.
    afterPublish: () => ctx.cache.invalidate("collections:*"),
    afterRevert: () => ctx.cache.invalidate("collections:*"),
  });
}
