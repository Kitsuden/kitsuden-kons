/**
 * kon-wiki: a write reaches the page with the stored slug
 * ============================================================================
 *
 * An import keeps slugs such as `veterans_prosthesis`. Reads found them, but the
 * save normalised the slug first and created `veterans-prosthesis` beside it.
 * Against PGlite with the kon's migrations.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { respondError } from "@kitsuden/engine";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { createKonWiki } from "../../kons/kon-wiki/index";
import { registerWikiPolicy } from "../../kons/kon-wiki/wiki.policy";

const ADMIN = { id: "u-admin", role: "admin" };

let client: PGlite;
let app: Hono;

const put = async (slug: string, content: string) => {
  const res = await app.request(`/wikis/items/pages/${slug}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const slugs = async () =>
  (await client.query<{ slug: string }>("SELECT slug FROM wiki_pages ORDER BY slug")).rows.map(
    (r) => r.slug
  );

beforeAll(async () => {
  client = new PGlite();
  const dir = join(__dirname, "../../kons/kon-wiki/migrations");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    await client.exec(readFileSync(join(dir, f), "utf8"));
  }
  const requireAuth = async (_c: any, next: any) => next();
  const ctx = createTestKonContext({ db: { instance: drizzle(client) } as any, auth: { requireAuth } as any });
  app = new Hono();
  app.onError((err, c) => respondError(c, err));
  app.use("*", async (c, next) => {
    c.set("user" as never, ADMIN as never);
    await next();
  });
  app.route("/", createKonWiki(ctx));
  registerWikiPolicy();

  await client.exec(`
    INSERT INTO wikis (id, slug, title) VALUES ('w1', 'items', 'Items');
    INSERT INTO wiki_pages (id, wiki_id, slug, title, current_revision)
      VALUES ('p1', 'w1', 'veterans_prosthesis', 'Veteran''s Prosthesis', 1);
    INSERT INTO wiki_revisions (id, page_id, number, content)
      VALUES ('r1', 'p1', 1, 'old');
  `);
});

afterAll(async () => {
  await client?.close();
});

describe("PUT /wikis/:wiki/pages/:slug", () => {
  it("saves over the stored slug instead of creating a normalised copy", async () => {
    const { status, body } = await put("veterans_prosthesis", "new");
    expect(status).toBe(200);
    expect(body.revision).toBe(2);
    expect(body.data.slug).toBe("veterans_prosthesis");
    expect(await slugs()).toEqual(["veterans_prosthesis"]);
  });

  it("a slug nobody has is still normalised on creation", async () => {
    const { status, body } = await put("New_Page", "hello");
    expect(status).toBe(200);
    expect(body.data.slug).toBe("new-page");
    // …and the same spelling finds it again.
    expect((await put("New_Page", "hello again")).body.revision).toBe(2);
    expect(await slugs()).toEqual(["new-page", "veterans_prosthesis"]);
  });
});
