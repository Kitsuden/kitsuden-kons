/**
 * Kon Blog — what an editor needs around a post
 * ============================================================================
 *
 * · **Revisions**: the post's editorial fields after each save, on the server. Before this the
 *   only history was the local draft of the browser that wrote it.
 * · **Autosave**: a writer's unsaved work, on the server, WITHOUT touching the post. Readers keep
 *   seeing what was last saved, so a published post can be autosaved.
 * · **Preview links**: a token that shows one unpublished post to whoever holds it, until it
 *   expires or is revoked. A link made with `unsaved: true` shows its maker's autosave over the
 *   saved post, so an editor can preview the site's own page without saving (on a published
 *   post, saving means going live).
 * · **Authors**: who can be chosen as the author of a post.
 * · **Translations**: the versions of a post, and making a new one from it.
 *
 * The operations are added to the kon's list by `routes.ts` in two groups, because of the order
 * rule there: the literal paths (`/authors`, `/preview/:token`) before `/:id`, the rest after.
 *
 * ── THE ONE READ THAT DOES NOT ASK WHO YOU ARE ─────────────────────────────
 *
 * Every public read of the blog goes through `hiddenForThisVisitor` (routes.ts), and
 * `?preview=true` is not a credential. `GET /preview/:token` is the deliberate exception: the
 * token IS the credential. It is 32 random bytes, only its SHA-256 is stored, it expires, a new
 * link replaces the old one, and for an agent making one is a sensitive operation (a human
 * approves it). A wrong, expired or revoked token is a 404, like a draft.
 */

import {
  attemptSql,
  defineOperation,
  isAgent,
  isUuid,
  messageOf,
  postgresInputError,
  withSavepoint,
  type AnyOperation,
  type AuthzUser,
} from "@kitsuden/kon-sdk";
import { z } from "@kitsuden/kon-sdk/zod";
import type { KonContext } from "@kitsuden/shared";
import { agentSignature } from "@kitsuden/shared";
import { and, desc, eq, gt, ne, sql } from "drizzle-orm";

import { oldBlockKeysError, sanitizeBlocks, sanitizeBody } from "./sanitize";
import {
  blogPostRevisions,
  blogPosts,
  blogPostsToCategories,
  blogPostsToGames,
  blogPostsToTags,
  blogPreviewLinks,
} from "./schema";
import { announcePost } from "./live";
import { FullEntry, Input, ParamId } from "./schemas";

type Db = KonContext["db"]["instance"];
type Post = typeof blogPosts.$inferSelect;

// ═══════════════════════════════════════════════════════════════════════════
// REVISIONS: what is kept, and when
// ═══════════════════════════════════════════════════════════════════════════

/**
 * The fields a revision keeps: what a writer writes.
 *
 * NOT the status, the date, the author, the slug, the language or the relations. Restoring an old
 * text must not unpublish a post, move its address or change who signs it.
 */
export const REVISION_FIELDS = [
  "title",
  "content",
  "excerpt",
  "blufText",
  "faqData",
  "metaTitle",
  "metaDescription",
  "seoOverrides",
  "blocks",
  "layout",
  "featuredImageId",
  "featuredImageFocalPoint",
  "ogImageId",
] as const;

/** Revisions kept per post; older ones are deleted on save. Autosaves do not count. */
export const MAX_REVISIONS = 50;

export function snapshotOf(post: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of REVISION_FIELDS) out[field] = post[field] ?? null;
  return out;
}

/**
 * The fields of a stored version (a pending version, a revision) that may be written over a post:
 * only the ones a revision keeps, cleaned as any write is. A missing or empty title stays as it is.
 */
export function pendingFields(snapshot: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (!snapshot) return fields;
  for (const field of REVISION_FIELDS) if (field in snapshot) fields[field] = snapshot[field];
  if (typeof fields.title !== "string" || !fields.title) delete fields.title;
  if ("content" in fields) fields.content = sanitizeBody(fields.content);
  if ("blocks" in fields) fields.blocks = sanitizeBlocks((fields.blocks as unknown[] | null) ?? []);
  if (!fields.layout) delete fields.layout;
  return fields;
}

/** JSON with sorted keys: jsonb comes back with its keys reordered, and that is not a change. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Writes the revision of a save, and clears that writer's autosave.
 *
 * · `before` null = the post was just created.
 * · A post older than this table has no revisions: its state BEFORE the save is written first
 *   (with no writer), so the first save after the upgrade does not erase the only copy.
 * · A save that changed none of the kept fields (a status change, new tags) writes nothing.
 *
 * It never fails the save: the history is a net under the post, not a condition for saving it. A
 * failure (the migration has not run yet) is logged and the save goes on, in its own savepoint
 * so the request's transaction stays alive.
 *
 * Answers whether the save changed a kept field (a new revision was written): an approved review
 * goes back to "none" on such a change (workflow.ts).
 */
export async function recordRevision(
  ctx: KonContext,
  save: { before: Post | null; after: Post; savedBy: string | null }
): Promise<boolean> {
  const db: Db = ctx.db.instance;
  const { before, after, savedBy } = save;
  let changed = false;
  await attemptSql(
    async () => {
      const [latest] = await db
        .select({ snapshot: blogPostRevisions.snapshot })
        .from(blogPostRevisions)
        .where(and(eq(blogPostRevisions.postId, after.id), eq(blogPostRevisions.kind, "revision")))
        .orderBy(desc(blogPostRevisions.createdAt))
        .limit(1);

      if (!latest && before) {
        await db.insert(blogPostRevisions).values({
          postId: after.id,
          kind: "revision",
          savedBy: null,
          snapshot: snapshotOf(before),
          postUpdatedAt: before.updatedAt,
          createdAt: before.updatedAt ?? new Date(),
        });
      }

      const snapshot = snapshotOf(after);
      const previous = latest?.snapshot ?? (before ? snapshotOf(before) : null);
      if (!previous || stable(previous) !== stable(snapshot)) {
        await db.insert(blogPostRevisions).values({
          postId: after.id,
          kind: "revision",
          savedBy,
          snapshot,
          postUpdatedAt: after.updatedAt,
        });
        changed = true;
        await db.execute(sql`
          DELETE FROM blog_post_revisions
          WHERE post_id = ${after.id} AND kind = 'revision'
            AND id NOT IN (
              SELECT id FROM blog_post_revisions
              WHERE post_id = ${after.id} AND kind = 'revision'
              ORDER BY created_at DESC LIMIT ${MAX_REVISIONS}
            )
        `);
      }

      // What this writer had unsaved is now saved (or was discarded by saving something else).
      if (savedBy) {
        await db
          .delete(blogPostRevisions)
          .where(
            and(
              eq(blogPostRevisions.postId, after.id),
              eq(blogPostRevisions.kind, "autosave"),
              eq(blogPostRevisions.savedBy, savedBy)
            )
          );
      }
      return null;
    },
    null,
    (err) => ctx.logger.warn("[Blog] The revision of a save was not written", { postId: after.id, error: messageOf(err) })
  );
  return changed;
}

// ═══════════════════════════════════════════════════════════════════════════
// PREVIEW TOKENS
// ═══════════════════════════════════════════════════════════════════════════

const PREVIEW_DEFAULT_HOURS = 72;
const PREVIEW_MAX_HOURS = 24 * 30;

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The stored form of a token. A 256-bit random value needs no salt and no slow hash. */
export async function tokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** What a token of ours looks like: anything else cannot be in the table. */
const RE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

// ═══════════════════════════════════════════════════════════════════════════
// SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════

const servedDate = () => z.string().datetime({ offset: true });

const ParamRevision = z.object({
  id: z.string().describe("Post id (uuid; anything else is a 404)"),
  revisionId: z.string().describe("Revision id (uuid)"),
});
const ParamToken = z.object({ token: z.string().describe("The token of a preview link") });

const Writer = z.object({ id: z.string(), name: z.string(), image: z.string().nullable() }).nullable();

const RevisionSummary = z.object({
  id: z.guid(),
  kind: z.enum(["revision", "autosave"]),
  savedBy: z.string().nullable().describe("Account or agent id; null = the state before revisions existed"),
  writer: Writer.describe("The account behind savedBy, when it is one"),
  title: z.string().nullable(),
  words: z.number().int().describe("Words in the text of that version"),
  createdAt: servedDate(),
  postUpdatedAt: servedDate().nullable(),
});
const RevisionList = z.object({ docs: z.array(RevisionSummary), total: z.number().int() });
const Revision = RevisionSummary.extend({ snapshot: z.record(z.string(), z.unknown()) });

/** The fields an autosave may carry: the ones a revision keeps. All optional. */
const autosaveSchema = z
  .object({
    title: z.string().max(500).optional(),
    content: z.any().optional(),
    excerpt: z.string().nullable().optional(),
    blufText: z.string().nullable().optional(),
    faqData: z.array(z.any()).nullable().optional(),
    metaTitle: z.string().max(70).nullable().optional(),
    metaDescription: z.string().max(170).nullable().optional(),
    seoOverrides: z.record(z.string(), z.any()).nullable().optional(),
    blocks: z.array(z.any()).optional(),
    layout: z.enum(["article", "tips"] as const).optional(),
    featuredImageId: z.guid().nullable().optional(),
    featuredImageFocalPoint: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).nullable().optional(),
    ogImageId: z.guid().nullable().optional(),
    baseUpdatedAt: z
      .string()
      .datetime()
      .optional()
      .describe("The post's updatedAt the writer started from; tells a later reader whether the post moved since"),
  })
  .strict();

const Autosave = z.object({
  autosave: z
    .object({
      id: z.guid(),
      snapshot: z.record(z.string(), z.unknown()),
      savedAt: servedDate(),
      postUpdatedAt: servedDate().nullable(),
      stale: z.boolean().describe("true = the post was saved after this autosave started: compare before applying"),
    })
    .nullable(),
});

const Pending = z.object({
  pending: z
    .object({
      id: z.guid(),
      snapshot: z.record(z.string(), z.unknown()).describe("The fields of the next version"),
      savedBy: z.string().nullable(),
      writer: Writer,
      savedAt: servedDate(),
      postUpdatedAt: servedDate().nullable(),
      stale: z.boolean().describe("true = the post was saved after this version started from it"),
    })
    .nullable(),
});

const PreviewQuery = z
  .object({
    version: z
      .enum(["saved", "pending"])
      .optional()
      .describe("pending = the post with its pending version (save-pending-version) applied, as a release would publish it; default saved"),
  })
  .strict();

const previewLinkSchema = z
  .object({
    expiresInHours: z.number().int().min(1).max(PREVIEW_MAX_HOURS).optional().describe(`Default ${PREVIEW_DEFAULT_HOURS}`),
    unsaved: z
      .boolean()
      .optional()
      .describe(
        "Default false. true = the link also shows the caller's own autosave of the post (PUT /:id/autosave), laid over what was last saved, whenever it is read; without one it shows the saved post"
      ),
  })
  .strict();

const PreviewLinkCreated = z.object({
  token: z.string().describe("Shown ONCE: only its hash is stored"),
  path: z.string().describe("The API path that serves the post to whoever holds the token"),
  expiresAt: servedDate(),
  unsaved: z
    .boolean()
    .describe("Whether the link shows its maker's autosave (what was stored). Absent from kon-blog before 2.5.0, which refuses the field"),
});

/** What `preview-by-token` serves: the post as get-by-slug serves it, marked as a preview. */
const PreviewEntry = FullEntry.extend({
  preview: z.literal(true),
  unsaved: z
    .literal(true)
    .optional()
    .describe("Present when the link was made with unsaved: true and its maker has an autosave: the editorial fields are that autosave's"),
  unsavedAt: servedDate().optional().describe("When that autosave was written; present with unsaved"),
  pendingVersion: z
    .literal(true)
    .optional()
    .describe("Present with ?version=pending when the post has a pending version: the editorial fields are that version's"),
});
const PreviewLinkState = z.object({ active: z.boolean(), expiresAt: servedDate().nullable() });

const AuthorList = z.object({
  docs: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      image: z.string().nullable(),
      postCount: z.number().int(),
    })
  ),
});

const TranslationList = z.object({
  groupId: z.string().nullable().describe("null = the post has no translations yet"),
  docs: z.array(
    z.object({
      id: z.guid(),
      locale: z.string(),
      slug: z.string(),
      title: z.string(),
      status: z.enum(["draft", "published", "scheduled", "archived"]),
      updatedAt: servedDate().nullable(),
      current: z.boolean().describe("true = the post that was asked about"),
      translatedFromId: z.string().nullable().describe("The post this version was translated from; null for an original"),
      outdated: z
        .boolean()
        .describe("true = the post it was translated from has a newer saved version than this translation knows (mark-translation-current clears it)"),
    })
  ),
  missingLocales: z
    .array(z.string())
    .describe("Languages with no version in the group: those asked for in ?locales=, else every language the blog has posts in"),
});

const TranslationsQuery = z
  .object({
    locales: z
      .string()
      .regex(/^[a-z]{2}(-[A-Z]{2})?(,[a-z]{2}(-[A-Z]{2})?)*$/, "A comma-separated list of language codes: es,en,pt-BR")
      .optional()
      .describe("The site's languages, e.g. es,en,pt. Default: every language the blog has posts in"),
  })
  .strict();

const translationSchema = z
  .object({
    locale: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'The language is a code like "es", "en" or "pt-BR"'),
    title: z.string().min(1).max(500).optional().describe("Default: the original's title"),
    slug: z.string().max(500).optional().describe("Default: <original slug>-<locale>"),
    copyContent: z.boolean().optional().describe("Default true: start from the original's text and blocks"),
    authorId: z.string().optional().describe("Default: the caller's account. Required for an agent without a signer"),
  })
  .strict();

// ═══════════════════════════════════════════════════════════════════════════
// OPERATIONS
// ═══════════════════════════════════════════════════════════════════════════

/** What `routes.ts` lends: the rules that must stay in ONE place. */
export interface EditorialDeps {
  userOf(c: unknown): AuthzUser | null;
  /** The id of the caller IF it is an account (an agent is not one). */
  accountId(u: { id?: string; role?: unknown } | null | undefined): string | undefined;
  validAuthor(request: string | undefined, actual: string | undefined): Promise<string | null>;
  invalidSlug(slug: string): string | null;
  /** A post as `get-by-slug` serves it: author, rendered blocks, relations, thread. */
  fullEntry(post: Post, forTeam: boolean): Promise<Record<string, unknown>>;
  /** The 409 body when someone other than `who` holds the post's edit lock, else null (workflow.ts). */
  lockedFor(postId: string, who: string | null | undefined): Promise<Record<string, unknown> | null>;
}

const notFound = { error: "Post not found" } as const;

function wordsOf(snapshot: Record<string, unknown> | null | undefined): number {
  const text = typeof snapshot?.content === "string" ? snapshot.content : JSON.stringify(snapshot?.content ?? "");
  return text.split(/\s+/).filter(Boolean).length;
}

/**
 * The post with an autosave's editorial fields laid over it, for a preview link made with
 * `unsaved: true`.
 *
 * Only the fields a revision keeps (`REVISION_FIELDS`): never the status, the slug, the access,
 * the dates or an id, so the preview cannot show a post as somewhere or someone it is not. A
 * field the autosave does not carry stays the saved one. The body and the blocks were sanitized
 * when the autosave was written and are sanitized again here: the snapshot is a row of the
 * database, and this answer goes to anyone holding the link.
 */
export function withAutosave(post: Post, snapshot: Record<string, unknown> | null | undefined): Post {
  if (!snapshot || typeof snapshot !== "object") return post;
  const out: Record<string, unknown> = { ...post };
  for (const field of REVISION_FIELDS) {
    if (!(field in snapshot) || snapshot[field] === undefined) continue;
    const value = snapshot[field];
    if (field === "title" && typeof value !== "string") continue;
    if (field === "layout" && value !== "article" && value !== "tips") continue;
    if (field === "blocks" && !Array.isArray(value)) continue;
    out[field] = field === "content" ? sanitizeBody(value) : field === "blocks" ? sanitizeBlocks(value) : value;
  }
  return out as Post;
}

/**
 * The literal paths: `routes.ts` declares them BEFORE `/:id`.
 */
export function editorialLiteralOperations(ctx: KonContext, deps: EditorialDeps): AnyOperation[] {
  const db: Db = ctx.db.instance;
  const ops: AnyOperation[] = [];

  /** One writer's autosave of a post: theirs only (the link's maker), never another writer's. */
  async function autosaveOf(postId: string, writer: string) {
    const [row] = await db
      .select({ snapshot: blogPostRevisions.snapshot, createdAt: blogPostRevisions.createdAt })
      .from(blogPostRevisions)
      .where(
        and(
          eq(blogPostRevisions.postId, postId),
          eq(blogPostRevisions.kind, "autosave"),
          eq(blogPostRevisions.savedBy, writer)
        )
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * GET /api/blog/authors — who can sign a post
   *
   * A kon cannot list accounts (`auth_users` is the host's), so this is "everyone who has signed
   * a post, and you". It is what the author selector needs: before it, the editor could only
   * offer the person who was editing.
   */
  ops.push(
    defineOperation({
      id: "list-authors",
      method: "GET",
      route: "/authors",
      summary: "List the authors of the blog",
      description:
        "The accounts that have signed at least one post, plus the caller's own, with how many posts each has. Use an id from here as authorId. An account that has never written is not listed: the blog cannot read the host's accounts.",
      access: "session",
      unpaginated:
        "The people who have signed a post on this blog: a team, read whole for a selector.",
      permission: { policy: { resource: "blog_post", action: "viewUnpublished" } },
      output: { schema: AuthorList },
      handle: async (_input, { c }) => {
        const result = await db.execute(
          sql`SELECT author_id AS id, count(*)::int AS n FROM blog_posts GROUP BY author_id`
        );
        const rows = ((result as any)?.rows ?? result ?? []) as Array<{ id: string | null; n: number }>;
        const counts = new Map<string, number>();
        for (const r of rows) if (r.id) counts.set(r.id, Number(r.n));
        const me = deps.accountId(deps.userOf(c));
        if (me && !counts.has(me)) counts.set(me, 0);

        const accounts = await ctx.auth.usersById([...counts.keys()]);
        const docs = [...counts.entries()]
          .map(([id, postCount]) => {
            const account = accounts.get(id);
            return account ? { id, name: account.name, image: account.image ?? null, postCount } : null;
          })
          .filter((a): a is NonNullable<typeof a> => !!a)
          .sort((a, b) => b.postCount - a.postCount || a.name.localeCompare(b.name));
        return c.json({ docs });
      },
    })
  );

  /**
   * GET /api/blog/preview/:token — a post, for whoever holds its preview link
   *
   * See the note at the top of the file: this is the one read that does not ask who you are.
   */
  ops.push(
    defineOperation({
      id: "preview-by-token",
      method: "GET",
      route: "/preview/:token",
      summary: "Read a post through its preview link",
      description:
        "The post a preview link points at, in the shape of get-by-slug, whatever its status, with preview: true. A link made with unsaved: true shows the editorial fields (title, text, blocks, SEO fields, template, images) of its maker's autosave over the saved post, with unsaved: true and unsavedAt; with no autosave it is the saved post. With ?version=pending it shows the post's pending version (save-pending-version) as a release would publish it, with pendingVersion: true, and never an autosave; with no pending version it is the saved post. Status, address and access are always the saved post's. The token is the credential: wrong, expired or revoked is a 404. Answers are never cached and carry X-Robots-Tag: noindex.",
      access: "public",
      input: { params: ParamToken, query: PreviewQuery },
      output: { schema: PreviewEntry },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      mcp: { exclude: "a public read for people holding a link; an agent reads a draft with get-post" },
      handle: async (input, { c }) => {
        const { token } = input.params;
        if (!RE_TOKEN.test(token)) return c.json(notFound, 404);
        const [link] = await db
          .select({
            postId: blogPreviewLinks.postId,
            createdBy: blogPreviewLinks.createdBy,
            withUnsaved: blogPreviewLinks.withUnsaved,
          })
          .from(blogPreviewLinks)
          .where(and(eq(blogPreviewLinks.tokenHash, await tokenHash(token)), gt(blogPreviewLinks.expiresAt, new Date())))
          .limit(1);
        if (!link) return c.json(notFound, 404);
        let [post] = await db.select().from(blogPosts).where(eq(blogPosts.id, link.postId)).limit(1);
        if (!post) return c.json(notFound, 404);

        // The version a release would publish: the same token, the same post, its next text.
        let pending = false;
        if (input.query.version === "pending") {
          const [row] = await db
            .select({ snapshot: blogPostRevisions.snapshot })
            .from(blogPostRevisions)
            .where(and(eq(blogPostRevisions.postId, post.id), eq(blogPostRevisions.kind, "pending")))
            .limit(1);
          if (row) {
            post = { ...post, ...pendingFields(row.snapshot) } as Post;
            pending = true;
          }
        }

        c.header("Cache-Control", "private, no-store");
        c.header("X-Robots-Tag", "noindex, nofollow");
        // The autosave is of the post as it is now, not of its next version: never laid over it.
        const unsaved = !pending && link.withUnsaved && link.createdBy ? await autosaveOf(post.id, link.createdBy) : null;
        const shown = unsaved ? withAutosave(post, unsaved.snapshot) : post;
        // `forTeam: false`: the holder of a link is a reader, not staff (no raw source rows).
        const entry = await deps.fullEntry(shown, false);
        if (pending) return c.json({ ...entry, preview: true, pendingVersion: true });
        return c.json(
          unsaved ? { ...entry, preview: true, unsaved: true, unsavedAt: unsaved.createdAt } : { ...entry, preview: true }
        );
      },
    })
  );

  return ops;
}

/**
 * The paths under a post (`/:id/...`): `routes.ts` declares them after the literals.
 */
export function editorialPostOperations(ctx: KonContext, deps: EditorialDeps): AnyOperation[] {
  const db: Db = ctx.db.instance;
  const { cache, events, realtime } = ctx;
  const ops: AnyOperation[] = [];

  async function postById(id: string): Promise<Post | null> {
    if (!isUuid(id)) return null;
    const [post] = await db.select().from(blogPosts).where(eq(blogPosts.id, id)).limit(1);
    return post ?? null;
  }

  async function summaries(rows: Array<typeof blogPostRevisions.$inferSelect>) {
    const ids = [...new Set(rows.map((r) => r.savedBy).filter((v): v is string => !!v))];
    const accounts = ids.length ? await ctx.auth.usersById(ids) : new Map();
    return rows.map((r) => {
      const account = r.savedBy ? accounts.get(r.savedBy) : undefined;
      return {
        id: r.id,
        kind: r.kind as "revision" | "autosave",
        savedBy: r.savedBy,
        writer: account ? { id: account.id, name: account.name, image: account.image ?? null } : null,
        title: typeof r.snapshot?.title === "string" ? r.snapshot.title : null,
        words: wordsOf(r.snapshot),
        createdAt: r.createdAt,
        postUpdatedAt: r.postUpdatedAt,
      };
    });
  }

  // ── Revisions ─────────────────────────────────────────────────────────────

  ops.push(
    defineOperation({
      id: "list-revisions",
      method: "GET",
      route: "/:id/revisions",
      summary: "History of a post",
      description: `The saved versions of a post, newest first (at most ${MAX_REVISIONS} are kept), without their text: read one with get-revision. A version is written when a save changes the title, text, excerpt, blocks, SEO fields, template or images.`,
      access: "session",
      unpaginated:
        "Bounded by MAX_REVISIONS (50 per post): older revisions are deleted on save, so the whole history fits one answer.",
      permission: { policy: { resource: "blog_post", action: "viewUnpublished" } },
      input: { params: ParamId },
      output: { schema: RevisionList },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        const rows = await db
          .select()
          .from(blogPostRevisions)
          .where(and(eq(blogPostRevisions.postId, post.id), eq(blogPostRevisions.kind, "revision")))
          .orderBy(desc(blogPostRevisions.createdAt))
          .limit(MAX_REVISIONS);
        return c.json({ docs: await summaries(rows), total: rows.length });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "get-revision",
      method: "GET",
      route: "/:id/revisions/:revisionId",
      summary: "One version of a post",
      description: "A saved version with its fields (snapshot): title, content, excerpt, blocks, SEO fields, template and images.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "viewUnpublished" } },
      input: { params: ParamRevision },
      output: { schema: Revision },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const { id, revisionId } = input.params;
        if (!isUuid(id) || !isUuid(revisionId)) return c.json({ error: "Revision not found" }, 404);
        const [row] = await db
          .select()
          .from(blogPostRevisions)
          .where(and(eq(blogPostRevisions.id, revisionId), eq(blogPostRevisions.postId, id), eq(blogPostRevisions.kind, "revision")))
          .limit(1);
        if (!row) return c.json({ error: "Revision not found" }, 404);
        const [summary] = await summaries([row]);
        return c.json({ ...summary, snapshot: row.snapshot });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "restore-revision",
      method: "POST",
      route: "/:id/revisions/:revisionId/restore",
      summary: "Put a post back to a saved version",
      description:
        "Writes that version's fields over the post and records the result as a new version, so a restore can itself be undone. Status, date, slug, author, language and relations do not change.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "update" } },
      input: { params: ParamRevision },
      output: { schema: Input },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async (input, { c }) => {
        const { id, revisionId } = input.params;
        const before = await postById(id);
        if (!before || !isUuid(revisionId)) return c.json({ error: "Revision not found" }, 404);
        const [row] = await db
          .select()
          .from(blogPostRevisions)
          .where(and(eq(blogPostRevisions.id, revisionId), eq(blogPostRevisions.postId, id), eq(blogPostRevisions.kind, "revision")))
          .limit(1);
        if (!row) return c.json({ error: "Revision not found" }, 404);
        const locked = await deps.lockedFor(id, deps.userOf(c)?.id);
        if (locked) return c.json(locked, 409);

        const fields: Record<string, unknown> = {};
        for (const field of REVISION_FIELDS) if (field in row.snapshot) fields[field] = row.snapshot[field];
        // A title cannot be null, and what goes back in is cleaned like any other write.
        if (typeof fields.title !== "string" || !fields.title) delete fields.title;
        if ("content" in fields) fields.content = sanitizeBody(fields.content);
        if ("blocks" in fields) fields.blocks = sanitizeBlocks((fields.blocks as unknown[] | null) ?? []);
        if (!fields.layout) delete fields.layout;

        const [after] = await db
          .update(blogPosts)
          .set({ ...fields, updatedAt: new Date() })
          .where(eq(blogPosts.id, id))
          .returning();
        if (!after) return c.json(notFound, 404);

        await recordRevision(ctx, { before, after, savedBy: deps.userOf(c)?.id ?? null });
        await cache.invalidate("blog:list:*");
        await cache.invalidate(`blog:post:${id}`);
        realtime.broadcast(`blog:post:${id}`, { type: "update", data: after });
        announcePost(ctx, before, after);
        ctx.logger.info("Blog post restored to a revision", { postId: id, revisionId });
        return c.json(after);
      },
    })
  );

  // ── Autosave ──────────────────────────────────────────────────────────────

  ops.push(
    defineOperation({
      id: "save-autosave",
      method: "PUT",
      route: "/:id/autosave",
      summary: "Keep unsaved work on the server",
      description:
        "Stores the caller's work in progress for this post WITHOUT changing the post: readers keep seeing what was last saved. One autosave per post and writer; each call replaces it, and saving the post (update-post) clears it. Send only editorial fields (title, content, excerpt, blocks, SEO fields, template, images).",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "update" } },
      input: { params: ParamId, body: autosaveSchema },
      output: { schema: z.object({ id: z.guid(), savedAt: servedDate() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        const who = deps.userOf(c)?.id;
        if (!who) return c.json({ error: "Unauthorized", message: "Session required" }, 401);

        const { baseUpdatedAt, ...fields } = input.body;
        const oldKeys = oldBlockKeysError(fields.blocks);
        if (oldKeys) return c.json(oldKeys, 422);
        const snapshot: Record<string, unknown> = { ...fields };
        if ("content" in snapshot) snapshot.content = sanitizeBody(snapshot.content);
        if ("blocks" in snapshot) snapshot.blocks = sanitizeBlocks((snapshot.blocks as unknown[]) ?? []);

        const mine = and(
          eq(blogPostRevisions.postId, post.id),
          eq(blogPostRevisions.kind, "autosave"),
          eq(blogPostRevisions.savedBy, who)
        );
        const row = await withSavepoint(async () => {
          await db.delete(blogPostRevisions).where(mine);
          const [created] = await db
            .insert(blogPostRevisions)
            .values({
              postId: post.id,
              kind: "autosave",
              savedBy: who,
              snapshot,
              postUpdatedAt: baseUpdatedAt ? new Date(baseUpdatedAt) : post.updatedAt,
            })
            .returning({ id: blogPostRevisions.id, createdAt: blogPostRevisions.createdAt });
          return created;
        });
        return c.json({ id: row.id, savedAt: row.createdAt });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "get-autosave",
      method: "GET",
      route: "/:id/autosave",
      summary: "Read your unsaved work on a post",
      description:
        "The caller's own autosave for this post, or null. `stale` is true when the post was saved after the autosave started: show both before applying it.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "update" } },
      input: { params: ParamId },
      output: { schema: Autosave },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        const who = deps.userOf(c)?.id;
        if (!who) return c.json({ autosave: null });
        const [row] = await db
          .select()
          .from(blogPostRevisions)
          .where(
            and(
              eq(blogPostRevisions.postId, post.id),
              eq(blogPostRevisions.kind, "autosave"),
              eq(blogPostRevisions.savedBy, who)
            )
          )
          .limit(1);
        if (!row) return c.json({ autosave: null });
        const base = row.postUpdatedAt ? new Date(row.postUpdatedAt).getTime() : 0;
        const current = post.updatedAt ? new Date(post.updatedAt).getTime() : 0;
        return c.json({
          autosave: {
            id: row.id,
            snapshot: row.snapshot,
            savedAt: row.createdAt,
            postUpdatedAt: row.postUpdatedAt,
            // Milliseconds on both sides: the column keeps microseconds (see update-post).
            stale: Math.floor(current) > Math.floor(base),
          },
        });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "discard-autosave",
      method: "DELETE",
      route: "/:id/autosave",
      summary: "Throw away your unsaved work on a post",
      description: "Deletes the caller's own autosave for this post. The post and its history are not touched.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "update" } },
      // Only the caller's own scratch copy goes: nothing a human needs to approve.
      sensitive: false,
      input: { params: ParamId },
      output: { schema: z.object({ deleted: z.boolean() }) },
      handle: async (input, { c }) => {
        const who = deps.userOf(c)?.id;
        if (!who || !isUuid(input.params.id)) return c.json({ deleted: false });
        const gone = await db
          .delete(blogPostRevisions)
          .where(
            and(
              eq(blogPostRevisions.postId, input.params.id),
              eq(blogPostRevisions.kind, "autosave"),
              eq(blogPostRevisions.savedBy, who)
            )
          )
          .returning({ id: blogPostRevisions.id });
        return c.json({ deleted: gone.length > 0 });
      },
    })
  );

  // ── Pending version: the next text of a post, for a content release ────────

  const pendingOf = (postId: string) =>
    and(eq(blogPostRevisions.postId, postId), eq(blogPostRevisions.kind, "pending"));

  ops.push(
    defineOperation({
      id: "save-pending-version",
      method: "PUT",
      route: "/:id/pending",
      summary: "Save the next version of a post, to go out with a release",
      description:
        "Stores the post's next text WITHOUT changing the post: readers keep seeing what is published until a content release applies it (release item `blog:post`, action `apply-pending`). One pending version per post: saving again replaces it, whoever saved the previous one. Send only editorial fields (title, content, excerpt, blocks, SEO fields, template, images), as save-autosave. Meant for a published post whose new text belongs to a patch day; a draft is simply saved.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "update" } },
      input: { params: ParamId, body: autosaveSchema },
      output: { schema: z.object({ id: z.guid(), savedAt: servedDate() }) },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        const who = deps.userOf(c)?.id;
        if (!who) return c.json({ error: "Unauthorized", message: "Session required" }, 401);
        const locked = await deps.lockedFor(post.id, who);
        if (locked) return c.json(locked, 409);

        const { baseUpdatedAt, ...fields } = input.body;
        const oldKeys = oldBlockKeysError(fields.blocks);
        if (oldKeys) return c.json(oldKeys, 422);
        const snapshot: Record<string, unknown> = { ...fields };
        if ("content" in snapshot) snapshot.content = sanitizeBody(snapshot.content);
        if ("blocks" in snapshot) snapshot.blocks = sanitizeBlocks((snapshot.blocks as unknown[]) ?? []);
        if (Object.keys(snapshot).length === 0) {
          return c.json({ error: "Validation failed", message: "Send at least one field of the next version" }, 400);
        }

        const row = await withSavepoint(async () => {
          await db.delete(blogPostRevisions).where(pendingOf(post.id));
          const [created] = await db
            .insert(blogPostRevisions)
            .values({
              postId: post.id,
              kind: "pending",
              savedBy: who,
              snapshot,
              postUpdatedAt: baseUpdatedAt ? new Date(baseUpdatedAt) : post.updatedAt,
            })
            .returning({ id: blogPostRevisions.id, createdAt: blogPostRevisions.createdAt });
          return created;
        });
        ctx.logger.info("Blog post: next version saved for a release", { postId: post.id });
        return c.json({ id: row.id, savedAt: row.createdAt });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "get-pending-version",
      method: "GET",
      route: "/:id/pending",
      summary: "Read the version of a post waiting for a release",
      description:
        "The post's pending version (save-pending-version), or null: its fields, who saved it and when. `stale` is true when the post was saved after the pending version started from it: what was saved since would be overwritten when the release applies it.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "viewUnpublished" } },
      input: { params: ParamId },
      output: { schema: Pending },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        const [row] = await db.select().from(blogPostRevisions).where(pendingOf(post.id)).limit(1);
        if (!row) return c.json({ pending: null });
        const [summary] = await summaries([row]);
        const base = row.postUpdatedAt ? new Date(row.postUpdatedAt).getTime() : 0;
        const current = post.updatedAt ? new Date(post.updatedAt).getTime() : 0;
        return c.json({
          pending: {
            id: row.id,
            snapshot: row.snapshot,
            savedBy: row.savedBy,
            writer: summary.writer,
            savedAt: row.createdAt,
            postUpdatedAt: row.postUpdatedAt,
            stale: Math.floor(current) > Math.floor(base),
          },
        });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "discard-pending-version",
      method: "DELETE",
      route: "/:id/pending",
      summary: "Drop the version of a post waiting for a release",
      description:
        "Deletes the post's pending version. The post is not touched. A release that still lists the post with `apply-pending` will fail on it until it is removed from the release or a new pending version is saved.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "update" } },
      input: { params: ParamId },
      output: { schema: z.object({ deleted: z.boolean() }) },
      handle: async (input, { c }) => {
        if (!isUuid(input.params.id)) return c.json({ deleted: false });
        const gone = await db
          .delete(blogPostRevisions)
          .where(pendingOf(input.params.id))
          .returning({ id: blogPostRevisions.id });
        return c.json({ deleted: gone.length > 0 });
      },
    })
  );

  // ── Preview links ─────────────────────────────────────────────────────────

  ops.push(
    defineOperation({
      id: "create-preview-link",
      method: "POST",
      route: "/:id/preview-link",
      summary: "Make a link that shows an unpublished post",
      description: `Returns a token that lets ANYONE who holds it read this post through GET /api/blog/preview/<token>, published or not, until it expires (default ${PREVIEW_DEFAULT_HOURS} hours, at most ${PREVIEW_MAX_HOURS}). The token is shown once. A new link replaces the previous one, which stops working. With unsaved: true the link also shows the caller's own autosave (PUT /:id/autosave) over the saved post each time it is read, so an editor can preview work without saving it; the answer echoes unsaved (kon-blog before 2.5.0 refuses the field).`,
      access: "session",
      permission: { policy: { resource: "blog_post", action: "update" } },
      // It takes a draft outside the team: for an agent, a human approves it.
      sensitive: true,
      input: { params: ParamId, body: previewLinkSchema.optional() },
      output: { status: 201, schema: PreviewLinkCreated },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        const hours = input.body?.expiresInHours ?? PREVIEW_DEFAULT_HOURS;
        const token = newToken();
        const expiresAt = new Date(Date.now() + hours * 3_600_000);
        const hash = await tokenHash(token);
        const createdBy = deps.userOf(c)?.id ?? null;
        // An autosave belongs to a writer: a link with no maker has none to show.
        const withUnsaved = input.body?.unsaved === true && createdBy !== null;
        await withSavepoint(async () => {
          await db.delete(blogPreviewLinks).where(eq(blogPreviewLinks.postId, post.id));
          await db.insert(blogPreviewLinks).values({
            postId: post.id,
            tokenHash: hash,
            createdBy,
            withUnsaved,
            expiresAt,
          });
        });
        ctx.logger.info("Blog preview link created", { postId: post.id, expiresAt, unsaved: withUnsaved });
        return c.json({ token, path: `/api/blog/preview/${token}`, expiresAt, unsaved: withUnsaved }, 201);
      },
    })
  );

  ops.push(
    defineOperation({
      id: "preview-link-state",
      method: "GET",
      route: "/:id/preview-link",
      summary: "Whether a post has a live preview link",
      description: "Says whether the post has a preview link that has not expired, and until when. The token itself cannot be read again.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "viewUnpublished" } },
      input: { params: ParamId },
      output: { schema: PreviewLinkState },
      handle: async (input, { c }) => {
        if (!isUuid(input.params.id)) return c.json({ active: false, expiresAt: null });
        const [link] = await db
          .select({ expiresAt: blogPreviewLinks.expiresAt })
          .from(blogPreviewLinks)
          .where(and(eq(blogPreviewLinks.postId, input.params.id), gt(blogPreviewLinks.expiresAt, new Date())))
          .limit(1);
        return c.json({ active: !!link, expiresAt: link?.expiresAt ?? null });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "revoke-preview-link",
      method: "DELETE",
      route: "/:id/preview-link",
      summary: "Stop a post's preview link from working",
      description: "Deletes the post's preview link: the token answers 404 from now on.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "update" } },
      // It closes access, it does not open or destroy anything.
      sensitive: false,
      input: { params: ParamId },
      output: { schema: z.object({ revoked: z.boolean() }) },
      handle: async (input, { c }) => {
        if (!isUuid(input.params.id)) return c.json({ revoked: false });
        const gone = await db
          .delete(blogPreviewLinks)
          .where(eq(blogPreviewLinks.postId, input.params.id))
          .returning({ id: blogPreviewLinks.id });
        return c.json({ revoked: gone.length > 0 });
      },
    })
  );

  // ── Translations ──────────────────────────────────────────────────────────

  ops.push(
    defineOperation({
      id: "list-translations",
      method: "GET",
      route: "/:id/translations",
      summary: "The versions of a post in other languages",
      description:
        "Every post of the same translation group, drafts included, with its language and status, which versions are outdated (the post they were translated from was saved again since) and which languages are missing. A post with no group is listed alone (groupId null).",
      access: "session",
      unpaginated:
        "One post per language of a translation group: a handful, read whole.",
      permission: { policy: { resource: "blog_post", action: "viewUnpublished" } },
      input: { params: ParamId, query: TranslationsQuery },
      output: { schema: TranslationList },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        const columns = {
          id: blogPosts.id,
          locale: blogPosts.locale,
          slug: blogPosts.slug,
          title: blogPosts.title,
          status: blogPosts.status,
          updatedAt: blogPosts.updatedAt,
          translatedFromId: blogPosts.translatedFromId,
          translatedFromAt: blogPosts.translatedFromAt,
        };
        type Row = Pick<Post, "id" | "locale" | "slug" | "title" | "status" | "updatedAt" | "translatedFromId" | "translatedFromAt">;
        const rows: Row[] = post.translationGroupId
          ? await db
              .select(columns)
              .from(blogPosts)
              .where(eq(blogPosts.translationGroupId, post.translationGroupId))
              .orderBy(blogPosts.locale)
          : [post];

        // When each original was last saved with a change to its text (a revision), to compare.
        const sources = [...new Set(rows.map((r) => r.translatedFromId).filter((v): v is string => !!v))];
        const lastChange = new Map<string, number>();
        for (const id of sources) {
          const [latest] = await db
            .select({ at: blogPostRevisions.createdAt })
            .from(blogPostRevisions)
            .where(and(eq(blogPostRevisions.postId, id), eq(blogPostRevisions.kind, "revision")))
            .orderBy(desc(blogPostRevisions.createdAt))
            .limit(1);
          if (latest?.at) lastChange.set(id, new Date(latest.at).getTime());
        }

        let wanted: string[];
        if (input.query.locales) {
          wanted = input.query.locales.split(",");
        } else {
          const result = await db.execute(sql`SELECT DISTINCT locale FROM blog_posts ORDER BY locale`);
          wanted = (((result as any)?.rows ?? result ?? []) as Array<{ locale: string }>).map((r) => r.locale);
        }
        const present = new Set(rows.map((r) => r.locale));

        return c.json({
          groupId: post.translationGroupId ?? null,
          docs: rows.map((r) => {
            const changed = r.translatedFromId ? lastChange.get(r.translatedFromId) : undefined;
            const known = r.translatedFromAt ? new Date(r.translatedFromAt).getTime() : 0;
            return {
              id: r.id,
              locale: r.locale,
              slug: r.slug,
              title: r.title,
              status: r.status,
              updatedAt: r.updatedAt,
              current: r.id === post.id,
              translatedFromId: r.translatedFromId ?? null,
              outdated: changed !== undefined && changed > known,
            };
          }),
          missingLocales: wanted.filter((l) => !present.has(l)),
        });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "create-translation",
      method: "POST",
      route: "/:id/translations",
      summary: "Start a translation of a post",
      description:
        "Creates a DRAFT in another language from this post (its text, blocks, SEO fields, images, tags, games and categories; copyContent false starts empty) and ties both to one translation group. A post that had no group becomes the group's original. 409 when the group already has that language (the answer names the existing post) or the slug is taken.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "create" } },
      input: { params: ParamId, body: translationSchema },
      output: { status: 201, schema: Input },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async (input, { c }) => {
        try {
          const source = await postById(input.params.id);
          if (!source) return c.json(notFound, 404);
          const body = input.body;
          const user = deps.userOf(c);

          if (body.locale === source.locale) {
            return c.json(
              { error: "Validation failed", field: "locale", message: `The post is already in «${body.locale}»` },
              400
            );
          }
          const slug = body.slug || `${source.slug}-${body.locale.toLowerCase()}`;
          const slugError = deps.invalidSlug(slug);
          if (slugError) return c.json({ error: "Validation failed", field: "slug", message: slugError }, 400);

          // The author rule of create-post: an agent signs as its signer, or names an account.
          const signature = agentSignature(user, body.authorId, "requested");
          if (!signature.ok) {
            return c.json({ error: "Forbidden", field: "authorId", message: signature.message, code: signature.code }, 403);
          }
          const author = await deps.validAuthor(signature.author ?? undefined, deps.accountId(user));
          if (!author) {
            return c.json(
              {
                error: "Validation failed",
                field: "authorId",
                message: isAgent(user)
                  ? "An agent key must send authorId: the id of an existing account the translation is written for."
                  : "That author does not exist",
              },
              400
            );
          }

          const groupId = source.translationGroupId ?? source.id;
          const [existing] = await db
            .select({ id: blogPosts.id, slug: blogPosts.slug })
            .from(blogPosts)
            .where(and(eq(blogPosts.translationGroupId, groupId), eq(blogPosts.locale, body.locale), ne(blogPosts.id, source.id)))
            .limit(1);
          if (existing) {
            return c.json(
              {
                error: "That translation already exists",
                message: `The group already has a post in «${body.locale}». Edit that one.`,
                existingId: existing.id,
                existingSlug: existing.slug,
              },
              409
            );
          }

          const copy = body.copyContent !== false;
          const created = await withSavepoint(async () => {
            // The original joins the group WITHOUT moving its `updatedAt`: an editor that has it
            // open would otherwise get a 409 on its next save for a change it did not make.
            if (!source.translationGroupId) {
              await db.update(blogPosts).set({ translationGroupId: groupId }).where(eq(blogPosts.id, source.id));
            }
            const [row] = await db
              .insert(blogPosts)
              .values({
                title: body.title ?? source.title,
                slug,
                content: copy ? source.content : null,
                excerpt: copy ? source.excerpt : null,
                blufText: copy ? source.blufText : null,
                faqData: copy ? source.faqData : null,
                blocks: copy ? (source.blocks ?? []) : [],
                seoOverrides: copy ? source.seoOverrides : null,
                status: "draft",
                authorId: author,
                featuredImageId: source.featuredImageId,
                featuredImageFocalPoint: source.featuredImageFocalPoint,
                ogImageId: source.ogImageId,
                layout: source.layout,
                commentsEnabled: source.commentsEnabled,
                locale: body.locale,
                translationGroupId: groupId,
                // What it was translated from, and as of when: list-translations compares the two.
                translatedFromId: source.id,
                translatedFromAt: new Date(),
              })
              .returning();

            const tags = await db.select({ tagId: blogPostsToTags.tagId }).from(blogPostsToTags).where(eq(blogPostsToTags.postId, source.id));
            if (tags.length) await db.insert(blogPostsToTags).values(tags.map((t: { tagId: string }) => ({ postId: row.id, tagId: t.tagId })));
            const games = await db
              .select({ gameId: blogPostsToGames.gameId, position: blogPostsToGames.position })
              .from(blogPostsToGames)
              .where(eq(blogPostsToGames.postId, source.id));
            if (games.length) {
              // Same games in the same order: the translation is on the same site.
              await db
                .insert(blogPostsToGames)
                .values(games.map((g: { gameId: string; position: number }) => ({ postId: row.id, gameId: g.gameId, position: g.position })));
            }
            const categories = await db
              .select({ categoryId: blogPostsToCategories.categoryId })
              .from(blogPostsToCategories)
              .where(eq(blogPostsToCategories.postId, source.id));
            if (categories.length) {
              await db
                .insert(blogPostsToCategories)
                .values(categories.map((x: { categoryId: string }) => ({ postId: row.id, categoryId: x.categoryId })));
            }
            return row;
          });

          await recordRevision(ctx, { before: null, after: created, savedBy: user?.id ?? null });
          events.emit("blog:post:created", { postId: created.id, title: created.title });
          await cache.invalidate("blog:list:*");
          await cache.invalidate(`blog:post:${source.id}`);
          ctx.logger.info("Blog translation created", { postId: created.id, from: source.id, locale: body.locale });
          return c.json(created, 201);
        } catch (err: unknown) {
          if (messageOf(err)?.includes("unique")) return c.json({ error: "Slug already exists" }, 409);
          const ofInput = postgresInputError(err);
          if (ofInput) return c.json({ error: ofInput.message }, ofInput.status as 400 | 409 | 422);
          throw err;
        }
      },
    })
  );

  return ops;
}
