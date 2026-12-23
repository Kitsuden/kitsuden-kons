/**
 * kon-games 2.6.0: a game's glossary (games.glossary, migration 0005_glossary.sql)
 * ============================================================================
 *
 * The glossary is validated by the operation's schema (422 before any write) and normalised by
 * `glossaryOf` before it is stored, because the handlers read the raw body. kon-blog's AI reads it
 * (tests/unit/blog-ai-translation.test.ts); here only what kon-games accepts and stores.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it, vi } from "vitest";

import { createGamesRouter, GLOSSARY_MAX, glossaryOf } from "../../kons/kon-games/games.routes";

function mount() {
  const insert = vi.fn(() => {
    throw new Error("should not insert");
  });
  const update = vi.fn(() => {
    throw new Error("should not update");
  });
  const ctx = {
    db: { instance: { insert, update } },
    auth: {
      requireAuth: async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
        c.set("user", { id: "ed-1", role: "editor" });
        await next();
      },
    },
    cache: { invalidate: async () => {} },
  } as never;
  return { app: createGamesRouter(ctx), insert, update };
}

const send = (app: ReturnType<typeof mount>["app"], method: string, route: string, body: unknown) =>
  app.request(route, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const GAME = "0b9f7c1e-2a3d-4e5f-8a9b-0c1d2e3f4a5b";

describe("kon-games: the glossary a game accepts", () => {
  it("a term without a name, an unknown key, a bad language code or too many terms is a 422 that writes nothing", async () => {
    const { app, insert, update } = mount();
    const bad = [
      [{ term: "" }],
      [{ term: "Echo", official: true }],
      [{ term: "Echo", translations: { spanish: "Eco" } }],
      "Echo",
      Array.from({ length: GLOSSARY_MAX + 1 }, (_, i) => ({ term: `t${i}` })),
    ];
    for (const glossary of bad) {
      expect((await send(app, "POST", "/", { title: "Wuthering Waves", glossary })).status, JSON.stringify(glossary).slice(0, 60)).toBe(422);
      expect((await send(app, "PATCH", `/${GAME}`, { glossary })).status).toBe(422);
    }
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("is stored trimmed, without repeated terms, and empty is none", () => {
    expect(
      glossaryOf([
        { term: " Echo ", translations: { es: " Eco " }, note: "  " },
        { term: "echo", keep: true },
        { term: "Rover", keep: true, note: "the player character" },
      ]),
    ).toEqual([
      { term: "Echo", translations: { es: "Eco" } },
      { term: "Rover", keep: true, note: "the player character" },
    ]);
    expect(glossaryOf([])).toBeNull();
    expect(glossaryOf(null)).toBeNull();
  });

  it("the migration adds one nullable column and can run twice", async () => {
    const client = new PGlite();
    try {
      await client.exec("CREATE TABLE games (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text)");
      const migration = readFileSync(join(__dirname, "..", "..", "kons", "kon-games", "migrations", "0005_glossary.sql"), "utf-8");
      await client.exec(migration);
      await client.exec(migration);
      const col = (
        await client.query<any>(
          "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'games' AND column_name = 'glossary'",
        )
      ).rows[0];
      expect(col).toEqual({ data_type: "jsonb", is_nullable: "YES" });
    } finally {
      await client.close();
    }
  });
});
