/**
 * kon-games 2.5.0: `games:patch`, a game's new patch inside a content release
 * (kons/kon-games/games.releases.ts)
 * ============================================================================
 *
 * Real SQL with PGlite on the columns the kind touches. What must hold: `set-patch` moves
 * `currentPatch` only through the release's transaction, a failure leaves the game as it was, the
 * revert puts the previous patch back, and a host without `ctx.releases` is simply not offered
 * the kind.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  patchVersion,
  registerGamePatchKind,
} from "../../kons/kon-games/games.releases";

let client: PGlite;
let db: any;
const kinds = new Map<string, any>();
const purged: string[] = [];
const ctx: any = {
  releases: { kind: (def: any) => void kinds.set(def.kind, def) },
  cache: { invalidate: async (k: string) => void purged.push(k) },
};
const GAME = "11111111-1111-4111-8111-111111111111";
const kind = () => kinds.get("patch");
const patchOf = async () =>
  (
    await client.query<any>("SELECT current_patch FROM games WHERE id = $1", [
      GAME,
    ])
  ).rows[0].current_patch;

beforeAll(async () => {
  client = new PGlite();
  await client.exec(`
    CREATE TABLE games (
      id uuid PRIMARY KEY, title varchar(500) NOT NULL, slug varchar(500) NOT NULL UNIQUE,
      current_patch varchar(40), updated_at timestamptz DEFAULT now()
    );
  `);
  db = drizzle(client);
  registerGamePatchKind(ctx, db);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(async () => {
  purged.length = 0;
  await client.exec(
    `DELETE FROM games; INSERT INTO games (id, title, slug, current_patch) VALUES ('${GAME}', 'Genshin Impact', 'genshin', '5.2');`,
  );
});

describe("games:patch", () => {
  it("is offered with set-patch, and names the game by slug or id", async () => {
    expect(kind()).toMatchObject({ kind: "patch", actions: ["set-patch"] });
    expect(
      await kind().describe({
        ref: "genshin",
        action: "set-patch",
        payload: { version: "5.3" },
      }),
    ).toEqual({
      title: "Genshin Impact → 5.3",
    });
    expect(
      await kind().describe({
        ref: GAME,
        action: "set-patch",
        payload: { version: "5.3" },
      }),
    ).not.toBeNull();
    expect(
      await kind().describe({
        ref: "nope",
        action: "set-patch",
        payload: { version: "5.3" },
      }),
    ).toBeNull();
  });

  it("refuses a version that currentPatch cannot hold", async () => {
    expect(() => patchVersion({})).toThrow(/version/);
    expect(() => patchVersion({ version: "  " })).toThrow(/version/);
    expect(() => patchVersion({ version: "x".repeat(41) })).toThrow(/version/);
    expect(patchVersion({ version: " Season 4 " })).toBe("Season 4");
    await expect(
      kind().describe({ ref: "genshin", action: "set-patch", payload: {} }),
    ).rejects.toThrow(/version/);
  });

  it("moves currentPatch in the release's transaction and the revert puts the old one back", async () => {
    const item = {
      id: "i",
      releaseId: "r",
      ref: "genshin",
      action: "set-patch",
      payload: { version: "5.3" },
    };
    const snapshot = await db.transaction((tx: any) =>
      kind().apply(item, { tx }),
    );
    expect(snapshot).toEqual({ id: GAME, currentPatch: "5.2" });
    expect(await patchOf()).toBe("5.3");
    await kind().afterPublish(item);
    expect(purged).toEqual(["collections:*"]);
    await db.transaction((tx: any) => kind().revert(item, snapshot, { tx }));
    expect(await patchOf()).toBe("5.2");
  });

  it("a release that fails later leaves the game as it was", async () => {
    await expect(
      db.transaction(async (tx: any) => {
        await kind().apply(
          {
            id: "1",
            releaseId: "r",
            ref: "genshin",
            action: "set-patch",
            payload: { version: "5.3" },
          },
          { tx },
        );
        await kind().apply(
          {
            id: "2",
            releaseId: "r",
            ref: "gone",
            action: "set-patch",
            payload: { version: "1" },
          },
          { tx },
        );
      }),
    ).rejects.toThrow(/no longer exists/);
    expect(await patchOf()).toBe("5.2");
  });

  it("a host without content releases is not offered the kind", () => {
    expect(() => registerGamePatchKind({} as any, db)).not.toThrow();
  });
});
