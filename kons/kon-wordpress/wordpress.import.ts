/**
 * kon-wordpress — importing a WordPress site into kon-blog
 * ============================================================================
 *
 * `POST /api/wordpress/import` takes the file WordPress writes in Tools → Export and makes a
 * kon-blog post of each post in it. With `dryRun` it writes nothing and answers what it would
 * do: run it that way first.
 *
 * What comes across: title, slug, body (as blocks: wordpress.blocks.ts), excerpt, status
 * and date, author (by the `authors` map, else the person importing), categories (created when
 * missing, with their parents), the Yoast / Rank Math title and description, whether comments
 * are open. Each post remembers where it came from (`source.type = "wordpress"`): importing the
 * same file again skips what is already here.
 *
 * What does not, and the report says so: pages, tags (kon-blog's tags are the games kon's),
 * comments, password-protected posts (imported as drafts), images (they keep their WordPress
 * address: copy them before closing the old site), the cover image (kon-blog wants a media
 * library item; its address goes in the report and in `source.snapshot.featuredImageUrl`).
 *
 * An imported post does not emit `blog:post:published`: an import is not news, and a newsletter
 * listening for it would mail a whole archive.
 */

import { defineOperation, messageOf, withSavepoint, type AnyOperation } from "@kitsuden/kon-sdk";
import { z } from "@kitsuden/kon-sdk/zod";
import type { KonContext } from "@kitsuden/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";

import {
  blogCategories,
  blogPosts,
  blogPostsToCategories,
  blogReady,
  estimateReadingTime,
  generateSlug,
  reservedSlug,
  type Db,
} from "./wordpress.blog";
import { decodeHtmlEntities, stripHtmlTags, wordpressToBlocks, type ConvertedBody } from "./wordpress.blocks";
import { parseWxr, WxrError, type WxrDocument, type WxrItem } from "./wordpress.wxr";

/** The largest export one request takes. A bigger site is exported by date range. */
export const WXR_MAX_BYTES = 64 * 1024 * 1024;
const TITLE_MAX = 500;
const META_TITLE_MAX = 70;
const META_DESCRIPTION_MAX = 170;
const EXCERPT_MAX = 300;

const STATUS = { publish: "published", future: "scheduled", draft: "draft", pending: "draft", private: "draft" } as const;
type WpStatus = keyof typeof STATUS;

const ImportBody = z
  .object({
    xml: z.string().min(1).describe("The whole WXR file, as text"),
    dryRun: z.boolean().default(false).describe("true = write nothing; answer what would be done"),
    authors: z
      .record(z.string(), z.string())
      .default({})
      .describe("WordPress login → Kitsuden account id. A login left out signs as defaultAuthorId"),
    defaultAuthorId: z.string().optional().describe("The account that signs posts whose author is not mapped. Default: whoever imports"),
    locale: z
      .string()
      .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
      .optional()
      .describe("The posts' language. Default: the export's <language> (es-ES → es)"),
    statuses: z
      .array(z.enum(["publish", "future", "draft", "pending", "private"]))
      .min(1)
      .default(["publish", "future", "draft", "pending", "private"])
      .describe("Which WordPress statuses to import"),
  })
  .strict();

const PostAction = z.object({
  wpId: z.string(),
  title: z.string(),
  wpStatus: z.string(),
  status: z.enum(["published", "scheduled", "draft"]).nullable(),
  action: z.enum(["create", "exists", "skip", "fail"]),
  reason: z.string().optional(),
  id: z.string().optional().describe("The kon-blog post (created, or already here)"),
  slug: z.string().optional(),
  oldUrl: z.string(),
  authorId: z.string().optional(),
  notes: z.array(z.string()).optional(),
});

const ImportReport = z.object({
  dryRun: z.boolean(),
  site: z.object({ title: z.string(), link: z.string(), language: z.string(), wxrVersion: z.string() }),
  counts: z.object({ posts: z.number().int(), create: z.number().int(), exists: z.number().int(), skip: z.number().int(), fail: z.number().int() }),
  posts: z.array(PostAction),
  authors: z
    .array(z.object({ login: z.string(), displayName: z.string(), posts: z.number().int(), signsAs: z.string().nullable() }))
    .describe("Who wrote what in WordPress, and which account will sign it"),
  categories: z.object({ create: z.array(z.string()), existing: z.array(z.string()) }),
  tagsNotImported: z.array(z.object({ slug: z.string(), name: z.string(), posts: z.number().int() })),
  images: z.object({
    count: z.number().int(),
    hosts: z.array(z.string()),
    covers: z.number().int().describe("Posts with a WordPress cover image (not set: see source.snapshot.featuredImageUrl)"),
  }),
  redirects: z
    .array(z.object({ from: z.string(), slug: z.string() }))
    .describe("Old WordPress path → new slug, for the site's redirects (SEO)"),
  notImported: z.record(z.string(), z.number().int()).describe("Items left out, by WordPress type (page, attachment…) and by reason"),
});

interface Plan {
  item: WxrItem;
  status: "published" | "scheduled" | "draft";
  slug: string;
  authorId: string;
  notes: string[];
  body: ConvertedBody;
}

export function wordpressOperations(ctx: KonContext): AnyOperation[] {
  const db: Db = ctx.db.instance;

  /** The account that signs: the one asked for if it exists, else the caller (an agent is not one). */
  async function validAuthor(requested: string | undefined, caller: string | undefined): Promise<string | null> {
    const id = requested || caller;
    if (!id) return null;
    if (id === caller) return id;
    return (await ctx.auth.usersById([id])).has(id) ? id : null;
  }

  return [
    defineOperation({
      id: "import-site",
      method: "POST",
      route: "/import",
      summary: "Import a WordPress site's posts",
      description:
        "Reads a WordPress export (WXR: WordPress → Tools → Export → All content) and creates a kon-blog post for each post: body as blocks (Markdown, galleries, video embeds; what Markdown cannot say stays as HTML), categories, author, status and date, Yoast/Rank Math title and description. Run it with dryRun: true first and read the report: authors to map, tags and pages not imported, image hosts, redirects for the old addresses. Importing the same file again skips the posts already here. Images keep their WordPress address. Needs kon-blog 2.3.0 or later (409 otherwise). Admin only.",
      access: "session",
      sensitive: true,
      permission: { policy: { resource: "wordpress_import", action: "run" } },
      before: [
        bodyLimit({
          maxSize: WXR_MAX_BYTES,
          onError: (c) => c.json({ error: "Payload Too Large", message: "The export is over 64 MB: export the site by date range.", maxBytes: WXR_MAX_BYTES }, 413),
        }),
      ],
      input: { body: ImportBody },
      output: { schema: ImportReport },
      handle: async (input, { c, user }) => {
        const body = input.body as z.infer<typeof ImportBody>;
        const importer = user?.role === "agent" ? undefined : (user?.id ?? undefined);

        const notReady = await blogReady(db);
        if (notReady) return c.json({ error: "kon-blog not ready", message: notReady }, 409);

        let wxr: WxrDocument;
        try {
          wxr = parseWxr(body.xml);
        } catch (e) {
          if (e instanceof WxrError) return c.json({ error: "Not a WordPress export", message: e.message }, 400);
          throw e;
        }

        // ── Who signs ─────────────────────────────────────────────────────────
        const fallback = await validAuthor(body.defaultAuthorId, importer);
        if (!fallback) {
          return c.json({ error: "Validation failed", message: "defaultAuthorId is not an account (an agent must name the account that signs)." }, 400);
        }
        const mapped = [...new Set(Object.values(body.authors))];
        const accounts = mapped.length ? await ctx.auth.usersById(mapped) : new Map();
        const missing = mapped.filter((id) => !accounts.has(id));
        if (missing.length) {
          return c.json({ error: "Validation failed", message: `These authors are not accounts: ${missing.join(", ")}` }, 400);
        }
        const signer = (login: string) => body.authors[login] ?? fallback;

        const locale = body.locale ?? (/^([a-z]{2})/i.exec(wxr.language)?.[1]?.toLowerCase() || "es");
        const site = wxr.link.replace(/\/+$/, "");
        const attachments = new Map(wxr.items.filter((i) => i.type === "attachment" && i.attachmentUrl).map((i) => [i.id, i.attachmentUrl!]));

        // ── What is already here ──────────────────────────────────────────────
        const posts = wxr.items.filter((i) => i.type === "post");
        const imported = new Map<string, { id: string; slug: string }>();
        if (posts.length) {
          const rows = await db
            .select({ id: blogPosts.id, slug: blogPosts.slug, wpId: sql<string>`${blogPosts.source} ->> 'recordId'` })
            .from(blogPosts)
            .where(and(sql`${blogPosts.source} ->> 'type' = 'wordpress'`, sql`${blogPosts.source} ->> 'site' = ${site}`));
          for (const r of rows as { id: string; slug: string; wpId: string }[]) imported.set(r.wpId, { id: r.id, slug: r.slug });
        }
        const takenSlugs = new Set<string>();
        const candidateSlugs = posts.map((p) => slugFor(p));
        // Every slug that starts like one of ours (`guia`, `guia-2`…): slugs are [a-z0-9-] only.
        for (const chunk of chunks([...new Set(candidateSlugs)], 500)) {
          const patterns = sql.join(chunk.map((s) => sql`${`${s}%`}`), sql`, `);
          const rows = await db
            .select({ slug: blogPosts.slug })
            .from(blogPosts)
            .where(sql`${blogPosts.slug} LIKE ANY (ARRAY[${patterns}]::text[])`);
          for (const r of rows as { slug: string }[]) takenSlugs.add(r.slug);
        }

        // ── The plan ──────────────────────────────────────────────────────────
        const notImported: Record<string, number> = {};
        const count = (key: string) => (notImported[key] = (notImported[key] ?? 0) + 1);
        for (const item of wxr.items) if (item.type !== "post") count(item.type || "unknown");

        const report: z.infer<typeof PostAction>[] = [];
        const plans: Plan[] = [];
        const allImages = new Set<string>();
        let covers = 0;
        const authorPosts = new Map<string, number>();
        const tagPosts = new Map<string, { slug: string; name: string; posts: number }>();
        const redirects: { from: string; slug: string }[] = [];

        for (const item of posts) {
          const base = { wpId: item.id, title: item.title || "(untitled)", wpStatus: item.status, oldUrl: item.link };
          const status = STATUS[item.status as WpStatus] ?? null;
          if (!status) {
            count(`post:${item.status || "no status"}`);
            report.push({ ...base, status: null, action: "skip", reason: `WordPress status "${item.status}" is not imported` });
            continue;
          }
          if (!body.statuses.includes(item.status as WpStatus)) {
            report.push({ ...base, status, action: "skip", reason: `status "${item.status}" was not asked for` });
            continue;
          }
          const here = imported.get(item.id);
          if (here) {
            report.push({ ...base, status, action: "exists", id: here.id, slug: here.slug });
            redirects.push(...redirectFor(item.link, site, here.slug));
            continue;
          }
          authorPosts.set(item.creator, (authorPosts.get(item.creator) ?? 0) + 1);
          for (const t of item.tags) {
            const seen = tagPosts.get(t.slug) ?? { slug: t.slug, name: t.name, posts: 0 };
            seen.posts++;
            tagPosts.set(t.slug, seen);
          }

          const notes: string[] = [];
          let finalStatus: Plan["status"] = status;
          if (item.password) {
            finalStatus = "draft";
            notes.push("was password-protected in WordPress: imported as a draft");
          }
          if (item.status === "private") notes.push("was private in WordPress: imported as a draft");
          if (finalStatus === "scheduled" && (!item.dateGmt || Date.parse(item.dateGmt) <= Date.now())) {
            // A "future" post whose date already passed: WordPress missed it; it goes out now.
            finalStatus = "published";
            notes.push("was scheduled for a date that has passed: imported as published");
          }
          if (finalStatus === "published" && !item.dateGmt) notes.push("had no date: published with the import's date");

          let slug = slugFor(item);
          if (reservedSlug(slug)) slug = `${slug}-post`;
          let n = 2;
          const wanted = slug;
          while (takenSlugs.has(slug)) slug = `${wanted}-${n++}`;
          takenSlugs.add(slug);
          if (slug !== wanted) notes.push(`slug "${wanted}" was taken: "${slug}"`);

          const featured = attachments.get(item.meta._thumbnail_id ?? "");
          if (featured) covers++;
          const converted = wordpressToBlocks(item.content);
          for (const img of converted.images) allImages.add(img);
          notes.push(...converted.notes);
          plans.push({ item, status: finalStatus, slug, authorId: signer(item.creator), notes, body: converted });
          report.push({ ...base, status: finalStatus, action: "create", slug, authorId: signer(item.creator), ...(notes.length ? { notes } : {}) });
          redirects.push(...redirectFor(item.link, site, slug));
        }

        // Categories the plan uses, with their parents.
        const termBySlug = new Map(wxr.categories.map((t) => [t.slug, t]));
        const used = new Set<string>();
        const addWithParents = (slug: string) => {
          let current: string | null = slug;
          while (current && !used.has(current)) {
            used.add(current);
            current = termBySlug.get(current)?.parent ?? null;
          }
        };
        for (const p of plans) for (const t of p.item.categories) {
          if (!termBySlug.has(t.slug)) termBySlug.set(t.slug, t);
          addWithParents(t.slug);
        }
        const usedSlugs = [...used].map((s) => categorySlug(s)).filter(Boolean);
        const existingCats = usedSlugs.length
          ? ((await db.select({ id: blogCategories.id, slug: blogCategories.slug }).from(blogCategories).where(inArray(blogCategories.slug, usedSlugs))) as { id: string; slug: string }[])
          : [];
        const categoryIds = new Map(existingCats.map((r) => [r.slug, r.id]));
        const toCreate = [...used].filter((s) => !categoryIds.has(categorySlug(s)));

        // ── Writing ───────────────────────────────────────────────────────────
        if (!body.dryRun && plans.length) {
          // Parents before children: the loop runs until no category is left whose parent waits.
          const pending = new Set(toCreate);
          while (pending.size) {
            let progressed = false;
            for (const wpSlug of [...pending]) {
              const term = termBySlug.get(wpSlug);
              const parentWp = term?.parent ?? null;
              if (parentWp && pending.has(parentWp)) continue;
              const slug = categorySlug(wpSlug);
              const [row] = await db
                .insert(blogCategories)
                .values({ name: (term?.name || wpSlug).slice(0, 200), slug, parentId: parentWp ? (categoryIds.get(categorySlug(parentWp)) ?? null) : null })
                .onConflictDoNothing()
                .returning({ id: blogCategories.id });
              const id = row?.id ?? ((await db.select({ id: blogCategories.id }).from(blogCategories).where(eq(blogCategories.slug, slug)).limit(1)) as { id: string }[])[0]?.id;
              if (id) categoryIds.set(slug, id);
              pending.delete(wpSlug);
              progressed = true;
            }
            if (!progressed) pending.clear(); // a loop in the parents: they were created above as roots
          }

          const byWpId = new Map(report.map((r) => [r.wpId, r]));
          for (const plan of plans) {
            const entry = byWpId.get(plan.item.id)!;
            try {
              const id = await withSavepoint(() => writePost(db, plan, { site, locale, importer, attachments, categoryIds }));
              entry.id = id;
            } catch (e) {
              entry.action = "fail";
              entry.reason = messageOf(e).slice(0, 300);
              ctx.logger.warn("WordPress import: a post failed", { wpId: plan.item.id, error: messageOf(e) });
            }
          }
          await ctx.cache.invalidate("blog:list:*");
          ctx.logger.info("WordPress import", { site, created: report.filter((r) => r.action === "create" && r.id).length, by: importer });
        }

        const hosts = new Set<string>();
        for (const img of allImages) {
          try {
            hosts.add(new URL(img, site || "https://example.invalid").hostname);
          } catch {
            /* a relative or broken address: counted, not named */
          }
        }

        const counts = { posts: posts.length, create: 0, exists: 0, skip: 0, fail: 0 };
        for (const r of report) counts[r.action]++;
        const names = await ctx.auth.usersById([...new Set(plans.map((p) => p.authorId))]);
        return c.json({
          dryRun: body.dryRun,
          site: { title: wxr.title, link: wxr.link, language: wxr.language, wxrVersion: wxr.version },
          counts,
          posts: report,
          authors: [...authorPosts].map(([login, n]) => ({
            login,
            displayName: wxr.authors.find((a) => a.login === login)?.displayName ?? login,
            posts: n,
            signsAs: names.get(signer(login))?.name ?? signer(login),
          })),
          categories: { create: toCreate.map(categorySlug), existing: existingCats.map((r) => r.slug) },
          tagsNotImported: [...tagPosts.values()].sort((a, b) => b.posts - a.posts),
          images: { count: allImages.size, hosts: [...hosts].sort(), covers },
          redirects,
          notImported,
        });
      },
    }),
  ];
}

async function writePost(
  db: Db,
  plan: Plan,
  env: { site: string; locale: string; importer: string | undefined; attachments: Map<string, string>; categoryIds: Map<string, string> }
): Promise<string> {
  const { item, body } = plan;
  // Only types the shared renderer draws, `richtext` with its `format` stated, no script links
  // (wordpress.blocks.ts). The HTML blocks are stored as the export had them: kon-blog cleans
  // blocks every time it serves a post (`postToServe`) and again on the next save.
  const blocks = body.blocks;
  const excerptText = stripTags(item.excerpt) || body.text;
  const excerpt = excerptText.length > EXCERPT_MAX ? `${excerptText.slice(0, EXCERPT_MAX - 1).trimEnd()}…` : excerptText;
  const seoTitle = item.meta._yoast_wpseo_title || item.meta.rank_math_title || "";
  const seoDescription = item.meta._yoast_wpseo_metadesc || item.meta.rank_math_description || "";
  const date = item.dateGmt ? new Date(item.dateGmt) : null;
  const publishedAt = plan.status === "draft" ? null : (date ?? new Date());
  const featuredImageUrl = env.attachments.get(item.meta._thumbnail_id ?? "") ?? null;

  const [post] = await db
    .insert(blogPosts)
    .values({
      title: (item.title || "(untitled)").slice(0, TITLE_MAX),
      slug: plan.slug,
      excerpt: excerpt || null,
      blocks,
      status: plan.status,
      publishedAt,
      scheduledBy: plan.status === "scheduled" ? (env.importer ?? plan.authorId) : null,
      authorId: plan.authorId,
      locale: env.locale,
      readingTime: estimateReadingTime(body.text || " "),
      // Yoast leaves %%title%% style variables in: those are not a title.
      metaTitle: seoTitle && !seoTitle.includes("%%") ? seoTitle.slice(0, META_TITLE_MAX) : null,
      metaDescription: seoDescription && !seoDescription.includes("%%") ? seoDescription.slice(0, META_DESCRIPTION_MAX) : null,
      commentsEnabled: item.commentStatus !== "closed",
      seoOverrides: {},
      source: {
        type: "wordpress",
        site: env.site,
        recordId: item.id,
        url: item.link,
        snapshot: {
          title: item.title,
          author: item.creator,
          wpStatus: item.status,
          tags: item.tags.map((t) => t.name),
          featuredImageUrl,
          images: body.images,
          notes: plan.notes,
          importedAt: new Date().toISOString(),
          importedBy: env.importer ?? null,
        },
      },
      ...(date ? { createdAt: date } : {}),
    })
    .returning({ id: blogPosts.id });

  const categoryIds = [...new Set(item.categories.map((t) => env.categoryIds.get(categorySlug(t.slug))).filter((id): id is string => !!id))];
  if (categoryIds.length) {
    await db.insert(blogPostsToCategories).values(categoryIds.map((categoryId) => ({ postId: post!.id, categoryId }))).onConflictDoNothing();
  }
  return post!.id;
}

function slugFor(item: WxrItem): string {
  let raw = item.slug;
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* kept as it came */
  }
  return generateSlug(raw) || generateSlug(item.title) || `post-${item.id}`;
}

/** kon-blog's category slugs follow the same rule as post slugs. */
function categorySlug(wpSlug: string): string {
  return generateSlug(wpSlug) || "category";
}

/** The old address's path, when it is not the slug's own path already. */
function redirectFor(link: string, site: string, slug: string): { from: string; slug: string }[] {
  try {
    const url = new URL(link);
    const origin = site ? new URL(site) : null;
    if (origin && url.host !== origin.host) return [];
    const from = `${url.pathname}${url.search}`;
    return from && from !== "/" ? [{ from, slug }] : [];
  } catch {
    return [];
  }
}

/** A block tag separates words; an inline one (`<b>`) does not. */
const WORD_BREAKS: ReadonlySet<string> = new Set([
  "p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "figure", "figcaption", "tr", "td", "th",
]);

function stripTags(html: string): string {
  return decodeHtmlEntities(stripHtmlTags(html, WORD_BREAKS))
    .replace(/\s+/g, " ")
    .trim();
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
