/**
 * Blog: history on the server, autosave, preview links, authors and translations
 * ============================================================================
 *
 * What `kons/kon-blog/src/editorial.ts` adds around a post. Before it, a post's only history was
 * the local draft of the browser that wrote it, a draft could not be shown to anyone without an
 * account, the author selector could only offer whoever was editing, and a translation was tied
 * to its original by pasting a uuid.
 *
 * Real SQL with PGlite (same setup as blog-publish-on-edit.test.ts), with the kon's own
 * migration 0011 applied on top, so the file that ships is the one that is tested.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { resetAuthz } from "@kitsuden/engine";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { registerBlogPolicy } from "../../kons/kon-blog/src/blog.policy";
import { MAX_REVISIONS } from "../../kons/kon-blog/src/editorial";
import { createBlogRouter } from "../../kons/kon-blog/src/routes";
import { publishDue } from "../../kons/kon-blog/src/workflow";
import { applyKonBlogMigration } from "./helpers/kon-blog-migration";

const ADMIN = "u-admin-0000000000000000000000";
const EDITOR = "u-editor-000000000000000000000";
const USER = "u-user-00000000000000000000000";

const USERS: Record<string, Record<string, unknown> | null> = {
  anonymous: null,
  user: { id: USER, role: "user" },
  editor: { id: EDITOR, role: "editor" },
  admin: { id: ADMIN, role: "admin" },
  agent: { id: "agent-1", role: "agent", scopes: ["content:edit"] },
  /** An agent with the whole blog: staff, but publishing and scheduling go through a person. */
  blogAgent: { id: "agent-2", role: "agent", scopes: ["blog:*"] },
};

let client: PGlite;
let app: Hono;
let ctx: any;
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
  return { status: res.status, body: json, headers: res.headers };
}

async function insertPost(fields: Record<string, unknown>): Promise<string> {
  const cols = Object.keys(fields);
  const r = await client.query<{ id: string }>(
    `INSERT INTO blog_posts (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
    cols.map((c) => {
      const v = fields[c];
      // `content` is jsonb: a plain text goes in as a JSON string.
      if (c === "content") return JSON.stringify(v);
      return v && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v;
    })
  );
  return r.rows[0]!.id;
}

async function count(sqlText: string, params: unknown[] = []): Promise<number> {
  const r = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sqlText}`, params);
  return r.rows[0]!.n;
}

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
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE UNIQUE INDEX blog_posts_grupo_idioma_idx ON blog_posts (translation_group_id, locale)
      WHERE translation_group_id IS NOT NULL;
    CREATE TABLE blog_posts_to_tags (post_id uuid NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE, tag_id uuid NOT NULL, PRIMARY KEY (post_id, tag_id));
    CREATE TABLE blog_posts_to_games (post_id uuid NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE, game_id uuid NOT NULL, PRIMARY KEY (post_id, game_id));
    CREATE TABLE blog_categories (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name varchar(200) NOT NULL, slug varchar(200) NOT NULL UNIQUE,
      description text, parent_id uuid REFERENCES blog_categories(id) ON DELETE SET NULL,
      display_order integer NOT NULL DEFAULT 0, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE blog_posts_to_categories (post_id uuid NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE, category_id uuid NOT NULL REFERENCES blog_categories(id) ON DELETE CASCADE, PRIMARY KEY (post_id, category_id));
    CREATE TABLE comments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), subject_type text, subject_id text, status text);
    CREATE TABLE auth_users (id text PRIMARY KEY, email text, name text);
  `);
  // The workflow columns and tables (scheduling, review, locks, notes): the file that ships.
  await applyKonBlogMigration(client, "0013_editorial_workflow.sql");
  await applyKonBlogMigration(client, "0014_sites_and_plans.sql");
  await applyKonBlogMigration(client, "0015_access_email_and_patch.sql");
  // The migration that ships, not a copy of it.
  await client.exec(
    readFileSync(
      join(__dirname, "..", "..", "kons", "kon-blog", "migrations", "0011_revisions_and_preview_links.sql"),
      "utf-8"
    )
  );
  await applyKonBlogMigration(client, "0016_preview_unsaved.sql");
  const db = drizzle(client);

  ctx = createTestKonContext({
    db: { instance: db } as any,
    auth: {
      requireAuth: async (c: any, next: any) => (c.get("user") ? next() : c.json({ error: "Unauthorized" }, 401)),
      optionalAuth: async (_c: any, next: any) => next(),
      usersById: async (ids: string[]) =>
        new Map(
          ids
            .filter((id) => id === ADMIN || id === EDITOR || id === USER)
            .map((id) => [id, { id, name: id === ADMIN ? "Admin" : id === EDITOR ? "Editora" : "Usuaria", image: null }])
        ),
    } as any,
    cache: { get: async () => null, set: async () => {}, del: async () => {}, invalidate: async () => {} } as any,
    events: { emit: (name: string, payload: unknown) => emitted.push({ name, payload }) } as any,
    realtime: { broadcast: () => {} } as any,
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
  await client.exec("DELETE FROM blog_posts; DELETE FROM blog_categories; DELETE FROM blog_contributors;");
});

describe("slug from the title", () => {
  // KTG Web CMS creates posts with a title only: «Guía» gave `gu-a` (the accent became a hyphen).
  it("drops accents instead of turning them into hyphens", async () => {
    const made = await request("editor", "POST", "/api/blog", { title: "Guía de Wuthering Waves 2.4", content: "x" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.slug).toBe("guia-de-wuthering-waves-2-4");

    const ñ = await request("editor", "POST", "/api/blog", { title: "Año nuevo: ¡campaña!", content: "x" });
    expect(ñ.status, JSON.stringify(ñ.body)).toBe(201);
    expect(ñ.body.slug).toBe("ano-nuevo-campana");
  });

  it("a title with no Latin letters still gets no empty slug", async () => {
    const made = await request("editor", "POST", "/api/blog", { title: "鳴潮", content: "x" });
    expect(made.status).toBe(400);
  });
});

describe("revisions", () => {
  it("creating a post writes its first revision, and a save that changes the text writes another", async () => {
    const made = await request("editor", "POST", "/api/blog", { title: "Guide", slug: "guide", content: "one" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.id;

    const saved = await request("editor", "PATCH", `/api/blog/${id}`, { content: "one two three" });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    const list = await request("editor", "GET", `/api/blog/${id}/revisions`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.total).toBe(2);
    // Newest first, with who saved it and no text in the list.
    expect(list.body.docs[0].words).toBe(3);
    expect(list.body.docs[0].writer).toEqual({ id: EDITOR, name: "Editora", image: null });
    expect(list.body.docs[0].snapshot).toBeUndefined();

    const one = await request("editor", "GET", `/api/blog/${id}/revisions/${list.body.docs[1].id}`);
    expect(one.status).toBe(200);
    expect(one.body.snapshot.content).toBe("one");
  });

  it("a save that changes no editorial field (status, tags) writes no revision", async () => {
    const made = await request("editor", "POST", "/api/blog", { title: "Same", slug: "same", content: "text" });
    const id = made.body.id;
    const r = await request("editor", "PATCH", `/api/blog/${id}`, { status: "archived", tagIds: [] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await count("blog_post_revisions WHERE post_id = $1", [id])).toBe(1);
  });

  it("a post older than the table keeps its state from BEFORE the first save", async () => {
    const id = await insertPost({ title: "Old", slug: "old", author_id: EDITOR, content: "the only copy" });
    expect(await count("blog_post_revisions WHERE post_id = $1", [id])).toBe(0);

    const r = await request("admin", "PATCH", `/api/blog/${id}`, { content: "rewritten" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    const list = await request("admin", "GET", `/api/blog/${id}/revisions`);
    expect(list.body.total).toBe(2);
    const oldest = list.body.docs[1];
    expect(oldest.savedBy).toBeNull();
    const kept = await request("admin", "GET", `/api/blog/${id}/revisions/${oldest.id}`);
    expect(kept.body.snapshot.content).toBe("the only copy");
  });

  it("restoring brings the text back, keeps the status, and can itself be undone", async () => {
    const made = await request("editor", "POST", "/api/blog", { title: "V1", slug: "restore", content: "first" });
    const id = made.body.id;
    await request("editor", "PATCH", `/api/blog/${id}`, { title: "V2", content: "second", status: "published" });
    const list = await request("editor", "GET", `/api/blog/${id}/revisions`);
    const first = list.body.docs[list.body.docs.length - 1];

    const back = await request("editor", "POST", `/api/blog/${id}/revisions/${first.id}/restore`);
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.title).toBe("V1");
    expect(back.body.content).toBe("first");
    // Restoring a text does not unpublish.
    expect(back.body.status).toBe("published");
    expect(await count("blog_post_revisions WHERE post_id = $1 AND kind = 'revision'", [id])).toBe(3);
  });

  it(`keeps the newest ${MAX_REVISIONS} and drops the rest`, async () => {
    const id = await insertPost({ title: "Long", slug: "long", author_id: EDITOR, content: "x" });
    await client.query(
      `INSERT INTO blog_post_revisions (post_id, snapshot, created_at)
       SELECT $1, jsonb_build_object('title', 'Long', 'content', 'v' || n), now() - (n || ' minutes')::interval
       FROM generate_series(1, ${MAX_REVISIONS + 5}) AS n`,
      [id]
    );
    const r = await request("editor", "PATCH", `/api/blog/${id}`, { content: "newest" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await count("blog_post_revisions WHERE post_id = $1", [id])).toBe(MAX_REVISIONS);
    const list = await request("editor", "GET", `/api/blog/${id}/revisions`);
    const newest = await request("editor", "GET", `/api/blog/${id}/revisions/${list.body.docs[0].id}`);
    expect(newest.body.snapshot.content).toBe("newest");
  });

  it("the history is the team's: 401 without a session, 403 for an ordinary account or a stranger agent", async () => {
    const id = await insertPost({ title: "Private", slug: "private", author_id: EDITOR });
    expect((await request("anonymous", "GET", `/api/blog/${id}/revisions`)).status).toBe(401);
    expect((await request("user", "GET", `/api/blog/${id}/revisions`)).status).toBe(403);
    expect((await request("agent", "GET", `/api/blog/${id}/revisions`)).status).toBe(403);
    expect((await request("editor", "GET", `/api/blog/not-a-uuid/revisions`)).status).toBe(404);
  });
});

describe("autosave", () => {
  it("is kept on the server without changing the post, per writer, and a save clears it", async () => {
    const id = await insertPost({
      title: "Live",
      slug: "live",
      author_id: EDITOR,
      content: "what readers see",
      status: "published",
    });

    const put = await request("editor", "PUT", `/api/blog/${id}/autosave`, { content: "half a sentence" });
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    // The published post did not move.
    const live = await request("anonymous", "GET", `/api/blog/${id}`);
    expect(live.body.content).toBe("what readers see");

    const mine = await request("editor", "GET", `/api/blog/${id}/autosave`);
    expect(mine.body.autosave.snapshot.content).toBe("half a sentence");
    expect(mine.body.autosave.stale).toBe(false);
    // Another writer has none: an autosave is not shared.
    expect((await request("admin", "GET", `/api/blog/${id}/autosave`)).body.autosave).toBeNull();

    // A second autosave replaces the first: one row per post and writer.
    await request("editor", "PUT", `/api/blog/${id}/autosave`, { content: "a whole sentence." });
    expect(await count("blog_post_revisions WHERE post_id = $1 AND kind = 'autosave'", [id])).toBe(1);
    // And it is not part of the history.
    expect((await request("editor", "GET", `/api/blog/${id}/revisions`)).body.total).toBe(0);

    const saved = await request("editor", "PATCH", `/api/blog/${id}`, { content: "a whole sentence." });
    expect(saved.status).toBe(200);
    expect((await request("editor", "GET", `/api/blog/${id}/autosave`)).body.autosave).toBeNull();
  });

  it("is marked stale when someone else saved the post in the meantime", async () => {
    const id = await insertPost({
      title: "Shared",
      slug: "shared",
      author_id: EDITOR,
      content: "base",
      updated_at: new Date("2026-01-01T00:00:00Z"),
    });
    await request("editor", "PUT", `/api/blog/${id}/autosave`, { content: "mine" });
    await request("admin", "PATCH", `/api/blog/${id}`, { content: "theirs" });

    const mine = await request("editor", "GET", `/api/blog/${id}/autosave`);
    // The other writer's save did not delete it, and it says the post moved.
    expect(mine.body.autosave.snapshot.content).toBe("mine");
    expect(mine.body.autosave.stale).toBe(true);

    const gone = await request("editor", "DELETE", `/api/blog/${id}/autosave`);
    expect(gone.body).toEqual({ deleted: true });
  });

  it("takes editorial fields only: a status in an autosave is refused, and so are strangers", async () => {
    const id = await insertPost({ title: "Strict", slug: "strict", author_id: EDITOR, status: "draft" });
    const r = await request("editor", "PUT", `/api/blog/${id}/autosave`, { status: "published" });
    // The SDK's own validation answer (the body schema is strict).
    expect(r.status).toBe(422);
    expect(await count("blog_post_revisions WHERE post_id = $1", [id])).toBe(0);
    expect((await request("user", "PUT", `/api/blog/${id}/autosave`, { content: "x" })).status).toBe(403);
    expect((await request("anonymous", "PUT", `/api/blog/${id}/autosave`, { content: "x" })).status).toBe(401);
  });
});

describe("preview links", () => {
  it("the token shows a draft to someone without an account, and only the token does", async () => {
    const id = await insertPost({ title: "Secret", slug: "secret", author_id: EDITOR, content: "not out yet" });

    // The usual doors stay closed.
    expect((await request("anonymous", "GET", `/api/blog/${id}`)).status).toBe(404);
    expect((await request("anonymous", "GET", `/api/blog/slug/secret`)).status).toBe(404);

    const link = await request("editor", "POST", `/api/blog/${id}/preview-link`, {});
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    expect(link.body.path).toBe(`/api/blog/preview/${link.body.token}`);

    const seen = await request("anonymous", "GET", link.body.path);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.content).toBe("not out yet");
    expect(seen.body.preview).toBe(true);
    expect(seen.body.author).toEqual({ id: EDITOR, displayName: "Editora", image: null });
    // Never cached, never indexed.
    expect(seen.headers.get("cache-control")).toContain("no-store");
    expect(seen.headers.get("x-robots-tag")).toContain("noindex");

    // The token is not in the table: a copy of it opens nothing.
    const stored = await client.query<{ token_hash: string }>("SELECT token_hash FROM blog_preview_links");
    expect(stored.rows[0]!.token_hash).not.toContain(link.body.token);
    expect(stored.rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a wrong, replaced, revoked or expired token is a 404", async () => {
    const id = await insertPost({ title: "Draft", slug: "draft-link", author_id: EDITOR });
    expect((await request("anonymous", "GET", `/api/blog/preview/${"a".repeat(43)}`)).status).toBe(404);
    expect((await request("anonymous", "GET", `/api/blog/preview/short`)).status).toBe(404);

    const first = await request("editor", "POST", `/api/blog/${id}/preview-link`, {});
    const second = await request("editor", "POST", `/api/blog/${id}/preview-link`, { expiresInHours: 1 });
    // A new link replaces the old one.
    expect((await request("anonymous", "GET", first.body.path)).status).toBe(404);
    expect((await request("anonymous", "GET", second.body.path)).status).toBe(200);
    expect((await request("editor", "GET", `/api/blog/${id}/preview-link`)).body.active).toBe(true);

    await client.exec("UPDATE blog_preview_links SET expires_at = now() - interval '1 minute'");
    expect((await request("anonymous", "GET", second.body.path)).status).toBe(404);
    expect((await request("editor", "GET", `/api/blog/${id}/preview-link`)).body.active).toBe(false);

    const third = await request("editor", "POST", `/api/blog/${id}/preview-link`, {});
    expect((await request("editor", "DELETE", `/api/blog/${id}/preview-link`)).body).toEqual({ revoked: true });
    expect((await request("anonymous", "GET", third.body.path)).status).toBe(404);
  });

  it("only the team makes one", async () => {
    const id = await insertPost({ title: "Mine", slug: "mine", author_id: EDITOR });
    expect((await request("anonymous", "POST", `/api/blog/${id}/preview-link`, {})).status).toBe(401);
    expect((await request("user", "POST", `/api/blog/${id}/preview-link`, {})).status).toBe(403);
    expect((await request("agent", "POST", `/api/blog/${id}/preview-link`, {})).status).toBe(403);
    expect(await count("blog_preview_links")).toBe(0);
  });
});

describe("preview links with unsaved work", () => {
  async function previewOf(who: keyof typeof USERS, id: string, body: Record<string, unknown>) {
    const link = await request(who, "POST", `/api/blog/${id}/preview-link`, body);
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    return link;
  }

  it("without the flag the link shows the saved post, even when its maker has an autosave", async () => {
    const id = await insertPost({ title: "Saved", slug: "no-flag", author_id: EDITOR, content: "saved text" });
    await request("editor", "PUT", `/api/blog/${id}/autosave`, { title: "Unsaved", content: "unsaved text" });

    const link = await previewOf("editor", id, {});
    // The 201 says what was stored.
    expect(link.body.unsaved).toBe(false);
    const seen = await request("anonymous", "GET", link.body.path);
    expect(seen.status).toBe(200);
    expect(seen.body.title).toBe("Saved");
    expect(seen.body.content).toBe("saved text");
    expect(seen.body.preview).toBe(true);
    expect(seen.body.unsaved).toBeUndefined();
    expect(seen.body.unsavedAt).toBeUndefined();
  });

  it("with the flag it shows its maker's autosave over the saved post, and readers still see the saved one", async () => {
    const id = await insertPost({
      title: "Live title",
      slug: "with-flag",
      author_id: EDITOR,
      content: "what readers see",
      excerpt: "saved excerpt",
      status: "published",
      published_at: new Date("2026-01-01T00:00:00Z"),
    });
    const put = await request("editor", "PUT", `/api/blog/${id}/autosave`, {
      title: "Work in progress",
      content: "half a sentence",
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const link = await previewOf("editor", id, { unsaved: true });
    expect(link.body.unsaved).toBe(true);
    const stored = await client.query<{ with_unsaved: boolean; created_by: string }>(
      "SELECT with_unsaved, created_by FROM blog_preview_links"
    );
    expect(stored.rows[0]).toEqual({ with_unsaved: true, created_by: EDITOR });

    const seen = await request("anonymous", "GET", link.body.path);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.title).toBe("Work in progress");
    expect(seen.body.content).toBe("half a sentence");
    // A field the autosave does not carry stays the saved one.
    expect(seen.body.excerpt).toBe("saved excerpt");
    expect(seen.body.status).toBe("published");
    expect(seen.body.slug).toBe("with-flag");
    expect(seen.body.preview).toBe(true);
    expect(seen.body.unsaved).toBe(true);
    expect(new Date(seen.body.unsavedAt).toISOString()).toBe(new Date(put.body.savedAt).toISOString());
    expect(seen.headers.get("cache-control")).toContain("no-store");

    // The published post did not move.
    const live = await request("anonymous", "GET", `/api/blog/${id}`);
    expect(live.body.title).toBe("Live title");
    expect(live.body.content).toBe("what readers see");

    // The link reads the autosave when it is opened, not when it was made.
    await request("editor", "PUT", `/api/blog/${id}/autosave`, { content: "a whole sentence." });
    expect((await request("anonymous", "GET", link.body.path)).body.content).toBe("a whole sentence.");

    // Once the work is saved the autosave is gone, and the link shows the saved post.
    await request("editor", "PATCH", `/api/blog/${id}`, { content: "a whole sentence, saved." });
    const after = await request("anonymous", "GET", link.body.path);
    expect(after.body.content).toBe("a whole sentence, saved.");
    expect(after.body.unsaved).toBeUndefined();
  });

  it("never shows another writer's autosave", async () => {
    const id = await insertPost({ title: "Shared", slug: "other-writer", author_id: EDITOR, content: "saved" });
    await request("admin", "PUT", `/api/blog/${id}/autosave`, { title: "Admin's draft", content: "admin's words" });

    const link = await previewOf("editor", id, { unsaved: true });
    const seen = await request("anonymous", "GET", link.body.path);
    expect(seen.status).toBe(200);
    expect(seen.body.title).toBe("Shared");
    expect(seen.body.content).toBe("saved");
    expect(seen.body.unsaved).toBeUndefined();

    // The editor's own autosave is the one it shows, with the admin's still there.
    await request("editor", "PUT", `/api/blog/${id}/autosave`, { content: "editor's words" });
    const mine = await request("anonymous", "GET", link.body.path);
    expect(mine.body.content).toBe("editor's words");
    expect(mine.body.title).toBe("Shared");
    expect(await count("blog_post_revisions WHERE post_id = $1 AND kind = 'autosave'", [id])).toBe(2);
  });

  it("with the flag but no autosave it is the saved post, without unsaved", async () => {
    const id = await insertPost({ title: "Nothing pending", slug: "no-autosave", author_id: EDITOR, content: "saved" });
    const link = await previewOf("editor", id, { unsaved: true });
    expect(link.body.unsaved).toBe(true);
    const seen = await request("anonymous", "GET", link.body.path);
    expect(seen.status).toBe(200);
    expect(seen.body.content).toBe("saved");
    expect(seen.body.preview).toBe(true);
    expect(seen.body.unsaved).toBeUndefined();
    expect(seen.body.unsavedAt).toBeUndefined();
  });

  it("an autosave row is sanitized on the way out and lends only editorial fields", async () => {
    const id = await insertPost({
      title: "Clean",
      slug: "sanitized",
      author_id: EDITOR,
      content: "saved",
      status: "draft",
    });
    // Written straight to the table: the read must not trust what the write once cleaned.
    await client.query(
      `INSERT INTO blog_post_revisions (post_id, kind, saved_by, snapshot)
       VALUES ($1, 'autosave', $2, $3)`,
      [
        id,
        EDITOR,
        JSON.stringify({
          content: '<p>body</p><script>alert("body")</script>',
          blocks: [
            {
              type: "richtext",
              data: { format: "html", content: '<p>ok</p><script>alert("block")</script><img src=x onerror="alert(1)">' },
            },
          ],
          status: "published",
          slug: "moved",
          authorId: ADMIN,
          access: "paid",
          id: "00000000-0000-0000-0000-000000000000",
          baseUpdatedAt: "2020-01-01T00:00:00Z",
        }),
      ]
    );

    const link = await previewOf("editor", id, { unsaved: true });
    const seen = await request("anonymous", "GET", link.body.path);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.unsaved).toBe(true);
    const served = JSON.stringify(seen.body);
    expect(served).not.toContain("<script");
    expect(served).not.toContain("onerror");
    expect(seen.body.content).toContain("<p>body</p>");
    expect(seen.body.blocks[0].data.content).toContain("<p>ok</p>");
    // Status, address, author, access and id are the saved post's.
    expect(seen.body.id).toBe(id);
    expect(seen.body.status).toBe("draft");
    expect(seen.body.slug).toBe("sanitized");
    expect(seen.body.access).toBe("public");
    expect(seen.body.author.id).toBe(EDITOR);
    expect(seen.body.baseUpdatedAt).toBeUndefined();
  });

  it("the flag must be a boolean, and an unknown field is still refused", async () => {
    const id = await insertPost({ title: "Strict", slug: "strict-link", author_id: EDITOR });
    expect((await request("editor", "POST", `/api/blog/${id}/preview-link`, { unsaved: "yes" })).status).toBe(422);
    expect((await request("editor", "POST", `/api/blog/${id}/preview-link`, { withDrafts: true })).status).toBe(422);
    expect(await count("blog_preview_links")).toBe(0);
  });
});

describe("authors", () => {
  it("lists who has signed posts, with counts, and the caller even with none", async () => {
    await insertPost({ title: "A", slug: "a", author_id: EDITOR });
    await insertPost({ title: "B", slug: "b", author_id: EDITOR });
    // An account that no longer exists is not offered as an author.
    await insertPost({ title: "C", slug: "c", author_id: "u-gone" });

    const r = await request("admin", "GET", "/api/blog/authors");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.docs).toEqual([
      { id: EDITOR, name: "Editora", image: null, postCount: 2 },
      { id: ADMIN, name: "Admin", image: null, postCount: 0 },
    ]);
    expect((await request("user", "GET", "/api/blog/authors")).status).toBe(403);
  });
});

describe("translations", () => {
  it("creates a draft in the other language, tied to the original, without moving the original's version", async () => {
    const id = await insertPost({
      title: "Guía",
      slug: "guia",
      author_id: EDITOR,
      content: "texto",
      status: "published",
      updated_at: new Date("2026-02-02T00:00:00Z"),
    });

    const made = await request("admin", "POST", `/api/blog/${id}/translations`, { locale: "en", title: "Guide" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({
      title: "Guide",
      slug: "guia-en",
      locale: "en",
      status: "draft",
      translationGroupId: id,
      authorId: ADMIN,
      content: "texto",
    });

    // The original became the group's original, and its `updatedAt` did not move: an editor
    // that has it open can still save with the version it loaded.
    const source = await client.query<{ translation_group_id: string; updated_at: Date }>(
      "SELECT translation_group_id, updated_at FROM blog_posts WHERE id = $1",
      [id]
    );
    expect(source.rows[0]!.translation_group_id).toBe(id);
    expect(new Date(source.rows[0]!.updated_at).toISOString()).toBe("2026-02-02T00:00:00.000Z");

    const list = await request("admin", "GET", `/api/blog/${id}/translations`);
    expect(list.body.groupId).toBe(id);
    expect(list.body.docs.map((d: any) => [d.locale, d.status, d.current])).toEqual([
      ["en", "draft", false],
      ["es", "published", true],
    ]);
    // The translation has its own history from the start.
    expect(await count("blog_post_revisions WHERE post_id = $1", [made.body.id])).toBe(1);
  });

  it("the same language twice is a 409 that names the existing post; the original's own language is a 400", async () => {
    const id = await insertPost({ title: "Notas", slug: "notas", author_id: EDITOR });
    const first = await request("editor", "POST", `/api/blog/${id}/translations`, { locale: "pt" });
    expect(first.status).toBe(201);

    const again = await request("editor", "POST", `/api/blog/${id}/translations`, { locale: "pt", slug: "notas-pt-2" });
    expect(again.status).toBe(409);
    expect(again.body.existingId).toBe(first.body.id);

    expect((await request("editor", "POST", `/api/blog/${id}/translations`, { locale: "es" })).status).toBe(400);
    expect((await request("editor", "POST", `/api/blog/${id}/translations`, { locale: "english" })).status).toBe(422);
    expect((await request("user", "POST", `/api/blog/${id}/translations`, { locale: "en" })).status).toBe(403);
  });

  it("a post with no translations is listed alone", async () => {
    const id = await insertPost({ title: "Solo", slug: "solo", author_id: EDITOR });
    const list = await request("editor", "GET", `/api/blog/${id}/translations`);
    expect(list.body.groupId).toBeNull();
    expect(list.body.docs).toHaveLength(1);
    expect(list.body.docs[0].current).toBe(true);
  });
});

describe("the body in blocks, as served", () => {
  test("an html richtext block is drawn in blocksHtml, sanitized, not escaped; a block without format is served as markdown", async () => {
    await insertPost({
      title: "Old HTML",
      slug: "old-html",
      status: "published",
      published_at: new Date("2026-09-28T10:00:00Z"),
      author_id: ADMIN,
      blocks: [
        { type: "richtext", data: { content: "## Intro" } },
        { type: "richtext", data: { content: '<h3>Step</h3><div class="caja"><p onclick="x()">Sew</p></div>', format: "html" } },
      ],
    });
    const r = await request("editor", "GET", "/api/blog/slug/old-html");
    expect(r.status).toBe(200);
    expect(r.body.blocks[0].data.format).toBe("markdown");
    expect(r.body.blocksHtml).toContain("<h3>Step</h3>");
    expect(r.body.blocksHtml).toContain('<div class="caja">');
    expect(r.body.blocksHtml).not.toContain("&lt;h3");
    expect(r.body.blocksHtml).not.toContain("onclick");
  });

  test("a save states format markdown on the text blocks it is sent", async () => {
    const made = await request("editor", "POST", "/api/blog", {
      title: "Agent post",
      slug: "agent-post",
      blocks: [{ type: "richtext", data: { content: "Hi" } }],
    });
    expect(made.status).toBe(201);
    const row = await client.query<{ blocks: any[] }>(`SELECT blocks FROM blog_posts WHERE slug = 'agent-post'`);
    expect(row.rows[0]!.blocks[0].data).toEqual({ content: "Hi", format: "markdown" });
  });
});

// ── The editorial workflow (src/workflow.ts, migration 0013) ─────────────────

const soon = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

async function draft(who: keyof typeof USERS = "editor", fields: Record<string, unknown> = {}) {
  const made = await request(who, "POST", "/api/blog", { title: "Guide", slug: `guide-${Math.random().toString(36).slice(2, 8)}`, content: "one", ...fields });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body as { id: string; slug: string };
}

describe("scheduled publishing", () => {
  test("schedule-post sets the date and who scheduled; the scheduler publishes it when the time comes", async () => {
    const { id } = await draft();
    const when = soon();
    const r = await request("editor", "POST", `/api/blog/${id}/schedule`, { publishedAt: when });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.status).toBe("scheduled");
    expect(r.body.scheduledBy).toBe(EDITOR);

    expect(await publishDue(ctx, new Date())).toEqual([]);
    emitted.length = 0;
    expect(await publishDue(ctx, new Date(Date.parse(when) + 1000))).toEqual([id]);
    const row = await client.query<{ status: string }>(`SELECT status FROM blog_posts WHERE id = $1`, [id]);
    expect(row.rows[0]!.status).toBe("published");
    // The scheduler announces it with the body drawn, as the newsletter mails it.
    const sent = emitted.filter((e) => e.name === "blog:post:published");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload.postId).toBe(id);
    expect(sent[0]!.payload.post.contentHtml).toContain("one");
    // Idempotent: a second tick finds nothing.
    expect(await publishDue(ctx, new Date(Date.parse(when) + 2000))).toEqual([]);
  });

  test("a past time is refused: that is publish-post", async () => {
    const { id } = await draft();
    const r = await request("editor", "POST", `/api/blog/${id}/schedule`, { publishedAt: "2020-01-01T00:00:00Z" });
    expect(r.status).toBe(400);
  });

  test("a row scheduled without scheduled_by (not through a person) is not published", async () => {
    const id = await insertPost({ title: "Stray", slug: "stray-scheduled", status: "scheduled", published_at: new Date("2026-01-01T00:00:00Z"), author_id: EDITOR });
    expect(await publishDue(ctx, new Date())).toEqual([]);
    const row = await client.query<{ status: string }>(`SELECT status FROM blog_posts WHERE id = $1`, [id]);
    expect(row.rows[0]!.status).toBe("scheduled");
  });

  test("0013 hands the posts already scheduled to the scheduler, without touching their updated_at", async () => {
    const old = new Date("2026-01-02T00:00:00Z");
    const past = await insertPost({ title: "Old past", slug: "old-past", status: "scheduled", published_at: new Date("2026-01-01T00:00:00Z"), author_id: EDITOR, updated_at: old });
    const future = await insertPost({ title: "Old future", slug: "old-future", status: "scheduled", published_at: new Date(Date.now() + 3_600_000), author_id: ADMIN, updated_at: old });
    const drafted = await insertPost({ title: "Old draft", slug: "old-draft", status: "draft", author_id: EDITOR, updated_at: old });
    // As if these rows were there when the kon was upgraded; running it again changes nothing.
    await applyKonBlogMigration(client, "0013_editorial_workflow.sql");
    await applyKonBlogMigration(client, "0013_editorial_workflow.sql");

    const rows = await client.query<{ id: string; scheduled_by: string | null; updated_at: Date }>(
      `SELECT id, scheduled_by, updated_at FROM blog_posts WHERE id = ANY($1::uuid[])`,
      [[past, future, drafted]]
    );
    const by = new Map(rows.rows.map((r) => [r.id, r]));
    expect(by.get(past)!.scheduled_by).toBe(EDITOR);
    expect(by.get(future)!.scheduled_by).toBe(ADMIN);
    expect(by.get(drafted)!.scheduled_by).toBeNull();
    for (const r of rows.rows) expect(new Date(r.updated_at).toISOString()).toBe(old.toISOString());

    // The one whose date passed goes out at the first tick; the other waits for its date.
    expect(await publishDue(ctx, new Date())).toEqual([past]);
    expect(await publishDue(ctx, new Date(Date.now() + 2 * 3_600_000))).toEqual([future]);
  });

  test("publishing does not wait for an approved review", async () => {
    const { id } = await draft();
    const r = await request("editor", "POST", `/api/blog/${id}/publish`, {});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.status).toBe("published");
    expect(r.body.reviewState).toBe("none");
  });

  test("a person scheduling through update-post is recorded; going back to draft clears it", async () => {
    const { id } = await draft();
    const r = await request("editor", "PATCH", `/api/blog/${id}`, { status: "scheduled", publishedAt: soon() });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.scheduledBy).toBe(EDITOR);
    const back = await request("editor", "PATCH", `/api/blog/${id}`, { status: "draft" });
    expect(back.body.scheduledBy).toBeNull();
  });

  test("an agent cannot schedule by itself: not on create, not on update, not by moving the date", async () => {
    const made = await request("blogAgent", "POST", "/api/blog", { title: "A", slug: "agent-sched", status: "scheduled", publishedAt: soon(), authorId: EDITOR });
    expect(made.status, JSON.stringify(made.body)).toBe(403);
    const { id } = await draft();
    const upd = await request("blogAgent", "PATCH", `/api/blog/${id}`, { status: "scheduled", publishedAt: soon() });
    expect(upd.status).toBe(403);
    await request("editor", "POST", `/api/blog/${id}/schedule`, { publishedAt: soon() });
    const move = await request("blogAgent", "PATCH", `/api/blog/${id}`, { publishedAt: new Date(Date.now() + 120_000).toISOString() });
    expect(move.status).toBe(403);
    // A draft stays open to agents.
    const text = await request("blogAgent", "PATCH", `/api/blog/${id}`, { status: "draft", excerpt: "x" });
    expect(text.status, JSON.stringify(text.body)).toBe(200);
  });
});

describe("edit locks", () => {
  test("whoever holds the lock saves; anyone else gets a 409 naming them, until it is released or expires", async () => {
    const { id } = await draft();
    const got = await request("editor", "PUT", `/api/blog/${id}/lock`, {});
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    expect(got.body).toMatchObject({ locked: true, mine: true, holder: { id: EDITOR, name: "Editora" } });

    const other = await request("admin", "PATCH", `/api/blog/${id}`, { excerpt: "admin" });
    expect(other.status).toBe(409);
    expect(other.body.error).toBe("Locked");
    expect(other.body.message).toContain("Editora");
    expect(other.body.currentUpdatedAt).toBeUndefined();
    expect((await request("admin", "PUT", `/api/blog/${id}/lock`, {})).status).toBe(409);
    expect((await request("editor", "PATCH", `/api/blog/${id}`, { excerpt: "mine" })).status).toBe(200);

    // Release: someone else's release does nothing; the holder's frees it.
    expect((await request("admin", "DELETE", `/api/blog/${id}/lock`)).body.released).toBe(false);
    expect((await request("editor", "DELETE", `/api/blog/${id}/lock`)).body.released).toBe(true);
    expect((await request("admin", "PATCH", `/api/blog/${id}`, { excerpt: "now" })).status).toBe(200);
  });

  test("an expired lock is free, and the team can take one over", async () => {
    const { id } = await draft();
    await request("editor", "PUT", `/api/blog/${id}/lock`, {});
    const taken = await request("admin", "PUT", `/api/blog/${id}/lock`, { takeOver: true });
    expect(taken.body).toMatchObject({ mine: true, holder: { id: ADMIN } });
    expect((await request("editor", "PATCH", `/api/blog/${id}`, { excerpt: "late" })).status).toBe(409);

    await client.query(`UPDATE blog_post_locks SET expires_at = now() - interval '1 second' WHERE post_id = $1`, [id]);
    expect((await request("editor", "GET", `/api/blog/${id}/lock`)).body.locked).toBe(false);
    expect((await request("editor", "PATCH", `/api/blog/${id}`, { excerpt: "free" })).status).toBe(200);
  });

  test("restoring a version respects the lock too", async () => {
    const { id } = await draft();
    await request("editor", "PATCH", `/api/blog/${id}`, { content: "two" });
    const list = await request("editor", "GET", `/api/blog/${id}/revisions`);
    await request("admin", "PUT", `/api/blog/${id}/lock`, {});
    const r = await request("editor", "POST", `/api/blog/${id}/revisions/${list.body.docs[1].id}/restore`);
    expect(r.status).toBe(409);
  });
});

describe("notes and review", () => {
  test("notes are listed, resolved and deleted by their writer; nobody outside the team sees them", async () => {
    const { id } = await draft();
    const note = await request("editor", "POST", `/api/blog/${id}/notes`, { body: "Check the tier list" });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(note.body).toMatchObject({ body: "Check the tier list", resolved: false, author: { id: EDITOR, name: "Editora" } });
    const done = await request("admin", "POST", `/api/blog/${id}/notes/${note.body.id}/resolve`, {});
    expect(done.body).toMatchObject({ resolved: true, resolvedBy: ADMIN });
    expect((await request("editor", "GET", `/api/blog/${id}/notes`)).body.docs).toHaveLength(1);
    expect((await request("user", "GET", `/api/blog/${id}/notes`)).status).toBe(404);
    expect((await request("anonymous", "GET", `/api/blog/${id}/notes`)).status).toBe(401);
    // Someone else's note is not theirs to delete (an admin may).
    const mine = await request("admin", "POST", `/api/blog/${id}/notes`, { body: "Admin note" });
    expect((await request("editor", "DELETE", `/api/blog/${id}/notes/${mine.body.id}`)).status).toBe(404);
    expect((await request("editor", "DELETE", `/api/blog/${id}/notes/${note.body.id}`)).body.deleted).toBe(true);
  });

  test("request → queue → approve; a new text sends it back to none; request-changes keeps its note", async () => {
    const { id } = await draft();
    const asked = await request("editor", "POST", `/api/blog/${id}/review/request`);
    expect(asked.body).toMatchObject({ reviewState: "requested", reviewRequestedBy: EDITOR });
    const queue = await request("admin", "GET", "/api/blog/review-queue");
    expect(queue.body.docs.map((d: any) => d.id)).toEqual([id]);

    const ok = await request("admin", "POST", `/api/blog/${id}/review/approve`);
    expect(ok.body).toMatchObject({ reviewState: "approved", reviewedBy: ADMIN });
    expect((await request("admin", "POST", `/api/blog/${id}/review/approve`)).status).toBe(409);

    // Tags or status alone are not a new text; the text is.
    const same = await request("editor", "PATCH", `/api/blog/${id}`, { tagIds: [] });
    expect(same.body.reviewState).toBe("approved");
    const edited = await request("editor", "PATCH", `/api/blog/${id}`, { content: "a new text" });
    expect(edited.body.reviewState).toBe("none");

    await request("editor", "POST", `/api/blog/${id}/review/request`);
    const back = await request("admin", "POST", `/api/blog/${id}/review/changes`, { note: "Add sources" });
    expect(back.body.reviewState).toBe("changes_requested");
    const notes = await request("editor", "GET", `/api/blog/${id}/notes`);
    expect(notes.body.docs.map((n: any) => n.body)).toEqual(["Add sources"]);
  });
});

describe("contributors", () => {
  test("only an admin names them, and only existing accounts", async () => {
    expect((await request("editor", "PUT", `/api/blog/contributors/${USER}`)).status).toBe(403);
    expect((await request("admin", "PUT", "/api/blog/contributors/nobody")).status).toBe(404);
    const added = await request("admin", "PUT", `/api/blog/contributors/${USER}`);
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body).toMatchObject({ userId: USER, name: "Usuaria", addedBy: ADMIN });
    expect((await request("admin", "GET", "/api/blog/contributors")).body.docs).toHaveLength(1);
  });

  test("a contributor writes and sends for review drafts of their own, and nothing else", async () => {
    // Not yet a contributor: an ordinary account writes nothing.
    expect((await request("user", "POST", "/api/blog/mine", { title: "Mine" })).status).toBe(403);
    await request("admin", "PUT", `/api/blog/contributors/${USER}`);

    const made = await request("user", "POST", "/api/blog/mine", {
      title: "My guide",
      blocks: [{ type: "richtext", data: { content: "Hello" } }],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({ status: "draft", authorId: USER, slug: "my-guide" });
    expect(made.body.blocks[0].data.format).toBe("markdown");
    const id = made.body.id;

    expect((await request("user", "GET", "/api/blog/mine")).body.docs.map((d: any) => d.id)).toEqual([id]);
    expect((await request("user", "GET", `/api/blog/mine/${id}`)).body.title).toBe("My guide");
    // The team's routes stay closed to them.
    expect((await request("user", "GET", `/api/blog/${id}`)).status).toBe(404);
    expect((await request("user", "PATCH", `/api/blog/${id}`, { title: "x" })).status).toBe(403);
    expect((await request("user", "POST", `/api/blog/${id}/publish`)).status).toBe(403);
    expect((await request("user", "POST", `/api/blog/${id}/schedule`, { publishedAt: soon() })).status).toBe(403);
    // A status is not theirs to send.
    expect((await request("user", "PATCH", `/api/blog/mine/${id}`, { status: "published" })).status).toBe(422);

    const edited = await request("user", "PATCH", `/api/blog/mine/${id}`, { title: "My guide, v2" });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect((await request("user", "PUT", `/api/blog/${id}/lock`, {})).status).toBe(200);
    expect((await request("user", "DELETE", `/api/blog/${id}/lock`)).body.released).toBe(true);
    expect((await request("user", "POST", `/api/blog/${id}/notes`, { body: "Ready?" })).status).toBe(201);

    expect((await request("user", "POST", `/api/blog/${id}/review/request`)).body.reviewState).toBe("requested");
    expect((await request("user", "PATCH", `/api/blog/mine/${id}`, { title: "During review" })).status).toBe(409);
    expect((await request("user", "POST", `/api/blog/${id}/review/approve`)).status).toBe(403);

    // Someone else's post is not there for them.
    const other = await draft("editor");
    expect((await request("user", "GET", `/api/blog/mine/${other.id}`)).status).toBe(404);
    expect((await request("user", "PUT", `/api/blog/${other.id}/lock`, {})).status).toBe(404);
    expect((await request("user", "GET", `/api/blog/${other.id}/notes`)).status).toBe(404);

    // Removed: their posts stay, their access goes.
    await request("admin", "DELETE", `/api/blog/contributors/${USER}`);
    expect((await request("user", "GET", "/api/blog/mine")).status).toBe(403);
    expect((await request("user", "GET", `/api/blog/${id}/notes`)).status).toBe(404);
  });

  test("an agent is never a contributor", async () => {
    expect((await request("agent", "GET", "/api/blog/mine")).status).toBe(403);
  });
});

describe("translation state", () => {
  test("a translation is outdated when its original gets a new text, until it is marked current; missing languages are listed", async () => {
    const { id } = await draft("editor", { locale: "es" });
    const made = await request("editor", "POST", `/api/blog/${id}/translations`, { locale: "en" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const en = made.body.id;

    let list = await request("editor", "GET", `/api/blog/${en}/translations?locales=es,en,pt`);
    expect(list.body.missingLocales).toEqual(["pt"]);
    expect(list.body.docs.find((d: any) => d.id === en)).toMatchObject({ translatedFromId: id, outdated: false });

    // A status change is not a new text; a new text is.
    await new Promise((r) => setTimeout(r, 5));
    await request("editor", "PATCH", `/api/blog/${id}`, { content: "the original, rewritten" });
    list = await request("editor", "GET", `/api/blog/${en}/translations`);
    expect(list.body.docs.find((d: any) => d.id === en).outdated).toBe(true);
    expect(list.body.docs.find((d: any) => d.id === id)).toMatchObject({ translatedFromId: null, outdated: false });

    const current = await request("editor", "POST", `/api/blog/${en}/translation-current`);
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    list = await request("editor", "GET", `/api/blog/${en}/translations`);
    expect(list.body.docs.find((d: any) => d.id === en).outdated).toBe(false);
    expect((await request("editor", "POST", `/api/blog/${id}/translation-current`)).status).toBe(400);
  });
});

// ── Sites, plans and save warnings (src/sites.ts, migration 0014) ────────────

const G = {
  zzz: "00000000-0000-4000-8000-00000000000a", // in "cardback", sorts last by id
  aaa: "00000000-0000-4000-8000-000000000001", // in "todogachas", sorts first by id
  none: "00000000-0000-4000-8000-000000000002", // in no collection
  draftGame: "00000000-0000-4000-8000-000000000003", // in "todogachas", but the game is a draft
};

async function withCollections() {
  await client.exec(`
    CREATE TABLE IF NOT EXISTS games (id uuid PRIMARY KEY, status text NOT NULL);
    CREATE TABLE IF NOT EXISTS game_collections (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text NOT NULL, display_order integer NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS game_collection_entries (collection_id uuid NOT NULL, game_id uuid NOT NULL, sort_order integer NOT NULL DEFAULT 0);
    DELETE FROM game_collection_entries; DELETE FROM game_collections; DELETE FROM games;
    INSERT INTO games VALUES ('${G.zzz}', 'published'), ('${G.aaa}', 'published'), ('${G.none}', 'published'), ('${G.draftGame}', 'draft');
    INSERT INTO game_collections (slug, display_order) VALUES ('todogachas', 1), ('cardback', 2);
    INSERT INTO game_collection_entries (collection_id, game_id)
      SELECT id, '${G.aaa}'::uuid FROM game_collections WHERE slug = 'todogachas'
      UNION ALL SELECT id, '${G.draftGame}'::uuid FROM game_collections WHERE slug = 'todogachas'
      UNION ALL SELECT id, '${G.zzz}'::uuid FROM game_collections WHERE slug = 'cardback';
  `);
}

async function withoutCollections() {
  await client.exec("DROP TABLE IF EXISTS game_collection_entries; DROP TABLE IF EXISTS game_collections; DROP TABLE IF EXISTS games;");
}

const slugsOf = (body: any) => body.docs.map((d: any) => d.slug).sort();

describe("which site a post is on", () => {
  test("gameIds keep the order they were written in", async () => {
    const made = await request("editor", "POST", "/api/blog", { title: "Two games", slug: "two-games", status: "published", gameIds: [G.zzz, G.aaa] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await request("anonymous", "GET", "/api/blog/slug/two-games")).body.gameIds).toEqual([G.zzz, G.aaa]);
    const listed = await request("anonymous", "GET", "/api/blog");
    expect(listed.body.docs.find((d: any) => d.slug === "two-games").gameIds).toEqual([G.zzz, G.aaa]);
    await request("editor", "PATCH", `/api/blog/${made.body.id}`, { gameIds: [G.aaa, G.zzz] });
    expect((await request("anonymous", "GET", "/api/blog/slug/two-games")).body.gameIds).toEqual([G.aaa, G.zzz]);
  });

  test("?collection= follows the first game in a collection; drafts of games and games of no collection are skipped", async () => {
    await withCollections();
    try {
      await request("editor", "POST", "/api/blog", { title: "C", slug: "cardback-first", status: "published", gameIds: [G.none, G.zzz, G.aaa] });
      await request("editor", "POST", "/api/blog", { title: "T", slug: "todogachas-first", status: "published", gameIds: [G.aaa, G.zzz] });
      await request("editor", "POST", "/api/blog", { title: "D", slug: "draft-game", status: "published", gameIds: [G.draftGame, G.zzz] });
      await request("editor", "POST", "/api/blog", { title: "H", slug: "hub", status: "published", gameIds: [G.none] });
      await request("editor", "POST", "/api/blog", { title: "N", slug: "no-game", status: "published" });

      expect(slugsOf((await request("anonymous", "GET", "/api/blog?collection=cardback")).body)).toEqual(["cardback-first", "draft-game"]);
      expect(slugsOf((await request("anonymous", "GET", "/api/blog?collection=todogachas")).body)).toEqual(["todogachas-first"]);
      expect(slugsOf((await request("anonymous", "GET", "/api/blog?withoutCollection=true")).body)).toEqual(["hub", "no-game"]);
      expect(slugsOf((await request("anonymous", "GET", "/api/blog?collection=todogachas&withoutCollection=true")).body)).toEqual([
        "hub",
        "no-game",
        "todogachas-first",
      ]);
      // Unknown or malformed: nothing, not everything.
      expect((await request("anonymous", "GET", "/api/blog?collection=nope")).body.docs).toEqual([]);
      expect((await request("anonymous", "GET", "/api/blog?collection=DROP%20TABLE")).body.docs).toEqual([]);
    } finally {
      await withoutCollections();
    }
  });

  test("without kon-games every post is of no collection, and nothing breaks", async () => {
    await withoutCollections();
    await request("editor", "POST", "/api/blog", { title: "A", slug: "alone", status: "published", gameIds: [G.aaa] });
    const r = await request("anonymous", "GET", "/api/blog?collection=todogachas");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.docs).toEqual([]);
    expect(slugsOf((await request("anonymous", "GET", "/api/blog?withoutCollection=true")).body)).toEqual(["alone"]);
  });

  test("migration 0014 numbers old links in the order they were written, once", async () => {
    const id = await insertPost({ title: "Old", slug: "old-links", status: "published", author_id: EDITOR });
    await client.query(`INSERT INTO blog_posts_to_games (post_id, game_id) VALUES ($1, $2), ($1, $3)`, [id, G.zzz, G.aaa]);
    const order = async () =>
      (await client.query<{ game_id: string }>(`SELECT game_id FROM blog_posts_to_games WHERE post_id = $1 ORDER BY position`, [id])).rows.map((r) => r.game_id);
    await applyKonBlogMigration(client, "0014_sites_and_plans.sql");
    expect(await order()).toEqual([G.zzz, G.aaa]);
    await applyKonBlogMigration(client, "0014_sites_and_plans.sql");
    expect(await order()).toEqual([G.zzz, G.aaa]);
  });
});

describe("planned dates and the calendar", () => {
  test("a draft's plannedAt is saved and put on the calendar; publishedAt dates the rest", async () => {
    const planned = await request("editor", "POST", "/api/blog", { title: "Plan", slug: "plan", plannedAt: "2027-01-10T09:00:00Z" });
    expect(planned.status, JSON.stringify(planned.body)).toBe(201);
    expect(new Date(planned.body.plannedAt).toISOString()).toBe("2027-01-10T09:00:00.000Z");
    expect(planned.body.status).toBe("draft");

    const sched = await draft();
    await request("editor", "POST", `/api/blog/${sched.id}/schedule`, { publishedAt: "2027-01-12T09:00:00Z" });
    await request("editor", "POST", "/api/blog", { title: "Out", slug: "out-of-range", plannedAt: "2027-03-01T09:00:00Z" });
    await request("editor", "POST", "/api/blog", { title: "Undated", slug: "undated" });

    const cal = await request("editor", "GET", "/api/blog/calendar?from=2027-01-01T00:00:00Z&to=2027-02-01T00:00:00Z");
    expect(cal.status, JSON.stringify(cal.body)).toBe(200);
    expect(cal.body.docs.map((d: any) => [d.slug, d.dateKind, d.collection])).toEqual([
      ["plan", "planned", null],
      [sched.slug, "scheduled", null],
    ]);
    expect(cal.body.truncated).toBe(false);

    // Moving the plan; it never publishes anything.
    await request("editor", "PATCH", `/api/blog/${planned.body.id}`, { plannedAt: "2027-01-20T09:00:00Z" });
    expect(await publishDue(ctx, new Date("2027-02-01T00:00:00Z"))).toEqual([sched.id]);
    const row = await client.query<{ status: string }>(`SELECT status FROM blog_posts WHERE id = $1`, [planned.body.id]);
    expect(row.rows[0]!.status).toBe("draft");
  });

  test("the range is checked, and the calendar is the team's", async () => {
    expect((await request("editor", "GET", "/api/blog/calendar?from=2027-01-01T00:00:00Z&to=2027-06-01T00:00:00Z")).status).toBe(400);
    expect((await request("editor", "GET", "/api/blog/calendar?from=2027-01-02T00:00:00Z&to=2027-01-01T00:00:00Z")).status).toBe(400);
    expect((await request("user", "GET", "/api/blog/calendar?from=2027-01-01T00:00:00Z&to=2027-02-01T00:00:00Z")).status).toBe(403);
  });

  test("a contributor plans their own draft", async () => {
    await request("admin", "PUT", `/api/blog/contributors/${USER}`);
    const made = await request("user", "POST", "/api/blog/mine", { title: "Mine planned", plannedAt: "2027-01-05T00:00:00Z" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(new Date(made.body.plannedAt).toISOString()).toBe("2027-01-05T00:00:00.000Z");
  });
});

describe("save warnings", () => {
  test("a block type the renderer does not know is saved and named; known ones say nothing", async () => {
    const blocks = [
      { id: "t1", type: "richtext", data: { content: "Hi" } },
      { id: "b1", type: "no-such-block", data: { rounds: [] } },
      { id: "b2", type: "no-such-block", data: { rounds: [] } },
    ];
    const made = await request("editor", "POST", "/api/blog", { title: "Odd blocks", slug: "odd-blocks", blocks });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.blocks).toHaveLength(3);
    expect(made.body.warnings).toEqual([expect.objectContaining({ code: "unknown-block-type", type: "no-such-block", blockIds: ["b1", "b2"] })]);

    const clean = await request("editor", "PATCH", `/api/blog/${made.body.id}`, { blocks: [blocks[0]] });
    expect(clean.body.warnings).toBeUndefined();
    // A save that does not send blocks says nothing about them.
    const other = await request("editor", "PATCH", `/api/blog/${made.body.id}`, { excerpt: "x" });
    expect(other.body.warnings).toBeUndefined();
  });

  test("contributors get the same warning", async () => {
    await request("admin", "PUT", `/api/blog/contributors/${USER}`);
    const made = await request("user", "POST", "/api/blog/mine", { title: "Odd", blocks: [{ id: "x", type: "no-such-block", data: {} }] });
    expect(made.body.warnings?.[0]?.type).toBe("no-such-block");
  });
});
