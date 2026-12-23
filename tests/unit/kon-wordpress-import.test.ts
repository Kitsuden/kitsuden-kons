/**
 * kon-wordpress: importing a WordPress site into kon-blog
 * ============================================================================
 *
 * The export WordPress writes (WXR), read without an XML library; its bodies (Gutenberg or the
 * classic editor) turned into kon-blog blocks; and `POST /api/wordpress/import` on real SQL
 * (PGlite, kon-blog's own migrations), with `dryRun` and a second import of the same file.
 * kon-wordpress does not import kon-blog: it writes its tables, so the tables here are kon-blog's.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { resetAuthz } from "@kitsuden/engine";
import { renderBlocks } from "@kitsuden/shared";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { createWordpressRouter, registerWordpressPolicy } from "../../kons/kon-wordpress/index";
import { htmlToMarkdown, wordpressToBlocks } from "../../kons/kon-wordpress/wordpress.blocks";
import { parseWxr, WxrError } from "../../kons/kon-wordpress/wordpress.wxr";
import { applyKonBlogMigration } from "./helpers/kon-blog-migration";

const ADMIN = "u-admin-0000000000000000000000";
const EDITOR = "u-editor-000000000000000000000";

const USERS: Record<string, Record<string, unknown> | null> = {
  anonymous: null,
  editor: { id: EDITOR, role: "editor" },
  admin: { id: ADMIN, role: "admin" },
};

// ── A WordPress 6 export ─────────────────────────────────────────────────────

const SITE = "https://old.example.com";
const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);
const wpDate = (d: Date) => d.toISOString().replace("T", " ").slice(0, 19);

function item(fields: {
  id: number;
  title: string;
  slug: string;
  status?: string;
  type?: string;
  date?: string;
  creator?: string;
  content?: string;
  excerpt?: string;
  password?: string;
  terms?: string;
  meta?: Record<string, string>;
  comments?: string;
  link?: string;
  attachmentUrl?: string;
}): string {
  const meta = Object.entries(fields.meta ?? {})
    .map(([k, v]) => `<wp:postmeta><wp:meta_key><![CDATA[${k}]]></wp:meta_key><wp:meta_value><![CDATA[${v}]]></wp:meta_value></wp:postmeta>`)
    .join("\n");
  return `
  <item>
    <title><![CDATA[${fields.title}]]></title>
    <link>${fields.link ?? `${SITE}/2024/05/${fields.slug}/`}</link>
    <pubDate>Wed, 01 May 2024 10:00:00 +0000</pubDate>
    <dc:creator><![CDATA[${fields.creator ?? "ana"}]]></dc:creator>
    <guid isPermaLink="false">${SITE}/?p=${fields.id}</guid>
    <description></description>
    <content:encoded><![CDATA[${fields.content ?? ""}]]></content:encoded>
    <excerpt:encoded><![CDATA[${fields.excerpt ?? ""}]]></excerpt:encoded>
    <wp:post_id>${fields.id}</wp:post_id>
    <wp:post_date><![CDATA[${fields.date ?? "2024-05-01 05:00:00"}]]></wp:post_date>
    <wp:post_date_gmt><![CDATA[${fields.date ?? "2024-05-01 10:00:00"}]]></wp:post_date_gmt>
    <wp:comment_status><![CDATA[open]]></wp:comment_status>
    <wp:post_name><![CDATA[${fields.slug}]]></wp:post_name>
    <wp:status><![CDATA[${fields.status ?? "publish"}]]></wp:status>
    <wp:post_parent>0</wp:post_parent>
    <wp:post_type><![CDATA[${fields.type ?? "post"}]]></wp:post_type>
    <wp:post_password><![CDATA[${fields.password ?? ""}]]></wp:post_password>
    ${fields.attachmentUrl ? `<wp:attachment_url><![CDATA[${fields.attachmentUrl}]]></wp:attachment_url>` : ""}
    ${fields.terms ?? ""}
    ${meta}
    ${fields.comments ?? ""}
  </item>`;
}

const GUTENBERG = `<!-- wp:paragraph -->
<p>Hola <strong>mundo</strong>, mira <a href="https://example.com/x">esto</a> &amp; más.</p>
<!-- /wp:paragraph -->

<!-- wp:heading -->
<h2 class="wp-block-heading">Primeros pasos</h2>
<!-- /wp:heading -->

<!-- wp:list -->
<ul class="wp-block-list"><!-- wp:list-item -->
<li>Uno</li>
<!-- /wp:list-item -->
<!-- wp:list-item -->
<li>Dos <em>bien</em></li>
<!-- /wp:list-item --></ul>
<!-- /wp:list -->

<!-- wp:separator -->
<hr class="wp-block-separator has-alpha-channel-opacity"/>
<!-- /wp:separator -->

<!-- wp:gallery {"columns":2,"linkTo":"none"} -->
<figure class="wp-block-gallery has-nested-images columns-2 is-cropped"><!-- wp:image {"id":11} -->
<figure class="wp-block-image size-large"><img src="${SITE}/wp-content/uploads/a.jpg" alt="A" class="wp-image-11"/><figcaption class="wp-element-caption">First</figcaption></figure>
<!-- /wp:image -->

<!-- wp:image {"id":12} -->
<figure class="wp-block-image size-large"><img src="${SITE}/wp-content/uploads/b.jpg" alt="B"/></figure>
<!-- /wp:image --></figure>
<!-- /wp:gallery -->

<!-- wp:embed {"url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ","type":"video","providerNameSlug":"youtube"} -->
<figure class="wp-block-embed is-type-video is-provider-youtube wp-block-embed-youtube"><div class="wp-block-embed__wrapper">
https://www.youtube.com/watch?v=dQw4w9WgXcQ
</div></figure>
<!-- /wp:embed -->

<!-- wp:table -->
<figure class="wp-block-table"><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table></figure>
<!-- /wp:table -->

<!-- wp:embed {"url":"https://open.spotify.com/track/1","providerNameSlug":"spotify"} -->
<figure class="wp-block-embed"><div class="wp-block-embed__wrapper">https://open.spotify.com/track/1</div></figure>
<!-- /wp:embed -->

<!-- wp:image {"id":13} -->
<figure class="wp-block-image"><img src="${SITE}/wp-content/uploads/c.png" alt="C"/><figcaption>Una foto</figcaption></figure>
<!-- /wp:image -->`;

const CLASSIC = `Primer párrafo
con salto.

[caption id="attachment_5" align="aligncenter" width="300"]<img src="${SITE}/wp-content/uploads/d.jpg" alt="D" /> Pie de foto[/caption]

https://youtu.be/dQw4w9WgXcQ

[contact-form-7 id="9"]

<h3>Subtítulo</h3>
Texto final.`;

function exportFile(items: string): string {
  return `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0"
  xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/"
  xmlns:content="http://purl.org/rss/1.0/modules/content/"
  xmlns:wfw="http://wellformedweb.org/CommentAPI/"
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:wp="http://wordpress.org/export/1.2/">
<channel>
  <title>Old &amp; Gold</title>
  <link>${SITE}</link>
  <description>A blog</description>
  <language>es-ES</language>
  <wp:wxr_version>1.2</wp:wxr_version>
  <wp:base_site_url>${SITE}</wp:base_site_url>
  <wp:author><wp:author_id>1</wp:author_id><wp:author_login><![CDATA[ana]]></wp:author_login><wp:author_email><![CDATA[ana@example.com]]></wp:author_email><wp:author_display_name><![CDATA[Ana Pérez]]></wp:author_display_name></wp:author>
  <wp:author><wp:author_id>2</wp:author_id><wp:author_login><![CDATA[beto]]></wp:author_login><wp:author_email><![CDATA[beto@example.com]]></wp:author_email><wp:author_display_name><![CDATA[Beto]]></wp:author_display_name></wp:author>
  <wp:category><wp:term_id>3</wp:term_id><wp:category_nicename><![CDATA[juegos]]></wp:category_nicename><wp:category_parent><![CDATA[]]></wp:category_parent><wp:cat_name><![CDATA[Juegos]]></wp:cat_name></wp:category>
  <wp:category><wp:term_id>4</wp:term_id><wp:category_nicename><![CDATA[guias]]></wp:category_nicename><wp:category_parent><![CDATA[juegos]]></wp:category_parent><wp:cat_name><![CDATA[Guías]]></wp:cat_name></wp:category>
  <wp:tag><wp:term_id>5</wp:term_id><wp:tag_slug><![CDATA[rpg]]></wp:tag_slug><wp:tag_name><![CDATA[RPG]]></wp:tag_name></wp:tag>
${items}
</channel>
</rss>`;
}

const CATS = `<category domain="category" nicename="guias"><![CDATA[Guías]]></category>
    <category domain="post_tag" nicename="rpg"><![CDATA[RPG]]></category>`;

const FULL = exportFile(
  [
    item({
      id: 10,
      title: "Guía de inicio",
      slug: "gu%c3%ada-de-inicio",
      content: GUTENBERG,
      excerpt: "Todo lo <b>básico</b>.",
      terms: CATS,
      meta: { _thumbnail_id: "11", _yoast_wpseo_title: "Guía SEO", _yoast_wpseo_metadesc: "La descripción" },
      comments: `<wp:comment><wp:comment_id>1</wp:comment_id><wp:comment_approved><![CDATA[1]]></wp:comment_approved><wp:comment_content><![CDATA[</item> en un comentario]]></wp:comment_content></wp:comment>
    <wp:comment><wp:comment_id>2</wp:comment_id><wp:comment_approved><![CDATA[spam]]></wp:comment_approved></wp:comment>`,
    }),
    item({ id: 11, title: "a.jpg", slug: "a", type: "attachment", status: "inherit", attachmentUrl: `${SITE}/wp-content/uploads/a.jpg` }),
    item({ id: 20, title: "Clásico", slug: "clasico", creator: "beto", content: CLASSIC }),
    item({ id: 30, title: "Borrador", slug: "", status: "draft", date: "0000-00-00 00:00:00", content: "<p>WIP</p>" }),
    item({ id: 40, title: "Mañana", slug: "manana", status: "future", date: wpDate(future), content: "<p>Pronto</p>" }),
    item({ id: 41, title: "Se pasó", slug: "se-paso", status: "future", date: "2024-01-01 00:00:00", content: "<p>Tarde</p>" }),
    item({ id: 50, title: "Secreto", slug: "secreto", password: "1234", content: "<p>Shh</p>" }),
    item({ id: 60, title: "Basura", slug: "basura", status: "trash" }),
    item({ id: 70, title: "Sobre mí", slug: "sobre-mi", type: "page" }),
  ].join("\n")
);

// ── The reader ───────────────────────────────────────────────────────────────

describe("reading the export (WXR)", () => {
  it("reads the site, its authors, categories with parents, tags and items", () => {
    const doc = parseWxr(FULL);
    expect(doc.title).toBe("Old & Gold");
    expect(doc.language).toBe("es-ES");
    expect(doc.authors).toEqual([
      { login: "ana", displayName: "Ana Pérez" },
      { login: "beto", displayName: "Beto" },
    ]);
    expect(doc.categories.find((c) => c.slug === "guias")).toEqual({ slug: "guias", name: "Guías", parent: "juegos" });
    expect(doc.tags).toEqual([{ slug: "rpg", name: "RPG", parent: null }]);
    expect(doc.items).toHaveLength(9);
    const first = doc.items[0]!;
    expect(first.slug).toBe("gu%c3%ada-de-inicio");
    expect(first.dateGmt).toBe("2024-05-01T10:00:00.000Z");
    expect(first.meta._yoast_wpseo_title).toBe("Guía SEO");
    expect(first.categories.map((c) => c.slug)).toEqual(["guias"]);
    expect(first.tags.map((t) => t.name)).toEqual(["RPG"]);
    // `</item>` inside a comment's CDATA does not cut the item; spam is not counted.
    expect(first.comments).toBe(1);
    expect(doc.items.find((i) => i.id === "30")!.dateGmt).toBeNull();
  });

  it("refuses a file that is not a WordPress export", () => {
    expect(() => parseWxr("<rss><channel></channel></rss>")).toThrow(WxrError);
    expect(() => parseWxr("hola")).toThrow(WxrError);
  });
});

// ── The bodies ───────────────────────────────────────────────────────────────

describe("a WordPress body as blocks", () => {
  it("Gutenberg: text in Markdown, separator, gallery, video, a table kept as HTML, other embeds as links", () => {
    const { blocks, images, notes } = wordpressToBlocks(GUTENBERG);
    expect(blocks.map((b) => [b.type, b.data.format ?? null])).toEqual([
      ["richtext", "markdown"],
      ["divider", null],
      ["image-gallery", null],
      ["embed", null],
      ["richtext", "html"],
      ["richtext", "markdown"],
    ]);
    expect(blocks[0]!.data.content).toBe("Hola **mundo**, mira [esto](https://example.com/x) & más.\n\n## Primeros pasos\n\n- Uno\n- Dos *bien*");
    expect(blocks[2]!.data).toEqual({
      images: [
        { url: `${SITE}/wp-content/uploads/a.jpg`, alt: "A", caption: "First" },
        { url: `${SITE}/wp-content/uploads/b.jpg`, alt: "B" },
      ],
      columns: 2,
      layout: "grid",
    });
    expect(blocks[3]!.data.url).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(blocks[4]!.data.content).toContain("<table>");
    expect(blocks[5]!.data.content).toBe(`[https://open.spotify.com/track/1](https://open.spotify.com/track/1)\n\n![C](${SITE}/wp-content/uploads/c.png)\n\n*Una foto*`);
    expect(images).toEqual([`${SITE}/wp-content/uploads/a.jpg`, `${SITE}/wp-content/uploads/b.jpg`, `${SITE}/wp-content/uploads/c.png`]);
    expect(notes).toEqual(["block core/table kept as HTML", "embed from open.spotify.com kept as a link"]);
    blocks.forEach((b, i) => expect(b.order).toBe(i));
    // Every block is one the sites draw.
    expect(renderBlocks(blocks as never, { sanitizeHtml: (h) => h }).unknownAll).toEqual([]);
  });

  it("the classic editor: blank lines are paragraphs, [caption] a figure, a bare video link a player", () => {
    const { blocks, notes, images } = wordpressToBlocks(CLASSIC);
    expect(blocks.map((b) => b.type)).toEqual(["richtext", "embed", "richtext"]);
    expect(blocks[0]!.data.content).toBe(`Primer párrafo  \ncon salto.\n\n![D](${SITE}/wp-content/uploads/d.jpg)\n\n*Pie de foto*`);
    expect(blocks[1]!.data.url).toBe("https://youtu.be/dQw4w9WgXcQ");
    expect(blocks[2]!.data.content).toBe('\\[contact-form-7 id="9"\\]\n\n### Subtítulo\n\nTexto final.');
    expect(notes).toEqual(["shortcode [contact-form-7] left as text"]);
    expect(images).toEqual([`${SITE}/wp-content/uploads/d.jpg`]);
  });

  it("Markdown is escaped where text would turn into syntax, and styled HTML stays HTML", () => {
    expect(htmlToMarkdown("<p>2. no es lista y *no* es énfasis</p>")).toBe("2\\. no es lista y \\*no\\* es énfasis");
    expect(htmlToMarkdown("<p># no es título</p><p>- ni lista</p>")).toBe("\\# no es título\n\n\\- ni lista");
    expect(htmlToMarkdown('<p style="color:red">rojo</p>')).toBeNull();
    expect(htmlToMarkdown("<pre class=\"wp-block-code\"><code class=\"language-js\">a &lt; b</code></pre>")).toBe("```js\na < b\n```");
    expect(htmlToMarkdown("<blockquote><p>Cita</p><p>Dos</p></blockquote>")).toBe("> Cita\n>\n> Dos");
    expect(htmlToMarkdown("<ol><li>a<ul><li>b</li></ul></li></ol>")).toBe("1. a\n   - b");
    // A link or image that would run code is dropped; its text stays.
    expect(htmlToMarkdown('<p><a href="javascript:alert(1)">clic</a> y <img src="data:text/html,x" alt="i"></p>')).toBe("clic y");
  });

  it("inline code with backticks gets a longer fence, since Markdown has no escapes inside it", () => {
    expect(htmlToMarkdown("<p>usa <code>a`b</code></p>")).toBe("usa ``a`b``");
    expect(htmlToMarkdown("<p><code>`x\\`</code></p>")).toBe("`` `x\\` ``");
    expect(htmlToMarkdown("<p><code>c:\\dir</code></p>")).toBe("`c:\\dir`");
  });

  it("an embed's caption is its text, tags out", () => {
    const { blocks } = wordpressToBlocks(
      '<!-- wp:embed {"url":"https://youtu.be/abc"} --><figure><div>https://youtu.be/abc</div><figcaption>Mira <b>esto</b> &amp; <script>x</script>más</figcaption></figure><!-- /wp:embed -->'
    );
    expect(blocks[0]!.data).toEqual({ url: "https://youtu.be/abc", caption: "Mira esto & xmás" });
  });

  it("a [caption] keeps the link around its image, and a lazy image's data-src is found", () => {
    const linked = wordpressToBlocks('[caption id="a"]<a href="https://s.com/big.jpg"> <img src="https://s.com/d.jpg" alt="D" /> </a> Pie <b>x</b>[/caption]');
    expect(linked.images).toEqual(["https://s.com/d.jpg"]);
    expect(JSON.stringify(linked.blocks)).toContain("https://s.com/big.jpg");
    expect(linked.text).toContain("Pie x");
    const lazy = wordpressToBlocks('<table><tr><td><img data-src="https://s.com/l.jpg" src="https://s.com/p.gif"></td></tr></table>');
    expect(lazy.images).toEqual(["https://s.com/p.gif", "https://s.com/l.jpg"]);
  });

  it("a body built to stall a pattern is read in one pass", () => {
    const n = 50_000;
    const started = Date.now();
    wordpressToBlocks("<!-- wp:paragraph -->" + "<p".repeat(n) + "<!-- wp:- {{".repeat(n));
    wordpressToBlocks("[caption]".repeat(n) + "<figcaption>".repeat(n) + "<a ".repeat(n));
    wordpressToBlocks("[a ".repeat(n) + "[".repeat(n) + "]");
    wordpressToBlocks('<table><img data-src="x">' + "<img ".repeat(n) + "</table>");
    wordpressToBlocks("[caption]" + "<a ".repeat(n) + "<img>[/caption]");
    htmlToMarkdown("<!--".repeat(n) + "<a" + " ".repeat(n) + "x");
    try {
      parseWxr(`<rss xmlns:wp="x"><channel>${"<![CDATA[a".repeat(n)}</channel></rss>`);
    } catch (error) {
      expect(error).toBeInstanceOf(WxrError);
    }
    try {
      const item = "<title>".repeat(n) + "<category domain=".repeat(n) + "<wp:post_datex".repeat(n);
      parseWxr(`<rss xmlns:wp="x"><channel><item>${item}</item></channel></rss>`);
    } catch (error) {
      expect(error).toBeInstanceOf(WxrError);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

// ── The operation ────────────────────────────────────────────────────────────

let client: PGlite;
let app: Hono;
let ctx: any;
const emitted: string[] = [];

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
  await applyKonBlogMigration(client, "0013_editorial_workflow.sql");
  await applyKonBlogMigration(client, "0014_sites_and_plans.sql");
  await applyKonBlogMigration(client, "0015_access_email_and_patch.sql");
  await client.exec(
    readFileSync(join(__dirname, "..", "..", "kons", "kon-blog", "migrations", "0011_revisions_and_preview_links.sql"), "utf-8")
  );
  await applyKonBlogMigration(client, "0016_preview_unsaved.sql");

  ctx = createTestKonContext({
    db: { instance: drizzle(client) } as any,
    auth: {
      requireAuth: async (c: any, next: any) => (c.get("user") ? next() : c.json({ error: "Unauthorized" }, 401)),
      optionalAuth: async (_c: any, next: any) => next(),
      usersById: async (ids: string[]) =>
        new Map(ids.filter((id) => id === ADMIN || id === EDITOR).map((id) => [id, { id, name: id === ADMIN ? "Admin" : "Editora", image: null }])),
    } as any,
    cache: { get: async () => null, set: async () => {}, del: async () => {}, invalidate: async () => {} } as any,
    events: { emit: (name: string) => emitted.push(name) } as any,
    realtime: { broadcast: () => {} } as any,
  });

  app = new Hono();
  app.use("*", async (c, next) => {
    const u = USERS[c.req.header("x-quien") ?? "anonymous"];
    if (u) c.set("user" as never, u as never);
    await next();
  });
  app.route("/api/wordpress", createWordpressRouter(ctx) as unknown as Hono);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(async () => {
  resetAuthz();
  registerWordpressPolicy();
  emitted.length = 0;
  await client.exec("DELETE FROM blog_posts; DELETE FROM blog_categories;");
});

const importing = (body: Record<string, unknown>, who: keyof typeof USERS = "admin") =>
  request(who, "POST", "/api/wordpress/import", { xml: FULL, ...body });

describe("POST /api/wordpress/import", () => {
  it("dryRun writes nothing and answers the plan: authors, tags, pages, images, redirects", async () => {
    const r = await importing({ dryRun: true, authors: { beto: EDITOR } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await client.query("SELECT 1 FROM blog_posts")).rows).toHaveLength(0);
    expect((await client.query("SELECT 1 FROM blog_categories")).rows).toHaveLength(0);

    const b = r.body;
    expect(b.dryRun).toBe(true);
    expect(b.site).toMatchObject({ title: "Old & Gold", link: SITE, language: "es-ES" });
    expect(b.counts).toEqual({ posts: 7, create: 6, exists: 0, skip: 1, fail: 0 });
    expect(b.authors).toEqual(
      expect.arrayContaining([
        { login: "ana", displayName: "Ana Pérez", posts: 5, signsAs: "Admin" },
        { login: "beto", displayName: "Beto", posts: 1, signsAs: "Editora" },
      ])
    );
    expect(b.categories).toEqual({ create: ["guias", "juegos"], existing: [] });
    expect(b.tagsNotImported).toEqual([{ slug: "rpg", name: "RPG", posts: 1 }]);
    expect(b.notImported).toEqual({ attachment: 1, page: 1, "post:trash": 1 });
    expect(b.images).toEqual({ count: 4, hosts: ["old.example.com"], covers: 1 });
    expect(b.redirects).toContainEqual({ from: "/2024/05/gu%c3%ada-de-inicio/", slug: "guia-de-inicio" });
    const byId = Object.fromEntries(b.posts.map((p: any) => [p.wpId, p]));
    expect(byId["10"]).toMatchObject({ action: "create", status: "published", slug: "guia-de-inicio", authorId: ADMIN });
    expect(byId["20"]).toMatchObject({ action: "create", authorId: EDITOR, notes: ["shortcode [contact-form-7] left as text"] });
    expect(byId["30"]).toMatchObject({ status: "draft", slug: "borrador" });
    expect(byId["40"]).toMatchObject({ status: "scheduled" });
    expect(byId["41"]).toMatchObject({ status: "published", notes: ["was scheduled for a date that has passed: imported as published"] });
    expect(byId["50"]).toMatchObject({ status: "draft", notes: ["was password-protected in WordPress: imported as a draft"] });
    expect(byId["60"]).toMatchObject({ action: "skip" });
  });

  it("imports: blocks, dates, statuses, authors, categories with their parent, SEO, where it came from", async () => {
    const r = await importing({ authors: { beto: EDITOR } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.counts).toMatchObject({ create: 6, fail: 0 });

    const rows = (
      await client.query<any>(
        `SELECT slug, status, published_at, author_id, scheduled_by, locale, meta_title, meta_description, excerpt, blocks, source, created_at FROM blog_posts ORDER BY slug`
      )
    ).rows;
    const by = Object.fromEntries(rows.map((p) => [p.slug, p]));
    expect(Object.keys(by).sort()).toEqual(["borrador", "clasico", "guia-de-inicio", "manana", "se-paso", "secreto"]);

    const guide = by["guia-de-inicio"];
    expect(guide.status).toBe("published");
    expect(new Date(guide.published_at).toISOString()).toBe("2024-05-01T10:00:00.000Z");
    expect(new Date(guide.created_at).toISOString()).toBe("2024-05-01T10:00:00.000Z");
    expect(guide.author_id).toBe(ADMIN);
    expect(guide.locale).toBe("es");
    expect(guide.meta_title).toBe("Guía SEO");
    expect(guide.meta_description).toBe("La descripción");
    expect(guide.excerpt).toBe("Todo lo básico.");
    expect(guide.blocks.map((b: any) => b.type)).toEqual(["richtext", "divider", "image-gallery", "embed", "richtext", "richtext"]);
    expect(guide.source).toMatchObject({
      type: "wordpress",
      site: SITE,
      recordId: "10",
      url: `${SITE}/2024/05/gu%c3%ada-de-inicio/`,
      snapshot: { featuredImageUrl: `${SITE}/wp-content/uploads/a.jpg`, tags: ["RPG"], importedBy: ADMIN },
    });

    expect(by.clasico.author_id).toBe(EDITOR);
    expect(by.borrador).toMatchObject({ status: "draft", published_at: null });
    expect(by.manana).toMatchObject({ status: "scheduled", scheduled_by: ADMIN });
    expect(new Date(by.manana.published_at).toISOString()).toBe(new Date(wpDate(future).replace(" ", "T") + "Z").toISOString());
    expect(by["se-paso"].status).toBe("published");
    expect(by.secreto.status).toBe("draft");

    const cats = (await client.query<any>(`SELECT c.slug, p.slug AS parent FROM blog_categories c LEFT JOIN blog_categories p ON p.id = c.parent_id ORDER BY c.slug`)).rows;
    expect(cats).toEqual([
      { slug: "guias", parent: "juegos" },
      { slug: "juegos", parent: null },
    ]);
    const linked = (await client.query<any>(`SELECT c.slug FROM blog_posts_to_categories pc JOIN blog_categories c ON c.id = pc.category_id JOIN blog_posts p ON p.id = pc.post_id WHERE p.slug = 'guia-de-inicio'`)).rows;
    expect(linked).toEqual([{ slug: "guias" }]);

    // An import is not news: nothing announces the old posts as just published.
    expect(emitted).not.toContain("blog:post:published");
  });

  it("the same file again skips what is already here; a slug taken by another post gets a suffix", async () => {
    await client.query(`INSERT INTO blog_posts (title, slug, author_id) VALUES ('Mine', 'clasico', $1)`, [EDITOR]);
    const first = await importing({});
    expect(first.body.posts.find((p: any) => p.wpId === "20")).toMatchObject({ slug: "clasico-2", notes: expect.arrayContaining(['slug "clasico" was taken: "clasico-2"']) });

    const again = await importing({});
    expect(again.status).toBe(200);
    expect(again.body.counts).toMatchObject({ create: 0, exists: 6 });
    expect((await client.query("SELECT 1 FROM blog_posts")).rows).toHaveLength(7);
    expect((await client.query("SELECT 1 FROM blog_categories")).rows).toHaveLength(2);
  });

  it("only an admin imports; a file that is not an export and an unknown author are 400s", async () => {
    expect((await importing({ dryRun: true }, "editor")).status).toBe(403);
    expect((await importing({ dryRun: true }, "anonymous")).status).toBe(401);

    const bad = await request("admin", "POST", "/api/wordpress/import", { xml: "<html></html>" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("Not a WordPress export");

    const who = await importing({ dryRun: true, authors: { ana: "u-nobody" } });
    expect(who.status).toBe(400);
    expect(who.body.message).toContain("u-nobody");
  });

  it("without kon-blog 2.3.0 it answers 409 and writes nothing", async () => {
    await client.exec("ALTER TABLE blog_posts RENAME COLUMN scheduled_by TO scheduled_by_old");
    try {
      const r = await importing({});
      expect(r.status).toBe(409);
      expect(r.body.message).toContain("blog_posts.scheduled_by");
      expect((await client.query<any>(`SELECT count(*)::int AS n FROM blog_posts`)).rows[0].n).toBe(0);
    } finally {
      await client.exec("ALTER TABLE blog_posts RENAME COLUMN scheduled_by_old TO scheduled_by");
    }
  });

  it("statuses narrows what comes across, and locale overrides the export's language", async () => {
    const r = await importing({ statuses: ["draft"], locale: "en" });
    expect(r.body.counts).toMatchObject({ create: 1 });
    const rows = (await client.query<any>(`SELECT slug, locale FROM blog_posts`)).rows;
    expect(rows).toEqual([{ slug: "borrador", locale: "en" }]);
  });
});
