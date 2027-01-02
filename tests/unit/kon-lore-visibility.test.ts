/**
 * kon-lore 0.2 over HTTP, on PGlite: who reads what, search, and a world as one file
 * ============================================================================
 *
 * A world with a secret in it (a team-only mother, a draft regent, a team-only cult, a team-only
 * relation between two public people, a team-only event) read by a visitor, a signed-in reader,
 * a narrowly scoped agent and the team. What a visitor gets must not say the secret exists: not
 * in a list, a count, a relation, the graph, the timeline or an exported file.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { respondError } from "@kitsuden/engine";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { createKonLore } from "../../kons/kon-lore/index";
import { searchQuery } from "../../kons/kon-lore/lore.engine";
import { registerLorePolicy } from "../../kons/kon-lore/lore.policy";

const ADMIN = { id: "u-admin", role: "admin" };
const EDITOR = { id: "u-editor", role: "editor" };
const READER = { id: "u-reader", role: "user" };
/** An agent that may read one entity and nothing else: not the team. */
const AGENT_READS = { id: "agent-1", role: "agent", scopes: ["kon:lore:get-entity"] };

let client: PGlite;
let app: Hono;

type Who = object | null;

async function call(method: string, route: string, who: Who, body?: unknown) {
  const res = await app.request(route, {
    method,
    headers: {
      "content-type": "application/json",
      ...(who ? { "x-test-user": JSON.stringify(who) } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

const W = "/worlds/veil";
/** Names that only the team may ever read. */
const SECRETS = /maelis|regent|cult|pact|hidden hand|blood feud/i;

const slugs = (docs: { slug: string }[]) => docs.map((d) => d.slug).sort();

beforeAll(async () => {
  client = new PGlite();
  for (const kon of ["kon-wiki", "kon-maps", "kon-lore"]) {
    const dir = join(__dirname, "../../kons", kon, "migrations");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
      await client.exec(readFileSync(join(dir, f), "utf8"));
    }
  }
  await client.exec(`
    INSERT INTO wikis (id, slug, title) VALUES ('w1', 'veil', 'Veil');
    INSERT INTO wiki_pages (id, wiki_id, slug, title, current_revision) VALUES ('p-ysolde', 'w1', 'ysolde', 'Ysolde', 1);
  `);

  const requireAuth = async (c: any, next: any) => (c.get("user") ? next() : c.json({ error: "Unauthorized" }, 401));
  const ctx = createTestKonContext({ db: { instance: drizzle(client) } as any, auth: { requireAuth } as any });
  app = new Hono();
  app.onError((err, c) => respondError(c, err));
  app.use("*", async (c, next) => {
    const raw = c.req.header("x-test-user");
    c.set("user" as never, (raw ? JSON.parse(raw) : null) as never);
    await next();
  });
  app.route("/", createKonLore(ctx));

  const ok = async (route: string, who: Who, body: unknown) => {
    const res = await call("POST", route, who, body);
    if (res.status !== 201) throw new Error(`${route}: ${res.status} ${res.text}`);
    return res.body.data;
  };
  await ok("/worlds", ADMIN, {
    name: "Veil",
    calendar: {
      months: [
        { name: "Thaw", days: 30 },
        { name: "Frostfall", days: 28 },
      ],
      eras: [{ slug: "ta", name: "Third Age", abbreviation: "TA", startYear: 1 }],
    },
  });
  const entity = (body: object) => ok(`${W}/entities`, EDITOR, body);
  await entity({
    type: "character",
    name: "Ysolde",
    summary: "Queen of the river court.",
    fields: { aliases: ["The Heron"] },
    wikiPage: { wiki: "veil", page: "ysolde" },
  });
  await entity({ type: "character", name: "Corin", summary: "A ferryman." });
  await entity({ type: "place", name: "Saltmarsh", summary: "A town on the flats." });
  await entity({ type: "character", name: "Maelis", summary: "The queen's true mother.", visibility: "team" });
  await entity({ type: "character", name: "Regent", summary: "Not written yet.", draft: true });
  await entity({ type: "faction", name: "Cult", summary: "It wants the river.", visibility: "team" });

  const relate = (body: object) => ok(`${W}/relations`, EDITOR, body);
  await relate({ type: "leader-of", from: "ysolde", to: "saltmarsh" });
  // Public itself, but one end is team-only: it would give the mother away.
  await relate({ type: "child-of", from: "ysolde", to: "maelis" });
  await relate({ type: "member-of", from: "ysolde", to: "cult" });
  // Both ends public, the relation kept to the team.
  await relate({ type: "enemy-of", from: "ysolde", to: "corin", note: "A blood feud.", visibility: "team" });

  const event = (body: object) => ok(`${W}/timeline`, EDITOR, body);
  await event({
    title: "The coronation",
    start: { era: "ta", year: 60, month: "Thaw", day: 20 },
    entities: [
      { entity: "ysolde", role: "crowned" },
      { entity: "maelis", role: "hidden hand" },
    ],
  });
  await event({ title: "The pact", start: { year: 61 }, entities: [{ entity: "ysolde" }], visibility: "team" });
});

beforeEach(() => registerLorePolicy());

afterAll(async () => {
  await client?.close();
});

describe("who reads what", () => {
  it("a list and its total hold only what the caller reads", async () => {
    for (const who of [null, READER, AGENT_READS]) {
      const res = await call("GET", `${W}/entities`, who);
      expect(res.status).toBe(200);
      expect(slugs(res.body.docs)).toEqual(["corin", "saltmarsh", "ysolde"]);
      expect(res.body.total).toBe(3);
      expect(res.text).not.toMatch(SECRETS);
    }
    const team = await call("GET", `${W}/entities`, EDITOR);
    expect(team.body.total).toBe(6);
    expect(team.body.docs.find((d: { slug: string }) => d.slug === "maelis")).toMatchObject({ visibility: "team", draft: false });
    expect(team.body.docs.find((d: { slug: string }) => d.slug === "regent")).toMatchObject({ visibility: "public", draft: true });

    const hidden = await call("GET", `${W}/entities?hidden=true`, EDITOR);
    expect(slugs(hidden.body.docs)).toEqual(["cult", "maelis", "regent"]);
    // `hidden` is the team's filter: a visitor asking for it still gets nothing hidden.
    const asked = await call("GET", `${W}/entities?hidden=true`, null);
    expect(asked.body.total).toBe(3);
    expect(asked.text).not.toMatch(SECRETS);
  });

  it("a team-only entity or a draft is a 404 outside the team", async () => {
    for (const slug of ["maelis", "regent", "cult"]) {
      for (const who of [null, READER, AGENT_READS]) {
        expect((await call("GET", `${W}/entities/${slug}`, who)).status).toBe(404);
        expect((await call("GET", `${W}/entities/${slug}/graph`, who)).status).toBe(404);
      }
      expect((await call("GET", `${W}/entities/${slug}`, EDITOR)).status).toBe(200);
    }
  });

  it("a relation shows only when it is public and so is the other end", async () => {
    const visitor = await call("GET", `${W}/entities/ysolde`, null);
    expect(visitor.status).toBe(200);
    expect(visitor.body.relations.map((r: { type: string }) => r.type)).toEqual(["leader-of"]);
    expect(visitor.text).not.toMatch(SECRETS);

    const team = await call("GET", `${W}/entities/ysolde`, EDITOR);
    expect(team.body.relations.map((r: { type: string }) => r.type).sort()).toEqual(["child-of", "enemy-of", "leader-of", "member-of"]);
    expect(team.body.relations.find((r: { type: string }) => r.type === "enemy-of")).toMatchObject({ visibility: "team", note: "A blood feud." });

    // From the public end of a team-only relation there is nothing either.
    const corin = await call("GET", `${W}/entities/corin`, null);
    expect(corin.body.relations).toEqual([]);
  });

  it("the graph walks only what the caller reads", async () => {
    const visitor = await call("GET", `${W}/entities/ysolde/graph?depth=3`, null);
    expect(visitor.status).toBe(200);
    expect(slugs(visitor.body.nodes)).toEqual(["saltmarsh", "ysolde"]);
    expect(visitor.body.edges).toHaveLength(1);
    expect(visitor.body.truncated).toBe(false);
    expect(visitor.text).not.toMatch(SECRETS);

    const team = await call("GET", `${W}/entities/ysolde/graph?depth=3`, EDITOR);
    expect(slugs(team.body.nodes)).toEqual(["corin", "cult", "maelis", "saltmarsh", "ysolde"]);
    expect(team.body.edges).toHaveLength(4);
  });

  it("the counts of a world are of what the caller reads", async () => {
    const visitor = await call("GET", W, null);
    expect(visitor.body.counts).toEqual({
      entities: { character: 2, place: 1, faction: 0, item: 0, event: 0 },
      relations: 1,
      events: 1,
    });
    const team = await call("GET", W, EDITOR);
    expect(team.body.counts).toEqual({
      entities: { character: 4, place: 1, faction: 1, item: 0, event: 0 },
      relations: 4,
      events: 2,
    });
  });

  it("the timeline keeps team-only events and hidden entities from the public", async () => {
    const visitor = await call("GET", `${W}/timeline`, null);
    expect(visitor.body.docs.map((e: { title: string }) => e.title)).toEqual(["The coronation"]);
    expect(visitor.body.docs[0].entities).toEqual([expect.objectContaining({ slug: "ysolde", role: "crowned" })]);
    expect(visitor.body.hasMore).toBe(false);
    expect(visitor.text).not.toMatch(SECRETS);
    expect((await call("GET", `${W}/timeline?entity=maelis`, null)).status).toBe(404);

    const team = await call("GET", `${W}/timeline`, EDITOR);
    expect(team.body.docs.map((e: { title: string }) => e.title)).toEqual(["The coronation", "The pact"]);
    expect(team.body.docs[0].entities.map((e: { slug: string }) => e.slug)).toEqual(["maelis", "ysolde"]);
    expect(team.body.docs[1].visibility).toBe("team");

    const pact = team.body.docs[1].id;
    expect((await call("GET", `${W}/timeline/${pact}`, null)).status).toBe(404);
    expect((await call("GET", `${W}/timeline/${pact}`, READER)).status).toBe(404);
    expect((await call("GET", `${W}/timeline/${pact}`, EDITOR)).status).toBe(200);
  });
});

describe("search", () => {
  it("builds a query from letters and digits only", () => {
    expect(searchQuery("Ysol mael")).toBe("ysol:* & mael:*");
    expect(searchQuery("  river's  (court) & !x | y:* ")).toBe("river:* & s:* & court:* & x:* & y:*");
    expect(searchQuery("Ñandú 3")).toBe("ñandú:* & 3:*");
    expect(searchQuery(" & | ! ( ) : * ")).toBeNull();
    expect(searchQuery("a b c d e f g h i j")?.split(" & ")).toHaveLength(8);
  });

  it("finds an entity by part of its name, by its summary and by an alias", async () => {
    const find = async (q: string, who: Who = null) => slugs((await call("GET", `${W}/entities?q=${encodeURIComponent(q)}`, who)).body.docs);
    expect(await find("sol")).toEqual(["ysolde"]); // inside the name
    expect(await find("river cou")).toEqual(["ysolde"]); // two words of the summary, each from its start
    expect(await find("heron")).toEqual(["ysolde"]); // an alias
    expect(await find("ferry")).toEqual(["corin"]);
    expect(await find("ferry town")).toEqual([]); // every word must be there
    expect(await find("50% _ \\")).toEqual([]);
    // What a visitor types never reaches a hidden entity.
    expect(await find("mother")).toEqual([]);
    expect(await find("mother", EDITOR)).toEqual(["maelis"]);
    const res = await call("GET", `${W}/entities?q=${encodeURIComponent("ysolde' OR 1=1 --")}`, null);
    expect(res.status).toBe(200);
  });
});

describe("a world as one file", () => {
  it("a visitor's file holds only what is public", async () => {
    const res = await call("GET", `${W}/export`, null);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ format: "kitsuden-lore", version: 1, world: { slug: "veil", name: "Veil" } });
    expect(slugs(res.body.entities)).toEqual(["corin", "saltmarsh", "ysolde"]);
    expect(res.body.relations).toEqual([{ type: "leader-of", from: "ysolde", to: "saltmarsh", note: "", visibility: "public" }]);
    expect(res.body.events).toHaveLength(1);
    expect(res.body.events[0].entities).toEqual([{ entity: "ysolde", role: "crowned" }]);
    expect(res.text).not.toMatch(SECRETS);
    expect((await call("GET", "/worlds/nowhere/export", null)).status).toBe(404);
  });

  it("only an admin imports; the copy exports the same file", async () => {
    const file = (await call("GET", `${W}/export`, EDITOR)).body;
    expect(file.entities).toHaveLength(6);
    expect(file.relations).toHaveLength(4);
    expect(file.events).toHaveLength(2);
    expect(file.entities.find((e: { slug: string }) => e.slug === "ysolde").wikiPage).toEqual({ wiki: "veil", page: "ysolde" });
    expect(file.events[0].start).toEqual({ year: 60, month: 1, day: 20 });

    const copy = { ...file, world: { ...file.world, slug: "veil-copy" } };
    expect((await call("POST", "/worlds/import", null, copy)).status).toBe(401);
    expect((await call("POST", "/worlds/import", READER, copy)).status).toBe(403);
    expect((await call("POST", "/worlds/import", EDITOR, copy)).status).toBe(403);

    const imported = await call("POST", "/worlds/import", ADMIN, copy);
    expect(imported.status, imported.text).toBe(201);
    expect(imported.body.data.slug).toBe("veil-copy");
    expect(imported.body.counts).toEqual({ relationTypes: file.relationTypes.length, entities: 6, relations: 4, events: 2 });
    expect(imported.body.skippedLinks).toEqual([]);

    const again = (await call("GET", "/worlds/veil-copy/export", EDITOR)).body;
    expect(again).toEqual(copy);
    // The copy keeps the secret as well as the original does.
    const visitor = await call("GET", "/worlds/veil-copy/entities/ysolde", null);
    expect(visitor.body.relations.map((r: { type: string }) => r.type)).toEqual(["leader-of"]);
    expect((await call("GET", "/worlds/veil-copy/entities/maelis", null)).status).toBe(404);

    expect((await call("POST", "/worlds/import", ADMIN, copy)).status).toBe(409);
  });

  it("a file that is not valid writes nothing", async () => {
    const file = (await call("GET", `${W}/export`, EDITOR)).body;
    const into = (slug: string, change: object) => ({ ...file, world: { ...file.world, slug }, ...change });
    const refused = async (slug: string, change: object, reason: RegExp) => {
      const res = await call("POST", "/worlds/import", ADMIN, into(slug, change));
      expect(res.status, res.text).toBe(422);
      expect(res.text).toMatch(reason);
      expect((await call("GET", `/worlds/${slug}`, ADMIN)).status).toBe(404);
    };
    const [first, ...rest] = file.relations;
    await refused("broken-1", { relations: [{ ...first, to: "nobody" }, ...rest] }, /no entity \\?"nobody/);
    await refused("broken-2", { relations: [{ ...first, type: "rival-of" }] }, /no relation type/);
    // "member of" ends at a faction: a place is not one.
    await refused("broken-3", { relations: [{ type: "member-of", from: "ysolde", to: "saltmarsh" }] }, /does not relate/);
    await refused("broken-4", { events: [{ ...file.events[0], start: { year: 60, month: 2, day: 30 } }] }, /Frostfall has 28 days/);
    await refused("broken-5", { events: [{ ...file.events[0], entity: "ysolde" }] }, /not an event/);
    await refused(
      "broken-6",
      { entities: file.entities.map((e: { slug: string; fields: object }) => (e.slug === "saltmarsh" ? { ...e, fields: { species: "Human" } } : e)) },
      /fields not valid for a place/
    );
    await refused("broken-7", { entities: [...file.entities, file.entities[0]] }, /used twice/);
    expect((await call("POST", "/worlds/import", ADMIN, { ...file, version: 2 })).status).toBe(422);
  });

  it("a link this installation lacks is skipped and said", async () => {
    const file = (await call("GET", `${W}/export`, null)).body;
    const res = await call("POST", "/worlds/import", ADMIN, {
      ...file,
      world: { ...file.world, slug: "veil-elsewhere" },
      entities: file.entities.map((e: { slug: string }) =>
        e.slug === "corin" ? { ...e, wikiPage: { wiki: "veil", page: "corin" }, mapMarker: { map: "veil", marker: "mk-1" } } : e
      ),
    });
    expect(res.status, res.text).toBe(201);
    expect(res.body.skippedLinks).toEqual(["corin: wiki page veil/corin", "corin: map marker veil/mk-1"]);
    const corin = (await call("GET", "/worlds/veil-elsewhere/entities/corin", null)).body.data;
    expect(corin).toMatchObject({ wikiPage: null, mapMarker: null });
    const ysolde = (await call("GET", "/worlds/veil-elsewhere/entities/ysolde", null)).body.data;
    expect(ysolde.wikiPage).toMatchObject({ wiki: "veil", slug: "ysolde" });
  });
});

describe("changing who reads a row", () => {
  it("the team opens a relation, an entity and an event", async () => {
    const feud = (await call("GET", `${W}/entities/ysolde`, EDITOR)).body.relations.find((r: { type: string }) => r.type === "enemy-of");
    expect((await call("PATCH", `${W}/relations/${feud.id}`, null, { visibility: "public" })).status).toBe(401);
    expect((await call("PATCH", `${W}/relations/${feud.id}`, READER, { visibility: "public" })).status).toBe(403);
    expect((await call("PATCH", `${W}/relations/not-a-uuid`, EDITOR, { visibility: "public" })).status).toBe(404);
    const opened = await call("PATCH", `${W}/relations/${feud.id}`, EDITOR, { visibility: "public" });
    expect(opened.status, opened.text).toBe(200);
    expect(opened.body.data).toEqual({ id: feud.id, note: "A blood feud.", visibility: "public" });
    expect((await call("GET", `${W}/entities/corin`, null)).body.relations.map((r: { type: string }) => r.type)).toEqual(["enemy-of"]);

    expect((await call("PATCH", `${W}/entities/regent`, EDITOR, { draft: false })).body.data.draft).toBe(false);
    expect((await call("GET", `${W}/entities/regent`, null)).status).toBe(200);

    // Opening the mother opens the relation that was only waiting for her.
    expect((await call("PATCH", `${W}/entities/maelis`, EDITOR, { visibility: "public" })).status).toBe(200);
    const ysolde = await call("GET", `${W}/entities/ysolde`, null);
    expect(ysolde.body.relations.map((r: { type: string }) => r.type).sort()).toEqual(["child-of", "enemy-of", "leader-of"]);

    const pact = (await call("GET", `${W}/timeline`, EDITOR)).body.docs.find((e: { title: string }) => e.title === "The pact");
    expect((await call("PATCH", `${W}/timeline/${pact.id}`, EDITOR, { visibility: "public" })).body.data.visibility).toBe("public");
    expect((await call("GET", `${W}/timeline`, null)).body.docs).toHaveLength(2);

    // And closes one again.
    expect((await call("PATCH", `${W}/entities/ysolde`, EDITOR, { visibility: "team" })).status).toBe(200);
    expect((await call("GET", `${W}/entities/ysolde`, null)).status).toBe(404);
    expect((await call("GET", W, null)).body.counts.relations).toBe(0);
  });

  it("a value that is not a visibility is a 422", async () => {
    expect((await call("PATCH", `${W}/entities/corin`, EDITOR, { visibility: "secret" })).status).toBe(422);
    expect((await call("POST", `${W}/entities`, EDITOR, { type: "item", name: "Bell", visibility: "gm" })).status).toBe(422);
  });
});
