/**
 * Kon Blog — Local Database Schema
 *
 * Schema definitions for blog tables.
 * These mirror the tables defined in migrations/0000_initial.sql
 */

import { relations } from "drizzle-orm";
import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  jsonb,
  integer,
  boolean,
  pgEnum,
  primaryKey,
  index,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

// Blog status enum values
export const blogStatusValues = ["draft", "published", "scheduled", "archived"] as const;
export type BlogPostStatus = (typeof blogStatusValues)[number];

/** Who may read a post's body (migration 0015). */
export const ACCESS_LEVELS = ["public", "members", "paid"] as const;
export type PostAccess = (typeof ACCESS_LEVELS)[number];

/** Whether a post is mailed by kon-newsletter (migration 0015). `null` on the column = as before 2.4.0. */
export const EMAIL_MODES = ["web_and_email", "email_only", "none"] as const;
export type PostEmailMode = (typeof EMAIL_MODES)[number];

// Blog status enum
export const blogStatusEnum = pgEnum("blog_status", blogStatusValues);

/**
 * FAQ item structure
 * Format: [{ "q": "Question", "a": "Answer", "order": 1 }]
 */
export interface FAQItem {
  /** Question text */
  q: string;
  /** Answer text (can include limited HTML) */
  a: string;
  /** Optional order for sorting */
  order?: number;
}

/**
 * JSON-LD Schema.org FAQPage structure
 */
export interface FAQPageSchema {
  "@context": "https://schema.org";
  "@type": "FAQPage";
  mainEntity: Array<{
    "@type": "Question";
    name: string;
    acceptedAnswer: {
      "@type": "Answer";
      text: string;
    };
  }>;
}

/**
 * Article/BlogPosting schema with BLUF
 */
export interface ArticleSchema {
  "@context": "https://schema.org";
  "@type": "BlogPosting" | "Article" | "NewsArticle";
  headline: string;
  description: string;
  url?: string;
  image?:
    | string
    | {
        "@type": "ImageObject";
        url: string;
        width?: number;
        height?: number;
      };
  datePublished: string;
  dateModified?: string;
  author?: {
    "@type": "Person";
    name: string;
    url?: string;
  };
  publisher?: {
    "@type": "Organization";
    name: string;
    logo?: {
      "@type": "ImageObject";
      url: string;
    };
  };
  articleBody?: string;
  wordCount?: number;
  /** AI-optimized abstract (BLUF) */
  abstract?: string;
}

/**
 * TOC Item extracted from headings
 */
export interface TOCItem {
  level: number;
  text: string;
  id: string;
}

/**
 * Validation result for content
 */
export interface ValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  metrics: {
    wordCount: number;
    charCount: number;
    readingTime: number;
  };
}

/**
 * Focal point for smart image cropping
 * Coordinates are normalized (0-1)
 * Default center: { x: 0.5, y: 0.5 }
 */
export interface FocalPoint {
  x: number;
  y: number;
}

/**
 * Blog posts table - SEO & GEO Optimized
 *
 * Fields for Generative Engine Optimization (GEO):
 * - blufText: Bottom Line Up Front for AI snippets
 * - faqData: Structured FAQ data for rich snippets
 * - datasetUrl: Source data reference
 */
export const blogPosts = pgTable("blog_posts", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: varchar("title", { length: 500 }).notNull(),
  slug: varchar("slug", { length: 500 }).notNull().unique(),
  // Block document, Kitsuden's OWN format (not Lexical: there is no such
  // dependency). It is produced by the admin editor — SlashCommandEditor.svelte +
  // BlockEditor.svelte. See the decision in GEO_IMPLEMENTATION_GUIDE.md.
  content: jsonb("content"),
  excerpt: text("excerpt"),

  // ═══════════════════════════════════════════════════════════════════════════
  // GEO (Generative Engine Optimization) Fields
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Bottom Line Up Front (BLUF) - AI-optimized summary
   * Max 50 words, designed for AI snippet extraction
   */
  blufText: text("bluf_text"),

  /**
   * FAQ data as JSONB array
   * Format: [{ "q": "Question", "a": "Answer", "order": 1 }]
   * Used for FAQPage Schema.org markup
   */
  faqData: jsonb("faq_data"),

  /**
   * URL to source dataset or raw data
   * For articles based on data/research
   */
  datasetUrl: text("dataset_url"),

  // ═══════════════════════════════════════════════════════════════════════════
  // SEO Fields (explicit for validation/indexing)
  // ═══════════════════════════════════════════════════════════════════════════

  /** Meta title - max 60 chars (overrides auto-generated) */
  metaTitle: varchar("meta_title", { length: 70 }),

  /** Meta description - max 160 chars */
  metaDescription: varchar("meta_description", { length: 170 }),

  /**
   * OG Image ID - reference to media item for social sharing
   * Uses kon-media transform endpoints for optimized OG images
   */
  ogImageId: uuid("og_image_id"),

  /**
   * Featured image focal point for smart cropping
   * Format: { x: 0.5, y: 0.5 } (0-1 normalized coordinates)
   * Used with transform endpoints for optimal cropping
   */
  featuredImageFocalPoint: jsonb("featured_image_focal_point"),

  // ═══════════════════════════════════════════════════════════════════════════
  // Standard Fields
  // ═══════════════════════════════════════════════════════════════════════════

  status: blogStatusEnum("status").default("draft").notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  authorId: text("author_id").notNull(),
  featuredImageId: uuid("featured_image_id"),
  readingTime: integer("reading_time"),

  /** Legacy SEO overrides (JSONB for flexibility) */
  seoOverrides: jsonb("seo_overrides"),

  /** Content blocks (for block-based editor) */
  blocks: jsonb("blocks"),

  /**
   * Which template the article is rendered with.
   *
   * `article` is the usual one. `tips` is the numbered list with a side
   * index —the "12 tips to get started" format—: each H2 of the
   * content is a step, and the index leads to each one.
   *
   * The decision lives here and not in the front end because it is made by whoever publishes:
   * this way the same article looks the same on any site that reads it.
   */
  layout: varchar("layout", { length: 20 }).default("article").notNull(),

  /** Source data reference (for promoted content) */
  source: jsonb("source"),

  /**
   * Is this article's comment thread open?
   *
   * By default yes. It exists because "closing comments" is a PER-ARTICLE
   * decision —a hot topic, an old post that only receives spam— and without this
   * column the only way to close them was to turn off the whole kon for everyone.
   *
   * It lives in the blog and not in `kon-comments` on purpose: the comments
   * engine is polymorphic and cannot know what "closed" means for
   * each commentable thing.
   */
  commentsEnabled: boolean("comments_enabled").default(true).notNull(),

  /**
   * ── ONE ENTRY PER LANGUAGE, GROUPED ───────────────────────────────────────
   *
   * The language this entry is WRITTEN in, and the group that ties it to its
   * translations. It is the YouTube model: a video with several versions of
   * title and description, and each person sees the one in their language.
   *
   * Why a ROW per language and not `title_en`, `content_en`… columns?
   * Because an article is not a card name: it has its own body, cover,
   * lead paragraph, SEO and publication date. A translation is published
   * another day, can be signed by someone else and sometimes never arrives. With
   * columns, all of that would have to be duplicated per language inside the same
   * row, and half the editor screen would be empty fields.
   *
   * A NULL `translationGroupId` means "this entry has no translations",
   * and then it is its own group. This way nothing has to be filled in to
   * publish a standalone entry, which is the normal case.
   */
  locale: varchar("locale", { length: 5 }).default("es").notNull(),
  translationGroupId: uuid("translation_group_id"),

  /**
   * Who scheduled the post (an account; migration 0013). The scheduler publishes only a
   * `scheduled` post that has it: one scheduled before 0013 waits for a person, as it always did.
   */
  scheduledBy: text("scheduled_by"),
  /**
   * When a draft is meant to come out (migration 0014), for the editorial calendar. A plan only:
   * nothing publishes on it.
   */
  plannedAt: timestamp("planned_at", { withTimezone: true }),
  /** The post this one was translated from, and when it was last up to date with it. */
  translatedFromId: uuid("translated_from_id"),
  translatedFromAt: timestamp("translated_from_at", { withTimezone: true }),
  /** The review before publishing: none, requested, approved, changes_requested. */
  reviewState: varchar("review_state", { length: 20 }).default("none").notNull(),
  reviewRequestedBy: text("review_requested_by"),
  reviewRequestedAt: timestamp("review_requested_at", { withTimezone: true }),
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),

  /**
   * Who may read the body (migration 0015): `public`, `members` (any signed-in person) or `paid`.
   * A reader without access gets the blocks before the first `paywall` block (src/access.ts).
   */
  access: varchar("access", { length: 10 }).default("public").notNull().$type<PostAccess>(),
  /** With `paid`: the kon-members tiers whose live grant opens it. `null` = any paid tier. */
  accessTierIds: jsonb("access_tier_ids").$type<string[] | null>(),
  /** `null` = as before 2.4.0 (kon-newsletter's auto-send decides); see `EMAIL_MODES`. */
  emailMode: varchar("email_mode", { length: 20 }).$type<PostEmailMode | null>(),
  /** The kon-newsletter newsletter it is mailed to; `null` = the first one. */
  emailNewsletterId: uuid("email_newsletter_id"),
  /** The game version the post was written for (≤ 40 characters). */
  gamePatch: varchar("game_patch", { length: 40 }),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

/**
 * Blog posts to tags junction table
 */
export const blogPostsToTags = pgTable(
  "blog_posts_to_tags",
  {
    postId: uuid("post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.tagId] })]
);

/**
 * Blog posts to games junction table
 */
export const blogPostsToGames = pgTable(
  "blog_posts_to_games",
  {
    postId: uuid("post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    gameId: uuid("game_id").notNull(),
    /** Order of the post's games: the first one in a collection decides the site (migration 0014). */
    position: integer("position").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.postId, t.gameId] })]
);

/**
 * Blog categories — the hierarchical taxonomy.
 *
 * TAGS (`blog_posts_to_tags`) are flat, open-vocabulary and
 * live in `tags`, which belongs to kon-games. Categories are the opposite:
 * hierarchical, closed-vocabulary, and belong to the blog. That is why they are here.
 */
export const blogCategories = pgTable(
  "blog_categories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: varchar("name", { length: 200 }).notNull(),
    slug: varchar("slug", { length: 200 }).notNull().unique(),
    description: text("description"),

    /**
     * Parent. It is declared with `AnyPgColumn` because it is a self-reference and without
     * that annotation TypeScript cannot infer the table's type while
     * it is being defined.
     *
     * In the database it is `ON DELETE SET NULL`: deleting a parent moves the children up to
     * root instead of taking them down with their posts.
     */
    parentId: uuid("parent_id").references((): AnyPgColumn => blogCategories.id, {
      onDelete: "set null",
    }),

    displayOrder: integer("display_order").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [index("blog_categories_parent_idx").on(t.parentId)]
);

/**
 * Posts to categories.
 */
export const blogPostsToCategories = pgTable(
  "blog_posts_to_categories",
  {
    postId: uuid("post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    categoryId: uuid("category_id")
      .notNull()
      .references(() => blogCategories.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.postId, t.categoryId] })]
);

/**
 * A post's history on the server, and each writer's unsaved work.
 *
 * `kind = "revision"`: the editorial fields as they were after a save. `kind = "autosave"`: work
 * in progress that was NOT saved to the post (one row per post and writer). See
 * migrations/0011_revisions_and_preview_links.sql and src/editorial.ts.
 */
export const blogPostRevisions = pgTable(
  "blog_post_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    postId: uuid("post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    kind: varchar("kind", { length: 10 }).default("revision").notNull(),
    /** An account id or an agent id; no foreign key, a revision outlives its writer. */
    savedBy: text("saved_by"),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
    postUpdatedAt: timestamp("post_updated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("blog_post_revisions_post_idx").on(t.postId, t.createdAt)]
);

/**
 * A link that shows one unpublished post to whoever holds it. Only the SHA-256 of the token is
 * stored.
 */
export const blogPreviewLinks = pgTable("blog_preview_links", {
  id: uuid("id").primaryKey().defaultRandom(),
  postId: uuid("post_id")
    .notNull()
    .references(() => blogPosts.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  createdBy: text("created_by"),
  /** true = the link shows `createdBy`'s autosave over the saved post (migration 0016). */
  withUnsaved: boolean("with_unsaved").default(false).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Who is editing a post, until when (migration 0013). One row per post; an expired row is free.
 */
export const blogPostLocks = pgTable("blog_post_locks", {
  postId: uuid("post_id")
    .primaryKey()
    .references(() => blogPosts.id, { onDelete: "cascade" }),
  heldBy: text("held_by").notNull(),
  acquiredAt: timestamp("acquired_at", { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/** The team's notes on a post: not the public comments (migration 0013). */
export const blogPostNotes = pgTable(
  "blog_post_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    postId: uuid("post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    authorId: text("author_id"),
    body: text("body").notNull(),
    resolvedBy: text("resolved_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("blog_post_notes_post_idx").on(t.postId, t.createdAt)]
);

/** Accounts that may write drafts of their own without being staff (migration 0013). */
export const blogContributors = pgTable("blog_contributors", {
  userId: text("user_id").primaryKey(),
  addedBy: text("added_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ═══════════════════════════════════════════════════════════════════════════
// RELATIONS
// ═══════════════════════════════════════════════════════════════════════════

export const blogPostsRelations = relations(blogPosts, ({ many }) => ({
  tags: many(blogPostsToTags),
  games: many(blogPostsToGames),
  categories: many(blogPostsToCategories),
}));

export const blogPostsToTagsRelations = relations(blogPostsToTags, ({ one }) => ({
  post: one(blogPosts, {
    fields: [blogPostsToTags.postId],
    references: [blogPosts.id],
  }),
}));

export const blogPostsToGamesRelations = relations(blogPostsToGames, ({ one }) => ({
  post: one(blogPosts, {
    fields: [blogPostsToGames.postId],
    references: [blogPosts.id],
  }),
}));

export const blogCategoriesRelations = relations(blogCategories, ({ one, many }) => ({
  parent: one(blogCategories, {
    fields: [blogCategories.parentId],
    references: [blogCategories.id],
    relationName: "hierarchy",
  }),
  children: many(blogCategories, { relationName: "hierarchy" }),
  posts: many(blogPostsToCategories),
}));

export const blogPostsToCategoriesRelations = relations(blogPostsToCategories, ({ one }) => ({
  post: one(blogPosts, {
    fields: [blogPostsToCategories.postId],
    references: [blogPosts.id],
  }),
  category: one(blogCategories, {
    fields: [blogPostsToCategories.categoryId],
    references: [blogCategories.id],
  }),
}));

// ═══════════════════════════════════════════════════════════════════════════
// SEO TYPES
// ═══════════════════════════════════════════════════════════════════════════

/** SEO overrides structure for blog posts */
export interface BlogPostSEOOverrides {
  /** Custom meta title (max 60 chars) */
  metaTitle?: string;
  /** Custom meta description (max 160 chars) */
  metaDescription?: string;
  /** Canonical URL override */
  canonicalUrl?: string;
  /** Robots meta directive */
  robots?: string;
  /** Focus keyword for analysis */
  focusKeyword?: string;
  /** Prevent indexing */
  noindex?: boolean;
  /** Prevent following links */
  nofollow?: boolean;
  /** Keywords meta tag (comma-separated) */
  keywords?: string;
  /** Open Graph overrides */
  og?: {
    title?: string;
    description?: string;
    image?: string;
    imageAlt?: string;
    type?: string;
  };
  /** Twitter Card overrides */
  twitter?: {
    title?: string;
    description?: string;
    image?: string;
    card?: "summary" | "summary_large_image" | "app" | "player";
  };
  /** Schema.org configuration */
  schema?: {
    type?: "BlogPosting" | "Article" | "NewsArticle" | "TechArticle";
    articleSection?: string;
  };
  /** Hreflang alternatives */
  hreflang?: Array<{
    lang: string;
    url: string;
  }>;
}

// Types
export type BlogPost = typeof blogPosts.$inferSelect;
export type NewBlogPost = typeof blogPosts.$inferInsert;
export type BlogPostToTag = typeof blogPostsToTags.$inferSelect;
export type BlogPostToGame = typeof blogPostsToGames.$inferSelect;
export type BlogCategory = typeof blogCategories.$inferSelect;
export type NewBlogCategory = typeof blogCategories.$inferInsert;
export type BlogPostToCategory = typeof blogPostsToCategories.$inferSelect;
export type BlogPostRevision = typeof blogPostRevisions.$inferSelect;
export type BlogPreviewLink = typeof blogPreviewLinks.$inferSelect;
export type BlogPostLock = typeof blogPostLocks.$inferSelect;
export type BlogPostNote = typeof blogPostNotes.$inferSelect;
export type BlogContributor = typeof blogContributors.$inferSelect;

// Additional types
export interface BlogPostSource {
  type: "dataset" | "kon";
  datasetId?: string;
  entryId?: string;
  konId?: string;
  table?: string;
  recordId?: string;
  snapshot: {
    title: string;
    rawData: Record<string, unknown>;
    capturedAt: string;
  };
}

/**
 * Blog post with full GEO/SEO metadata for API responses
 */
export interface BlogPostWithRelations {
  id: string;
  title: string;
  slug: string;
  content?: any;
  excerpt?: string | null;

  // GEO Fields
  blufText?: string | null;
  faqData?: FAQItem[];
  datasetUrl?: string | null;

  // SEO Fields
  metaTitle?: string | null;
  metaDescription?: string | null;
  ogImageId?: string | null;
  featuredImageFocalPoint?: { x: number; y: number } | null;

  status: string;
  publishedAt?: Date | null;
  authorId: string;
  featuredImageId?: string | null;
  readingTime?: number | null;
  seoOverrides?: BlogPostSEOOverrides;
  source?: BlogPostSource | null;
  blocks?: any[];
  viewCount?: number;
  createdAt: Date;
  updatedAt: Date;
  author?: {
    id: string;
    name: string;
    email: string;
    image?: string | null;
  };
  featuredImage?: {
    id: string;
    url: string;
    alt?: string;
    width?: number;
    height?: number;
    fileSize?: number;
  } | null;
  tags?: Array<{
    id: string;
    name: string;
    slug: string;
  }>;
  relatedGames?: Array<{
    id: string;
    title: string;
    slug: string;
    coverImage?: string;
  }>;
}

/**
 * API Payload structure for optimal frontend consumption
 * Organized by concern: seo, geo_ai, content
 */
export interface BlogPostAPIPayload {
  id: string;
  slug: string;
  status: string;
  publishedAt?: string;
  updatedAt: string;
  author?: {
    id: string;
    name: string;
    image?: string;
  };

  /** SEO metadata - for <head> tags */
  seo: {
    title: string;
    description: string;
    canonicalUrl: string;
    ogImageId?: string;
    featuredImageFocalPoint?: { x: number; y: number };
    ogImageWidth?: number;
    ogImageHeight?: number;
    ogImageAlt?: string;
    keywords?: string;
    robots?: string;
  };

  /** GEO/AI metadata - for AI snippets and rich results */
  geo_ai: {
    /** Bottom Line Up Front - max 50 words */
    bluf: string;
    /** FAQ schema ready for JSON-LD injection */
    schema_faq?: {
      "@context": string;
      "@type": string;
      mainEntity: Array<{
        "@type": string;
        name: string;
        acceptedAnswer: {
          "@type": string;
          text: string;
        };
      }>;
    };
    /** Source dataset reference */
    dataset_url?: string;
    /** Estimated reading time */
    reading_time?: number;
    /** Word count */
    word_count?: number;
  };

  /** Content - structured blocks */
  content: {
    /** Article body: own block document (JSON) or HTML. */
    body: any;
    /** Excerpt/summary */
    excerpt?: string;
    /** Table of contents extracted from headings */
    toc?: Array<{
      level: number;
      text: string;
      id: string;
    }>;
  };
}

// The tables of AI translation (migration 0017): src/ai-translate.schema.ts.
export * from "./ai-translate.schema";
