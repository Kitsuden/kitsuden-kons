/**
 * kon-wordpress — kon-blog's tables, as this kon writes them
 * ============================================================================
 *
 * A kon does not import another kon. The importer writes kon-blog's posts with SQL, the way
 * kon-blog itself reads kon-games' tables: it asks whether they exist first, and it declares only
 * the columns it writes. Those columns are kon-blog's published contract (its migrations up to
 * `0013`, which added `scheduled_by`); `blogReady` checks for them before anything is written.
 *
 * Why not kon-blog's API: `create-post` announces a published post (`blog:post:published`), and a
 * newsletter listening for it would mail a whole archive. An import is not news.
 */

import type { KonContext } from "@kitsuden/shared";
import { sql } from "drizzle-orm";
import { boolean, integer, jsonb, pgTable, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";

export type Db = KonContext["db"]["instance"];

export const blogPosts = pgTable("blog_posts", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: varchar("title", { length: 500 }).notNull(),
  slug: varchar("slug", { length: 500 }).notNull(),
  excerpt: text("excerpt"),
  metaTitle: varchar("meta_title", { length: 70 }),
  metaDescription: varchar("meta_description", { length: 170 }),
  status: text("status").notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  authorId: text("author_id").notNull(),
  readingTime: integer("reading_time"),
  seoOverrides: jsonb("seo_overrides"),
  blocks: jsonb("blocks"),
  source: jsonb("source"),
  commentsEnabled: boolean("comments_enabled").notNull(),
  locale: varchar("locale", { length: 5 }).notNull(),
  scheduledBy: text("scheduled_by"),
  createdAt: timestamp("created_at", { withTimezone: true }),
});

export const blogCategories = pgTable("blog_categories", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name", { length: 200 }).notNull(),
  slug: varchar("slug", { length: 200 }).notNull(),
  parentId: uuid("parent_id"),
});

export const blogPostsToCategories = pgTable("blog_posts_to_categories", {
  postId: uuid("post_id").notNull(),
  categoryId: uuid("category_id").notNull(),
});

/** The columns the importer writes, by table: kon-blog 2.3.0 (migration 0013) or later. */
const NEEDED: Record<string, string[]> = {
  blog_posts: ["title", "slug", "excerpt", "meta_title", "meta_description", "status", "published_at", "author_id", "reading_time", "seo_overrides", "blocks", "source", "comments_enabled", "locale", "scheduled_by", "created_at"],
  blog_categories: ["name", "slug", "parent_id"],
  blog_posts_to_categories: ["post_id", "category_id"],
};

const rowsOf = <T>(result: unknown): T[] => ((result as { rows?: T[] })?.rows ?? (result as T[]) ?? []) as T[];

/** null when kon-blog's tables are there with every column the import writes; else what is missing. */
export async function blogReady(db: Db): Promise<string | null> {
  const rows = rowsOf<{ table_name: string; column_name: string }>(
    await db.execute(sql`
      SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name IN ('blog_posts', 'blog_categories', 'blog_posts_to_categories')`)
  );
  const have = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
  const missing = Object.entries(NEEDED).flatMap(([table, cols]) => cols.filter((c) => !have.has(`${table}.${c}`)).map((c) => `${table}.${c}`));
  if (!missing.length) return null;
  if (missing.some((m) => m.startsWith("blog_posts.title"))) return "kon-blog is not installed: the posts have nowhere to go.";
  return `kon-blog is older than 2.3.0 (missing ${missing.slice(0, 5).join(", ")}): update it first.`;
}

// ── kon-blog's rules, repeated (a kon does not import another) ───────────────

/** kon-blog's `generateSlug` (src/content-utils.ts). */
export function generateSlug(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .substring(0, 100);
}

/** Addresses kon-blog refuses as a slug (src/routes.ts `RESERVED_SLUGS`). */
const RESERVED_SLUGS = new Set([
  "slug", "seo", "geo", "source", "categories", "validate-seo", "validate-image",
  "promote-from-source", "index", "page", "rss", "feed", "sitemap",
]);

export function reservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug);
}

/** kon-blog's `estimateReadingTime`. */
export function estimateReadingTime(text: string, wordsPerMinute = 200): number {
  const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(wordCount / wordsPerMinute));
}
