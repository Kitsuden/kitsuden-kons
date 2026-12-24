/**
 * kon-blog 2.5.0: the public feed `kon:blog:published` (src/live.ts) and the `blog:post` kind of
 * the core's content releases (src/releases.ts)
 * ============================================================================
 *
 * Real SQL with PGlite and the kon's migrations (the setup of blog-ai-translation.test.ts). The
 * event bus is a double that delivers to listeners, as the core does after commit; realtime and
 * `ctx.releases` are doubles that record what the kon gave them.
 *
 * What must hold: the feed carries addresses only, and only of posts the public can or could
 * see; anyone may listen to it, only the team to the locks; a release publishes and retires posts
 * through its transaction, and its revert puts them back.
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
import {
  blogChannelAuthorizer,
  livePostMessage,
  PUBLISHED_CHANNEL,
} from "../../kons/kon-blog/src/live";
import { createBlogRouter } from "../../kons/kon-blog/src/routes";
import { applyKonBlogMigration } from "./helpers/kon-blog-migration";

const EDITOR = "u-editor-000000000000000000000";
const USERS: Record<string, Record<string, unknown> | null> = {
  anonymous: null,
  editor: { id: EDITOR, role: "editor" },
  admin: { id: "u-admin-0000000000000000000000", role: "admin" },
};

let client: PGlite;
let app: Hono;
let db: any;

const listeners = new Map<string, Array<(payload: any) => unknown>>();
const emitted: Array<{ name: string; payload: any }> = [];
const events = {
  emit: (name: string, payload: any) => {
    emitted.push({ name, payload });
    for (const fn of listeners.get(name) ?? []) fn(payload);
  },
  on: (name: string, fn: (payload: any) => unknown) => {
    listeners.set(name, [...(listeners.get(name) ?? []), fn]);
  },
  off: () => {},
};
const broadcasts: Array<{ channel: string; message: any }> = [];
const authorizers: Array<(rest: string, user: any) => boolean> = [];
const realtime = {
  broadcast: (channel: string, message: any) =>
    void broadcasts.push({ channel, message }),
  channels: (fn: (rest: string, user: any) => boolean) =>
    void authorizers.push(fn),
};
const kinds = new Map<string, any>();
const releases = { kind: (def: any) => void kinds.set(def.kind, def) };

async function request(
  who: keyof typeof USERS,
  method: string,
  path: string,
  body?: unknown,
) {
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
  return { status: res.status, body: json };
}

const feed = () =>
  broadcasts
    .filter((b) => b.channel === PUBLISHED_CHANNEL)
    .map((b) => b.message);

async function post(slug: string, status: "draft" | "published" = "draft") {
  const made = await request("editor", "POST", "/api/blog", {
    title: `Post ${slug}`,
    slug,
    status,
    locale: "es",
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body;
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
  await applyKonBlogMigration(client, "0013_editorial_workflow.sql");
  await applyKonBlogMigration(client, "0014_sites_and_plans.sql");
  await applyKonBlogMigration(client, "0015_access_email_and_patch.sql");
  await client.exec(
    readFileSync(
      join(
        __dirname,
        "..",
        "..",
        "kons",
        "kon-blog",
        "migrations",
        "0011_revisions_and_preview_links.sql",
      ),
      "utf-8",
    ),
  );
  await applyKonBlogMigration(client, "0016_preview_unsaved.sql");
  // 2.7.0: the pending version of a post (the file that ships).
  await applyKonBlogMigration(client, "0018_pending_versions.sql");
  db = drizzle(client);

  const ctx: any = createTestKonContext({
    db: { instance: db } as any,
    auth: {
      requireAuth: async (c: any, next: any) =>
        c.get("user") ? next() : c.json({ error: "Unauthorized" }, 401),
      optionalAuth: async (_c: any, next: any) => next(),
      usersById: async () => new Map(),
    } as any,
    cache: {
      get: async () => null,
      set: async () => {},
      del: async () => {},
      invalidate: async () => {},
    } as any,
    events: events as any,
    realtime: realtime as any,
  });
  ctx.releases = releases;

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
  broadcasts.length = 0;
  emitted.length = 0;
  await client.exec("DELETE FROM blog_posts;");
});

// ═══════════════════════════════════════════════════════════════════════════

describe("what the feed says", () => {
  const p = (status: string, slug = "a") => ({
    id: "1",
    slug,
    locale: "es",
    status,
  });

  it("a public post that changed, moved or left; never a post nobody could see", () => {
    expect(livePostMessage(null, p("published"))).toMatchObject({
      type: "post:changed",
      id: "1",
      slug: "a",
      locale: "es",
    });
    expect(
      livePostMessage(p("published", "a"), p("published", "b")),
    ).toMatchObject({ slug: "b", previousSlug: "a" });
    expect(
      livePostMessage(p("draft", "a"), p("published", "b")),
    ).not.toHaveProperty("previousSlug");
    expect(livePostMessage(p("published"), p("draft"))).toMatchObject({
      type: "post:gone",
      slug: "a",
    });
    expect(livePostMessage(p("published"), null)).toMatchObject({
      type: "post:gone",
    });
    expect(livePostMessage(null, p("draft"))).toBeNull();
    expect(livePostMessage(p("draft"), p("scheduled"))).toBeNull();
    expect(livePostMessage(p("draft"), null)).toBeNull();
  });

  it("addresses only: no title, no text, no author", () => {
    const m = livePostMessage(null, {
      ...p("published"),
      title: "Secret",
      blocks: [],
      authorId: "x",
    } as any)!;
    expect(Object.keys(m).sort()).toEqual([
      "at",
      "id",
      "locale",
      "slug",
      "type",
    ]);
  });
});

describe("who listens", () => {
  it("the kon registers one authorizer: the feed for anyone, the locks for the team", () => {
    expect(authorizers).toHaveLength(1);
    const allow = authorizers[0];
    expect(allow).toBe(blogChannelAuthorizer);
    expect(allow("published", { id: null, role: null })).toBe(true);
    expect(allow("lock:abc", { id: "r", role: "user" })).toBe(false);
    expect(allow("lock:abc", { id: null, role: null })).toBe(false);
    expect(allow("lock:abc", { id: "e", role: "editor" })).toBe(true);
    expect(allow("published-drafts", { id: "a", role: "admin" })).toBe(false);
  });
});

describe("the routes announce after the change", () => {
  it("a post born published is announced; a draft is not", async () => {
    await post("draft-one");
    expect(feed()).toEqual([]);
    const live = await post("live-one", "published");
    expect(feed()).toEqual([
      expect.objectContaining({
        type: "post:changed",
        id: live.id,
        slug: "live-one",
      }),
    ]);
  });

  it("renaming a public post says where it was; unpublishing it says it is gone", async () => {
    const live = await post("old-address", "published");
    broadcasts.length = 0;
    expect(
      (
        await request("editor", "PATCH", `/api/blog/${live.id}`, {
          slug: "new-address",
        })
      ).status,
    ).toBe(200);
    expect(feed()).toEqual([
      expect.objectContaining({
        type: "post:changed",
        slug: "new-address",
        previousSlug: "old-address",
      }),
    ]);
    broadcasts.length = 0;
    expect(
      (
        await request("editor", "PATCH", `/api/blog/${live.id}`, {
          status: "draft",
        })
      ).status,
    ).toBe(200);
    expect(feed()).toEqual([
      expect.objectContaining({ type: "post:gone", slug: "new-address" }),
    ]);
  });

  it("editing a draft says nothing, its address included", async () => {
    const draft = await post("secret-draft");
    expect(
      (
        await request("editor", "PATCH", `/api/blog/${draft.id}`, {
          slug: "still-secret",
        })
      ).status,
    ).toBe(200);
    expect(feed()).toEqual([]);
  });

  it("deleting a public post says it is gone; deleting a draft says nothing", async () => {
    const live = await post("to-delete", "published");
    const draft = await post("draft-delete");
    broadcasts.length = 0;
    expect(
      (await request("admin", "DELETE", `/api/blog/${draft.id}`)).status,
    ).toBeLessThan(300);
    expect(feed()).toEqual([]);
    expect(
      (await request("admin", "DELETE", `/api/blog/${live.id}`)).status,
    ).toBeLessThan(300);
    expect(feed()).toEqual([
      expect.objectContaining({
        type: "post:gone",
        id: live.id,
        slug: "to-delete",
      }),
    ]);
  });
});

describe("blog:post in a content release", () => {
  const kind = () => kinds.get("post");
  const row = async (id: string) =>
    (
      await client.query<any>(
        "SELECT status, published_at FROM blog_posts WHERE id = $1",
        [id],
      )
    ).rows[0];

  it("is offered with publish, unpublish and apply-pending, and names the post", async () => {
    expect(kind()).toMatchObject({
      kind: "post",
      actions: ["publish", "unpublish", "apply-pending"],
    });
    const draft = await post("patch-notes");
    expect(
      await kind().describe({ ref: draft.id, action: "publish", payload: {} }),
    ).toEqual({ title: "Post patch-notes" });
    expect(
      await kind().describe({
        ref: "00000000-0000-0000-0000-000000000000",
        action: "publish",
        payload: {},
      }),
    ).toBeNull();
    expect(
      await kind().describe({
        ref: "not-a-uuid",
        action: "publish",
        payload: {},
      }),
    ).toBeNull();
  });

  it("publishes through the release's transaction and announces after commit; revert puts it back", async () => {
    const draft = await post("patch-5-3");
    broadcasts.length = 0;
    emitted.length = 0;
    const item = {
      id: "i1",
      releaseId: "r1",
      ref: draft.id,
      action: "publish",
      payload: {},
    };

    const snapshot = await db.transaction((tx: any) =>
      kind().apply(item, { tx }),
    );
    expect(snapshot).toMatchObject({
      status: "draft",
      publishedAt: null,
      slug: "patch-5-3",
    });
    expect((await row(draft.id)).status).toBe("published");
    expect(feed()).toEqual([]); // nothing before commit

    await kind().afterPublish(item);
    expect(emitted.map((e) => e.name)).toContain("blog:post:published");
    expect(feed()).toEqual([
      expect.objectContaining({ type: "post:changed", slug: "patch-5-3" }),
    ]);

    broadcasts.length = 0;
    await db.transaction((tx: any) => kind().revert(item, snapshot, { tx }));
    expect(await row(draft.id)).toMatchObject({
      status: "draft",
      published_at: null,
    });
    await kind().afterRevert(item);
    expect(feed()).toEqual([
      expect.objectContaining({ type: "post:gone", slug: "patch-5-3" }),
    ]);
  });

  it("a failing change rolls back the whole transaction", async () => {
    const a = await post("guide-a");
    await expect(
      db.transaction(async (tx: any) => {
        await kind().apply(
          {
            id: "1",
            releaseId: "r",
            ref: a.id,
            action: "publish",
            payload: {},
          },
          { tx },
        );
        await kind().apply(
          {
            id: "2",
            releaseId: "r",
            ref: "00000000-0000-0000-0000-000000000000",
            action: "publish",
            payload: {},
          },
          { tx },
        );
      }),
    ).rejects.toThrow(/no longer exists/);
    expect((await row(a.id)).status).toBe("draft");
  });

  it("unpublish retires a public post and keeps its date for the revert", async () => {
    const live = await post("old-guide", "published");
    const before = await row(live.id);
    const item = {
      id: "i",
      releaseId: "r",
      ref: live.id,
      action: "unpublish",
      payload: {},
    };
    const snapshot = await db.transaction((tx: any) =>
      kind().apply(item, { tx }),
    );
    expect((await row(live.id)).status).toBe("draft");
    broadcasts.length = 0;
    await kind().afterPublish(item);
    expect(feed()).toEqual([
      expect.objectContaining({ type: "post:gone", slug: "old-guide" }),
    ]);
    await db.transaction((tx: any) => kind().revert(item, snapshot, { tx }));
    const after = await row(live.id);
    expect(after.status).toBe("published");
    expect(new Date(after.published_at).getTime()).toBe(
      new Date(before.published_at).getTime(),
    );
  });
});

describe("a pending version, applied by a release (2.7.0)", () => {
  const kind = () => kinds.get("post");
  const postRow = async (id: string) =>
    (
      await client.query<any>(
        "SELECT title, status, excerpt FROM blog_posts WHERE id = $1",
        [id],
      )
    ).rows[0];
  const versions = async (id: string) =>
    (
      await client.query<any>(
        "SELECT kind, snapshot->>'title' AS title FROM blog_post_revisions WHERE post_id = $1 ORDER BY created_at",
        [id],
      )
    ).rows;
  const savePending = (id: string, body: Record<string, unknown>) =>
    request("editor", "PUT", `/api/blog/${id}/pending`, body);

  it("is kept apart from the post: readers keep the published text", async () => {
    const live = await post("tier-list-guide", "published");
    const saved = await savePending(live.id, {
      title: "Tier list for 5.3",
      excerpt: "Updated for the patch",
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(await postRow(live.id)).toMatchObject({
      title: "Post tier-list-guide",
      status: "published",
    });

    const read = await request("editor", "GET", `/api/blog/${live.id}/pending`);
    expect(read.body.pending).toMatchObject({
      snapshot: { title: "Tier list for 5.3", excerpt: "Updated for the patch" },
      savedBy: EDITOR,
      stale: false,
    });
    expect(
      (await request("anonymous", "GET", `/api/blog/${live.id}/pending`)).status,
    ).toBeGreaterThanOrEqual(400);

    // Saving again replaces it: one pending version per post.
    await savePending(live.id, { title: "Tier list for 5.3 (final)" });
    expect(
      (await versions(live.id)).filter((v: any) => v.kind === "pending"),
    ).toEqual([{ kind: "pending", title: "Tier list for 5.3 (final)" }]);
  });

  it("the preview link shows it with ?version=pending, and the saved text without", async () => {
    const live = await post("preview-pending", "published");
    await savePending(live.id, { title: "The new text" });
    const link = await request(
      "editor",
      "POST",
      `/api/blog/${live.id}/preview-link`,
      {},
    );
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const saved = await request("anonymous", "GET", link.body.path);
    expect(saved.body.title).toBe("Post preview-pending");
    expect(saved.body.pendingVersion).toBeUndefined();
    const next = await request(
      "anonymous",
      "GET",
      `${link.body.path}?version=pending`,
    );
    expect(next.status).toBe(200);
    expect(next.body).toMatchObject({
      title: "The new text",
      preview: true,
      pendingVersion: true,
    });
  });

  it("with ?version=pending a link made with unsaved shows the pending version, never the autosave", async () => {
    const live = await post("preview-both", "published");
    await savePending(live.id, { title: "The text for the patch" });
    const put = await request("editor", "PUT", `/api/blog/${live.id}/autosave`, { title: "Typing on the live post" });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const link = await request("editor", "POST", `/api/blog/${live.id}/preview-link`, { unsaved: true });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const now = await request("anonymous", "GET", link.body.path);
    expect(now.body).toMatchObject({ title: "Typing on the live post", unsaved: true });
    const next = await request("anonymous", "GET", `${link.body.path}?version=pending`);
    expect(next.body).toMatchObject({ title: "The text for the patch", pendingVersion: true });
    expect(next.body.unsaved).toBeUndefined();
  });

  it("a release refuses apply-pending for a post with no pending version", async () => {
    const live = await post("nothing-pending", "published");
    await expect(
      kind().describe({ ref: live.id, action: "apply-pending", payload: {} }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await savePending(live.id, { title: "Now there is one" });
    expect(
      await kind().describe({
        ref: live.id,
        action: "apply-pending",
        payload: {},
      }),
    ).toEqual({ title: "Post nothing-pending" });
  });

  it("applies it in the release's transaction, keeps the status, and a revert brings both back", async () => {
    const live = await post("guide-5-3", "published");
    await savePending(live.id, {
      title: "Guide for 5.3",
      excerpt: "New builds",
    });
    const item = {
      id: "i",
      releaseId: "r",
      ref: live.id,
      action: "apply-pending",
      payload: {},
    };
    const snapshot = await db.transaction((tx: any) =>
      kind().apply(item, { tx }),
    );
    expect(await postRow(live.id)).toMatchObject({
      title: "Guide for 5.3",
      excerpt: "New builds",
      status: "published",
    });
    // It joined the history and no longer waits.
    const after = await versions(live.id);
    expect(after.some((v: any) => v.kind === "pending")).toBe(false);
    expect(after.at(-1)).toEqual({ kind: "revision", title: "Guide for 5.3" });

    broadcasts.length = 0;
    emitted.length = 0;
    await kind().afterPublish(item);
    // The site re-reads the post; nobody is mailed again.
    expect(feed()).toEqual([
      expect.objectContaining({ type: "post:changed", slug: "guide-5-3" }),
    ]);
    expect(emitted.map((e) => e.name)).not.toContain("blog:post:published");

    await db.transaction((tx: any) => kind().revert(item, snapshot, { tx }));
    expect(await postRow(live.id)).toMatchObject({
      title: "Post guide-5-3",
      status: "published",
    });
    const waiting = (
      await request("editor", "GET", `/api/blog/${live.id}/pending`)
    ).body.pending;
    expect(waiting.snapshot).toMatchObject({
      title: "Guide for 5.3",
      excerpt: "New builds",
    });
  });

  it("a pending version dropped after it was added makes the whole release fail", async () => {
    const a = await post("goes-out", "draft");
    const b = await post("dropped", "published");
    await savePending(b.id, { title: "Will be dropped" });
    expect(
      (await request("editor", "DELETE", `/api/blog/${b.id}/pending`)).body,
    ).toEqual({ deleted: true });
    await expect(
      db.transaction(async (tx: any) => {
        await kind().apply(
          { id: "1", releaseId: "r", ref: a.id, action: "publish", payload: {} },
          { tx },
        );
        await kind().apply(
          {
            id: "2",
            releaseId: "r",
            ref: b.id,
            action: "apply-pending",
            payload: {},
          },
          { tx },
        );
      }),
    ).rejects.toThrow(/no pending version/);
    expect((await postRow(a.id)).status).toBe("draft");
  });
});
