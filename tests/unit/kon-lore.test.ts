/**
 * kon-lore over HTTP, on PGlite with the migrations of kon-lore, kon-wiki and kon-maps
 * ============================================================================
 *
 * Who may write what, typed fields and links to wiki pages and map markers, relations read from
 * either end and the graph, and the timeline on the world's calendar with its filters.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { respondError } from "@kitsuden/engine";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import manifest from "../../kons/kon-lore/kon.json" with { type: "json" };
import { createKonLore, kon } from "../../kons/kon-lore/index";
import { registerLorePolicy } from "../../kons/kon-lore/lore.policy";

const ADMIN = { id: "u-admin", role: "admin" };
const EDITOR = { id: "u-editor", role: "editor" };
const READER = { id: "u-reader", role: "user" };
const AGENT_ENTITIES = { id: "agent-1", role: "agent", scopes: ["kon:lore:create-entity"] };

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

const W = "/worlds/aldora";

beforeAll(async () => {
  client = new PGlite();
  for (const kon of ["kon-wiki", "kon-maps", "kon-lore"]) {
    const dir = join(__dirname, "../../kons", kon, "migrations");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
      await client.exec(readFileSync(join(dir, f), "utf8"));
    }
  }
  await client.exec(`
    INSERT INTO wikis (id, slug, title) VALUES ('w1', 'aldora', 'Aldora');
    INSERT INTO wiki_pages (id, wiki_id, slug, title, current_revision) VALUES ('p-ysolde', 'w1', 'queen-ysolde', 'Queen Ysolde', 1);
    INSERT INTO game_maps (id, slug, name, definition) VALUES ('m1', 'aldora', 'Aldora', '{"name":"Aldora","imageUrl":"/a.svg","aspectRatio":1.5,"layers":[{"id":"surface","name":"Surface"}]}');
    INSERT INTO map_markers (id, map_id, layer_id, category_id, x, y, title) VALUES ('mk-salt', 'm1', 'surface', 'town', 0.78, 0.62, 'Saltmarsh');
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
});

beforeEach(() => registerLorePolicy());

afterAll(async () => {
  await client?.close();
});

describe("worlds", () => {
  it("only an admin creates a world; it starts with the usual relation types", async () => {
    const body = {
      name: "Aldora",
      description: "A river kingdom.",
      calendar: {
        months: [
          { name: "Thaw", days: 30 },
          { name: "Frostfall", days: 28 },
          { name: "Deepwinter", days: 31 },
        ],
        eras: [
          { slug: "third-age", name: "Third Age", abbreviation: "TA", startYear: 1001 },
          { slug: "second-age", name: "Second Age", abbreviation: "SA", startYear: 1, endYear: 1000 },
        ],
      },
    };
    expect((await call("POST", "/worlds", null, body)).status).toBe(401);
    expect((await call("POST", "/worlds", READER, body)).status).toBe(403);
    expect((await call("POST", "/worlds", EDITOR, body)).status).toBe(403);
    expect((await call("POST", "/worlds", AGENT_ENTITIES, body)).status).toBe(403);

    const created = await call("POST", "/worlds", ADMIN, body);
    expect(created.status, created.text).toBe(201);
    expect(created.body.data.slug).toBe("aldora");

    const types = await call("GET", `${W}/relation-types`, null);
    expect(types.status).toBe(200);
    const childOf = types.body.data.find((t: { slug: string }) => t.slug === "child-of");
    expect(childOf).toMatchObject({ label: "child of", inverseLabel: "parent of", symmetric: false });
  });

  it("a taken slug is a 409, an inconsistent calendar a 422", async () => {
    expect((await call("POST", "/worlds", ADMIN, { name: "Aldora" })).status).toBe(409);
    const overlap = await call("POST", "/worlds", ADMIN, {
      name: "Elsewhere",
      calendar: {
        months: [{ name: "One", days: 10 }],
        eras: [
          { slug: "a", name: "A", startYear: 1, endYear: 50 },
          { slug: "b", name: "B", startYear: 40 },
        ],
      },
    });
    expect(overlap.status).toBe(422);
    expect(overlap.text).toMatch(/overlap/);
  });

  it("get-world gives the calendar with eras in order, and counts", async () => {
    const res = await call("GET", W, null);
    expect(res.status).toBe(200);
    expect(res.body.data.calendar.eras.map((e: { slug: string }) => e.slug)).toEqual(["second-age", "third-age"]);
    expect(res.body.counts.entities).toMatchObject({ character: 0, place: 0 });
    expect((await call("GET", "/worlds/nowhere", null)).status).toBe(404);
  });
});

describe("entities", () => {
  it("the team creates typed entities, linked to a wiki page and a map marker", async () => {
    const ysolde = { type: "character", name: "Queen Ysolde", fields: { species: "Human", status: "alive" } };
    expect((await call("POST", `${W}/entities`, null, ysolde)).status).toBe(401);
    expect((await call("POST", `${W}/entities`, READER, ysolde)).status).toBe(403);

    const created = await call("POST", `${W}/entities`, EDITOR, { ...ysolde, wikiPage: { wiki: "aldora", page: "queen-ysolde" } });
    expect(created.status, created.text).toBe(201);
    expect(created.body.data).toMatchObject({
      slug: "queen-ysolde",
      type: "character",
      fields: { species: "Human", status: "alive" },
      wikiPage: { id: "p-ysolde", wiki: "aldora", slug: "queen-ysolde", title: "Queen Ysolde" },
      mapMarker: null,
    });

    const town = await call("POST", `${W}/entities`, ADMIN, {
      type: "place",
      name: "Saltmarsh",
      fields: { kind: "town", population: 4000 },
      mapMarker: { map: "aldora", marker: "mk-salt" },
    });
    expect(town.status, town.text).toBe(201);
    expect(town.body.data.mapMarker).toMatchObject({ id: "mk-salt", map: "aldora", title: "Saltmarsh", x: 0.78 });

    // An agent with only the fine scope of this operation.
    const byAgent = await call("POST", `${W}/entities`, AGENT_ENTITIES, { type: "character", name: "King Aldric" });
    expect(byAgent.status, byAgent.text).toBe(201);

    for (const [type, name] of [
      ["faction", "The Tide Court"],
      ["item", "The Drowned Bell"],
      ["event", "The Flooding"],
      ["character", "Brannoc"],
      ["place", "Highwater"],
    ]) {
      const r = await call("POST", `${W}/entities`, EDITOR, { type, name });
      expect(r.status, r.text).toBe(201);
    }
  });

  it("refuses fields of another type, bad values, unknown links and taken slugs", async () => {
    const wrongField = await call("POST", `${W}/entities`, EDITOR, { type: "character", name: "X", fields: { population: 3 } });
    expect(wrongField.status).toBe(422);
    const badChoice = await call("POST", `${W}/entities`, EDITOR, { type: "faction", name: "Y", fields: { status: "alive" } });
    expect(badChoice.status).toBe(422);
    const badType = await call("POST", `${W}/entities`, EDITOR, { type: "dragon", name: "Z" });
    expect(badType.status).toBe(422);
    const noPage = await call("POST", `${W}/entities`, EDITOR, { type: "place", name: "Nowhere", wikiPage: { wiki: "aldora", page: "nowhere" } });
    expect(noPage.status).toBe(422);
    expect(noPage.text).toMatch(/no page/);
    const noMarker = await call("POST", `${W}/entities`, EDITOR, { type: "place", name: "Nowhere", mapMarker: { map: "aldora", marker: "nope" } });
    expect(noMarker.status).toBe(422);
    expect((await call("POST", `${W}/entities`, EDITOR, { type: "place", name: "Saltmarsh" })).status).toBe(409);
  });

  it("lists by type and name, with pages", async () => {
    const chars = await call("GET", `${W}/entities?type=character`, null);
    expect(chars.status).toBe(200);
    expect(chars.body.docs.map((e: { slug: string }) => e.slug)).toEqual(["brannoc", "king-aldric", "queen-ysolde"]);
    const q = await call("GET", `${W}/entities?q=salt`, null);
    expect(q.body.docs.map((e: { slug: string }) => e.slug)).toEqual(["saltmarsh"]);
    expect(q.body.docs[0].mapMarker).toMatchObject({ id: "mk-salt", map: "aldora", title: "Saltmarsh" });
    const page = await call("GET", `${W}/entities?limit=2&offset=0`, null);
    expect(page.body.docs).toHaveLength(2);
    expect(page.body.hasMore).toBe(true);
    expect(page.body.total).toBe(8);
    // `%` is a character, not a wildcard.
    expect((await call("GET", `${W}/entities?q=%25`, null)).body.docs).toEqual([]);
  });

  it("an update merges fields, keeps the type and can unlink", async () => {
    const res = await call("PATCH", `${W}/entities/queen-ysolde`, EDITOR, {
      fields: { status: null, occupation: "Queen", custom: { eyes: "grey" } },
      wikiPage: null,
    });
    expect(res.status, res.text).toBe(200);
    expect(res.body.data.fields).toEqual({ species: "Human", occupation: "Queen", custom: { eyes: "grey" } });
    expect(res.body.data.wikiPage).toBeNull();
    expect((await call("PATCH", `${W}/entities/queen-ysolde`, EDITOR, { type: "place" })).status).toBe(422);
    expect((await call("PATCH", `${W}/entities/queen-ysolde`, EDITOR, { fields: { population: 1 } })).status).toBe(422);
    expect((await call("PATCH", `${W}/entities/queen-ysolde`, READER, { name: "Nope" })).status).toBe(403);
    // Put the link back for the site-like reads below.
    expect((await call("PATCH", `${W}/entities/queen-ysolde`, EDITOR, { wikiPage: { wiki: "aldora", page: "queen-ysolde" } })).status).toBe(200);
  });

  it("a deleted wiki page reads back as missing", async () => {
    await client.exec(`INSERT INTO wiki_pages (id, wiki_id, slug, title, current_revision) VALUES ('p-gone', 'w1', 'gone', 'Gone', 1)`);
    expect((await call("PATCH", `${W}/entities/brannoc`, EDITOR, { wikiPage: { wiki: "aldora", page: "gone" } })).status).toBe(200);
    await client.exec(`DELETE FROM wiki_pages WHERE id = 'p-gone'`);
    const res = await call("GET", `${W}/entities/brannoc`, null);
    expect(res.body.data.wikiPage).toEqual({ id: "p-gone", missing: true });
  });
});

describe("relations and the graph", () => {
  it("a relation reads with its label from one end and its inverse from the other", async () => {
    const r = await call("POST", `${W}/relations`, EDITOR, { type: "child-of", from: "queen-ysolde", to: "king-aldric" });
    expect(r.status, r.text).toBe(201);
    expect(r.body.data).toMatchObject({ type: "child-of", label: "child of", from: { slug: "queen-ysolde" }, to: { slug: "king-aldric" } });

    const ysolde = await call("GET", `${W}/entities/queen-ysolde`, null);
    expect(ysolde.body.relations).toEqual([
      expect.objectContaining({ type: "child-of", direction: "out", label: "child of", entity: expect.objectContaining({ slug: "king-aldric" }) }),
    ]);
    const aldric = await call("GET", `${W}/entities/king-aldric`, null);
    expect(aldric.body.relations).toEqual([
      expect.objectContaining({ direction: "in", label: "parent of", entity: expect.objectContaining({ slug: "queen-ysolde" }) }),
    ]);
  });

  it("checks the entity types a relation type allows, self-relations and duplicates", async () => {
    const itemMember = await call("POST", `${W}/relations`, EDITOR, { type: "member-of", from: "the-drowned-bell", to: "the-tide-court" });
    expect(itemMember.status).toBe(422);
    expect(itemMember.text).toMatch(/cannot start at a item/);
    expect((await call("POST", `${W}/relations`, EDITOR, { type: "enemy-of", from: "brannoc", to: "brannoc" })).status).toBe(422);
    expect((await call("POST", `${W}/relations`, EDITOR, { type: "no-such", from: "brannoc", to: "king-aldric" })).status).toBe(422);
    expect((await call("POST", `${W}/relations`, EDITOR, { type: "enemy-of", from: "brannoc", to: "nobody" })).status).toBe(422);
    expect((await call("POST", `${W}/relations`, READER, { type: "enemy-of", from: "brannoc", to: "king-aldric" })).status).toBe(403);

    // A symmetric relation is one row per pair, whichever order it comes in.
    expect((await call("POST", `${W}/relations`, EDITOR, { type: "enemy-of", from: "brannoc", to: "king-aldric" })).status).toBe(201);
    expect((await call("POST", `${W}/relations`, EDITOR, { type: "enemy-of", from: "king-aldric", to: "brannoc" })).status).toBe(409);
    const brannoc = await call("GET", `${W}/entities/brannoc`, null);
    expect(brannoc.body.relations.map((r: { label: string }) => r.label)).toEqual(["enemy of"]);

    for (const [type, from, to] of [
      ["member-of", "queen-ysolde", "the-tide-court"],
      ["located-in", "the-tide-court", "highwater"],
      ["located-in", "the-drowned-bell", "saltmarsh"],
    ]) {
      const res = await call("POST", `${W}/relations`, EDITOR, { type, from, to });
      expect(res.status, res.text).toBe(201);
    }
  });

  it("returns nodes and edges up to N hops, filtered by relation type, both directions", async () => {
    const one = await call("GET", `${W}/entities/queen-ysolde/graph`, null);
    expect(one.status, one.text).toBe(200);
    expect(one.body.nodes.map((n: { slug: string; depth: number }) => [n.slug, n.depth])).toEqual([
      ["queen-ysolde", 0],
      ["king-aldric", 1],
      ["the-tide-court", 1],
    ]);
    expect(one.body.edges).toHaveLength(2);

    const two = await call("GET", `${W}/entities/queen-ysolde/graph?depth=2`, null);
    const slugs = two.body.nodes.map((n: { slug: string }) => n.slug);
    expect(slugs).toContain("brannoc");
    expect(slugs).toContain("highwater");
    expect(slugs).not.toContain("saltmarsh");
    const edge = two.body.edges.find((e: { type: string }) => e.type === "located-in");
    expect(edge).toMatchObject({ label: "located in", inverseLabel: "contains" });
    for (const e of two.body.edges) {
      expect(slugs.length).toBeGreaterThan(0);
      expect(two.body.nodes.some((n: { id: string }) => n.id === e.from)).toBe(true);
      expect(two.body.nodes.some((n: { id: string }) => n.id === e.to)).toBe(true);
    }

    const family = await call("GET", `${W}/entities/queen-ysolde/graph?depth=3&types=child-of`, null);
    expect(family.body.nodes.map((n: { slug: string }) => n.slug)).toEqual(["queen-ysolde", "king-aldric"]);
    expect((await call("GET", `${W}/entities/queen-ysolde/graph?depth=9`, null)).status).toBe(422);
  });

  it("relation types: admin-only upsert, no symmetric switch or delete while in use", async () => {
    const mentor = { label: "mentor of", inverseLabel: "student of", fromTypes: ["character"], toTypes: ["character"] };
    expect((await call("PUT", `${W}/relation-types/mentor-of`, EDITOR, mentor)).status).toBe(403);
    const created = await call("PUT", `${W}/relation-types/mentor-of`, ADMIN, mentor);
    expect(created.status, created.text).toBe(201);
    expect((await call("PUT", `${W}/relation-types/mentor-of`, ADMIN, { ...mentor, label: "teacher of" })).status).toBe(200);
    expect((await call("DELETE", `${W}/relation-types/mentor-of`, ADMIN)).status).toBe(204);

    expect((await call("PUT", `${W}/relation-types/enemy-of`, ADMIN, { label: "enemy of", symmetric: false })).status).toBe(409);
    expect((await call("PUT", `${W}/relation-types/enemy-of`, ADMIN, { label: "enemy of", fromTypes: ["faction"], toTypes: ["faction"] })).status).toBe(409);
    expect((await call("DELETE", `${W}/relation-types/enemy-of`, ADMIN)).status).toBe(409);
    expect((await call("PUT", `${W}/relation-types/odd`, ADMIN, { label: "a", inverseLabel: "b", symmetric: true })).status).toBe(422);
  });
});

describe("kon-wiki page relations (kon-wiki 1.4)", () => {
  const R = "/worlds/realm";

  beforeAll(async () => {
    // The tables of kon-wiki's 0005_relations.sql, for a kon-wiki older than 1.4 in this checkout.
    await client.exec(`
      CREATE TABLE IF NOT EXISTS wiki_relation_types (id TEXT PRIMARY KEY, wiki_id TEXT NOT NULL, slug TEXT NOT NULL,
        label TEXT NOT NULL, inverse_label TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS wiki_relations (id TEXT PRIMARY KEY, wiki_id TEXT NOT NULL, from_slug TEXT NOT NULL,
        type TEXT NOT NULL, to_slug TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
      INSERT INTO wikis (id, slug, title) VALUES ('w2', 'realm', 'Realm');
      INSERT INTO wiki_pages (id, wiki_id, slug, title, current_revision) VALUES
        ('pr-anna', 'w2', 'anna', 'Anna', 1), ('pr-bram', 'w2', 'bram', 'Bram', 1), ('pr-cora', 'w2', 'cora', 'Cora', 1);
      INSERT INTO wiki_relation_types (id, wiki_id, slug, label, inverse_label) VALUES
        ('rt-mentors', 'w2', 'mentors', 'mentors', 'mentored by'), ('rt-ally', 'w2', 'ally-of', 'ally of', 'ally of');
      INSERT INTO wiki_relations (id, wiki_id, from_slug, type, to_slug) VALUES
        ('wr-1', 'w2', 'anna', 'mentors', 'bram'),
        ('wr-2', 'w2', 'anna', 'mentors', 'cora'),
        ('wr-3', 'w2', 'bram', 'ally-of', 'anna');
    `);
    expect((await call("POST", "/worlds", ADMIN, { name: "Realm" })).status).toBe(201);
    for (const [name, page] of [["Anna", "anna"], ["Bram", "bram"], ["Dora", null]] as const) {
      const body = { type: "character", name, ...(page ? { wikiPage: { wiki: "realm", page } } : {}) };
      const res = await call("POST", `${R}/entities`, EDITOR, body);
      expect(res.status, res.text).toBe(201);
    }
    expect((await call("POST", `${R}/relations`, EDITOR, { type: "ally-of", from: "anna", to: "bram" })).status).toBe(201);
    expect((await call("POST", `${R}/relations`, EDITOR, { type: "sibling-of", from: "bram", to: "dora" })).status).toBe(201);
  });

  // The world goes with this block: the timeline block counts every row left at its end.
  afterAll(async () => {
    expect((await call("DELETE", R, ADMIN)).status).toBe(204);
  });

  it("get-entity lists the page relations between linked entities, once, marked as the wiki's", async () => {
    const anna = await call("GET", `${R}/entities/anna`, null);
    expect(anna.status, anna.text).toBe(200);
    // A symmetric pair is stored with the lower uuid first, so its direction is not fixed: read
    // the direction of the directed ones only.
    const symmetric = new Set(["ally of", "sibling of"]);
    const read = (r: { label: string; source: string; direction: string; entity: { slug: string } }) =>
      `${r.label} ${r.entity.slug} (${r.source}${symmetric.has(r.label) ? "" : `, ${r.direction}`})`;
    // `mentors cora` has no entity at the other end; `bram ally of anna` repeats the lore relation.
    expect(anna.body.relations.map(read)).toEqual(["ally of bram (lore)", "mentors bram (wiki, out)"]);
    expect(anna.body.relations[1].id).toBe("wiki:wr-1");

    const bram = await call("GET", `${R}/entities/bram`, null);
    expect(bram.body.relations.map(read)).toEqual([
      "ally of anna (lore)",
      "mentored by anna (wiki, in)",
      "sibling of dora (lore)",
    ]);
    // A wiki relation is edited in kon-wiki, not removed here.
    expect((await call("DELETE", `${R}/relations/wiki:wr-1`, EDITOR)).status).toBe(404);
  });

  it("the graph walks both kinds, and `types` filters either", async () => {
    const all = await call("GET", `${R}/entities/anna/graph?depth=2`, null);
    expect(all.status, all.text).toBe(200);
    expect(all.body.nodes.map((n: { slug: string }) => n.slug)).toEqual(["anna", "bram", "dora"]);
    expect(all.body.edges.map((e: { type: string; source: string }) => `${e.type}:${e.source}`).sort()).toEqual([
      "ally-of:lore",
      "mentors:wiki",
      "sibling-of:lore",
    ]);

    const mentors = await call("GET", `${R}/entities/anna/graph?depth=3&types=mentors`, null);
    expect(mentors.body.nodes.map((n: { slug: string }) => n.slug)).toEqual(["anna", "bram"]);
    expect(mentors.body.edges).toEqual([expect.objectContaining({ id: "wiki:wr-1", source: "wiki", label: "mentors", inverseLabel: "mentored by" })]);
  });
});

describe("the timeline", () => {
  let floodingId = "";

  it("adds events with era-relative dates, month names and the entities involved", async () => {
    const coronation = await call("POST", `${W}/timeline`, EDITOR, {
      title: "Coronation of Ysolde",
      start: { era: "third-age", year: 12, month: "Frostfall", day: 4 },
      entities: [
        { entity: "queen-ysolde", role: "crowned" },
        { entity: "highwater", role: "site" },
      ],
    });
    expect(coronation.status, coronation.text).toBe(201);
    expect(coronation.body.data.start).toMatchObject({ year: 1012, month: 2, day: 4, eraYear: 12, label: "4 Frostfall, 12 TA" });
    expect(coronation.body.data.entities.map((e: { slug: string; role: string }) => [e.slug, e.role])).toEqual([
      ["highwater", "site"],
      ["queen-ysolde", "crowned"],
    ]);

    const flooding = await call("POST", `${W}/timeline`, EDITOR, {
      title: "The Flooding",
      start: { era: "second-age", year: 990 },
      end: { era: "third-age", year: 2, month: 1 },
      entity: "the-flooding",
      entities: [{ entity: "saltmarsh" }],
    });
    expect(flooding.status, flooding.text).toBe(201);
    expect(flooding.body.data.entity).toMatchObject({ slug: "the-flooding" });
    floodingId = flooding.body.data.id;

    const birth = await call("POST", `${W}/timeline`, ADMIN, {
      title: "Birth of Ysolde",
      start: { year: 995, month: 3, day: 31 },
      entities: [{ entity: "queen-ysolde", role: "born" }],
    });
    expect(birth.status, birth.text).toBe(201);
    expect(birth.body.data.start.label).toBe("31 Deepwinter, 995 SA");
  });

  it("refuses dates the calendar does not have, an end before the start and unknown entities", async () => {
    const bad = (body: object) => call("POST", `${W}/timeline`, EDITOR, { title: "Bad", ...body });
    expect((await bad({ start: { year: 5, month: "Midsummer" } })).status).toBe(422);
    expect((await bad({ start: { year: 5, month: 2, day: 30 } })).status).toBe(422);
    expect((await bad({ start: { era: "fourth-age", year: 1 } })).status).toBe(422);
    expect((await bad({ start: { year: 10 }, end: { year: 9 } })).status).toBe(422);
    expect((await bad({ start: { year: 10 }, entities: [{ entity: "nobody" }] })).status).toBe(422);
    expect((await bad({ start: { year: 10 }, entity: "queen-ysolde" })).status).toBe(422);
    expect((await bad({ start: { year: 10 }, entities: [{ entity: "brannoc" }, { entity: "brannoc" }] })).status).toBe(422);
    expect((await call("POST", `${W}/timeline`, READER, { title: "X", start: { year: 1 } })).status).toBe(403);
  });

  it("lists in calendar order, by entity, by era and by year range", async () => {
    const all = await call("GET", `${W}/timeline`, null);
    expect(all.status, all.text).toBe(200);
    expect(all.body.docs.map((e: { title: string }) => e.title)).toEqual(["The Flooding", "Birth of Ysolde", "Coronation of Ysolde"]);

    const ysolde = await call("GET", `${W}/timeline?entity=queen-ysolde`, null);
    expect(ysolde.body.docs.map((e: { title: string }) => e.title)).toEqual(["Birth of Ysolde", "Coronation of Ysolde"]);
    // Named by `entity` (the event entity that tells it) also counts.
    const told = await call("GET", `${W}/timeline?entity=the-flooding`, null);
    expect(told.body.docs.map((e: { title: string }) => e.title)).toEqual(["The Flooding"]);

    // The Flooding spans both ages: it overlaps each.
    const third = await call("GET", `${W}/timeline?era=third-age`, null);
    expect(third.body.docs.map((e: { title: string }) => e.title)).toEqual(["The Flooding", "Coronation of Ysolde"]);
    const second = await call("GET", `${W}/timeline?era=second-age`, null);
    expect(second.body.docs.map((e: { title: string }) => e.title)).toEqual(["The Flooding", "Birth of Ysolde"]);
    const range = await call("GET", `${W}/timeline?from=994&to=996`, null);
    expect(range.body.docs.map((e: { title: string }) => e.title)).toEqual(["The Flooding", "Birth of Ysolde"]);

    const paged = await call("GET", `${W}/timeline?limit=1&offset=1`, null);
    expect(paged.body.docs.map((e: { title: string }) => e.title)).toEqual(["Birth of Ysolde"]);
    expect(paged.body.hasMore).toBe(true);
    expect((await call("GET", `${W}/timeline?era=fourth-age`, null)).status).toBe(404);
  });

  it("updates an event, and refuses a calendar its events no longer fit", async () => {
    const res = await call("PATCH", `${W}/timeline/${floodingId}`, EDITOR, { end: null, entities: [] });
    expect(res.status, res.text).toBe(200);
    expect(res.body.data.end).toBeNull();
    expect(res.body.data.entities).toEqual([]);
    expect((await call("GET", `${W}/timeline/${floodingId}`, null)).body.data.title).toBe("The Flooding");
    expect((await call("GET", `${W}/timeline/not-a-uuid`, null)).status).toBe(404);

    // Deepwinter 31 is used by the birth: a 30-day Deepwinter is refused.
    const shorter = await call("PUT", `${W}/calendar`, ADMIN, {
      months: [
        { name: "Thaw", days: 30 },
        { name: "Frostfall", days: 28 },
        { name: "Deepwinter", days: 30 },
      ],
      eras: [{ slug: "third-age", name: "Third Age", abbreviation: "TA", startYear: 1001 }],
    });
    expect(shorter.status).toBe(409);
    expect(shorter.text).toMatch(/Birth of Ysolde/);
    expect((await call("PUT", `${W}/calendar`, EDITOR, { months: [{ name: "A", days: 40 }] })).status).toBe(403);

    // Redrawing eras moves no event: years are absolute.
    const redrawn = await call("PUT", `${W}/calendar`, ADMIN, {
      months: [
        { name: "Thaw", days: 30 },
        { name: "Frostfall", days: 28 },
        { name: "Deepwinter", days: 31 },
      ],
      eras: [
        { slug: "old", name: "Old Days", startYear: 1, endYear: 1009 },
        { slug: "new", name: "New Days", abbreviation: "ND", startYear: 1010 },
      ],
    });
    expect(redrawn.status, redrawn.text).toBe(200);
    const coronation = (await call("GET", `${W}/timeline?entity=highwater`, null)).body.docs[0];
    expect(coronation.start).toMatchObject({ year: 1012, eraYear: 3, label: "4 Frostfall, 3 ND" });
  });

  it("deleting an entity removes its relations and its place in events", async () => {
    expect((await call("DELETE", `${W}/entities/queen-ysolde`, READER)).status).toBe(403);
    expect((await call("DELETE", `${W}/entities/queen-ysolde`, EDITOR)).status).toBe(204);
    const aldric = await call("GET", `${W}/entities/king-aldric`, null);
    expect(aldric.body.relations.map((r: { label: string }) => r.label)).toEqual(["enemy of"]);
    const coronation = (await call("GET", `${W}/timeline?entity=highwater`, null)).body.docs[0];
    expect(coronation.entities.map((e: { slug: string }) => e.slug)).toEqual(["highwater"]);

    // The event entity goes: the timeline event stays, without its link.
    expect((await call("DELETE", `${W}/entities/the-flooding`, EDITOR)).status).toBe(204);
    expect((await call("GET", `${W}/timeline/${floodingId}`, null)).body.data.entity).toBeNull();
  });

  it("a relation and an event are deleted by id; only an admin deletes the world", async () => {
    const brannoc = await call("GET", `${W}/entities/brannoc`, null);
    const relationId = brannoc.body.relations[0].id;
    expect((await call("DELETE", `${W}/relations/${relationId}`, EDITOR)).status).toBe(204);
    expect((await call("DELETE", `${W}/relations/${relationId}`, EDITOR)).status).toBe(404);
    expect((await call("DELETE", `${W}/timeline/${floodingId}`, EDITOR)).status).toBe(204);

    expect((await call("DELETE", W, EDITOR)).status).toBe(403);
    expect((await call("DELETE", W, ADMIN)).status).toBe(204);
    const left = await client.query<{ n: number }>(
      "SELECT (SELECT count(*) FROM lore_entities) + (SELECT count(*) FROM lore_events) + (SELECT count(*) FROM lore_relation_types) AS n"
    );
    expect(Number(left.rows[0].n)).toBe(0);
  });
});

describe("entity types and admin views", () => {
  it("lists the five types with their fields", async () => {
    const res = await call("GET", "/entity-types", null);
    expect(res.body.data.map((t: { type: string }) => t.type)).toEqual(["character", "place", "faction", "item", "event"]);
    const place = res.body.data.find((t: { type: string }) => t.type === "place");
    expect(place.fields.map((f: { name: string }) => f.name)).toContain("population");
  });

  it("the kon definition declares the same admin views as kon.json", () => {
    expect(kon.admin?.category).toBe(manifest.admin.category);
    expect(kon.admin?.views?.map((v) => [v.id, v.type, v.title])).toEqual(manifest.admin.views.map((v) => [v.id, v.type, v.title]));
  });
});
