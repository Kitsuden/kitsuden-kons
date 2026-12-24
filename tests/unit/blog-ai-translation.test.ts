/**
 * kon-blog 2.5.0: translate posts with AI (src/ai-translate.ts, src/ai-translate.routes.ts)
 * ============================================================================
 *
 * Real SQL with PGlite (the setup of blog-editorial.test.ts) and the kon's own migrations, 0017
 * included. The agent engine is a double of `ctx.agents.run` that "translates" by prefixing each
 * text with the language, and can be told to break links, answer garbage or fail. The queue is a
 * double that records what was added and runs it through the handler the kon registers.
 *
 * What must hold: nothing the AI writes is published or lands on a live row; a new language is a
 * DRAFT; an existing translation gets an autosave; every result carries its provenance; a bulk
 * request reports each item and one failure never stops the others.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { resetAuthz } from "@kitsuden/engine";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { linksOf, segmentsOf } from "../../kons/kon-blog/src/ai-translate";
import { glossaryRule, glossaryTerms } from "../../kons/kon-blog/src/glossary";
import { AI_TRANSLATION_QUEUE, registerBlogAiPolicy, registerBlogAiQueue } from "../../kons/kon-blog/src/ai-translate.routes";
import { registerBlogPolicy } from "../../kons/kon-blog/src/blog.policy";
import { createBlogRouter } from "../../kons/kon-blog/src/routes";
import { applyKonBlogMigration } from "./helpers/kon-blog-migration";

const ADMIN = "u-admin-0000000000000000000000";
const EDITOR = "u-editor-000000000000000000000";
const USER = "u-user-00000000000000000000000";

const USERS: Record<string, Record<string, unknown> | null> = {
  anonymous: null,
  user: { id: USER, role: "user" },
  editor: { id: EDITOR, role: "editor" },
  admin: { id: ADMIN, role: "admin" },
  blogAgent: { id: "agent-2", role: "agent", scopes: ["blog:*"] },
};

let client: PGlite;
let app: Hono;
let ctx: any;

// ── The agent engine double ─────────────────────────────────────────────────

type Mode = "ok" | "bad-link" | "garbage" | "throw" | "drop";
let mode: Mode = "ok";
/** Source texts that make the double fail (for one bulk item). */
let failOn: string | null = null;
const runs: any[] = [];

const agents = {
  run: async (options: any) => {
    runs.push(options);
    if (String(options.message).startsWith("You help an editor")) return assistAnswer(options);
    const to = /into the language "([^"]+)"/.exec(options.message)?.[1] ?? "??";
    const items = JSON.parse(options.context) as Array<{ id: string; kind: string; text: string }>;
    if (mode === "throw" || (failOn && items.some((i) => i.text.includes(failOn!)))) throw new Error("provider down");
    if (mode === "garbage") return answer("I cannot do that.");
    const translations: Record<string, string> = {};
    for (const i of items) {
      if (mode === "drop" && i.kind === "markdown") continue;
      let text = `${to.toUpperCase()} ${i.text}`;
      if (mode === "bad-link") text = text.replace(/https:\/\/example\.test\/[a-z]+/g, "https://evil.test/x");
      translations[i.id] = text;
    }
    return answer("Here it is:\n```json\n" + JSON.stringify({ translations }) + "\n```");
  },
};
/** Writing help (ai-assist.ts): rewrites prefix the text, suggestions are long on purpose. */
function assistAnswer(options: any) {
  const { text } = JSON.parse(options.context) as { title: string; text: string };
  if (mode === "throw") throw new Error("provider down");
  if (/"suggestions"/.test(options.message)) {
    return answer(JSON.stringify({ suggestions: [`«${"Título muy largo ".repeat(6)}»`, "Segunda idea", "Segunda idea"] }));
  }
  const result = mode === "bad-link" ? `${text} [más](https://evil.test/x)` : `REESCRITO ${text}`;
  return answer(JSON.stringify({ result }));
}
function answer(response: string) {
  return { response, sessionId: "s", traceId: `trace-${runs.length}`, provider: "test", model: "model-1", tokensIn: 1, tokensOut: 1, toolCalls: [] };
}

// ── The queue double ────────────────────────────────────────────────────────

const handlers = new Map<string, (job: any) => Promise<unknown>>();
const added: Array<{ queue: string; name: string; payload: any; options: any }> = [];
const queue = {
  handle: (name: string, fn: (job: any) => Promise<unknown>) => void handlers.set(name, fn),
  add: async (q: string, name: string, payload: unknown, options: unknown) => {
    added.push({ queue: q, name, payload, options });
    return { id: `job-${added.length}` };
  },
  name: (q: string) => q,
};

/** Runs every queued job as `actor`, as the core would. */
async function drain(actor: Record<string, unknown> | null = { id: EDITOR, role: "editor" }) {
  for (const j of added.splice(0)) {
    await handlers.get(j.queue)!({ id: "x", queue: j.queue, name: j.name, payload: j.payload, attempt: 1, maxAttempts: 2, actor, requestId: null });
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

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
  return { status: res.status, body: json };
}

async function one<T = any>(sqlText: string, params: unknown[] = []): Promise<T> {
  return (await client.query<T>(sqlText, params)).rows[0] as T;
}

const BLOCKS = [
  { id: "b1", type: "richtext", order: 0, data: { format: "markdown", content: "## Hola\n\nLee la [guía](https://example.test/guia) y `npm i`." } },
  { id: "b2", type: "image-gallery", order: 1, data: { images: [{ url: "https://example.test/a.png", alt: "Un mapa", caption: "El mapa" }] } },
  { id: "b3", type: "callout", order: 2, data: { variant: "info", title: "Ojo", content: "Cuidado" } },
  { id: "b4", type: "build", order: 3, data: { title: "Mi build", url: "https://example.test/build" } },
];

async function original(slug = "guia", extra: Record<string, unknown> = {}) {
  const made = await request("editor", "POST", "/api/blog", {
    title: "Guía de inicio",
    slug,
    excerpt: "Todo lo básico",
    metaTitle: "Guía de inicio para nuevos jugadores",
    metaDescription: "Lo básico en cinco minutos",
    seoOverrides: { og: { title: "Guía", imageAlt: "Portada" }, focusKeyword: "guía" },
    blocks: BLOCKS,
    locale: "es",
    ...extra,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body;
}

async function configure(fields: Record<string, unknown> = { translatorAgentId: "agent-translator" }) {
  const r = await request("admin", "PUT", "/api/blog/ai/settings", fields);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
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
    -- kon-games' table, with only what kon-blog reads of it (its 0005_glossary.sql column).
    CREATE TABLE games (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), glossary jsonb);
  `);
  await applyKonBlogMigration(client, "0013_editorial_workflow.sql");
  await applyKonBlogMigration(client, "0014_sites_and_plans.sql");
  await applyKonBlogMigration(client, "0015_access_email_and_patch.sql");
  await client.exec(
    readFileSync(join(__dirname, "..", "..", "kons", "kon-blog", "migrations", "0011_revisions_and_preview_links.sql"), "utf-8")
  );
  await applyKonBlogMigration(client, "0016_preview_unsaved.sql");
  // The migration under test: the file that ships.
  await applyKonBlogMigration(client, "0017_ai_translation.sql");
  const db = drizzle(client);

  ctx = createTestKonContext({
    db: { instance: db } as any,
    auth: {
      requireAuth: async (c: any, next: any) => (c.get("user") ? next() : c.json({ error: "Unauthorized" }, 401)),
      optionalAuth: async (_c: any, next: any) => next(),
      usersById: async (ids: string[]) =>
        new Map(ids.filter((id) => id === ADMIN || id === EDITOR || id === USER).map((id) => [id, { id, name: id, image: null }])),
    } as any,
    cache: { get: async () => null, set: async () => {}, del: async () => {}, invalidate: async () => {} } as any,
    events: { emit: () => {} } as any,
    realtime: { broadcast: () => {} } as any,
    agents: agents as any,
    queue: queue as any,
  });
  registerBlogAiQueue(ctx);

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
  registerBlogAiPolicy();
  ctx.agents = agents;
  ctx.queue = queue;
  mode = "ok";
  failOn = null;
  runs.length = 0;
  added.length = 0;
  await client.exec(
    "DELETE FROM blog_ai_translations; DELETE FROM blog_ai_jobs; DELETE FROM blog_ai_usage; DELETE FROM blog_ai_settings; DELETE FROM blog_posts; DELETE FROM games;"
  );
});

// ═══════════════════════════════════════════════════════════════════════════

describe("what is sent to the model", () => {
  it("text fields become segments; ids, types, URLs and other blocks are never sent", () => {
    const { segments } = segmentsOf({
      title: "T",
      excerpt: "E",
      blufText: null,
      faqData: [{ q: "¿Q?", a: "A" }],
      metaTitle: "M",
      metaDescription: null,
      seoOverrides: { og: { imageAlt: "Alt" }, canonicalUrl: "https://example.test/c" },
      blocks: BLOCKS,
    });
    const texts = segments.map((s) => `${s.kind}:${s.text}`);
    expect(texts).toEqual([
      "title:T",
      "excerpt:E",
      "meta-title:M",
      "faq-question:¿Q?",
      "faq-answer:A",
      "image-alt:Alt",
      `markdown:${BLOCKS[0]!.data.content}`,
      "image-alt:Un mapa",
      "caption:El mapa",
      "heading:Ojo",
      "plain-text:Cuidado",
    ]);
    // The card (`build`) is not sent: its title is a link label to a tool, kept as it is.
    expect(texts.join(" ")).not.toContain("Mi build");
    expect(texts.join(" ")).not.toContain("canonical");
  });

  it("finds links in Markdown, HTML and bare URLs", () => {
    expect(linksOf('[a](https://x.test/a "t") <a href="/b">b</a> see https://x.test/c.')).toEqual([
      "/b",
      "https://x.test/a",
      "https://x.test/c",
    ]);
  });
});

describe("settings", () => {
  it("the team reads them; only a human site administrator changes them", async () => {
    const before = await request("editor", "GET", "/api/blog/ai/settings");
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body).toMatchObject({ engine: true, ready: false, queue: true, callsLeftToday: 200 });
    expect(before.body.settings.translatorAgentId).toBeNull();

    expect((await request("user", "GET", "/api/blog/ai/settings")).status).toBe(403);
    expect((await request("editor", "PUT", "/api/blog/ai/settings", { translatorAgentId: "a" })).status).toBe(403);
    expect((await request("blogAgent", "PUT", "/api/blog/ai/settings", { translatorAgentId: "a" })).status).toBe(403);

    const set = await request("admin", "PUT", "/api/blog/ai/settings", { translatorAgentId: "agent-translator", dailyLimit: 5 });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body).toMatchObject({ ready: true, callsLeftToday: 5 });
    expect(set.body.settings).toMatchObject({ translatorAgentId: "agent-translator", dailyLimit: 5, updatedBy: ADMIN });
  });
});

describe("translate one post", () => {
  it("409 with no agent engine, and with no agent chosen", async () => {
    const post = await original();
    const none = await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en" });
    expect(none.status).toBe(409);
    expect(none.body.error).toMatch(/No agent is chosen/);

    await configure();
    ctx.agents = undefined;
    const noEngine = await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en" });
    expect(noEngine.status).toBe(409);
    expect(noEngine.body.error).toMatch(/no agent engine/);
    expect(runs).toHaveLength(0);
  });

  it("a missing language becomes a DRAFT with the text translated, structure and links kept, and its provenance", async () => {
    const post = await original();
    await configure();
    const r = await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);

    // One call, as the chosen agent, with no tools and the injection filter.
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ agentId: "agent-translator", allowedTools: [], processors: [{ id: "injection", strategy: "warn" }] });

    const draft = r.body.post;
    expect(draft).toMatchObject({
      status: "draft",
      locale: "en",
      slug: "guia-en",
      title: "EN Guía de inicio",
      excerpt: "EN Todo lo básico",
      metaDescription: "EN Lo básico en cinco minutos",
      translatedFromId: post.id,
      translationGroupId: post.id,
    });
    // A meta title is clipped to what the column holds.
    expect(draft.metaTitle.length).toBeLessThanOrEqual(70);
    expect(draft.seoOverrides).toEqual({ og: { title: "EN Guía", imageAlt: "EN Portada" }, focusKeyword: "EN guía" });

    const blocks = draft.blocks as any[];
    expect(blocks.map((b) => `${b.id}:${b.type}`)).toEqual(["b1:richtext", "b2:image-gallery", "b3:callout", "b4:build"]);
    expect(blocks[0].data.content).toBe("EN ## Hola\n\nLee la [guía](https://example.test/guia) y `npm i`.");
    expect(blocks[1].data.images[0]).toEqual({ url: "https://example.test/a.png", alt: "EN Un mapa", caption: "EN El mapa" });
    expect(blocks[2].data).toMatchObject({ variant: "info", title: "EN Ojo", content: "EN Cuidado" });
    expect(blocks[3].data).toEqual(BLOCKS[3]!.data);

    // The original did not change, except joining the group.
    const after = await one<any>("SELECT title, status, translation_group_id FROM blog_posts WHERE id = $1", [post.id]);
    expect(after).toMatchObject({ title: "Guía de inicio", status: "draft", translation_group_id: post.id });

    // Provenance: the row, and a note on the draft.
    expect(r.body.translation).toMatchObject({ kind: "draft", status: "done", targetPostId: draft.id, sourcePostId: post.id, calls: 1 });
    expect(r.body.translation.generated).toMatchObject({ agentId: "agent-translator", provider: "test", model: "model-1", traceId: "trace-1" });
    const note = await one<any>("SELECT body FROM blog_post_notes WHERE post_id = $1", [draft.id]);
    expect(note.body).toMatch(/Translated with AI.*model model-1.*review it before publishing/i);

    const listed = await request("editor", "GET", `/api/blog/${draft.id}/ai-translations`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.docs).toHaveLength(1);
    expect(listed.body.hasMore).toBe(false);

    // And list-translations sees a normal translation.
    const group = await request("editor", "GET", `/api/blog/${post.id}/translations`);
    expect(group.body.docs.map((d: any) => d.locale).sort()).toEqual(["en", "es"]);
  });

  it("a translation that changes a link, leaves a text out or is not JSON writes nothing (502)", async () => {
    const post = await original();
    await configure();
    for (const m of ["bad-link", "drop", "garbage", "throw"] as Mode[]) {
      mode = m;
      const r = await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en" });
      expect(r.status, `${m}: ${JSON.stringify(r.body)}`).toBe(502);
    }
    expect((await one<any>("SELECT count(*)::int AS n FROM blog_posts")).n).toBe(1);
    expect((await one<any>("SELECT count(*)::int AS n FROM blog_ai_translations")).n).toBe(0);
  });

  it("400 for the post's own language; an agent without a signer must name the author", async () => {
    const post = await original();
    await configure();
    expect((await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "es" })).status).toBe(400);
    const agent = await request("blogAgent", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en" });
    expect(agent.status).toBe(400);
    expect(agent.body.field).toBe("authorId");
    const named = await request("blogAgent", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en", authorId: EDITOR });
    expect(named.status, JSON.stringify(named.body)).toBe(201);
    expect(named.body.post).toMatchObject({ status: "draft", authorId: EDITOR });
  });

  it("an OUTDATED translation is never touched: the new text is the editor's autosave, then mark-translation-current works", async () => {
    const post = await original();
    await configure();
    const made = await request("editor", "POST", `/api/blog/${post.id}/translations`, { locale: "en" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const target = made.body;
    await new Promise((r) => setTimeout(r, 20));
    const edited = await request("editor", "PATCH", `/api/blog/${post.id}`, { title: "Guía de inicio, revisada" });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const before = await one<any>("SELECT title, blocks, updated_at FROM blog_posts WHERE id = $1", [target.id]);

    const r = await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.translation).toMatchObject({ kind: "autosave", targetPostId: target.id });
    expect(r.body.post).toBeNull();

    // The live row is exactly as it was.
    const after = await one<any>("SELECT title, blocks, updated_at FROM blog_posts WHERE id = $1", [target.id]);
    expect(after).toEqual(before);

    // The editor finds it as their autosave, fresh (not stale).
    const autosave = await request("editor", "GET", `/api/blog/${target.id}/autosave`);
    expect(autosave.body.autosave.id).toBe(r.body.autosave.id);
    expect(autosave.body.autosave.stale).toBe(false);
    expect(autosave.body.autosave.snapshot.title).toBe("EN Guía de inicio, revisada");

    // A second run would replace unsaved work: refused, and the model is not called.
    const calls = runs.length;
    const again = await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en" });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("unsaved_work");
    expect(runs.length).toBe(calls);

    // The editor saves it, then marks the translation current, as today.
    const saved = await request("editor", "PATCH", `/api/blog/${target.id}`, { title: autosave.body.autosave.snapshot.title });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const current = await request("editor", "POST", `/api/blog/${target.id}/translation-current`);
    expect(current.status).toBe(200);
    const group = await request("editor", "GET", `/api/blog/${post.id}/translations`);
    expect(group.body.docs.find((d: any) => d.id === target.id).outdated).toBe(false);
  });

  it("409 when that language's version was translated from another post", async () => {
    const post = await original();
    await configure();
    const en = await request("editor", "POST", `/api/blog/${post.id}/translations`, { locale: "en" });
    const r = await request("editor", "POST", `/api/blog/${en.body.id}/ai-translations`, { locale: "pt" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    // pt was translated from en: translating es → pt is refused.
    const refused = await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "pt" });
    expect(refused.status).toBe(409);
    expect(refused.body.existingId).toBe(r.body.post.id);
  });

  it("the daily limit counts model calls", async () => {
    await configure({ translatorAgentId: "agent-translator", dailyLimit: 1 });
    const a = await original("a");
    const b = await original("b");
    expect((await request("editor", "POST", `/api/blog/${a.id}/ai-translations`, { locale: "en" })).status).toBe(201);
    const over = await request("editor", "POST", `/api/blog/${b.id}/ai-translations`, { locale: "en" });
    expect(over.status).toBe(429);
    expect(runs).toHaveLength(1);
  });
});

describe("bulk", () => {
  it("plans posts × languages, runs each item in the background, and reports each one", async () => {
    await configure();
    const a = await original("a");
    const b = await original("b", { title: "Rompe esto", blocks: [] });
    // `a` already has an up-to-date English version.
    await request("editor", "POST", `/api/blog/${a.id}/translations`, { locale: "en" });
    failOn = "Rompe esto";

    const r = await request("editor", "POST", "/api/blog/ai/translation-jobs", { postIds: [a.id, b.id, "00000000-0000-4000-8000-000000000000"], locales: ["en", "pt"] });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body.notFound).toEqual(["00000000-0000-4000-8000-000000000000"]);
    expect(r.body.job).toMatchObject({ total: 4, finished: false, counts: { queued: 3, skipped: 1 } });
    const skipped = r.body.items.find((i: any) => i.status === "skipped");
    expect(skipped).toMatchObject({ sourcePostId: a.id, targetLocale: "en", kind: "autosave" });
    expect(skipped.error).toMatch(/up to date/);
    expect(added).toHaveLength(3);
    expect(added[0]).toMatchObject({ queue: AI_TRANSLATION_QUEUE, options: { attempts: 2 } });
    expect(runs).toHaveLength(0);

    await drain();

    const job = await request("editor", "GET", `/api/blog/ai/translation-jobs/${r.body.job.id}`);
    expect(job.status, JSON.stringify(job.body)).toBe(200);
    expect(job.body.job).toMatchObject({ finished: true, counts: { done: 1, failed: 2, skipped: 1, queued: 0, running: 0 } });
    const done = job.body.items.find((i: any) => i.status === "done");
    expect(done).toMatchObject({ sourcePostId: a.id, targetLocale: "pt", kind: "draft" });
    expect(done.generated.model).toBe("model-1");
    const failed = job.body.items.filter((i: any) => i.status === "failed");
    expect(failed.every((i: any) => i.sourcePostId === b.id && /could not answer/.test(i.error))).toBe(true);

    const pt = await one<any>("SELECT status, locale FROM blog_posts WHERE id = $1", [done.targetPostId]);
    expect(pt).toEqual({ status: "draft", locale: "pt" });
    // Nothing anywhere was published.
    expect((await one<any>("SELECT count(*)::int AS n FROM blog_posts WHERE status <> 'draft'")).n).toBe(0);

    const list = await request("editor", "GET", "/api/blog/ai/translation-jobs?limit=1");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.docs).toHaveLength(1);
  });

  it("a filter takes the originals that match; an outdated translation gets an autosave", async () => {
    await configure();
    const a = await original("a");
    const en = await request("editor", "POST", `/api/blog/${a.id}/translations`, { locale: "en" });
    await new Promise((r) => setTimeout(r, 20));
    await request("editor", "PATCH", `/api/blog/${a.id}`, { excerpt: "Nuevo resumen" });

    const r = await request("editor", "POST", "/api/blog/ai/translation-jobs", { filter: { locale: "es" }, locales: ["en"] });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    // The English version is a translation, not an original: only `a` is a source.
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0]).toMatchObject({ kind: "autosave", status: "queued", targetPostId: en.body.id });
    await drain();
    const job = await request("editor", "GET", `/api/blog/ai/translation-jobs/${r.body.job.id}`);
    expect(job.body.items[0].status, JSON.stringify(job.body.items[0])).toBe("done");
    const autosave = await request("editor", "GET", `/api/blog/${en.body.id}/autosave`);
    expect(autosave.body.autosave.snapshot.excerpt).toBe("EN Nuevo resumen");
    expect((await one<any>("SELECT excerpt FROM blog_posts WHERE id = $1", [en.body.id])).excerpt).toBe("Todo lo básico");
  });

  it("refuses with no queue (409), past the cap (400) and past today's calls (429)", async () => {
    await configure({ translatorAgentId: "agent-translator", dailyLimit: 2 });
    const a = await original("a");
    ctx.queue = undefined;
    expect((await request("editor", "POST", "/api/blog/ai/translation-jobs", { postIds: [a.id], locales: ["en"] })).status).toBe(409);
    ctx.queue = queue;

    const tooMany = await request("editor", "POST", "/api/blog/ai/translation-jobs", { postIds: [a.id], locales: ["en", "pt", "fr"] });
    expect(tooMany.status, JSON.stringify(tooMany.body)).toBe(429);
    expect(tooMany.body.callsLeft).toBe(2);

    await client.exec(`
      INSERT INTO blog_posts (title, slug, author_id, locale)
      SELECT 'P' || i, 'p-' || i, '${EDITOR}', 'es' FROM generate_series(1, 51) AS i;
    `);
    const filter = await request("editor", "POST", "/api/blog/ai/translation-jobs", { filter: {}, locales: ["en"] });
    expect(filter.status).toBe(400);
    expect(filter.body.message).toMatch(/more than 50/);

    const ids = (await client.query<{ id: string }>("SELECT id FROM blog_posts WHERE slug LIKE 'p-%' ORDER BY slug LIMIT 11")).rows.map((x) => x.id);
    const cap = await request("editor", "POST", "/api/blog/ai/translation-jobs", {
      postIds: ids,
      locales: ["en", "pt", "fr", "de", "it", "ja", "ko", "zh", "ru", "nl"],
    });
    expect(cap.status).toBe(400);
    expect(cap.body.message).toMatch(/at most 100/);
    expect(added).toHaveLength(0);
  });

  it("cancelling stops the queued items; a cancelled item does not run", async () => {
    await configure();
    const a = await original("a");
    const r = await request("editor", "POST", "/api/blog/ai/translation-jobs", { postIds: [a.id], locales: ["en", "pt"] });
    expect(r.status).toBe(202);
    const cancelled = await request("editor", "POST", `/api/blog/ai/translation-jobs/${r.body.job.id}/cancel`);
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.job).toMatchObject({ finished: true, counts: { cancelled: 2 } });
    await drain();
    expect(runs).toHaveLength(0);
    expect((await one<any>("SELECT count(*)::int AS n FROM blog_posts")).n).toBe(1);
  });

  it("an item whose requester is no longer on the team fails without calling the model", async () => {
    await configure();
    const a = await original("a");
    await request("editor", "POST", "/api/blog/ai/translation-jobs", { postIds: [a.id], locales: ["en"] });
    await drain({ id: USER, role: "user" });
    const row = await one<any>("SELECT status, error FROM blog_ai_translations");
    expect(row.status).toBe("failed");
    expect(row.error).toMatch(/no longer translate/);
    expect(runs).toHaveLength(0);
  });

  it("an ordinary account cannot start a job", async () => {
    await configure();
    const a = await original("a");
    expect((await request("user", "POST", "/api/blog/ai/translation-jobs", { postIds: [a.id], locales: ["en"] })).status).toBe(403);
    expect((await request("anonymous", "POST", "/api/blog/ai/translation-jobs", { postIds: [a.id], locales: ["en"] })).status).toBe(401);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2.7.0: the game's glossary, and help while writing
// ═══════════════════════════════════════════════════════════════════════════

const GLOSSARY = [
  { term: "Echo", translations: { es: "Eco", pt: "Eco" } },
  { term: "Rover", keep: true, note: "the player character" },
  { term: "Tacet Field", translations: { es: "Campo Tácito" } },
];

/** A game with that glossary, linked to `postId` when given. */
async function gameWithGlossary(postId?: string): Promise<string> {
  const game = await one<{ id: string }>("INSERT INTO games (glossary) VALUES ($1) RETURNING id", [JSON.stringify(GLOSSARY)]);
  if (postId) await client.query("INSERT INTO blog_posts_to_games (post_id, game_id) VALUES ($1, $2)", [postId, game.id]);
  return game.id;
}

describe("the game's glossary", () => {
  it("only the terms the text names go along, each with the name to write in that language", () => {
    const terms = glossaryTerms(GLOSSARY, "Equipa el Eco de Rover antes de entrar.", "es", "en");
    expect(terms).toEqual([
      { source: "Eco", use: "Echo" },
      { source: "Rover", use: "Rover", note: "the player character" },
    ]);
    expect(glossaryRule([])).toBe("");
    expect(glossaryRule(terms)).toContain('"use":"Echo"');
  });

  it("AI translation gives the model the glossary of the post's games", async () => {
    await configure();
    const post = await original("glosario", { title: "Guía del Eco de Rover" });
    await gameWithGlossary(post.id);
    const r = await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const message = String(runs[0].message);
    expect(message).toContain("glossary");
    expect(message).toContain('{"source":"Eco","use":"Echo"}');
    expect(message).not.toContain("Tacet Field");
  });

  it("without kon-games' column there is no glossary, and translation still works", async () => {
    await configure();
    await client.exec("ALTER TABLE games RENAME COLUMN glossary TO glossary_off");
    try {
      const post = await original("sin-glosario", { title: "Guía del Eco" });
      const r = await request("editor", "POST", `/api/blog/${post.id}/ai-translations`, { locale: "en" });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(String(runs[0].message)).not.toContain("glossary");
    } finally {
      await client.exec("ALTER TABLE games RENAME COLUMN glossary_off TO glossary");
    }
  });
});

describe("help while writing", () => {
  const assist = (body: Record<string, unknown>, who: keyof typeof USERS = "editor") =>
    request(who, "POST", "/api/blog/ai/assist", body);

  it("rewrites a text and writes nothing; it counts one call", async () => {
    await configure();
    const r = await assist({ task: "shorten", text: "Lee la [guía](https://example.test/guia).", locale: "es" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      task: "shorten",
      result: "REESCRITO Lee la [guía](https://example.test/guia).",
      suggestions: [],
      generated: { agentId: "agent-translator", model: "model-1" },
    });
    expect((await one<{ uses: number }>("SELECT uses FROM blog_ai_usage")).uses).toBe(1);
    expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM blog_posts")).n).toBe(0);
  });

  it("suggestions are clipped to their length and repeated ones dropped", async () => {
    await configure();
    const r = await assist({ task: "seo-title", text: "Todo sobre el parche", locale: "es", title: "Parche 5.3" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.result).toBeNull();
    expect(r.body.suggestions).toHaveLength(2);
    expect(r.body.suggestions[0].length).toBeLessThanOrEqual(60);
    expect(r.body.suggestions[0]).not.toMatch(/^«/);
  });

  it("an answer that adds a link is refused", async () => {
    await configure();
    mode = "bad-link";
    const r = await assist({ task: "lengthen", text: "Un texto sin enlaces.", locale: "es" });
    expect(r.status).toBe(502);
  });

  it("the post's games' glossary goes along, and so do gameIds for a post not saved yet", async () => {
    await configure();
    const post = await original("ayuda-glosario");
    await gameWithGlossary(post.id);
    const withPost = await assist({ task: "proofread", text: "El Eco de Rover.", locale: "en", postId: post.id });
    expect(withPost.body.glossaryTerms).toBe(2);
    expect(String(runs.at(-1).message)).toContain('{"source":"Eco","use":"Echo"}');

    const game = await gameWithGlossary();
    const withGames = await assist({ task: "proofread", text: "El Campo Tácito.", locale: "es", gameIds: [game] });
    expect(withGames.body.glossaryTerms).toBe(1);
    expect(String(runs.at(-1).message)).toContain('"use":"Campo Tácito"');
  });

  it("needs a chosen agent, and is the team's", async () => {
    expect((await assist({ task: "proofread", text: "Hola", locale: "es" })).status).toBe(409);
    await configure();
    expect((await assist({ task: "proofread", text: "Hola", locale: "es" }, "user")).status).toBe(403);
    expect((await assist({ task: "proofread", text: "Hola", locale: "es" }, "anonymous")).status).toBe(401);
    expect((await assist({ task: "translate", text: "Hola", locale: "es" })).status).toBe(422);
  });
});
