/**
 * kon-wiki: typed relations between pages
 * ============================================================================
 *
 * A `[[link]]` says one page mentions another; a relation says HOW ("Margit drops Talisman
 * Pouch"). Each wiki declares its types (admin) and each page lists its outgoing relations
 * (the team). Both sides read in their own words: "drops" on the source, "dropped by" on the
 * target.
 *
 * Against PGlite with the kon's migrations (same setup as kon-wiki-create-conflict).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { respondError } from "@kitsuden/engine";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import {
  createKonWiki,
  MAX_RELATIONS_PER_PAGE,
} from "../../kons/kon-wiki/index";
import {
  registerWikiPolicy,
  registerWikiSpacePolicy,
} from "../../kons/kon-wiki/wiki.policy";

const ADMIN = { id: "u-admin", role: "admin" };
const EDITOR = { id: "u-editor", role: "editor" };
const READER = { id: "u-reader", role: "user" };

let client: PGlite;
let app: Hono;

function call(
  method: string,
  path: string,
  user: object | null,
  body?: unknown,
) {
  return app.request(path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(user ? { "x-test-user": JSON.stringify(user) } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function json(res: Response) {
  return (await res.json()) as any;
}

beforeAll(async () => {
  client = new PGlite();
  const dir = join(__dirname, "../../kons/kon-wiki/migrations");
  for (const f of readdirSync(dir)
    .filter((x) => x.endsWith(".sql"))
    .sort()) {
    await client.exec(readFileSync(join(dir, f), "utf8"));
  }
  const requireAuth = async (c: any, next: any) =>
    c.get("user") ? next() : c.json({ error: "Unauthorized" }, 401);
  const ctx = createTestKonContext({
    db: { instance: drizzle(client) } as any,
    auth: { requireAuth } as any,
  });
  app = new Hono();
  app.onError((err, c) => respondError(c, err));
  app.use("*", async (c, next) => {
    const raw = c.req.header("x-test-user");
    c.set("user" as never, (raw ? JSON.parse(raw) : null) as never);
    await next();
  });
  app.route("/", createKonWiki(ctx));

  registerWikiPolicy();
  registerWikiSpacePolicy();
  expect(
    (
      await call("POST", "/wikis", ADMIN, {
        title: "Elden Ring",
        slug: "elden",
        game: "elden-ring",
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await call("POST", "/wikis", ADMIN, {
        title: "Pokemon",
        slug: "poke",
        game: "pokemon",
      })
    ).status,
  ).toBe(201);
  for (const [slug, content] of [
    ["margit", "Boss of [[Stormveil Castle]]."],
    ["talisman-pouch", "An item."],
    ["godrick", "Lord of Stormveil."],
  ]) {
    expect(
      (await call("PUT", `/wikis/elden/pages/${slug}`, EDITOR, { content }))
        .status,
    ).toBe(200);
  }
});

beforeEach(() => {
  registerWikiPolicy();
  registerWikiSpacePolicy();
});

afterAll(async () => {
  await client?.close();
});

describe("relation types", () => {
  it("only an admin declares them; the inverse label defaults to the label", async () => {
    const byEditor = await call(
      "PUT",
      "/wikis/elden/relation-types/drops",
      EDITOR,
      { label: "drops" },
    );
    expect(byEditor.status).toBe(403);
    const anonymous = await call(
      "PUT",
      "/wikis/elden/relation-types/drops",
      null,
      { label: "drops" },
    );
    expect(anonymous.status).toBe(401);

    const drops = await call(
      "PUT",
      "/wikis/elden/relation-types/Drops",
      ADMIN,
      {
        label: "drops",
        inverseLabel: "dropped by",
      },
    );
    expect(drops.status, await drops.clone().text()).toBe(200);
    expect(await json(drops)).toMatchObject({
      created: true,
      data: { slug: "drops", inverseLabel: "dropped by" },
    });

    const rival = await json(
      await call("PUT", "/wikis/elden/relation-types/rival-of", ADMIN, {
        label: "rival of",
      }),
    );
    expect(rival.data.inverseLabel).toBe("rival of");

    const renamed = await json(
      await call("PUT", "/wikis/elden/relation-types/drops", ADMIN, {
        label: "drops",
        inverseLabel: "dropped by boss",
      }),
    );
    expect(renamed).toMatchObject({
      created: false,
      data: { inverseLabel: "dropped by boss" },
    });
    await call("PUT", "/wikis/elden/relation-types/drops", ADMIN, {
      label: "drops",
      inverseLabel: "dropped by",
    });

    const list = await json(
      await call("GET", "/wikis/elden/relation-types", null),
    );
    expect(list.data.map((t: { slug: string }) => t.slug)).toEqual([
      "drops",
      "rival-of",
    ]);
  });

  it("types belong to their wiki", async () => {
    const other = await json(
      await call("GET", "/wikis/poke/relation-types", null),
    );
    expect(other.data).toEqual([]);
    expect((await call("GET", "/wikis/nope/relation-types", null)).status).toBe(
      404,
    );
  });
});

describe("relations of a page", () => {
  it("the team sets them; both pages show their side in their own words", async () => {
    const res = await call(
      "PUT",
      "/wikis/elden/pages/margit/relations",
      EDITOR,
      {
        relations: [
          { type: "drops", to: "Talisman Pouch" },
          { type: "drops", to: "talisman-pouch" }, // the same target, written another way
          { type: "rival-of", to: "Godrick" },
          { type: "drops", to: "Golden Seed" }, // no page yet: valid, like a [[link]]
        ],
      },
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await json(res)).relations.out).toHaveLength(3);

    const margit = await json(
      await call("GET", "/wikis/elden/pages/margit", null),
    );
    expect(margit.relations.out).toEqual([
      { type: "drops", label: "drops", page: "golden-seed" },
      { type: "drops", label: "drops", page: "talisman-pouch" },
      { type: "rival-of", label: "rival of", page: "godrick" },
    ]);
    expect(margit.relations.in).toEqual([]);
    // Links and relations are separate: the [[link]] is still a backlink of its own.
    expect(margit.backlinks).toEqual([]);

    const pouch = await json(
      await call("GET", "/wikis/elden/pages/talisman-pouch", null),
    );
    expect(pouch.relations.in).toEqual([
      { type: "drops", label: "dropped by", page: "margit" },
    ]);
  });

  it("a save replaces the page's relations; an empty list clears them", async () => {
    await call("PUT", "/wikis/elden/pages/godrick/relations", EDITOR, {
      relations: [{ type: "drops", to: "Talisman Pouch" }],
    });
    const replaced = await json(
      await call("PUT", "/wikis/elden/pages/godrick/relations", EDITOR, {
        relations: [{ type: "rival-of", to: "Margit" }],
      }),
    );
    expect(replaced.relations.out).toEqual([
      { type: "rival-of", label: "rival of", page: "margit" },
    ]);
    // Godrick's incoming side (Margit's rival-of) is untouched by Godrick's own save.
    expect(replaced.relations.in).toEqual([
      { type: "rival-of", label: "rival of", page: "margit" },
    ]);

    const cleared = await json(
      await call("PUT", "/wikis/elden/pages/godrick/relations", EDITOR, {
        relations: [],
      }),
    );
    expect(cleared.relations.out).toEqual([]);
  });

  it("refuses undeclared types, self-relations, missing pages and too many relations", async () => {
    const unknown = await call(
      "PUT",
      "/wikis/elden/pages/margit/relations",
      EDITOR,
      {
        relations: [
          { type: "evolves-into", to: "X" },
          { type: "drops", to: "Y" },
        ],
      },
    );
    expect(unknown.status).toBe(400);
    expect((await json(unknown)).unknownTypes).toEqual(["evolves-into"]);

    const self = await call(
      "PUT",
      "/wikis/elden/pages/margit/relations",
      EDITOR,
      {
        relations: [{ type: "rival-of", to: "Margit" }],
      },
    );
    expect(self.status).toBe(400);

    const noPage = await call(
      "PUT",
      "/wikis/elden/pages/nobody/relations",
      EDITOR,
      { relations: [] },
    );
    expect(noPage.status).toBe(404);

    const tooMany = await call(
      "PUT",
      "/wikis/elden/pages/margit/relations",
      EDITOR,
      {
        relations: Array.from(
          { length: MAX_RELATIONS_PER_PAGE + 1 },
          (_, i) => ({ type: "drops", to: `item ${i}` }),
        ),
      },
    );
    // Over the cap fails the body's schema: the engine answers 422, as for any invalid body.
    expect(tooMany.status).toBe(422);

    // None of those touched what Margit had.
    const margit = await json(
      await call("GET", "/wikis/elden/pages/margit", null),
    );
    expect(margit.relations.out).toHaveLength(3);
  });

  it("readers and anonymous users cannot set relations; a locked page is admin only", async () => {
    const body = { relations: [{ type: "drops", to: "Rune" }] };
    expect(
      (await call("PUT", "/wikis/elden/pages/margit/relations", READER, body))
        .status,
    ).toBe(403);
    expect(
      (await call("PUT", "/wikis/elden/pages/margit/relations", null, body))
        .status,
    ).toBe(401);

    await client.exec(
      `UPDATE wiki_pages SET protection = 'locked' WHERE slug = 'talisman-pouch'`,
    );
    expect(
      (
        await call(
          "PUT",
          "/wikis/elden/pages/talisman-pouch/relations",
          EDITOR,
          body,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "PUT",
          "/wikis/elden/pages/talisman-pouch/relations",
          ADMIN,
          body,
        )
      ).status,
    ).toBe(200);
    await call("PUT", "/wikis/elden/pages/talisman-pouch/relations", ADMIN, {
      relations: [],
    });
    await client.exec(
      `UPDATE wiki_pages SET protection = 'open' WHERE slug = 'talisman-pouch'`,
    );
  });
});

describe("the wiki's graph", () => {
  it("lists edges, filtered by type or by a page on either side, in pages", async () => {
    const all = await json(await call("GET", "/wikis/elden/relations", null));
    expect(all.data).toEqual([
      { from: "margit", type: "drops", to: "golden-seed" },
      { from: "margit", type: "drops", to: "talisman-pouch" },
      { from: "margit", type: "rival-of", to: "godrick" },
    ]);
    expect(all.hasMore).toBe(false);

    const rivals = await json(
      await call("GET", "/wikis/elden/relations?type=rival-of", null),
    );
    expect(rivals.data).toEqual([
      { from: "margit", type: "rival-of", to: "godrick" },
    ]);

    const aroundPouch = await json(
      await call("GET", "/wikis/elden/relations?page=Talisman%20Pouch", null),
    );
    expect(aroundPouch.data).toEqual([
      { from: "margit", type: "drops", to: "talisman-pouch" },
    ]);

    const first = await json(
      await call("GET", "/wikis/elden/relations?limit=2", null),
    );
    expect(first.data).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    const rest = await json(
      await call("GET", "/wikis/elden/relations?limit=2&offset=2", null),
    );
    expect(rest.data).toHaveLength(1);
    expect(rest.hasMore).toBe(false);
  });
});

describe("deleting a type", () => {
  it("is refused while pages use it, and works once they do not", async () => {
    expect(
      (await call("DELETE", "/wikis/elden/relation-types/drops", EDITOR))
        .status,
    ).toBe(403);

    const inUse = await call(
      "DELETE",
      "/wikis/elden/relation-types/drops",
      ADMIN,
    );
    expect(inUse.status).toBe(409);
    expect((await json(inUse)).relations).toBe(2);

    await call("PUT", "/wikis/elden/pages/margit/relations", EDITOR, {
      relations: [{ type: "rival-of", to: "Godrick" }],
    });
    const gone = await call(
      "DELETE",
      "/wikis/elden/relation-types/drops",
      ADMIN,
    );
    expect(gone.status, await gone.clone().text()).toBe(200);
    expect(
      (await call("DELETE", "/wikis/elden/relation-types/drops", ADMIN)).status,
    ).toBe(404);
  });
});

describe("what existed before", () => {
  it("a wiki with no relation types answers pages exactly as before, plus empty relations", async () => {
    await call("PUT", "/wikis/poke/pages/pikachu", EDITOR, {
      content: "Evolves into [[Raichu]].",
    });
    const page = await json(
      await call("GET", "/wikis/poke/pages/pikachu", null),
    );
    expect(page.content).toBe("Evolves into [[Raichu]].");
    expect(page.relations).toEqual({ out: [], in: [] });
    const wanted = await json(await call("GET", "/wikis/poke/wanted", null));
    expect(wanted.data).toEqual([{ slug: "raichu", links: 1 }]);
  });
});
