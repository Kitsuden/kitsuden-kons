/**
 * kon-blog 2.4.0: who reads a post, RSS and sitemap, the newsletter per post, the game patch
 * ============================================================================
 *
 * Real SQL with PGlite (the harness of blog-editorial.test.ts), with the kon's own migrations
 * 0013-0015 on top, and kon-members' three tables as that kon creates them (only the columns
 * kon-blog reads).
 *
 *   · A members or paid post is cut at its first `paywall` block for a reader without access, on
 *     every public read, and the cut text is in no answer: not in `blocks`, `blocksHtml`,
 *     `content`, FAQ, BLUF, SEO, GEO, the list, the RSS item or the published event.
 *   · The team always gets the whole post.
 *   · `email_only` is not on the web; `emailMode`/`emailNewsletterId` travel in the event.
 *   · `POST /:id/email-test` announces one copy for the asker's own address.
 */

import { PGlite } from "@electric-sql/pglite";
import { resetAuthz } from "@kitsuden/engine";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { freeBlocks, gatePost, mayRead } from "../../kons/kon-blog/src/access";
import { registerBlogPolicy } from "../../kons/kon-blog/src/blog.policy";
import { cdata, xmlEscape } from "../../kons/kon-blog/src/feeds";
import { publishedEvent } from "../../kons/kon-blog/src/published-event";
import { createBlogRouter } from "../../kons/kon-blog/src/routes";
import { baseUrlFrom, postUrl, withoutTrailingSlashes } from "../../kons/kon-blog/src/sites";
import { publishDue } from "../../kons/kon-blog/src/workflow";
import { applyKonBlogMigration } from "./helpers/kon-blog-migration";

const ADMIN = "u-admin-0000000000000000000000";
const EDITOR = "u-editor-000000000000000000000";
const READER = "u-reader-000000000000000000000";
const PAYER = "u-payer-0000000000000000000000";
const PRO = "u-pro-000000000000000000000000";
const LAPSED = "u-lapsed-000000000000000000000";

const USERS: Record<string, Record<string, unknown> | null> = {
  anonymous: null,
  reader: { id: READER, role: "user", email: "reader@example.test" },
  payer: { id: PAYER, role: "user", email: "payer@example.test" },
  pro: { id: PRO, role: "user", email: "pro@example.test" },
  lapsed: { id: LAPSED, role: "user", email: "lapsed@example.test" },
  editor: { id: EDITOR, role: "editor", email: "editora@example.test" },
  admin: { id: ADMIN, role: "admin", email: "admin@example.test" },
  /** An agent outside the blog: not a reader, not the team. */
  agent: { id: "agent-1", role: "agent", scopes: ["content:edit"] },
  /** An agent with the whole blog: the team, but with no address of its own. */
  blogAgent: { id: "agent-2", role: "agent", scopes: ["blog:*"] },
};

const SITE = "https://site.example.test";

let client: PGlite;
let app: Hono;
const emitted: Array<{ name: string; payload: any }> = [];

async function request(who: keyof typeof USERS, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", "x-quien": who },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json, text, headers: res.headers };
}

async function insertPost(fields: Record<string, unknown>): Promise<string> {
  const row = { author_id: EDITOR, status: "published", published_at: new Date(Date.now() - 60_000), ...fields };
  const cols = Object.keys(row);
  const r = await client.query<{ id: string }>(
    `INSERT INTO blog_posts (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
    cols.map((c) => {
      const v = (row as Record<string, unknown>)[c];
      if (c === "content") return JSON.stringify(v);
      return v && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v;
    })
  );
  return r.rows[0]!.id;
}

/** A body with a free part, a wall, and a part behind it. */
const WALLED = [
  { id: "b1", type: "richtext", order: 0, data: { content: "Free intro FREEPART", format: "markdown" } },
  { id: "w", type: "paywall", order: 1, data: {} },
  { id: "b2", type: "richtext", order: 2, data: { content: "Behind the wall SECRETBODY", format: "markdown" } },
];
/** No wall: a reader without access sees none of it. */
const UNWALLED = [{ id: "b1", type: "richtext", order: 0, data: { content: "All of it SECRETBODY", format: "markdown" } }];

const GATED_EXTRAS = {
  excerpt: "The excerpt EXCERPTTEXT",
  faq_data: [{ q: "Question?", a: "Answer SECRETFAQ" }],
  bluf_text: "SECRETBLUF bottom line",
};

beforeAll(async () => {
  client = new PGlite();
  await client.exec(`
    CREATE TYPE blog_status AS ENUM ('draft','published','scheduled','archived');
    CREATE TABLE blog_posts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      title varchar(500) NOT NULL,
      slug varchar(500) NOT NULL UNIQUE,
      content jsonb, excerpt text, bluf_text text, faq_data jsonb, dataset_url text,
      meta_title varchar(70), meta_description varchar(170), og_image_id uuid,
      featured_image_focal_point jsonb,
      status blog_status NOT NULL DEFAULT 'draft',
      published_at timestamptz,
      author_id text NOT NULL,
      featured_image_id uuid, reading_time integer, seo_overrides jsonb, blocks jsonb,
      layout varchar(20) NOT NULL DEFAULT 'article',
      source jsonb,
      comments_enabled boolean NOT NULL DEFAULT true,
      locale varchar(5) NOT NULL DEFAULT 'es',
      translation_group_id uuid,
      search_vector tsvector,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE blog_posts_to_tags (post_id uuid NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE, tag_id uuid NOT NULL, PRIMARY KEY (post_id, tag_id));
    CREATE TABLE blog_posts_to_games (post_id uuid NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE, game_id uuid NOT NULL, PRIMARY KEY (post_id, game_id));
    CREATE TABLE blog_categories (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name varchar(200) NOT NULL, slug varchar(200) NOT NULL UNIQUE,
      description text, parent_id uuid REFERENCES blog_categories(id) ON DELETE SET NULL,
      display_order integer NOT NULL DEFAULT 0, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE blog_posts_to_categories (post_id uuid NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE, category_id uuid NOT NULL REFERENCES blog_categories(id) ON DELETE CASCADE, PRIMARY KEY (post_id, category_id));
    CREATE TABLE comments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), subject_type text, subject_id text, status text);
  `);
  await applyKonBlogMigration(client, "0012_body_in_blocks.sql");
  await applyKonBlogMigration(client, "0013_editorial_workflow.sql");
  await applyKonBlogMigration(client, "0014_sites_and_plans.sql");
  await applyKonBlogMigration(client, "0015_access_email_and_patch.sql");
  // Twice: the file is idempotent.
  await applyKonBlogMigration(client, "0015_access_email_and_patch.sql");
  await applyKonBlogMigration(client, "0011_revisions_and_preview_links.sql");
  await applyKonBlogMigration(client, "0016_preview_unsaved.sql");
  await client.exec(`
    CREATE TRIGGER blog_posts_search_trigger BEFORE INSERT OR UPDATE ON blog_posts
      FOR EACH ROW EXECUTE FUNCTION blog_posts_search_update();
  `);
  // kon-members' tables, with the columns kon-blog reads (kons/kon-members/members.schema.ts).
  await client.exec(`
    CREATE TABLE members (id text PRIMARY KEY, email text NOT NULL, auth_user_id text);
    CREATE TABLE member_tiers (id text PRIMARY KEY, slug text NOT NULL, name text NOT NULL, level integer NOT NULL DEFAULT 0, active boolean NOT NULL DEFAULT true);
    CREATE TABLE member_access (id text PRIMARY KEY, member_id text NOT NULL, tier_id text NOT NULL,
      starts_at timestamptz NOT NULL DEFAULT now(), ends_at timestamptz, revoked_at timestamptz);
    INSERT INTO member_tiers VALUES ('tier-free', 'free', 'Free', 0, true), ('tier-plus', 'plus', 'Plus', 1, true),
      ('tier-pro', 'pro', 'Pro', 2, true), ('tier-gone', 'gone', 'Gone', 3, false);
    INSERT INTO members VALUES ('m-reader', 'reader@example.test', '${READER}'), ('m-payer', 'payer@example.test', '${PAYER}'),
      ('m-pro', 'pro@example.test', '${PRO}'), ('m-lapsed', 'lapsed@example.test', '${LAPSED}');
    INSERT INTO member_access (id, member_id, tier_id, starts_at, ends_at, revoked_at) VALUES
      ('g1', 'm-reader', 'tier-free', now() - interval '1 day', NULL, NULL),
      ('g2', 'm-payer', 'tier-plus', now() - interval '1 day', NULL, NULL),
      ('g3', 'm-pro', 'tier-pro', now() - interval '1 day', NULL, NULL),
      ('g4', 'm-lapsed', 'tier-plus', now() - interval '30 days', now() - interval '1 day', NULL),
      ('g5', 'm-lapsed', 'tier-pro', now() - interval '30 days', NULL, now() - interval '1 hour'),
      ('g6', 'm-lapsed', 'tier-gone', now() - interval '30 days', NULL, NULL);
  `);
  const db = drizzle(client);

  const ctx = createTestKonContext({
    db: { instance: db } as any,
    auth: {
      requireAuth: async (c: any, next: any) => (c.get("user") ? next() : c.json({ error: "Unauthorized" }, 401)),
      optionalAuth: async (_c: any, next: any) => next(),
      usersById: async (ids: string[]) =>
        new Map(ids.filter((id) => id === EDITOR || id === ADMIN).map((id) => [id, { id, name: "Editora", image: null }])),
    } as any,
    cache: { get: async () => null, set: async () => {}, del: async () => {}, invalidate: async () => {} } as any,
    events: { emit: (name: string, payload: unknown) => emitted.push({ name, payload }) } as any,
    realtime: { broadcast: () => {} } as any,
    site: { publicUrl: async () => `${SITE}/` } as any,
  });

  app = new Hono();
  app.use("*", async (c, next) => {
    const u = USERS[c.req.header("x-quien") ?? "anonymous"];
    if (u) c.set("user" as never, u as never);
    await next();
  });
  app.route("/api/blog", createBlogRouter(ctx) as unknown as Hono);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(async () => {
  resetAuthz();
  registerBlogPolicy();
  emitted.length = 0;
  await client.exec("DELETE FROM blog_posts;");
});

/** Every public read of one post, by slug and id, for `who`. */
async function publicReads(who: keyof typeof USERS, id: string, slug: string) {
  return {
    bySlug: await request(who, "GET", `/api/blog/slug/${slug}`),
    byId: await request(who, "GET", `/api/blog/${id}`),
    list: await request(who, "GET", "/api/blog?limit=50"),
    seo: await request(who, "GET", `/api/blog/seo/${slug}`),
    geo: await request(who, "GET", `/api/blog/geo/${slug}`),
  };
}

const SECRETS = ["SECRETBODY", "SECRETFAQ", "SECRETBLUF"];
const leaks = (text: string) => SECRETS.filter((s) => text.includes(s));

describe("the cut (pure)", () => {
  it("follows the drawing order, not the array order", () => {
    const blocks = [
      { id: "late", type: "richtext", order: 5, data: { content: "drawn last" } },
      { id: "w", type: "paywall", order: 3, data: {} },
      { id: "early", type: "richtext", order: 1, data: { content: "drawn first" } },
    ];
    expect(freeBlocks(blocks).map((b: any) => b.id)).toEqual(["early"]);
    expect(freeBlocks(UNWALLED)).toEqual([]);
    expect(freeBlocks(null)).toEqual([]);
  });

  it("never mutates the post it cuts", () => {
    const post = { blocks: WALLED, content: "x", faqData: [1], blufText: "y" };
    const cut = gatePost(post, false);
    expect(cut.gated).toBe(true);
    expect(post.blocks).toHaveLength(3);
    expect(post.content).toBe("x");
  });

  it("an unknown access value is treated as paid, and a tier list is a list", () => {
    const anon = { editor: false, account: null };
    const someone = { editor: false, account: "x" };
    expect(mayRead({ access: "vip" }, someone, [])).toBe(false);
    expect(mayRead({ access: "vip" }, someone, [{ id: "t", level: 1 }])).toBe(true);
    expect(mayRead({ access: "members" }, anon, [])).toBe(false);
    expect(mayRead({ access: "paid", accessTierIds: ["a"] }, someone, [{ id: "b", level: 9 }])).toBe(false);
    expect(mayRead({ access: "paid", accessTierIds: ["a"] }, someone, [{ id: "a", level: 0 }])).toBe(true);
    // kon-members' tiers are hierarchical: a higher tier opens a post marked for a lower one.
    const levels = { plus: 1, pro: 2 };
    expect(mayRead({ access: "paid", accessTierIds: ["plus"] }, someone, [{ id: "pro", level: 2 }], levels)).toBe(true);
    expect(mayRead({ access: "paid", accessTierIds: ["pro"] }, someone, [{ id: "plus", level: 1 }], levels)).toBe(false);
    // A chosen tier that is gone has no level: only holding it would open the post.
    expect(mayRead({ access: "paid", accessTierIds: ["gone"] }, someone, [{ id: "pro", level: 2 }], levels)).toBe(false);
    expect(mayRead({ access: "paid" }, { editor: true, account: null }, [])).toBe(true);
  });
});

describe("a paid post with a paywall block", () => {
  it("the anonymous reader gets the free part, the excerpt and gated, and no secret anywhere", async () => {
    const id = await insertPost({ title: "Guide", slug: "paid-guide", access: "paid", blocks: WALLED, ...GATED_EXTRAS });
    const reads = await publicReads("anonymous", id, "paid-guide");
    for (const [route, r] of Object.entries(reads)) {
      expect(r.status, `${route}: ${r.text}`).toBe(200);
      expect(leaks(r.text), route).toEqual([]);
    }
    expect(reads.bySlug.body.gated).toBe(true);
    expect(reads.bySlug.body.access).toBe("paid");
    expect(reads.bySlug.body.blocks.map((b: any) => b.id)).toEqual(["b1"]);
    expect(reads.bySlug.body.blocksHtml).toContain("FREEPART");
    expect(reads.bySlug.body.excerpt).toContain("EXCERPTTEXT");
    expect(reads.byId.body.gated).toBe(true);
    expect(reads.list.body.docs[0].gated).toBe(true);
    expect(reads.list.body.docs[0].blocks.map((b: any) => b.id)).toEqual(["b1"]);
    expect(reads.seo.body.post.gated).toBe(true);
    expect(reads.seo.body.seo.jsonLd[0].isAccessibleForFree).toBe(false);
    expect(reads.geo.body.gated).toBe(true);
  });

  it("a signed-in reader with no paid grant (only the free tier) is still cut", async () => {
    const id = await insertPost({ title: "Guide", slug: "paid-guide", access: "paid", blocks: WALLED, ...GATED_EXTRAS });
    const reads = await publicReads("reader", id, "paid-guide");
    for (const r of Object.values(reads)) expect(leaks(r.text)).toEqual([]);
    expect(reads.bySlug.body.gated).toBe(true);
  });

  it("a reader with a live paid grant reads it all", async () => {
    const id = await insertPost({ title: "Guide", slug: "paid-guide", access: "paid", blocks: WALLED, ...GATED_EXTRAS });
    const reads = await publicReads("payer", id, "paid-guide");
    expect(reads.bySlug.body.gated).toBe(false);
    expect(reads.bySlug.body.blocksHtml).toContain("SECRETBODY");
    expect(reads.byId.body.gated).toBe(false);
    expect(reads.list.body.docs[0].gated).toBe(false);
    expect(reads.list.text).toContain("SECRETBODY");
    expect(reads.geo.body.gated).toBe(false);
  });

  it("an ended, revoked or inactive-tier grant opens nothing", async () => {
    const id = await insertPost({ title: "Guide", slug: "paid-guide", access: "paid", blocks: WALLED });
    const reads = await publicReads("lapsed", id, "paid-guide");
    for (const r of Object.values(reads)) expect(leaks(r.text)).toEqual([]);
    expect(reads.bySlug.body.gated).toBe(true);
  });

  it("with accessTierIds, those tiers and the ones above open it", async () => {
    await insertPost({ title: "Pro only", slug: "pro-only", access: "paid", access_tier_ids: ["tier-pro"], blocks: WALLED });
    expect((await request("payer", "GET", "/api/blog/slug/pro-only")).body.gated).toBe(true);
    expect((await request("pro", "GET", "/api/blog/slug/pro-only")).body.gated).toBe(false);
    // kon-members' tiers are hierarchical: a Pro reader is not shut out of a Plus post.
    await insertPost({ title: "Plus", slug: "plus-post", access: "paid", access_tier_ids: ["tier-plus"], blocks: WALLED });
    expect((await request("payer", "GET", "/api/blog/slug/plus-post")).body.gated).toBe(false);
    expect((await request("pro", "GET", "/api/blog/slug/plus-post")).body.gated).toBe(false);
    expect((await request("reader", "GET", "/api/blog/slug/plus-post")).body.gated).toBe(true);
  });

  it("without a paywall block a reader without access gets none of the body", async () => {
    await insertPost({ title: "No wall", slug: "no-wall", access: "paid", blocks: UNWALLED, content: "<p>SECRETBODY legacy</p>", ...GATED_EXTRAS });
    const r = await request("anonymous", "GET", "/api/blog/slug/no-wall");
    expect(r.status).toBe(200);
    expect(leaks(r.text)).toEqual([]);
    expect(r.body.blocks).toEqual([]);
    expect(r.body.blocksHtml).toBe("");
    expect(r.body.content).toBeNull();
    expect(r.body.excerpt).toContain("EXCERPTTEXT");
  });

  it("the team always gets the whole post", async () => {
    const id = await insertPost({ title: "Guide", slug: "paid-guide", access: "paid", blocks: WALLED, ...GATED_EXTRAS });
    for (const who of ["editor", "admin", "blogAgent"] as const) {
      const r = await request(who, "GET", `/api/blog/${id}`);
      expect(r.body.gated, who).toBe(false);
      expect(r.text, who).toContain("SECRETBODY");
      expect(r.text, who).toContain("SECRETFAQ");
    }
  });

  it("an agent outside the blog is not a reader", async () => {
    await insertPost({ title: "Members", slug: "members-post", access: "members", blocks: WALLED });
    const r = await request("agent", "GET", "/api/blog/slug/members-post");
    expect(r.body.gated).toBe(true);
    expect(leaks(r.text)).toEqual([]);
  });

  it("search does not index the part behind the wall", async () => {
    await insertPost({ title: "Guide", slug: "paid-guide", access: "paid", blocks: WALLED });
    await insertPost({ title: "Open", slug: "open-guide", blocks: WALLED });
    const hit = async (word: string) =>
      (
        await client.query<{ slug: string }>(
          `SELECT slug FROM blog_posts WHERE search_vector @@ to_tsquery('english', $1) ORDER BY slug`,
          [word]
        )
      ).rows.map((r) => r.slug);
    expect(await hit("secretbody")).toEqual(["open-guide"]);
    expect(await hit("freepart")).toEqual(["open-guide", "paid-guide"]);
  });
});

describe("a members post", () => {
  it("any signed-in person reads it; the anonymous reader is cut", async () => {
    await insertPost({ title: "Members", slug: "members-post", access: "members", blocks: WALLED });
    const anon = await request("anonymous", "GET", "/api/blog/slug/members-post");
    expect(anon.body.gated).toBe(true);
    expect(leaks(anon.text)).toEqual([]);
    const reader = await request("reader", "GET", "/api/blog/slug/members-post");
    expect(reader.body.gated).toBe(false);
    expect(reader.text).toContain("SECRETBODY");
  });

  it("a public post is gated: false for everyone", async () => {
    await insertPost({ title: "Open", slug: "open", blocks: WALLED });
    const r = await request("anonymous", "GET", "/api/blog/slug/open");
    expect(r.body.gated).toBe(false);
    expect(r.body.access).toBe("public");
    expect(r.text).toContain("SECRETBODY");
  });
});

describe("writing the new fields", () => {
  it("create and update accept them and every read returns them", async () => {
    const made = await request("editor", "POST", "/api/blog", {
      title: "New",
      slug: "new-post",
      access: "paid",
      accessTierIds: [],
      emailMode: "web_and_email",
      emailNewsletterId: "11111111-1111-4111-8111-111111111111",
      gamePatch: " 2.1 ",
      blocks: WALLED,
    });
    expect(made.status, made.text).toBe(201);
    // `[]` = any paid tier; the paywall block draws nothing on purpose, so no warning for it.
    expect(made.body).toMatchObject({ access: "paid", accessTierIds: null, emailMode: "web_and_email", gamePatch: "2.1" });
    expect(made.body.warnings).toBeUndefined();

    const changed = await request("editor", "PATCH", `/api/blog/${made.body.id}`, {
      access: "members",
      emailMode: null,
      gamePatch: "",
    });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.body).toMatchObject({ access: "members", emailMode: null, gamePatch: null });

    const read = await request("editor", "GET", `/api/blog/${made.body.id}`);
    expect(read.body).toMatchObject({ access: "members", accessTierIds: null, emailMode: null, gamePatch: null });
  });

  it("refuses values outside the contract", async () => {
    const bad = [
      { access: "vip" },
      { emailMode: "sometimes" },
      { emailNewsletterId: "not-a-uuid" },
      { gamePatch: "x".repeat(41) },
      { accessTierIds: "tier-pro" },
    ];
    for (const extra of bad) {
      const r = await request("editor", "POST", "/api/blog", { title: "Bad", slug: "bad-post", ...extra });
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
  });
});

describe("email-only posts", () => {
  it("are not on the web: no list, no slug, no id, no SEO; the team sees them", async () => {
    const id = await insertPost({ title: "Letter", slug: "letter", email_mode: "email_only", blocks: UNWALLED });
    await insertPost({ title: "Web", slug: "web", email_mode: "web_and_email", blocks: UNWALLED });
    expect((await request("anonymous", "GET", "/api/blog/slug/letter")).status).toBe(404);
    expect((await request("reader", "GET", `/api/blog/${id}`)).status).toBe(404);
    expect((await request("anonymous", "GET", "/api/blog/seo/letter")).status).toBe(404);
    expect((await request("anonymous", "GET", "/api/blog/geo/letter")).status).toBe(404);
    expect((await request("anonymous", "GET", "/api/blog?limit=50")).body.docs.map((d: any) => d.slug)).toEqual(["web"]);
    expect((await request("anonymous", "GET", "/api/blog?limit=50&locale=es")).body.docs.map((d: any) => d.slug)).toEqual(["web"]);
    expect((await request("editor", "GET", "/api/blog/slug/letter")).status).toBe(200);
  });
});

describe("the published event", () => {
  it("carries emailMode, emailNewsletterId and the post's address", async () => {
    const made = await request("editor", "POST", "/api/blog", {
      title: "Out",
      slug: "out-now",
      status: "published",
      emailMode: "email_only",
      emailNewsletterId: "22222222-2222-4222-8222-222222222222",
      blocks: UNWALLED,
    });
    expect(made.status, made.text).toBe(201);
    const event = emitted.find((e) => e.name === "blog:post:published");
    expect(event?.payload.post).toMatchObject({
      emailMode: "email_only",
      emailNewsletterId: "22222222-2222-4222-8222-222222222222",
      url: `${SITE}/blog/out-now`,
      gated: false,
    });
    expect(event?.payload.post.contentHtml).toContain("SECRETBODY");
  });

  it("a post that is not public travels cut: the body behind the wall is not in it", async () => {
    const made = await request("editor", "POST", "/api/blog", { title: "Paid", slug: "paid-out", status: "draft", access: "paid", blocks: WALLED });
    const published = await request("editor", "PATCH", `/api/blog/${made.body.id}`, { status: "published" });
    expect(published.status, published.text).toBe(200);
    const event = emitted.find((e) => e.name === "blog:post:published");
    expect(event?.payload.post.gated).toBe(true);
    expect(JSON.stringify(event?.payload)).not.toContain("SECRETBODY");
    expect(event?.payload.post.contentHtml).toContain("FREEPART");
  });

  it("the scheduler's event is cut the same way", async () => {
    await insertPost({
      title: "Due",
      slug: "due",
      status: "scheduled",
      access: "members",
      scheduled_by: EDITOR,
      published_at: new Date(Date.now() - 1000),
      blocks: UNWALLED,
    });
    const ctxLike = {
      db: { instance: drizzle(client) },
      cache: { invalidate: async () => {} },
      events: { emit: (name: string, payload: unknown) => emitted.push({ name, payload }) },
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      config: { siteName: "T", siteUrl: "https://api.example.test", environment: "test" },
    };
    await publishDue(ctxLike as any, new Date());
    const event = emitted.find((e) => e.name === "blog:post:published");
    expect(event?.payload.post.gated).toBe(true);
    expect(JSON.stringify(event?.payload)).not.toContain("SECRETBODY");
  });

  it("publishedEvent on a row from before 2.4.0 (no access) is the whole post", () => {
    const e = publishedEvent({ id: "x", blocks: UNWALLED });
    expect(e.post.gated).toBe(false);
    expect(e.post.contentHtml).toContain("SECRETBODY");
  });
});

describe("POST /:id/email-test", () => {
  it("without kon-newsletter it is a 409 and nothing is announced", async () => {
    const id = await insertPost({ title: "T", slug: "t" });
    const r = await request("editor", "POST", `/api/blog/${id}/email-test`);
    expect(r.status, r.text).toBe(409);
    expect(emitted.filter((e) => e.name === "blog:post.email-test")).toEqual([]);
  });

  it("announces one copy for the asker's own address", async () => {
    await client.exec("CREATE TABLE IF NOT EXISTS nl_newsletters (id uuid PRIMARY KEY DEFAULT gen_random_uuid())");
    const id = await insertPost({ title: "T", slug: "t", access: "paid", blocks: WALLED, excerpt: "EXCERPTTEXT" });
    const r = await request("editor", "POST", `/api/blog/${id}/email-test`, { to: "someone-else@example.test" });
    expect(r.status, r.text).toBe(202);
    expect(r.body).toEqual({ queued: true, postId: id, to: "editora@example.test" });
    const events = emitted.filter((e) => e.name === "blog:post.email-test");
    expect(events).toHaveLength(1);
    expect(events[0]!.payload.to).toBe("editora@example.test");
    expect(events[0]!.payload.post.id).toBe(id);
    expect(JSON.stringify(events[0]!.payload)).not.toContain("SECRETBODY");
  });

  it("is the team's: a reader gets 403, an agent (no address) 400, a missing post 404", async () => {
    await client.exec("CREATE TABLE IF NOT EXISTS nl_newsletters (id uuid PRIMARY KEY DEFAULT gen_random_uuid())");
    const id = await insertPost({ title: "T", slug: "t" });
    expect((await request("reader", "POST", `/api/blog/${id}/email-test`)).status).toBe(403);
    expect((await request("anonymous", "POST", `/api/blog/${id}/email-test`)).status).toBe(401);
    expect((await request("blogAgent", "POST", `/api/blog/${id}/email-test`)).status).toBe(400);
    expect((await request("editor", "POST", `/api/blog/00000000-0000-4000-8000-00000000dead/email-test`)).status).toBe(404);
    expect(emitted.filter((e) => e.name === "blog:post.email-test")).toEqual([]);
  });
});

describe("RSS", () => {
  it("lists published posts with links on the site, the whole body only of public ones", async () => {
    await insertPost({ title: "Open", slug: "open", excerpt: "Open excerpt", blocks: UNWALLED });
    await insertPost({ title: "Paid", slug: "paid", access: "paid", excerpt: "Paid excerpt", blocks: WALLED });
    await insertPost({ title: "Letter", slug: "letter", email_mode: "email_only", blocks: UNWALLED });
    await insertPost({ title: "Draft", slug: "draft", status: "draft", blocks: UNWALLED });
    await insertPost({ title: "Future", slug: "future", published_at: new Date(Date.now() + 86_400_000), blocks: UNWALLED });

    const r = await request("anonymous", "GET", "/api/blog/rss.xml");
    expect(r.status, r.text).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/rss+xml");
    const items = r.text.split("<item>").slice(1);
    expect(items).toHaveLength(2);
    const open = items.find((i) => i.includes("<title>Open</title>"))!;
    const paid = items.find((i) => i.includes("<title>Paid</title>"))!;
    expect(open).toContain(`<link>${SITE}/blog/open</link>`);
    expect(open).toContain("<content:encoded>");
    expect(open).toContain("SECRETBODY");
    expect(paid).toContain("<description>Paid excerpt</description>");
    expect(paid).not.toContain("content:encoded");
    expect(r.text).not.toContain("FREEPART");
    expect(r.text).not.toMatch(/Letter|Draft|Future/);
  });

  it("escapes what it writes and takes baseUrl, locale and limit", async () => {
    await insertPost({ title: `Tom & "Jerry" <b>'s\u0001`, slug: "tom", excerpt: "a < b", locale: "en", blocks: [] });
    await insertPost({ title: "Spanish", slug: "spanish", locale: "es", blocks: [] });
    const r = await request("anonymous", "GET", "/api/blog/rss.xml?locale=en&baseUrl=https://other.example.test/&limit=1");
    expect(r.status, r.text).toBe(200);
    expect(r.text).toContain("<title>Tom &amp; &quot;Jerry&quot; &lt;b&gt;&apos;s</title>");
    expect(r.text).toContain("<description>a &lt; b</description>");
    expect(r.text).toContain("<link>https://other.example.test/blog/tom</link>");
    expect(r.text).not.toContain("Spanish");
    expect(r.text).not.toContain("\u0001");

    expect((await request("anonymous", "GET", "/api/blog/rss.xml?baseUrl=javascript:alert(1)")).status).toBe(400);
    expect((await request("anonymous", "GET", "/api/blog/rss.xml?locale=../x")).status).toBe(400);
    expect((await request("anonymous", "GET", "/api/blog/rss.xml?limit=nope")).status).toBe(200);
  });

  it("keeps a CDATA section whole when the body contains ]]>", () => {
    expect(cdata("a]]>b")).toBe("<![CDATA[a]]]]><![CDATA[>b]]>");
    expect(xmlEscape("<&>\"'")).toBe("&lt;&amp;&gt;&quot;&apos;");
  });
});

describe("sitemap", () => {
  it("lists the posts on the web with their translations as hreflang alternates", async () => {
    const group = "33333333-3333-4333-8333-333333333333";
    await insertPost({ title: "Guía", slug: "guia", locale: "es", translation_group_id: group });
    await insertPost({ title: "Guide", slug: "guide", locale: "en", translation_group_id: group });
    await insertPost({ title: "Guia", slug: "guia-pt", locale: "pt", translation_group_id: group, status: "draft" });
    await insertPost({ title: "Letter", slug: "letter", email_mode: "email_only" });
    await insertPost({ title: "Paid", slug: "paid", access: "paid" });

    const r = await request("anonymous", "GET", "/api/blog/sitemap.xml");
    expect(r.status, r.text).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/xml");
    const locs = [...r.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).sort();
    expect(locs).toEqual([`${SITE}/blog/guia`, `${SITE}/blog/guide`, `${SITE}/blog/paid`]);
    const guia = r.text.split("<url>").find((u) => u.includes(`<loc>${SITE}/blog/guia</loc>`))!;
    expect(guia).toContain(`<xhtml:link rel="alternate" hreflang="en" href="${SITE}/blog/guide"/>`);
    expect(guia).toContain(`<xhtml:link rel="alternate" hreflang="es" href="${SITE}/blog/guia"/>`);
    expect(guia).not.toContain("guia-pt");
    const paid = r.text.split("<url>").find((u) => u.includes("/blog/paid<"))!;
    expect(paid).not.toContain("xhtml:link");

    // With a locale, that language's addresses, still naming their alternates.
    const es = await request("anonymous", "GET", "/api/blog/sitemap.xml?locale=en");
    const esLocs = [...es.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(esLocs).toEqual([`${SITE}/blog/guide`]);
    expect(es.text).toContain(`hreflang="es" href="${SITE}/blog/guia"`);
  });

  it("filters by collection like list-posts", async () => {
    const G = { a: "00000000-0000-4000-8000-0000000000a1", b: "00000000-0000-4000-8000-0000000000b1" };
    await client.exec(`
      CREATE TABLE IF NOT EXISTS games (id uuid PRIMARY KEY, status text NOT NULL);
      CREATE TABLE IF NOT EXISTS game_collections (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text NOT NULL, display_order integer NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS game_collection_entries (collection_id uuid NOT NULL, game_id uuid NOT NULL, sort_order integer NOT NULL DEFAULT 0);
      DELETE FROM game_collection_entries; DELETE FROM game_collections; DELETE FROM games;
      INSERT INTO games VALUES ('${G.a}', 'published'), ('${G.b}', 'published');
      INSERT INTO game_collections (slug, display_order) VALUES ('cardback', 1);
      INSERT INTO game_collection_entries (collection_id, game_id) SELECT id, '${G.a}'::uuid FROM game_collections;
    `);
    const inCollection = await insertPost({ title: "Deck", slug: "deck" });
    const hub = await insertPost({ title: "Hub", slug: "hub" });
    await client.query("INSERT INTO blog_posts_to_games (post_id, game_id, position) VALUES ($1, $2, 0), ($3, $4, 0)", [
      inCollection,
      G.a,
      hub,
      G.b,
    ]);
    const only = await request("anonymous", "GET", "/api/blog/sitemap.xml?collection=cardback");
    expect([...only.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])).toEqual([`${SITE}/blog/deck`]);
    const hubOnly = await request("anonymous", "GET", "/api/blog/rss.xml?withoutCollection=true");
    expect(hubOnly.text).toContain("<title>Hub</title>");
    expect(hubOnly.text).not.toContain("<title>Deck</title>");
    await client.exec("DROP TABLE game_collection_entries; DROP TABLE game_collections; DROP TABLE games;");
  });
});

describe("without kon-members", () => {
  it("a paid post stays closed to everyone but the team; a members post still opens to a signed-in person", async () => {
    await client.exec("ALTER TABLE member_access RENAME TO member_access_away");
    try {
      await insertPost({ title: "Paid", slug: "paid", access: "paid", blocks: WALLED });
      await insertPost({ title: "Members", slug: "members", access: "members", blocks: WALLED });
      const paid = await request("payer", "GET", "/api/blog/slug/paid");
      expect(paid.status).toBe(200);
      expect(paid.body.gated).toBe(true);
      expect(leaks(paid.text)).toEqual([]);
      expect((await request("reader", "GET", "/api/blog/slug/members")).body.gated).toBe(false);
      expect((await request("editor", "GET", "/api/blog/slug/paid")).body.gated).toBe(false);
    } finally {
      await client.exec("ALTER TABLE member_access_away RENAME TO member_access");
    }
  });
});

describe("site URLs: trailing slashes without a backtracking regex", () => {
  it("drops every slash at the end and only those", () => {
    expect(withoutTrailingSlashes("https://a.test/blog///")).toBe("https://a.test/blog");
    expect(withoutTrailingSlashes("https://a.test")).toBe("https://a.test");
    expect(withoutTrailingSlashes("///")).toBe("");
    expect(postUrl("https://a.test/es/", "mi guía")).toBe("https://a.test/es/blog/mi%20gu%C3%ADa");
    expect(baseUrlFrom("https://a.test/es//")).toBe("https://a.test/es");
    expect(baseUrlFrom("javascript:alert(1)")).toBeNull();
  });

  it("a long run of slashes that does not reach the end is linear (CodeQL js/polynomial-redos)", () => {
    const hostile = `https://a.test/${"/".repeat(200_000)}x`;
    const started = performance.now();
    expect(withoutTrailingSlashes(hostile)).toBe(hostile);
    expect(baseUrlFrom(hostile)).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  });
});
