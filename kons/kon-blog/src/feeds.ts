/**
 * Kon Blog — RSS and sitemap
 * ============================================================================
 *
 * `GET /api/blog/rss.xml` and `GET /api/blog/sitemap.xml`: public, and only what the public may
 * read on the web (published, date reached, not `email_only`). Both take the site filter of
 * `list-posts` (`collection`, `withoutCollection=true`) and `locale` (posts written in that
 * language: a feed or a sitemap per language lists that language's addresses, not fallbacks).
 *
 * ── THE ADDRESSES ───────────────────────────────────────────────────────────
 *
 * A post lives at `<base>/blog/<slug>`, the canonical rule of seo-utils.ts. `<base>` is
 * `?baseUrl=` when given (one Kitsuden serves several sites, each on its own domain, as
 * `/seo/:slug` takes it), else the panel's Site URL, else `SITE_URL` (src/sites.ts).
 *
 * ── WHAT A FEED CARRIES ─────────────────────────────────────────────────────
 *
 * A public post: its excerpt and its whole body (`content:encoded`). A members or paid post: its
 * excerpt only. A feed is fetched by readers and aggregators without a session, so it is the
 * same for everyone (and cached like the lists, invalidated with them: `blog:list:*`).
 *
 * The sitemap lists every listed version of a translation group as `xhtml:link` alternates
 * (hreflang), each version naming all of them, itself included, as Google asks.
 */

import { defineOperation, type AnyOperation } from "@kitsuden/kon-sdk";
import { renderBlocks, type KonContext } from "@kitsuden/shared";
import { z } from "@kitsuden/kon-sdk/zod";
import { and, desc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";

import { isPublic } from "./access";
import { blogPosts } from "./schema";
import { postToServe, sanitizeHtml } from "./sanitize";
import { baseUrlFrom, postUrl, publicSiteUrl, siteCondition } from "./sites";

/** The sitemap protocol's limit of addresses per file. */
export const SITEMAP_MAX = 50_000;
const RSS_DEFAULT = 20;
const RSS_MAX = 100;
const RE_LOCALE = /^[a-z]{2}(-[A-Z]{2})?$/;

/**
 * Text for XML: the five entities escaped, and the characters XML 1.0 forbids dropped (a control
 * character pasted into a title would make the whole feed unreadable).
 */
export function xmlEscape(value: unknown): string {
  return String(value ?? "")
    // eslint-disable-next-line no-control-regex -- removing them is the point
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** HTML inside a CDATA section: `]]>` cannot appear in one, so it is split. */
export function cdata(html: string): string {
  // eslint-disable-next-line no-control-regex -- see xmlEscape
  const clean = html.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");
  return `<![CDATA[${clean.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
}

const FeedQuery = z
  .object({
    collection: z.string().optional().describe("Game collection slug: only that site's posts (see list-posts)"),
    withoutCollection: z
      .string()
      .optional()
      .describe("'true': also (or, without collection, only) the posts of no collection: the hub's"),
    locale: z.string().optional().describe("Only the posts written in this language (es, en, pt-BR…)"),
    baseUrl: z
      .string()
      .optional()
      .describe("Public site origin for the links (http or https). Default: the panel's Site URL, else SITE_URL"),
  })
  .passthrough();

const RssQuery = FeedQuery.extend({
  limit: z.string().optional().describe(`Items, 1-${RSS_MAX} (default ${RSS_DEFAULT}), newest first`),
  siteName: z.string().optional().describe("Channel title (default: the installation's site name)"),
}).passthrough();

type Query = { req: { query(name: string): string | undefined; url: string } };
type Answer = {
  json(body: unknown, status?: number): Response;
  body(data: string, status?: number, headers?: Record<string, string>): Response;
  header(name: string, value: string): void;
};

interface FeedFilter {
  condition: SQL | undefined;
  base: string;
  key: string;
}

/** The filter and the links' origin from the query, or the 400 to answer. */
async function feedFilter(ctx: KonContext, c: Query & Answer): Promise<FeedFilter | Response> {
  const collection = c.req.query("collection")?.trim() || undefined;
  const withoutCollection = c.req.query("withoutCollection") === "true";
  const locale = c.req.query("locale")?.trim() || undefined;
  if (locale && !RE_LOCALE.test(locale)) {
    return c.json({ error: "Validation failed", field: "locale", message: "A language code like es, en or pt-BR" }, 400);
  }
  const askedBase = c.req.query("baseUrl")?.trim();
  let base: string;
  if (askedBase) {
    const parsed = baseUrlFrom(askedBase);
    if (!parsed) {
      return c.json({ error: "Validation failed", field: "baseUrl", message: "An http or https URL" }, 400);
    }
    base = parsed;
  } else {
    base = await publicSiteUrl(ctx);
  }

  const site = await siteCondition(ctx.db.instance, sql`${blogPosts.id}`, collection, withoutCollection);
  const condition = and(
    eq(blogPosts.status, "published"),
    sql`(${blogPosts.publishedAt} is null or ${blogPosts.publishedAt} <= now())`,
    sql`(${blogPosts.emailMode} is distinct from 'email_only')`,
    locale ? eq(blogPosts.locale, locale) : undefined,
    site
  );
  return {
    condition,
    base,
    key: `${collection ?? "-"}:${withoutCollection ? "hub" : "-"}:${locale ?? "-"}:${base}`,
  };
}

const date = (value: Date | string | null | undefined) => (value ? new Date(value) : null);

export function blogFeedOperations(ctx: KonContext): AnyOperation[] {
  const db = ctx.db.instance;
  const ops: AnyOperation[] = [];

  ops.push(
    defineOperation({
      id: "rss-feed",
      method: "GET",
      route: "/rss.xml",
      summary: "RSS feed of the blog",
      description: `RSS 2.0 of the newest published posts (\`limit\` 1-${RSS_MAX}, default ${RSS_DEFAULT}), filterable like list-posts by \`collection\`, \`withoutCollection=true\` and \`locale\` (posts in that language). Links are <baseUrl>/blog/<slug>; \`baseUrl\` defaults to the panel's Site URL. A public post carries its whole body; a members or paid post only its excerpt; an email-only post is not listed. Public.`,
      access: "public",
      input: { query: RssQuery },
      output: { type: "application/rss+xml" },
      mcp: { exclude: "An XML feed for readers and aggregators; agents read posts with list-posts" },
      handle: async (_input, { c }) => {
        const answer = c as unknown as Query & Answer;
        const filter = await feedFilter(ctx, answer);
        if (filter instanceof Response) return filter;
        const limit = Math.min(Math.max(Number(c.req.query("limit")) || RSS_DEFAULT, 1), RSS_MAX);
        const siteName = c.req.query("siteName")?.trim() || ctx.config?.siteName || "Blog";

        const cacheKey = `blog:list:rss:${limit}:${filter.key}:${siteName}`;
        let xml = (await ctx.cache.get<string>(cacheKey)) ?? null;
        if (!xml) {
          const rows: Array<typeof blogPosts.$inferSelect> = await db
            .select()
            .from(blogPosts)
            .where(filter.condition)
            .orderBy(desc(blogPosts.publishedAt), desc(blogPosts.createdAt))
            .limit(limit);

          const items = rows.map((row) => {
            const link = postUrl(filter.base, row.slug);
            const published = date(row.publishedAt) ?? date(row.createdAt);
            const parts = [
              `<title>${xmlEscape(row.title)}</title>`,
              `<link>${xmlEscape(link)}</link>`,
              `<guid isPermaLink="false">${xmlEscape(row.id)}</guid>`,
              published ? `<pubDate>${published.toUTCString()}</pubDate>` : "",
              `<description>${xmlEscape(row.excerpt ?? "")}</description>`,
            ];
            // The body only for a post anyone may read (src/access.ts): a feed has no session.
            if (isPublic(row)) {
              const served = postToServe(row as unknown as Record<string, unknown>, false);
              const legacy = typeof served.content === "string" ? sanitizeHtml(served.content) : "";
              const html = renderBlocks(served.blocks as never, { sanitizeHtml }).html + legacy;
              if (html.trim()) parts.push(`<content:encoded>${cdata(html)}</content:encoded>`);
            }
            return `<item>${parts.filter(Boolean).join("")}</item>`;
          });

          const newest = rows[0] ? (date(rows[0].publishedAt) ?? date(rows[0].createdAt)) : null;
          const self = new URL(c.req.url);
          xml =
            `<?xml version="1.0" encoding="UTF-8"?>\n` +
            `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">` +
            `<channel>` +
            `<title>${xmlEscape(siteName)}</title>` +
            `<link>${xmlEscape(filter.base)}</link>` +
            `<description>${xmlEscape(siteName)}</description>` +
            `<atom:link href="${xmlEscape(self.toString())}" rel="self" type="application/rss+xml"/>` +
            (newest ? `<lastBuildDate>${newest.toUTCString()}</lastBuildDate>` : "") +
            items.join("") +
            `</channel></rss>\n`;
          await ctx.cache.set(cacheKey, xml, 60);
        }
        return answer.body(xml, 200, {
          "Content-Type": "application/rss+xml; charset=utf-8",
          "Cache-Control": "public, max-age=300",
        });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "sitemap",
      method: "GET",
      route: "/sitemap.xml",
      summary: "Sitemap of the blog",
      description: `XML sitemap of the published posts (at most ${SITEMAP_MAX}), filterable like list-posts by \`collection\`, \`withoutCollection=true\` and \`locale\` (posts in that language). Each post lists its published translations as hreflang alternates. Links are <baseUrl>/blog/<slug>; \`baseUrl\` defaults to the panel's Site URL. Email-only posts are not listed. Public.`,
      access: "public",
      input: { query: FeedQuery },
      output: { type: "application/xml" },
      mcp: { exclude: "An XML sitemap for search engines; agents read posts with list-posts" },
      handle: async (_input, { c }) => {
        const answer = c as unknown as Query & Answer;
        const filter = await feedFilter(ctx, answer);
        if (filter instanceof Response) return filter;

        const cacheKey = `blog:list:sitemap:${filter.key}`;
        let xml = (await ctx.cache.get<string>(cacheKey)) ?? null;
        if (!xml) {
          const pick = {
            id: blogPosts.id,
            slug: blogPosts.slug,
            locale: blogPosts.locale,
            group: blogPosts.translationGroupId,
            updatedAt: blogPosts.updatedAt,
            publishedAt: blogPosts.publishedAt,
          };
          type Row = { id: string; slug: string; locale: string; group: string | null; updatedAt: Date | null; publishedAt: Date | null };
          const rows: Row[] = await db
            .select(pick)
            .from(blogPosts)
            .where(filter.condition)
            .orderBy(desc(blogPosts.publishedAt), desc(blogPosts.createdAt))
            .limit(SITEMAP_MAX);

          // Every listed version of the groups on the page, whatever filter they missed (another
          // language, another page): an alternate is any public version of the same post.
          const groups = [...new Set(rows.map((r) => r.group).filter((g): g is string => !!g))];
          const alternates = new Map<string, Array<{ locale: string; slug: string }>>();
          for (let i = 0; i < groups.length; i += 1000) {
            const slice = groups.slice(i, i + 1000);
            const versions: Array<{ group: string | null; locale: string; slug: string }> = await db
              .select({ group: blogPosts.translationGroupId, locale: blogPosts.locale, slug: blogPosts.slug })
              .from(blogPosts)
              .where(
                and(
                  isNotNull(blogPosts.translationGroupId),
                  inArray(blogPosts.translationGroupId, slice),
                  eq(blogPosts.status, "published"),
                  sql`(${blogPosts.publishedAt} is null or ${blogPosts.publishedAt} <= now())`,
                  sql`(${blogPosts.emailMode} is distinct from 'email_only')`
                )
              )
              .orderBy(blogPosts.locale, blogPosts.slug);
            for (const v of versions) {
              if (!v.group) continue;
              const list = alternates.get(v.group) ?? [];
              list.push({ locale: v.locale, slug: v.slug });
              alternates.set(v.group, list);
            }
          }

          const urls = rows.map((row) => {
            const modified = date(row.updatedAt) ?? date(row.publishedAt);
            const versions = row.group ? (alternates.get(row.group) ?? []) : [];
            const links =
              versions.length > 1
                ? versions
                    .map(
                      (v) =>
                        `<xhtml:link rel="alternate" hreflang="${xmlEscape(v.locale)}" href="${xmlEscape(postUrl(filter.base, v.slug))}"/>`
                    )
                    .join("")
                : "";
            return (
              `<url><loc>${xmlEscape(postUrl(filter.base, row.slug))}</loc>` +
              (modified ? `<lastmod>${modified.toISOString()}</lastmod>` : "") +
              links +
              `</url>`
            );
          });

          xml =
            `<?xml version="1.0" encoding="UTF-8"?>\n` +
            `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">` +
            urls.join("") +
            `</urlset>\n`;
          await ctx.cache.set(cacheKey, xml, 60);
        }
        return answer.body(xml, 200, {
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=300",
        });
      },
    })
  );

  return ops;
}
