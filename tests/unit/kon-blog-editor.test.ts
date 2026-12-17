/**
 * kon-blog's posts view: the pure modules and what the sources must keep
 * ============================================================================
 *
 * The posts list and the post editor moved from the core's admin into kon-blog as a Web Component
 * (`kons/kon-blog/admin-src/`, built into `admin/posts.js`). The core pinned their behaviour in
 * three tests (blog-editing, blog-editor, blog/seo-calculator) and in `views/content/posts.test.ts`;
 * those tests went with the core's copy, so what they guarded is pinned here against the kon's code:
 *
 *   1. The list's rows (reading time, visibility, author) and its CSV.
 *   2. The SEO score: the same algorithm, now a module of its own instead of a copy in the test.
 *   3. The body a save sends fits the API's schema (no nulls for optionals, `tagIds`, categories
 *      always when editing, blocks travel, the version for the conflict check).
 *   4. The routes keep the version check, categories and tags that the editor relies on.
 *   5. The editor's sources keep the autosave and image-insertion rules (each failure is silent).
 *   6. The preview's markdown parser never lets a link run a script.
 *
 * The built element itself (list, editor, saving, conflicts, images, drafts) is driven in a DOM in
 * kon-blog-admin-view.test.ts.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { transformEntryToPost, isUuid } from "../../kons/kon-blog/admin-src/dataset";
import { parseInline, parseMarkdown, safeUrl } from "../../kons/kon-blog/admin-src/markdown";
import { mediaUrl, uploadResult } from "../../kons/kon-blog/admin-src/media";
import {
  buildPostBody,
  conflictOf,
  emptyForm,
  formFromPost,
  generateSlug,
  withGroupsInText,
  emptySeo,
  type PostForm,
} from "../../kons/kon-blog/admin-src/post-body";
import { postRow, postVisibility, readingMinutes, toCsv } from "../../kons/kon-blog/admin-src/posts";
import { calculateSeoScore, seoChecklist, seoVerdict, type SeoInput } from "../../kons/kon-blog/admin-src/seo";
import { autosaveBody, autosaveKey, formWithSnapshot, snapshotDiffers } from "../../kons/kon-blog/admin-src/server-draft";
import { blocksForSave, bodyText, inRenderOrder, isHtmlBlock, isTextBlock, newTextBlock, withText, withTextBlock } from "../../kons/kon-blog/admin-src/body-blocks";

const ROOT = resolve(__dirname, "../..");
const KON = join(ROOT, "kons/kon-blog");
const SRC = join(KON, "admin-src");

/** The source without its comments: a rule written in a comment is not a rule kept. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

const read = (path: string) => readFileSync(path, "utf8");

// ── 1. The list's rows ────────────────────────────────────────────────────────

describe("posts list rows (ported from the core's posts.test.ts)", () => {
  const NOW = new Date("2026-11-11T12:00:00Z");

  it("reading time: 200 words a minute, at least one, none for an empty post", () => {
    expect(readingMinutes("word ".repeat(10))).toBe(1);
    expect(readingMinutes("word ".repeat(401))).toBe(3);
    expect(readingMinutes("   ")).toBeNull();
    expect(readingMinutes(undefined)).toBeNull();
  });

  it("visibility: only a published post whose date has come is live", () => {
    expect(postVisibility("published", "2026-11-01T00:00:00Z", NOW)).toBe("live");
    expect(postVisibility("published", "2026-12-01T00:00:00Z", NOW)).toBe("scheduled");
    expect(postVisibility("scheduled", "2026-12-01T00:00:00Z", NOW)).toBe("scheduled");
    expect(postVisibility("draft", "2026-11-01T00:00:00Z", NOW)).toBe("hidden");
    expect(postVisibility("archived", null, NOW)).toBe("hidden");
    expect(postVisibility("published", null, NOW)).toBe("live");
  });

  it("a row carries the author's name (or email), the language in capitals and the slug", () => {
    const row = postRow(
      {
        id: 7,
        title: "Guji",
        slug: "guji",
        status: "published",
        locale: "en",
        author: { email: "ana@example.com" },
        content: "one two three",
        publishedAt: "2026-11-01T00:00:00Z",
      },
      NOW
    );
    expect(row).toMatchObject({
      id: "7",
      title: "Guji",
      slug: "guji",
      locale: "EN",
      author: "ana@example.com",
      readingMinutes: 1,
      visibility: "live",
    });
    expect(postRow({ id: 1 }, NOW)).toMatchObject({ status: "draft", locale: "ES", author: null });
  });

  it("the CSV quotes what needs quoting and defuses formulas", () => {
    const csv = toCsv(["title", "slug"], [["A, \"quoted\" title", "=HYPERLINK(1)"]]);
    expect(csv.split("\r\n")[0]).toBe("title,slug");
    expect(csv).toContain('"A, ""quoted"" title"');
    // A cell a spreadsheet would run as a formula is written as text.
    expect(csv).not.toMatch(/(^|,)=HYPERLINK/m);
  });
});

// ── 2. The SEO score (ported from the core's blog/seo-calculator.test.ts) ────

describe("SEO score", () => {
  const base = (over: Partial<SeoInput> = {}): SeoInput => ({
    title: "x".repeat(40),
    slug: "test",
    content: "x".repeat(301),
    excerpt: "x".repeat(140),
    seoOverrides: { metaTitle: "", metaDescription: "" },
    featuredImageId: "",
    tags: [],
    ...over,
  });

  it("title: 20 for 30-60 characters, 10 for any other length, 0 empty", () => {
    expect(calculateSeoScore(base({ title: "How to Build a Modern Blog with SvelteKit" }))).toBeGreaterThanOrEqual(20);
    expect(calculateSeoScore(base({ title: "Hi" }))).toBeGreaterThanOrEqual(10);
    expect(calculateSeoScore(base({ title: "" }))).toBeLessThan(calculateSeoScore(base({ title: "Good Title" })));
    expect(calculateSeoScore(base({ title: "x".repeat(30) }))).toBe(calculateSeoScore(base({ title: "x".repeat(60) })));
    // The exact points: 40 characters is full marks, 10 or 61 half.
    const full = calculateSeoScore(base());
    expect(full - calculateSeoScore(base({ title: "x".repeat(10) }))).toBe(10);
    expect(full - calculateSeoScore(base({ title: "x".repeat(61) }))).toBe(10);
  });

  it("slug: 10 when present", () => {
    expect(calculateSeoScore(base({ slug: "" }))).toBe(calculateSeoScore(base()) - 10);
  });

  it("content: 20 over 300 characters, 10 for less, 0 empty", () => {
    expect(calculateSeoScore(base({ content: "x".repeat(100) }))).toBe(calculateSeoScore(base()) - 10);
    expect(calculateSeoScore(base({ content: "" }))).toBeLessThan(calculateSeoScore(base({ content: "x" })));
    expect(calculateSeoScore(base({ content: "x".repeat(300) }))).toBe(calculateSeoScore(base()) - 10);
  });

  it("excerpt: 10 for 120-160 characters, 5 for any other length", () => {
    expect(calculateSeoScore(base({ excerpt: "short" }))).toBe(calculateSeoScore(base()) - 5);
    expect(calculateSeoScore(base({ excerpt: "x".repeat(161) }))).toBe(calculateSeoScore(base()) - 5);
  });

  it("meta title and meta description: 10 each", () => {
    expect(calculateSeoScore(base({ seoOverrides: { metaTitle: "T", metaDescription: "" } }))).toBe(calculateSeoScore(base()) + 10);
    expect(calculateSeoScore(base({ seoOverrides: { metaTitle: "T", metaDescription: "D" } }))).toBe(calculateSeoScore(base()) + 20);
  });

  it("featured image: 10", () => {
    expect(calculateSeoScore(base({ featuredImageId: "image-123" }))).toBe(calculateSeoScore(base()) + 10);
  });

  it("tags: 2 each, up to 10", () => {
    expect(calculateSeoScore(base({ tags: [{ id: "1" }] }))).toBe(calculateSeoScore(base()) + 2);
    const five = calculateSeoScore(base({ tags: Array(5).fill({ id: "x" }) }));
    expect(five).toBeGreaterThan(calculateSeoScore(base({ tags: [{ id: "1" }] })));
    expect(five).toBe(calculateSeoScore(base({ tags: Array(10).fill({ id: "x" }) })));
  });

  it("a perfect post is 100, an empty one 0, a partial one in between", () => {
    expect(
      calculateSeoScore({
        title: "How to Build a Modern Blog Platform",
        slug: "how-to-build-modern-blog",
        content: "x".repeat(500),
        excerpt: "x".repeat(140),
        seoOverrides: { metaTitle: "Custom Title", metaDescription: "Custom description" },
        featuredImageId: "img-123",
        tags: [{ id: "1" }, { id: "2" }, { id: "3" }, { id: "4" }, { id: "5" }],
      })
    ).toBe(100);
    const empty = { title: "", slug: "", content: "", excerpt: "", seoOverrides: { metaTitle: "", metaDescription: "" }, featuredImageId: "", tags: [] };
    expect(calculateSeoScore(empty)).toBe(0);
    // Title 10, slug 10, content 10: 30 of 100.
    expect(calculateSeoScore({ ...empty, title: "Good Title Here", slug: "slug", content: "Short" })).toBe(30);
  });

  it("the verdict and the checklist follow the same thresholds", () => {
    expect(seoVerdict(80)).toBe("SEO Optimized");
    expect(seoVerdict(79)).toBe("SEO Needs Improvement");
    expect(seoVerdict(50)).toBe("SEO Needs Improvement");
    expect(seoVerdict(49)).toBe("SEO Incomplete");
    const list = seoChecklist(base());
    expect(list).toHaveLength(9);
    expect(list.find((c) => c.label === "Content has 300+ chars")?.pass).toBe(true);
    expect(list.find((c) => c.label === "Featured image selected")?.pass).toBe(false);
  });
});

// ── 3. The body a save sends ──────────────────────────────────────────────────

describe("the body a save sends fits the API", () => {
  const TAG = { id: "11111111-1111-4111-8111-111111111111", name: "Guides", slug: "guides" };
  const CAT = "22222222-2222-4222-8222-222222222222";
  const filled = (over: Partial<PostForm> = {}): PostForm => ({ ...emptyForm(), title: "  A post  ", content: "Body", ...over });
  const NEW = { postId: null, loadedVersion: null, gameKonOn: true, gameIdsLoaded: false };
  const EDIT = { postId: "p1", loadedVersion: "2026-12-01T10:00:00.123Z", gameKonOn: true, gameIdsLoaded: true, tagsLoaded: true };

  it("optionals are omitted when empty, never sent as null", () => {
    const body = buildPostBody(filled(), NEW);
    for (const field of ["publishedAt", "featuredImageId", "authorId", "tagIds", "categoryIds", "gameIds", "expectedUpdatedAt"]) {
      expect(body, field).not.toHaveProperty(field);
    }
    expect(body.title).toBe("A post");
    expect(body.slug).toBe("a-post");
  });

  it("tags go as `tagIds` (sending `tags` is dropped by zod without a word)", () => {
    const body = buildPostBody(filled({ tags: [TAG] }), NEW);
    expect(body.tagIds).toEqual([TAG.id]);
    expect(body).not.toHaveProperty("tags");
  });

  it("when editing, categories always travel, even empty (removing the last one must save)", () => {
    expect(buildPostBody(filled(), EDIT).categoryIds).toEqual([]);
    expect(buildPostBody(filled({ categoryIds: [CAT] }), NEW).categoryIds).toEqual([CAT]);
  });

  it("when editing a post whose tags all loaded, tags always travel, even empty", () => {
    expect(buildPostBody(filled(), EDIT).tagIds).toEqual([]);
    // A tag list that did not load: an empty form means "unknown", and nothing is sent.
    expect(buildPostBody(filled(), { ...EDIT, tagsLoaded: false })).not.toHaveProperty("tagIds");
  });

  it("games: only with kon-games on, and when editing only if the post's answer carried them", () => {
    expect(buildPostBody(filled(), EDIT).gameIds).toEqual([]);
    expect(buildPostBody(filled(), { ...EDIT, gameIdsLoaded: false })).not.toHaveProperty("gameIds");
    expect(buildPostBody(filled({ gameIds: ["g"] }), { ...NEW, gameKonOn: false })).not.toHaveProperty("gameIds");
  });

  it("blocks travel with the post", () => {
    const blocks = [{ type: "hero", data: { title: "x" } }];
    expect(buildPostBody(filled({ blocks }), EDIT).blocks).toEqual(blocks);
  });

  it("an edit sends the version it opened; a new post does not", () => {
    expect(buildPostBody(filled(), EDIT).expectedUpdatedAt).toBe(EDIT.loadedVersion);
    expect(buildPostBody(filled(), NEW)).not.toHaveProperty("expectedUpdatedAt");
  });

  it("published gets the time of the save; scheduled needs its date", () => {
    const now = new Date("2026-12-07T09:00:00Z");
    expect(buildPostBody(filled({ status: "published" }), { ...NEW, now }).publishedAt).toBe(now.toISOString());
    expect(() => buildPostBody(filled({ status: "scheduled" }), NEW)).toThrow(/publish date/);
    expect(buildPostBody(filled({ status: "scheduled", publishedAt: "2027-01-01T10:00" }), NEW).publishedAt).toMatch(/^2027-01-01T/);
  });

  it("an opened post fills the form: tags from the catalog, categories, version, groups as text", () => {
    const { form, gameIdsLoaded, tagsLoaded, version } = formFromPost(
      {
        title: "T",
        slug: "t",
        content: { legacy: true },
        tagIds: [TAG.id],
        categoryIds: [CAT],
        updatedAt: "2026-12-01T10:00:00.123Z",
        seoOverrides: { facebookGroupUrl: null, robotsIndex: false },
      },
      [TAG]
    );
    expect(form.tags).toEqual([TAG]);
    expect(form.categoryIds).toEqual([CAT]);
    expect(version).toBe("2026-12-01T10:00:00.123Z");
    expect(gameIdsLoaded).toBe(false);
    expect(tagsLoaded).toBe(true);
    // jsonb content from an old row is text in the form, never "[object Object]".
    expect(form.content).toContain('"legacy": true');
    expect(form.seoOverrides.facebookGroupUrl).toBe("");
    expect(form.seoOverrides.robotsIndex).toBe(false);
    expect(formFromPost({ tagIds: [TAG.id] }, []).tagsLoaded).toBe(false);
    expect(withGroupsInText(emptySeo(), null).whatsappGroupUrl).toBe("");
  });

  it("only a 409 with the current version is a conflict; another 409 is a plain error", () => {
    expect(conflictOf(409, { message: "Changed", currentUpdatedAt: "2026-12-02T00:00:00Z" }, "x")).toEqual({
      message: "Changed",
      when: "2026-12-02T00:00:00Z",
    });
    expect(conflictOf(409, { error: "Slug already exists" }, "x")).toBeNull();
    expect(conflictOf(400, { currentUpdatedAt: "x" }, "x")).toBeNull();
  });

  it("slugs", () => {
    expect(generateSlug("Hello, World! 2026")).toBe("hello-world-2026");
  });
});

// ── 4. The routes the editor relies on (from the core's blog-editing / blog-editor tests) ──

describe("kon-blog routes keep what the editor relies on", () => {
  const routes = withoutComments(read(join(KON, "src/routes.ts")));

  it("the version comparison truncates to milliseconds", () => {
    // updated_at is timestamptz(6); the editor's copy went through a JS Date (milliseconds):
    // compared raw they never match and every save is a 409.
    expect(routes.includes("date_trunc('milliseconds'")).toBe(true);
    expect(/eq\(\s*blogPosts\.updatedAt\s*,/.test(routes)).toBe(false);
  });

  it("a conflict writes nothing and is told apart from a missing post", () => {
    const from = routes.indexOf('id: "update-post"');
    expect(from).toBeGreaterThan(-1);
    const body = routes.slice(from, routes.indexOf('id: "delete-post"', from));
    expect(body.length).toBeGreaterThan(0);
    expect(body.indexOf("const condition")).toBeGreaterThan(-1);
    // In the UPDATE's WHERE, not checked after writing.
    expect(body.indexOf("const condition")).toBeLessThan(body.indexOf(".update(blogPosts)"));
    expect(body).toContain("currentUpdatedAt");
    expect(body).toMatch(/409/);
    expect(body).toMatch(/"Post not found"/);
  });

  it("sending the version stays optional (a ternary on `expectedUpdatedAt`)", () => {
    expect(/expectedUpdatedAt\s*\n?\s*\?/.test(routes)).toBe(true);
  });

  it("categories: declared in the schema, saved on create and on update, returned by GET /:id", () => {
    const schema = routes.slice(routes.indexOf("const createPostSchema"), routes.indexOf("const categorySchema"));
    expect(schema).toContain("categoryIds");
    const inserts = [...routes.matchAll(/blogPostsToCategories\)?\s*\n?\s*\.values\(|insert\(blogPostsToCategories\)/g)];
    expect(inserts.length).toBeGreaterThanOrEqual(2);
    expect(routes.includes("categoryIds: categories.map")).toBe(true);
  });

  it("tags: `tagIds` in the schema and returned by GET /:id", () => {
    expect(/tagIds:\s*z\.array/.test(routes)).toBe(true);
    expect(/tagIds:\s*tags\.map/.test(routes)).toBe(true);
  });

  it("the list honours `status=all` (the view asks for every status)", () => {
    expect(routes).toMatch(/["']all["']/);
  });
});

// ── 5. The editor's sources ──────────────────────────────────────────────────

describe("the post editor's sources", () => {
  const editorRaw = read(join(SRC, "PostEditor.svelte"));
  const editor = withoutComments(editorRaw);
  const quick = read(join(SRC, "editor/QuickEditor.svelte"));
  const markdown = read(join(SRC, "editor/MarkdownEditor.svelte"));
  const body = withoutComments(read(join(SRC, "post-body.ts")));

  it("save is wired, and goes to the kon's routes", () => {
    expect(editor).toMatch(/onclick=\{handleSave\}/);
    const save = editor.slice(editor.indexOf("async function handleSave"), editor.indexOf("async function handleDelete"));
    expect(save).toContain("api.patch(`blog/${seg(postId)}`");
    expect(save).toContain('api.post("blog"');
    expect(save).toContain("buildPostBody(");
  });

  it("the form's body comes from post-body.ts, which keeps the core's rules", () => {
    expect(body).toContain("if (postId || categoryIds.length > 0) postData.categoryIds = categoryIds;");
    const literal = body.slice(body.indexOf("const postData"), body.indexOf("let publishDate"));
    expect(/\bblocks\b/.test(literal)).toBe(true);
    for (const field of ["publishedAt", "featuredImageId", "authorId"]) {
      expect(new RegExp(`${field}:\\s*[^,\\n]*\\bnull\\b`).test(literal), field).toBe(false);
    }
  });

  it("the body is written first, then the featured image and the excerpt", () => {
    const content = editorRaw.indexOf("<!-- Content Editor");
    const image = editorRaw.indexOf("<!-- Featured Image -->");
    const excerpt = editorRaw.indexOf("<!-- Excerpt -->");
    expect(content).toBeGreaterThan(-1);
    expect(content).toBeLessThan(image);
    expect(content).toBeLessThan(excerpt);
  });

  it("every block of the post is in the writing panel, in the site's order (there is no separate Blocks tab)", () => {
    const panel = editor.slice(editor.indexOf('activeTab === "content"'), editor.indexOf('activeTab === "seo"'));
    expect(panel).toContain("{#each form.blocks as block, i (i)}");
    expect(panel).toContain("isTextBlock(block)");
    expect(panel).toContain("isHtmlBlock(block)");
    expect(panel).toContain("blockLabel(block)");
    expect(/activeTab === "blocks"/.test(editor)).toBe(false);
    expect(/items=\{EDITOR_TABS\}\s*bind:value=\{\(\) => activeTab/.test(editor)).toBe(true);
  });

  it("`/image` opens the library, and both writing modes can insert", () => {
    expect(quick).toContain('command.id === "image" && onRequestImage');
    expect(quick).toContain("export function insertImage");
    expect(markdown).toContain("export function insertImage");
    expect(editor).toContain("bind:this={quickEditor}");
    expect(editor).toContain("bind:this={editorMarkdown}");
  });

  it("every way of opening the library says first whether it is for the cover or the text", () => {
    const opens = [...editor.matchAll(/showMediaModal = true/g)].length;
    const targets = [...editor.matchAll(/imageTarget = "(cover|content)"/g)].length;
    expect(opens).toBeGreaterThan(0);
    expect(targets).toBeGreaterThanOrEqual(opens);
  });

  it("the alt comes from the library, and the cursor is saved before it opens", () => {
    expect(editor).toContain("media.alt || media.filename");
    expect(quick).toContain("savedPosition");
    expect(markdown).toContain("rememberPosition");
  });

  it("leaving stops the draft, it does not delete it", () => {
    expect(editor).toContain("onDestroy(() => autosaveStore.stopAutosave())");
    const destroy = editor.slice(editor.indexOf("onDestroy("), editor.indexOf("onDestroy(") + 120);
    expect(destroy).not.toContain("clearCurrentAutosave");
  });

  it("the draft is cleared only after a real save, never in the catch", () => {
    const save = editor.slice(editor.indexOf("async function handleSave"), editor.indexOf("async function handleDelete"));
    const saved = Math.max(save.indexOf("api.patch("), save.indexOf('api.post("blog"'));
    const cleared = save.indexOf("clearCurrentAutosave");
    expect(cleared).toBeGreaterThan(saved);
    expect(save.slice(save.indexOf("} catch")).includes("clearCurrentAutosave")).toBe(false);
  });

  it("tracking changes does not feed back, restoring moves the form, and only a newer draft is offered", () => {
    expect(editor).toContain("untrack(() => autosaveStore.updateData(dataValue))");
    expect(editor).toContain("autosaveStore.restoredData");
    expect(editor).toContain("applySnapshot(recovered)");
    expect(editor).toContain("last.timestamp > savedOnServer");
  });
});

// ── 6. Markdown, media and datasets ──────────────────────────────────────────

describe("the preview's markdown", () => {
  it("links and images keep only http(s), mailto and relative addresses", () => {
    expect(safeUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeUrl("/blog/x")).toBe("/blog/x");
    expect(safeUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("java\tscript:alert(1)")).toBeNull();
    expect(safeUrl(" JAVASCRIPT:alert(1)")).toBeNull();
    expect(safeUrl("data:text/html,<script>")).toBeNull();
  });

  it("a `javascript:` link keeps its text and loses the link", () => {
    const inline = parseInline("[click](javascript:alert(1))");
    expect(JSON.stringify(inline)).not.toContain("javascript");
    expect(JSON.stringify(inline)).toContain("click");
  });

  it("raw HTML is text", () => {
    const blocks = parseMarkdown('<img src=x onerror="alert(1)"> and <script>alert(2)</script>');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].t).toBe("p");
    const json = JSON.stringify(blocks);
    expect(json).toContain("<script>");
    expect(json).not.toContain('"t":"img"');
  });

  it("covers what posts are written with", () => {
    const blocks = parseMarkdown(
      [
        "# Title",
        "",
        "Some **bold**, *em*, ~~gone~~ and `code` with a [link](https://x.y) and ![alt](/media/a.png).",
        "",
        "- one",
        "- [x] done",
        "",
        "1. first",
        "",
        "> quoted",
        "",
        "```ts",
        "const a = 1;",
        "```",
        "",
        "---",
        "",
        "| a | b |",
        "|:--|--:|",
        "| 1 | 2 |",
      ].join("\n")
    );
    expect(blocks.map((b) => b.t)).toEqual(["h", "p", "ul", "ol", "quote", "pre", "hr", "table"]);
    const p = JSON.stringify(blocks[1]);
    for (const t of ['"t":"strong"', '"t":"em"', '"t":"del"', '"t":"code"', '"t":"link"', '"t":"img"']) expect(p).toContain(t);
    const ul = blocks[2] as { t: "ul"; items: Array<{ task: boolean | null }> };
    expect(ul.items.map((i) => i.task)).toEqual([null, true]);
    const table = blocks[7] as { t: "table"; align: unknown[] };
    expect(table.align).toEqual(["left", "right"]);
  });
});

describe("media and datasets", () => {
  it("an upload's partial failures are named; a stored file without id or URL is a failure", () => {
    const { uploaded, errors } = uploadResult({
      files: [
        { id: "m1", url: "/media/a.png", filename: "a.png", success: true },
        { filename: "b.png", success: false, error: "too big" },
        { filename: "c.png", success: true },
      ],
    });
    expect(uploaded).toEqual([{ id: "m1", url: "/media/a.png", filename: "a.png" }]);
    expect(errors).toEqual(["b.png: too big", "c.png: the server did not return the stored image"]);
  });

  it("a media path is resolved against an API on another origin", () => {
    expect(mediaUrl("/media/a.png", "/api")).toBe("/media/a.png");
    expect(mediaUrl("/media/a.png", "https://api.example.com/api")).toBe("https://api.example.com/media/a.png");
    expect(mediaUrl("https://cdn.x/a.png", "https://api.example.com/api")).toBe("https://cdn.x/a.png");
  });

  it("a dataset entry becomes a draft post with tag names and its image", () => {
    const post = transformEntryToPost(
      { id: "e1", data: { name: "Ahri", description: "A fox.", tags: ["mage", "mid"], image: "https://x/a.png" } },
      { id: "d1", name: "Champions" }
    );
    expect(post.title).toBe("Ahri");
    expect(post.excerpt).toBe("A fox.");
    expect(post.tags).toEqual(["mage", "mid"]);
    expect(post.featuredImageId).toBe("https://x/a.png");
    expect(post.source).toEqual({ type: "dataset", datasetId: "d1", entryId: "e1" });
    // The editor only takes it as the cover when it is a media id (the API takes a uuid).
    expect(isUuid(post.featuredImageId!)).toBe(false);
    expect(isUuid("11111111-1111-4111-8111-111111111111")).toBe(true);
  });
});

// ── 7. Unsaved work and history on the server ─────────────────────────────────

describe("what travels to the server's autosave, and how a stored version comes back", () => {
  const form = (over: Partial<PostForm> = {}): PostForm => ({ ...emptyForm(), title: " Guide ", content: "text", excerpt: "sum", ...over });

  it("an autosave carries editorial fields only: the API refuses a status, a date or a relation there", () => {
    const body = autosaveBody(form({ status: "published", slug: "guide", categoryIds: ["c1"], authorId: "u1" }), "2026-12-01T10:00:00.123Z")!;
    expect(Object.keys(body).sort()).toEqual(
      ["baseUpdatedAt", "blocks", "content", "excerpt", "featuredImageId", "layout", "seoOverrides", "title"].sort()
    );
    expect(body.title).toBe("Guide");
    expect(body.featuredImageId).toBeNull();
    expect(body.baseUpdatedAt).toBe("2026-12-01T10:00:00.123Z");
  });

  it("a scheduled post without a date can still be autosaved (a save could not be built)", () => {
    expect(autosaveBody(form({ status: "scheduled", publishedAt: "" }), null)).not.toBeNull();
  });

  it("the same content gives the same key whatever version it started from", () => {
    expect(autosaveKey(autosaveBody(form(), "a"))).toBe(autosaveKey(autosaveBody(form(), "b")));
    expect(autosaveKey(autosaveBody(form(), null))).not.toBe(autosaveKey(autosaveBody(form({ content: "other" }), null)));
  });

  it("a stored version moves the text and SEO fields, and nothing else", () => {
    const before = form({ status: "published", slug: "guide", locale: "en", authorId: "u1", featuredImageId: "img-1", featuredImageUrl: "/media/a.png" });
    const after = formWithSnapshot(before, {
      title: "Old title",
      content: "old text",
      excerpt: null,
      layout: "tips",
      featuredImageId: "img-2",
      seoOverrides: { metaTitle: "Old meta", facebookGroupUrl: null },
      status: "draft",
      slug: "moved",
    });
    expect(after).toMatchObject({ title: "Old title", content: "old text", excerpt: "", layout: "tips", featuredImageId: "img-2" });
    // Another image: its address is not in the version, so the old one must not be shown for it.
    expect(after.featuredImageUrl).toBe("");
    expect(after.seoOverrides.metaTitle).toBe("Old meta");
    expect(after.seoOverrides.facebookGroupUrl).toBe("");
    // What a version does not keep stays as the form had it.
    expect(after).toMatchObject({ status: "published", slug: "guide", locale: "en", authorId: "u1" });
    expect(before.title).toBe(" Guide ");
  });

  it("a version that says what the form already holds is not a difference", () => {
    const f = form();
    expect(snapshotDiffers(f, { title: "Guide", content: "text" })).toBe(false);
    expect(snapshotDiffers(f, { title: "Guide", content: "text!" })).toBe(true);
  });
});

// ── 8. The body is the post's blocks ─────────────────────────────────────────

describe("the body the editor writes is a richtext block, not content", () => {
  const md = (content: string, extra: Record<string, unknown> = {}) => ({ type: "richtext", ...extra, data: { content } });

  it("a block with no format is Markdown; an html one is not; a card is neither", () => {
    expect(isTextBlock(md("a"))).toBe(true);
    expect(isTextBlock({ type: "richtext", data: { content: "<p>a</p>", format: "html" } })).toBe(false);
    expect(isHtmlBlock({ type: "richtext", data: { content: "<p>a</p>", format: "html" } })).toBe(true);
    expect(isTextBlock({ type: "tier-list", data: {} })).toBe(false);
    expect(isTextBlock(null)).toBe(false);
  });

  it("blocks are shown in the order the site draws them: by order, a missing one as 0, ties as they came", () => {
    const blocks = [
      { type: "deck", order: 2 },
      { type: "a" },
      { type: "tier-list", order: 1 },
      { type: "b" },
    ];
    expect(inRenderOrder(blocks).map((b) => b.type)).toEqual(["a", "b", "tier-list", "deck"]);
    expect(inRenderOrder("nope")).toEqual([]);
  });

  it("there is always a text block to write in, and only one is added", () => {
    const cards = withTextBlock([{ type: "deck", data: {} }]);
    expect(cards.map((b) => b.type)).toEqual(["richtext", "deck"]);
    expect(withTextBlock([md("x")])).toHaveLength(1);
    expect(withTextBlock(null)).toHaveLength(1);
    expect(emptyForm().blocks.filter(isTextBlock)).toHaveLength(1);
  });

  it("what is saved: an empty text block dropped, format stated, numbers following the order shown, cards untouched", () => {
    const card = { id: "c", type: "tier-list", order: 0, data: { list: "x" } };
    const saved = blocksForSave([newTextBlock(), md("Intro", { order: 1 }), card]);
    expect(saved).toEqual([card, { type: "richtext", order: 1, data: { content: "Intro", format: "markdown" } }]);
    expect(saved[0]).toBe(card);
    // Unnumbered posts stay unnumbered.
    expect(blocksForSave([md("a"), { type: "deck", data: {} }])).toEqual([
      { type: "richtext", data: { content: "a", format: "markdown" } },
      { type: "deck", data: {} },
    ]);
    // An html block is kept as HTML.
    const html = { type: "richtext", data: { content: "<p>a</p>", format: "html" } };
    expect(blocksForSave([html])).toEqual([html]);
  });

  it("a new post saves its text in a block and an empty content", () => {
    const form = emptyForm();
    form.title = "Guide";
    form.blocks = withText(form.blocks as never, 0, "## Hello");
    const body = buildPostBody(form, { postId: null, loadedVersion: null, gameKonOn: false, gameIdsLoaded: false });
    expect(body.content).toBe("");
    expect(body.blocks).toEqual([expect.objectContaining({ type: "richtext", data: { content: "## Hello", format: "markdown" } })]);
    // Nothing written: no block at all.
    expect(buildPostBody(emptyForm(), { postId: null, loadedVersion: null, gameKonOn: false, gameIdsLoaded: false }).blocks).toEqual([]);
  });

  it("an opened post keeps its old content as it was, and its text is what the SEO score counts", () => {
    const { form } = formFromPost({ title: "t", content: "<p>Old</p>", blocks: [md("New text")] }, []);
    expect(form.content).toBe("<p>Old</p>");
    expect(bodyText(form.blocks, form.content)).toBe("New text\n\n<p>Old</p>");
  });

  it("an autosave that only adds an empty text block is not a change", () => {
    const { form } = formFromPost({ title: "t", blocks: [{ type: "deck", data: {} }] }, []);
    expect(snapshotDiffers(form, { blocks: [{ type: "deck", data: {} }] })).toBe(false);
    expect(snapshotDiffers(form, { blocks: [md("Written elsewhere"), { type: "deck", data: {} }] })).toBe(true);
  });
});
