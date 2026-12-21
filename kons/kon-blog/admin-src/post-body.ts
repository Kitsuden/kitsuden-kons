/**
 * The post editor's form, and the body it saves: pure functions, so what travels to the API is
 * tested without a browser.
 *
 * The body has to fit the kon's `createPostSchema` / `updatePostSchema` (src/routes.ts), and three
 * mismatches already bit the core's editor, none visible from one side alone:
 *
 *   · `publishedAt: null` and `featuredImageId: null` gave 400: the schema declares them
 *     `.optional()`, which in zod is `undefined`, not `null`. Optionals are OMITTED when there is
 *     no value.
 *   · Tags go as `tagIds`. Sending `tags` gives no error: zod drops the key and the tags are lost.
 *   · Categories: `[]` means "remove them all" and omitting the key "do not touch them". When
 *     editing, `categoryIds` ALWAYS travels, even empty, or removing the last one is never saved.
 *
 * The body is the post's blocks (see body-blocks.ts): the text is written in `richtext` blocks,
 * every other block travels as it came. `content` is an old HTML body: kept and sent back as it
 * was loaded, never written by this editor.
 */

import { blocksForSave, withTextBlock } from "./body-blocks";

export type PostStatus = "draft" | "published" | "scheduled" | "archived";

export interface Tag {
  id: string;
  name: string;
  slug: string;
}

export interface SeoOverrides {
  metaTitle: string;
  metaDescription: string;
  ogTitle: string;
  ogDescription: string;
  ogImageId: string;
  canonicalUrl: string;
  robotsIndex: boolean;
  robotsFollow: boolean;
  structuredData: unknown;
  /** The community groups this post announces (cards at the end of the article). Empty = the site's. */
  facebookGroupUrl: string;
  whatsappGroupUrl: string;
}

export interface PostForm {
  title: string;
  slug: string;
  /** An old HTML body (`content`), sent back untouched. New text goes in `blocks`. */
  content: string;
  /** The blocks in the order the site draws them, always with a text block to write in. */
  blocks: unknown[];
  excerpt: string;
  status: PostStatus;
  commentsEnabled: boolean;
  locale: string;
  translationGroupId: string;
  layout: "article" | "tips";
  /** `datetime-local` text (YYYY-MM-DDTHH:mm), or "". */
  publishedAt: string;
  authorId: string;
  featuredImageId: string;
  featuredImageUrl: string;
  tags: Tag[];
  categoryIds: string[];
  gameIds: string[];
  seoOverrides: SeoOverrides;
}

export function emptySeo(): SeoOverrides {
  return {
    metaTitle: "",
    metaDescription: "",
    ogTitle: "",
    ogDescription: "",
    ogImageId: "",
    canonicalUrl: "",
    robotsIndex: true,
    robotsFollow: true,
    structuredData: {},
    facebookGroupUrl: "",
    whatsappGroupUrl: "",
  };
}

export function emptyForm(): PostForm {
  return {
    title: "",
    slug: "",
    content: "",
    blocks: withTextBlock([]),
    excerpt: "",
    status: "draft",
    commentsEnabled: true,
    locale: "es",
    translationGroupId: "",
    layout: "article",
    publishedAt: "",
    authorId: "",
    featuredImageId: "",
    featuredImageUrl: "",
    tags: [],
    categoryIds: [],
    gameIds: [],
    seoOverrides: emptySeo(),
  };
}

export function generateSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

/** The same rules the site applies: a link that does not pass is not shown. */
export const validFacebookLink = (u: string) => /^https:\/\/(?:www\.|m\.|web\.)?facebook\.com\/[^\s"'<>]+$/i.test(u.trim());
export const validWhatsappLink = (u: string) => /^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{10,40}\/?$/.test(u.trim());

/**
 * Groups arrive as null from the API (they are stored that way when empty) and the form works
 * with text: without this, a post saved without a group would break on `.trim()`.
 */
export function withGroupsInText(base: SeoOverrides, from: Record<string, unknown> | null | undefined): SeoOverrides {
  const merged = { ...base, ...(from ?? {}) } as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    ...(merged as unknown as SeoOverrides),
    metaTitle: text(merged.metaTitle),
    metaDescription: text(merged.metaDescription),
    ogTitle: text(merged.ogTitle),
    ogDescription: text(merged.ogDescription),
    ogImageId: text(merged.ogImageId),
    canonicalUrl: text(merged.canonicalUrl),
    robotsIndex: merged.robotsIndex !== false,
    robotsFollow: merged.robotsFollow !== false,
    facebookGroupUrl: text(merged.facebookGroupUrl),
    whatsappGroupUrl: text(merged.whatsappGroupUrl),
  };
}

/** `datetime-local` text from a date the API sends. */
export function toLocalInput(date: unknown): string {
  if (typeof date !== "string" && !(date instanceof Date)) return "";
  const d = new Date(date);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 16);
}

/**
 * The form from `GET /api/blog/:id`. The post carries `tagIds` and `categoryIds` (relations, not
 * columns): tags are mapped to the catalog already loaded; a post whose answer has no `gameIds`
 * says so (`gameIdsLoaded: false`), so a save does not wipe games it never read.
 */
export function formFromPost(
  post: Record<string, unknown>,
  catalogTags: Tag[]
): { form: PostForm; gameIdsLoaded: boolean; tagsLoaded: boolean; version: string | null } {
  const form = emptyForm();
  form.title = String(post.title || "");
  form.slug = String(post.slug || "");
  // `content` is jsonb: an old row may carry an object. It is normalized to text on load, or
  // the editor would save "[object Object]" over the post.
  form.content = typeof post.content === "string" ? post.content : post.content ? JSON.stringify(post.content, null, 2) : "";
  form.blocks = withTextBlock(post.blocks);
  form.excerpt = String(post.excerpt || "");
  form.status = (["draft", "published", "scheduled", "archived"].includes(String(post.status)) ? post.status : "draft") as PostStatus;
  // `!== false`: a post from before the column brings undefined, and it was never closed.
  form.commentsEnabled = post.commentsEnabled !== false;
  form.locale = String(post.locale || "es");
  form.translationGroupId = String(post.translationGroupId || "");
  form.layout = post.layout === "tips" ? "tips" : "article";
  form.publishedAt = toLocalInput(post.publishedAt);
  form.authorId = String(post.authorId || "");
  form.featuredImageId = String(post.featuredImageId || "");
  const featured = post.featuredImage as { url?: string } | null | undefined;
  form.featuredImageUrl = featured?.url || "";
  const tagIds = Array.isArray(post.tagIds) ? (post.tagIds as string[]) : [];
  form.tags = tagIds.map((id) => catalogTags.find((t) => t.id === id)).filter((t): t is Tag => !!t);
  // Every tag of the post was found in the catalog: the form holds them all, so an empty list
  // really means "none" (with a catalog that failed to load, it would mean "unknown").
  const tagsLoaded = Array.isArray(post.tagIds) && form.tags.length === tagIds.length;
  form.categoryIds = Array.isArray(post.categoryIds) ? (post.categoryIds as string[]) : [];
  const gameIdsLoaded = Array.isArray(post.gameIds);
  form.gameIds = gameIdsLoaded ? (post.gameIds as string[]) : [];
  if (post.seoOverrides && typeof post.seoOverrides === "object") {
    form.seoOverrides = withGroupsInText(form.seoOverrides, post.seoOverrides as Record<string, unknown>);
  }
  const version = typeof post.updatedAt === "string" ? post.updatedAt : null;
  return { form, gameIdsLoaded, tagsLoaded, version };
}

export interface BodyOptions {
  /** The post being edited; null for a new one. */
  postId: string | null;
  /** `updatedAt` of the post as it was opened: travels as `expectedUpdatedAt`. */
  loadedVersion: string | null;
  /** kon-games is on: games can be chosen. */
  gameKonOn: boolean;
  /** The opened post's answer carried `gameIds`. */
  gameIdsLoaded: boolean;
  /** Every tag of the opened post was found in the tag list (see formFromPost). */
  tagsLoaded?: boolean;
  now?: Date;
}

/** The body of `POST /api/blog` (new) or `PATCH /api/blog/:id` (edit). Throws when it cannot be built. */
export function buildPostBody(form: PostForm, options: BodyOptions): Record<string, unknown> {
  const { postId, loadedVersion, gameKonOn, gameIdsLoaded } = options;
  const { title, slug, content, blocks, excerpt, status, commentsEnabled, layout, locale } = form;
  const { translationGroupId, publishedAt, featuredImageId, authorId, tags, categoryIds, gameIds } = form;
  const seo = form.seoOverrides;

  const postData: Record<string, unknown> = {
    title: title.trim(),
    slug: slug || generateSlug(title),
    content,
    // The body. An empty text block the editor added is not saved; the rest travel in the order shown.
    blocks: blocksForSave(blocks),
    excerpt: excerpt.trim(),
    status,
    commentsEnabled,
    layout,
    locale,
    translationGroupId: translationGroupId.trim() || null,
    seoOverrides: {
      metaTitle: seo.metaTitle || null,
      metaDescription: seo.metaDescription || null,
      ogTitle: seo.ogTitle || null,
      ogDescription: seo.ogDescription || null,
      ogImageId: seo.ogImageId || null,
      canonicalUrl: seo.canonicalUrl || null,
      robotsIndex: seo.robotsIndex,
      robotsFollow: seo.robotsFollow,
      structuredData: seo.structuredData || null,
      facebookGroupUrl: seo.facebookGroupUrl.trim() || null,
      whatsappGroupUrl: seo.whatsappGroupUrl.trim() || null,
    },
  };

  let publishDate: string | undefined;
  if (status === "scheduled") {
    const when = new Date(publishedAt);
    if (!publishedAt || Number.isNaN(when.getTime())) throw new Error("Choose the publish date of a scheduled post");
    publishDate = when.toISOString();
  } else if (status === "published") {
    publishDate = (options.now ?? new Date()).toISOString();
  }

  // Optionals are omitted when empty, never sent as null.
  if (publishDate) postData.publishedAt = publishDate;
  if (featuredImageId) postData.featuredImageId = featuredImageId;
  if (authorId) postData.authorId = authorId;
  // Tags replace the post's when sent. The core only sent them when there were some, so
  // removing the last tag of a post was never saved: when editing a post whose tags were all
  // read, they always travel; otherwise (a tag list that did not load), only when there are some.
  if ((postId && options.tagsLoaded) || tags.length > 0) postData.tagIds = tags.map((t) => t.id);

  // `[]` removes them all, omitting them touches nothing: when editing they always travel.
  if (postId || categoryIds.length > 0) postData.categoryIds = categoryIds;

  // Same for games, but only what was really loaded, and only with kon-games on.
  if (gameKonOn && (postId ? gameIdsLoaded : gameIds.length > 0)) postData.gameIds = gameIds;

  if (postId && loadedVersion) postData.expectedUpdatedAt = loadedVersion;
  return postData;
}

/** A 409 from `PATCH /api/blog/:id`: someone else saved first; nothing was written. */
export interface Conflict {
  message: string;
  when: string | null;
}

/**
 * The conflict in a failed save, or null. A 409 that carries `currentUpdatedAt` is the version
 * check; another 409 (a slug already taken) is a plain error the editor shows as such.
 */
export function conflictOf(status: number | undefined, body: Record<string, unknown> | null | undefined, fallback: string): Conflict | null {
  if (status !== 409 || !body || !("currentUpdatedAt" in body)) return null;
  return {
    message: (typeof body?.message === "string" && body.message) || fallback,
    when: typeof body?.currentUpdatedAt === "string" ? body.currentUpdatedAt : null,
  };
}
