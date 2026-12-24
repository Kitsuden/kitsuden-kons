/**
 * Kon Blog — the editorial workflow
 * ============================================================================
 *
 * What a team needs to write together, as operations any frontend or agent can use (the KTG Web
 * CMS screens are only one of them):
 *
 * · **Scheduled publishing**: a `scheduled` post goes public by itself when its date comes (kon
 *   schedule `publish-scheduled`, every minute). Only a post scheduled by a person or through an
 *   approved `schedule-post`: an agent cannot schedule by itself, or scheduling would be a way
 *   around the approval that publishing needs.
 * · **Edit locks**: who is editing a post, for two minutes at a time (renewed while they write).
 *   A save by anyone else while the lock holds is a 409.
 * · **Notes**: the team's notes on a post, resolved when dealt with. Not the public comments.
 * · **Review**: ask for a review, approve it or ask for changes. An approved post edited again
 *   goes back to "none".
 * · **Contributors**: accounts that are not staff and write drafts of their own: they create,
 *   edit and send for review their drafts, under `/mine`; they never publish, schedule or delete.
 * · **Translation state**: `mark-translation-current` (the rest is in editorial.ts).
 *
 * ── WHO MAY DO WHAT ────────────────────────────────────────────────────────
 *
 * The team (admin, editor, an agent with the blog) may do everything here except what is marked
 * sensitive for an agent (scheduling, approving). A contributor passes the `contribute` policy
 * (any signed-in person) and then the handler checks the `blog_contributors` row and that the
 * post is theirs: the policies are synchronous and cannot read that table.
 */

import {
  defineOperation,
  isAgent,
  isUuid,
  messageOf,
  postgresInputError,
  type AnyOperation,
  type AuthzUser,
} from "@kitsuden/kon-sdk";
import { z } from "@kitsuden/kon-sdk/zod";
import { dateSchema, type KonContext } from "@kitsuden/shared";
import { and, asc, count, desc, eq, sql } from "drizzle-orm";

import { isTeam } from "./blog.policy";
import { generateSlug } from "./content-utils";
import { recordRevision, type EditorialDeps } from "./editorial";
import { oldBlockKeysError, sanitizeBlocks } from "./sanitize";
import { blogContributors, blogPostLocks, blogPostNotes, blogPosts } from "./schema";
import { announcePost, blogChannelAuthorizer, wireLiveFeed } from "./live";
import { publishedEventFor } from "./published-event";
import { ownersOf, siteCondition, withWarnings } from "./sites";
import { FullEntry, Input, ParamId } from "./schemas";

type Db = KonContext["db"]["instance"];
type Post = typeof blogPosts.$inferSelect;

/** How long a lock lasts without being renewed. The editor renews it every minute. */
export const LOCK_SECONDS = 120;
const NOTE_MAX = 4000;

const notFound = { error: "Post not found" } as const;
const servedDate = () => z.string().datetime({ offset: true });
const rowsOf = <T>(result: unknown): T[] => ((result as { rows?: T[] })?.rows ?? (result as T[]) ?? []) as T[];

// ═══════════════════════════════════════════════════════════════════════════
// SCHEDULED PUBLISHING
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Publishes every `scheduled` post whose date has come and that someone scheduled
 * (`scheduled_by`). Idempotent: a post it published is no longer `scheduled`.
 */
export async function publishDue(ctx: KonContext, at: Date): Promise<string[]> {
  const db: Db = ctx.db.instance;
  const published: Post[] = await db
    .update(blogPosts)
    .set({ status: "published", updatedAt: new Date() })
    .where(
      and(
        eq(blogPosts.status, "scheduled"),
        sql`${blogPosts.scheduledBy} IS NOT NULL`,
        sql`${blogPosts.publishedAt} IS NOT NULL`,
        sql`${blogPosts.publishedAt} <= ${at.toISOString()}::timestamptz`
      )
    )
    .returning();
  if (published.length === 0) return [];
  await ctx.cache.invalidate("blog:list:*");
  for (const post of published) {
    await ctx.cache.invalidate(`blog:post:${post.id}`);
    ctx.events.emit("blog:post:published", await publishedEventFor(ctx, post));
    announcePost(ctx, null, post);
    ctx.logger.info("Blog post published on its date", { postId: post.id, scheduledBy: post.scheduledBy });
  }
  return published.map((p) => p.id);
}

/** The kon's schedules (`defineKon({ schedules })`). */
export const blogSchedules = [
  {
    id: "publish-scheduled",
    cron: "* * * * *",
    description: "Publishes the scheduled posts whose date has come",
    run: async (ctx: KonContext, tick: { scheduledAt: Date }) => {
      await publishDue(ctx, tick.scheduledAt);
    },
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// LOCKS
// ═══════════════════════════════════════════════════════════════════════════

/** The lock on a post held by someone other than `who`, still valid; null when there is none. */
export async function lockHeldByOther(db: Db, postId: string, who: string | null | undefined) {
  const [lock] = await db.select().from(blogPostLocks).where(eq(blogPostLocks.postId, postId)).limit(1);
  if (!lock || lock.heldBy === who || new Date(lock.expiresAt).getTime() <= Date.now()) return null;
  return lock;
}

/** The 409 a write gets while someone else holds the lock. */
export function lockedAnswer(lock: { heldBy: string; expiresAt: Date | string }, name?: string | null) {
  const until = new Date(lock.expiresAt).toISOString();
  return {
    error: "Locked",
    message: `${name || "Someone"} is editing this post (lock until ${until}). Wait, or ask them to close it.`,
    lock: { heldBy: lock.heldBy, name: name ?? null, expiresAt: until },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════

const ParamNote = z.object({ id: z.string(), noteId: z.string() });
const ParamUser = z.object({ userId: z.string().min(1).max(200) });

const Holder = z.object({ id: z.string(), name: z.string().nullable() }).nullable();
const LockState = z.object({
  locked: z.boolean().describe("true = someone holds a valid lock"),
  mine: z.boolean(),
  holder: Holder,
  expiresAt: servedDate().nullable(),
});

const lockSchema = z
  .object({
    takeOver: z.boolean().optional().describe("Team only: take the lock from whoever holds it (they get a 409 on their next save)"),
  })
  .strict();

const scheduleSchema = z
  .object({
    publishedAt: z.string().datetime({ offset: true }).describe("When it goes public: a future instant with its offset"),
  })
  .strict();

const Note = z.object({
  id: z.guid(),
  body: z.string(),
  author: Holder,
  resolved: z.boolean(),
  resolvedBy: z.string().nullable(),
  resolvedAt: servedDate().nullable(),
  createdAt: servedDate(),
});
const NoteList = z.object({ docs: z.array(Note) });
const noteSchema = z.object({ body: z.string().trim().min(1).max(NOTE_MAX) }).strict();
const resolveSchema = z.object({ resolved: z.boolean().optional().describe("Default true; false opens it again") }).strict();
const changesSchema = z
  .object({ note: z.string().trim().min(1).max(NOTE_MAX).optional().describe("What to change: kept as a note on the post") })
  .strict();

const ReviewState = z.enum(["none", "requested", "approved", "changes_requested"]);
const Review = z.object({
  id: z.guid(),
  reviewState: ReviewState,
  reviewRequestedBy: z.string().nullable(),
  reviewRequestedAt: servedDate().nullable(),
  reviewedBy: z.string().nullable(),
  reviewedAt: servedDate().nullable(),
});

const QueueQuery = z
  .object({
    state: z.enum(["requested", "approved", "changes_requested"]).optional().describe("Default requested"),
    limit: z.coerce.number().int().min(1).max(100).optional().describe("Default 50"),
    page: z.coerce.number().int().min(1).optional().describe("Default 1"),
  })
  .strict();
const PostSummary = z.object({
  id: z.guid(),
  title: z.string(),
  slug: z.string(),
  locale: z.string(),
  status: z.enum(["draft", "published", "scheduled", "archived"]),
  authorId: z.string().nullable(),
  reviewState: ReviewState,
  reviewRequestedBy: z.string().nullable(),
  reviewRequestedAt: servedDate().nullable(),
  publishedAt: servedDate().nullable(),
  updatedAt: servedDate().nullable(),
});
const PostSummaryPage = z.object({
  docs: z.array(PostSummary),
  totalDocs: z.number().int(),
  page: z.number().int(),
  hasNextPage: z.boolean(),
});
const MineQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional().describe("Default 20"),
    page: z.coerce.number().int().min(1).optional().describe("Default 1"),
  })
  .strict();

const Contributor = z.object({ userId: z.string(), name: z.string().nullable(), addedBy: z.string().nullable(), createdAt: servedDate() });

/** What a contributor may write in a draft of their own: text and presentation, no status or relations. */
const draftFields = {
  title: z.string().trim().min(1).max(500),
  slug: z.string().max(500).optional(),
  excerpt: z.string().max(5000).nullable().optional(),
  blocks: z.array(z.any()).optional(),
  layout: z.enum(["article", "tips"]).optional(),
  locale: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).optional(),
  featuredImageId: z.guid().nullable().optional(),
  seoOverrides: z.record(z.string(), z.unknown()).nullable().optional(),
  plannedAt: dateSchema().nullable().optional().describe("When the draft is meant to come out (a plan: nothing publishes on it)"),
};
const createDraftSchema = z.object(draftFields).strict();
const updateDraftSchema = z
  .object({
    ...draftFields,
    title: draftFields.title.optional(),
    expectedUpdatedAt: z.string().datetime({ offset: true }).optional().describe("The updatedAt you read: a 409 if someone saved after"),
  })
  .strict();

const summaryColumns = {
  id: blogPosts.id,
  title: blogPosts.title,
  slug: blogPosts.slug,
  locale: blogPosts.locale,
  status: blogPosts.status,
  authorId: blogPosts.authorId,
  reviewState: blogPosts.reviewState,
  reviewRequestedBy: blogPosts.reviewRequestedBy,
  reviewRequestedAt: blogPosts.reviewRequestedAt,
  publishedAt: blogPosts.publishedAt,
  updatedAt: blogPosts.updatedAt,
};

// ═══════════════════════════════════════════════════════════════════════════
// OPERATIONS
// ═══════════════════════════════════════════════════════════════════════════

function helpers(ctx: KonContext, deps: EditorialDeps) {
  const db: Db = ctx.db.instance;

  async function postById(id: string): Promise<Post | null> {
    if (!isUuid(id)) return null;
    const [post] = await db.select().from(blogPosts).where(eq(blogPosts.id, id)).limit(1);
    return post ?? null;
  }

  async function isContributor(userId: string | undefined): Promise<boolean> {
    if (!userId) return false;
    const [row] = await db.select({ userId: blogContributors.userId }).from(blogContributors).where(eq(blogContributors.userId, userId)).limit(1);
    return !!row;
  }

  /**
   * May `user` work on `post`? The team, on any post; a contributor, on a post they sign. Anyone
   * else is told the post does not exist (404), as for a draft.
   */
  async function mayWorkOn(user: AuthzUser | null, post: Post): Promise<boolean> {
    if (isTeam(user)) return true;
    const me = deps.accountId(user);
    return !!me && post.authorId === me && (await isContributor(me));
  }

  async function nameOf(id: string | null | undefined): Promise<string | null> {
    if (!id) return null;
    const accounts = await ctx.auth.usersById([id]);
    return accounts.get(id)?.name ?? null;
  }

  function invalidate(id: string) {
    return Promise.all([ctx.cache.invalidate("blog:list:*"), ctx.cache.invalidate(`blog:post:${id}`)]);
  }

  return { db, postById, isContributor, mayWorkOn, nameOf, invalidate };
}

/**
 * The literal paths (`/review-queue`, `/contributors`, `/mine`): `routes.ts` declares them before `/:id`.
 */
export function workflowLiteralOperations(ctx: KonContext, deps: EditorialDeps): AnyOperation[] {
  const { db, postById, isContributor, nameOf, invalidate } = helpers(ctx, deps);
  const ops: AnyOperation[] = [];

  // ── Review queue ──────────────────────────────────────────────────────────

  ops.push(
    defineOperation({
      id: "review-queue",
      method: "GET",
      route: "/review-queue",
      summary: "Posts waiting for review",
      description:
        "The posts in one review state (default: requested), oldest request first, for a review board. approve-review and request-changes answer them.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "viewUnpublished" } },
      input: { query: QueueQuery },
      output: { schema: PostSummaryPage },
      handle: async (input, { c }) => {
        const state = input.query.state ?? "requested";
        const limit = input.query.limit ?? 50;
        const page = input.query.page ?? 1;
        const where = eq(blogPosts.reviewState, state);
        const [{ total }] = await db.select({ total: count() }).from(blogPosts).where(where);
        const docs = await db
          .select(summaryColumns)
          .from(blogPosts)
          .where(where)
          .orderBy(asc(blogPosts.reviewRequestedAt), asc(blogPosts.id))
          .limit(limit)
          .offset((page - 1) * limit);
        return c.json({ docs, totalDocs: Number(total), page, hasNextPage: page * limit < Number(total) });
      },
    })
  );

  // ── Calendar ──────────────────────────────────────────────────────────────

  const CalendarQuery = z
    .object({
      from: z.string().datetime({ offset: true }).describe("Start of the range (inclusive)"),
      to: z.string().datetime({ offset: true }).describe("End of the range (exclusive); at most 93 days after from"),
      collection: z.string().optional().describe("Only that site's posts (see list-posts)"),
      withoutCollection: z.enum(["true", "false"]).optional().describe("'true': also the hub's posts, of no collection"),
    })
    .strict();
  const CalendarEntry = z.object({
    id: z.guid(),
    title: z.string(),
    slug: z.string(),
    locale: z.string(),
    status: z.enum(["draft", "published", "scheduled", "archived"]),
    reviewState: ReviewState,
    authorId: z.string().nullable(),
    date: servedDate(),
    dateKind: z.enum(["published", "scheduled", "planned"]).describe("published/scheduled: publishedAt; planned: a draft's plannedAt"),
    collection: z.string().nullable().describe("The site's collection that owns it; null = none (the hub)"),
  });

  ops.push(
    defineOperation({
      id: "calendar",
      method: "GET",
      route: "/calendar",
      summary: "The editorial calendar",
      description:
        "The posts dated inside a range, oldest first: published and scheduled ones by publishedAt, drafts by their plannedAt. Each says which collection (site) owns it. For a month or week view; at most 93 days and 1000 posts per call.",
      access: "session",
      unpaginated: "Bounded by the date range (93 days at most) and capped at 1000 posts: one calendar view.",
      permission: { policy: { resource: "blog_post", action: "viewUnpublished" } },
      input: { query: CalendarQuery },
      output: { schema: z.object({ docs: z.array(CalendarEntry), truncated: z.boolean() }) },
      handle: async (input, { c }) => {
        const from = new Date(input.query.from);
        const to = new Date(input.query.to);
        if (!(to.getTime() > from.getTime()) || to.getTime() - from.getTime() > 93 * 86_400_000) {
          return c.json({ error: "Validation failed", field: "to", message: "to must come after from, at most 93 days later." }, 400);
        }
        const site = await siteCondition(
          db,
          sql`${blogPosts.id}`,
          input.query.collection?.trim() || undefined,
          input.query.withoutCollection === "true"
        );
        const dated = sql`CASE WHEN ${blogPosts.status} IN ('published', 'scheduled') THEN ${blogPosts.publishedAt}
                               WHEN ${blogPosts.status} = 'draft' THEN ${blogPosts.plannedAt} END`;
        const CAP = 1000;
        const rows = await db
          .select({ ...summaryColumns, plannedAt: blogPosts.plannedAt, date: sql<Date>`${dated}` })
          .from(blogPosts)
          .where(and(sql`${dated} >= ${from.toISOString()}::timestamptz`, sql`${dated} < ${to.toISOString()}::timestamptz`, site))
          .orderBy(sql`${dated}`, asc(blogPosts.id))
          .limit(CAP + 1);
        const kept = rows.slice(0, CAP);
        const owners = await ownersOf(db, kept.map((r: { id: string }) => r.id));
        return c.json({
          docs: kept.map((r: any) => ({
            id: r.id,
            title: r.title,
            slug: r.slug,
            locale: r.locale,
            status: r.status,
            reviewState: r.reviewState,
            authorId: r.authorId,
            date: new Date(r.date),
            dateKind: r.status === "draft" ? "planned" : r.status === "scheduled" ? "scheduled" : "published",
            collection: owners.get(r.id) ?? null,
          })),
          truncated: rows.length > CAP,
        });
      },
    })
  );

  // ── Contributors ──────────────────────────────────────────────────────────

  ops.push(
    defineOperation({
      id: "list-contributors",
      method: "GET",
      route: "/contributors",
      summary: "Who may write drafts without being staff",
      description:
        "The accounts that may create and edit drafts of their own and send them for review (under /mine). They never publish, schedule or delete.",
      access: "session",
      unpaginated: "The blog's outside writers, added one by one by an admin: a short list, read whole.",
      permission: { policy: { resource: "blog_post", action: "manageContributors" } },
      output: { schema: z.object({ docs: z.array(Contributor) }) },
      handle: async (_input, { c }) => {
        const rows = await db.select().from(blogContributors).orderBy(asc(blogContributors.createdAt));
        const accounts = rows.length ? await ctx.auth.usersById(rows.map((r: { userId: string }) => r.userId)) : new Map();
        return c.json({
          docs: rows.map((r: typeof blogContributors.$inferSelect) => ({
            userId: r.userId,
            name: accounts.get(r.userId)?.name ?? null,
            addedBy: r.addedBy,
            createdAt: r.createdAt,
          })),
        });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "add-contributor",
      method: "PUT",
      route: "/contributors/:userId",
      summary: "Let an account write drafts of its own",
      description:
        "Makes an existing account a contributor: it may create drafts it signs, edit them while they are drafts not under review, and ask for a review. Idempotent.",
      access: "session",
      sensitive: true,
      permission: { policy: { resource: "blog_post", action: "manageContributors" } },
      input: { params: ParamUser },
      output: { schema: Contributor },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const { userId } = input.params;
        const accounts = await ctx.auth.usersById([userId]);
        const account = accounts.get(userId);
        if (!account) return c.json({ error: "Account not found" }, 404);
        await db
          .insert(blogContributors)
          .values({ userId, addedBy: deps.userOf(c)?.id ?? null })
          .onConflictDoNothing();
        const [row] = await db.select().from(blogContributors).where(eq(blogContributors.userId, userId)).limit(1);
        ctx.logger.info("Blog contributor added", { userId });
        return c.json({ userId, name: account.name, addedBy: row.addedBy, createdAt: row.createdAt });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "remove-contributor",
      method: "DELETE",
      route: "/contributors/:userId",
      summary: "Stop an account writing drafts",
      description: "The account stops being a contributor. Its posts stay, signed by it.",
      access: "session",
      sensitive: false,
      permission: { policy: { resource: "blog_post", action: "manageContributors" } },
      input: { params: ParamUser },
      output: { schema: z.object({ removed: z.boolean() }) },
      handle: async (input, { c }) => {
        const gone = await db.delete(blogContributors).where(eq(blogContributors.userId, input.params.userId)).returning();
        return c.json({ removed: gone.length > 0 });
      },
    })
  );

  // ── Mine: a writer's own posts ────────────────────────────────────────────

  /** The caller's account if they may write here (team or contributor), else null. */
  async function writer(c: unknown): Promise<string | null> {
    const user = deps.userOf(c);
    const me = deps.accountId(user);
    if (!me) return null;
    return isTeam(user) || (await isContributor(me)) ? me : null;
  }
  const notAWriter = {
    error: "Forbidden",
    message: "Only the blog's team and its contributors write here. An admin adds a contributor with add-contributor.",
  };

  ops.push(
    defineOperation({
      id: "list-my-posts",
      method: "GET",
      route: "/mine",
      summary: "The posts I sign",
      description: "The caller's own posts, any status, newest change first, with their review state. For the team and for contributors.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { query: MineQuery },
      output: { schema: PostSummaryPage },
      errors: ["KITSUDEN_E_FORBIDDEN"],
      handle: async (input, { c }) => {
        const me = await writer(c);
        if (!me) return c.json(notAWriter, 403);
        const limit = input.query.limit ?? 20;
        const page = input.query.page ?? 1;
        const where = eq(blogPosts.authorId, me);
        const [{ total }] = await db.select({ total: count() }).from(blogPosts).where(where);
        const docs = await db
          .select(summaryColumns)
          .from(blogPosts)
          .where(where)
          .orderBy(desc(blogPosts.updatedAt), asc(blogPosts.id))
          .limit(limit)
          .offset((page - 1) * limit);
        return c.json({ docs, totalDocs: Number(total), page, hasNextPage: page * limit < Number(total) });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "create-my-draft",
      method: "POST",
      route: "/mine",
      summary: "Start a draft I sign",
      description:
        "Creates a DRAFT signed by the caller: title, slug, excerpt, blocks (the body: richtext blocks with Markdown), template, language, cover and SEO fields. Tags, categories, games, status and dates are the team's. For the team and for contributors.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { body: createDraftSchema },
      output: { status: 201, schema: Input },
      errors: ["KITSUDEN_E_FORBIDDEN", "KITSUDEN_E_CONFLICT"],
      handle: async (input, { c }) => {
        const me = await writer(c);
        if (!me) return c.json(notAWriter, 403);
        const body = input.body;
        // Accents are dropped, not turned into hyphens: «Guía» is `guia`, never `gu-a`.
        const slug = body.slug || generateSlug(body.title);
        const slugError = deps.invalidSlug(slug);
        if (slugError) return c.json({ error: "Validation failed", field: "slug", message: slugError }, 400);
        const oldKeys = oldBlockKeysError(body.blocks);
        if (oldKeys) return c.json(oldKeys, 422);
        try {
          const [created] = await db
            .insert(blogPosts)
            .values({
              title: body.title,
              slug,
              content: null,
              excerpt: body.excerpt ?? null,
              blocks: sanitizeBlocks(body.blocks ?? []) as never,
              layout: body.layout ?? "article",
              locale: body.locale ?? "es",
              featuredImageId: body.featuredImageId ?? null,
              seoOverrides: (body.seoOverrides ?? null) as never,
              plannedAt: body.plannedAt ?? null,
              status: "draft",
              authorId: me,
            })
            .returning();
          await recordRevision(ctx, { before: null, after: created, savedBy: me });
          ctx.events.emit("blog:post:created", { postId: created.id, title: created.title });
          await invalidate(created.id);
          return c.json(withWarnings(created, created.blocks), 201);
        } catch (err: unknown) {
          if (messageOf(err)?.includes("unique")) return c.json({ error: "Slug already exists" }, 409);
          const ofInput = postgresInputError(err);
          if (ofInput) return c.json({ error: ofInput.message }, ofInput.status as 400 | 409 | 422);
          throw err;
        }
      },
    })
  );

  ops.push(
    defineOperation({
      id: "get-my-post",
      method: "GET",
      route: "/mine/:id",
      summary: "One of my posts, whatever its status",
      description: "A post the caller signs, in the shape of get-by-slug, drafts included. Someone else's post is a 404.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamId },
      output: { schema: FullEntry },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_FORBIDDEN"],
      handle: async (input, { c }) => {
        const me = await writer(c);
        if (!me) return c.json(notAWriter, 403);
        const post = await postById(input.params.id);
        if (!post || post.authorId !== me) return c.json(notFound, 404);
        return c.json(await deps.fullEntry(post, false));
      },
    })
  );

  ops.push(
    defineOperation({
      id: "update-my-draft",
      method: "PATCH",
      route: "/mine/:id",
      summary: "Edit a draft I sign",
      description:
        "Saves the text and presentation of the caller's own DRAFT (the fields of create-my-draft). Not while it is under review (409: the reviewer has it); an approved draft edited again goes back to review state none. A published or scheduled post is the team's: 409. Someone else's post is a 404.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamId, body: updateDraftSchema },
      output: { schema: Input },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_FORBIDDEN", "KITSUDEN_E_CONFLICT"],
      handle: async (input, { c }) => {
        const me = await writer(c);
        if (!me) return c.json(notAWriter, 403);
        const before = await postById(input.params.id);
        if (!before || before.authorId !== me) return c.json(notFound, 404);
        if (before.status !== "draft") {
          return c.json({ error: "Not a draft", message: "This post is no longer a draft: the team edits it now." }, 409);
        }
        if (before.reviewState === "requested") {
          return c.json({ error: "In review", message: "This draft is under review. Wait for the answer before editing it." }, 409);
        }
        const lock = await lockHeldByOther(db, before.id, me);
        if (lock) return c.json(lockedAnswer(lock, await nameOf(lock.heldBy)), 409);

        const { expectedUpdatedAt, ...body } = input.body;
        if (expectedUpdatedAt && before.updatedAt && new Date(before.updatedAt).getTime() !== new Date(expectedUpdatedAt).getTime()) {
          return c.json(
            { error: "Conflict", message: "Someone saved this post after you opened it.", currentUpdatedAt: before.updatedAt },
            409
          );
        }
        if (body.slug !== undefined) {
          const slugError = deps.invalidSlug(body.slug);
          if (slugError) return c.json({ error: "Validation failed", field: "slug", message: slugError }, 400);
        }
        const oldKeys = oldBlockKeysError(body.blocks);
        if (oldKeys) return c.json(oldKeys, 422);
        const fields: Record<string, unknown> = { ...body, updatedAt: new Date() };
        if ("blocks" in fields) fields.blocks = sanitizeBlocks(fields.blocks ?? []);
        try {
          const [after] = await db.update(blogPosts).set(fields).where(eq(blogPosts.id, before.id)).returning();
          const changed = await recordRevision(ctx, { before, after, savedBy: me });
          let out = after;
          if (changed && after.reviewState === "approved") {
            [out] = await db.update(blogPosts).set({ reviewState: "none" }).where(eq(blogPosts.id, after.id)).returning();
          }
          await invalidate(after.id);
          return c.json("blocks" in fields ? withWarnings(out, out.blocks) : out);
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

/**
 * The paths under a post (`/:id/...`): `routes.ts` declares them after the literals.
 */
export function workflowPostOperations(ctx: KonContext, deps: EditorialDeps): AnyOperation[] {
  const { db, postById, mayWorkOn, nameOf, invalidate } = helpers(ctx, deps);
  const ops: AnyOperation[] = [];

  // Locks are announced to the team on `kon:blog:lock:<postId>`; published posts to anyone on
  // `kon:blog:published` (src/live.ts).
  ctx.realtime?.channels?.(blogChannelAuthorizer);
  wireLiveFeed(ctx);
  const announce = (postId: string, message: unknown) => {
    try {
      ctx.realtime?.broadcast(`kon:blog:lock:${postId}`, message);
    } catch {
      // A host without realtime: the state is still readable with lock-state.
    }
  };

  // ── Scheduling ────────────────────────────────────────────────────────────

  ops.push(
    defineOperation({
      id: "schedule-post",
      method: "POST",
      route: "/:id/schedule",
      summary: "Publish a post at a future time",
      description:
        "Sets the post to scheduled with that publishedAt; it goes public by itself when the time comes (checked every minute). Sensitive for an agent: a person approves it, as publishing. To publish now, use publish-post; to cancel, update-post with status draft.",
      access: "session",
      sensitive: true,
      permission: { policy: { resource: "blog_post", action: "publish" } },
      input: { params: ParamId, body: scheduleSchema },
      output: { schema: Input },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        const when = new Date(input.body.publishedAt);
        if (when.getTime() <= Date.now()) {
          return c.json(
            { error: "Validation failed", field: "publishedAt", message: "That time has passed: use publish-post to publish now." },
            400
          );
        }
        const who = deps.userOf(c)?.id ?? null;
        const [updated] = await db
          .update(blogPosts)
          .set({ status: "scheduled", publishedAt: when, scheduledBy: who, updatedAt: new Date() })
          .where(eq(blogPosts.id, post.id))
          .returning();
        await invalidate(post.id);
        ctx.logger.info("Blog post scheduled", { postId: post.id, at: when.toISOString() });
        return c.json(updated);
      },
    })
  );

  // ── Locks ─────────────────────────────────────────────────────────────────

  async function stateOf(postId: string, me: string | undefined) {
    const [lock] = await db.select().from(blogPostLocks).where(eq(blogPostLocks.postId, postId)).limit(1);
    const valid = !!lock && new Date(lock.expiresAt).getTime() > Date.now();
    return {
      locked: valid,
      mine: valid && lock!.heldBy === me,
      holder: valid ? { id: lock!.heldBy, name: await nameOf(lock!.heldBy) } : null,
      expiresAt: valid ? lock!.expiresAt : null,
    };
  }

  ops.push(
    defineOperation({
      id: "acquire-lock",
      method: "PUT",
      route: "/:id/lock",
      summary: "Start (or keep) editing a post",
      description: `Takes the post's edit lock for ${LOCK_SECONDS} seconds, or renews it if the caller holds it: call it again every minute while editing. While it holds, a save by anyone else is a 409. 409 here when someone else holds it; the team may pass takeOver. release-lock frees it.`,
      access: "session",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamId, body: lockSchema },
      output: { schema: LockState },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async (input, { c }) => {
        const user = deps.userOf(c);
        const post = await postById(input.params.id);
        if (!post || !(await mayWorkOn(user, post))) return c.json(notFound, 404);
        const me = user?.id;
        if (!me) return c.json({ error: "Unauthorized", message: "Session required" }, 401);
        const force = input.body.takeOver === true && isTeam(user);
        const expires = new Date(Date.now() + LOCK_SECONDS * 1000).toISOString();
        // One statement, so two people opening the post at once cannot both get it.
        const result = await db.execute(sql`
          INSERT INTO blog_post_locks (post_id, held_by, acquired_at, expires_at)
          VALUES (${post.id}, ${me}, now(), ${expires}::timestamptz)
          ON CONFLICT (post_id) DO UPDATE
            SET held_by = excluded.held_by,
                expires_at = excluded.expires_at,
                acquired_at = CASE WHEN blog_post_locks.held_by = excluded.held_by
                                   THEN blog_post_locks.acquired_at ELSE now() END
            WHERE blog_post_locks.held_by = excluded.held_by
               OR blog_post_locks.expires_at <= now()
               OR ${force}
          RETURNING held_by
        `);
        const got = rowsOf<{ held_by: string }>(result).length > 0;
        const state = await stateOf(post.id, me);
        if (!got) {
          return c.json(
            { ...lockedAnswer({ heldBy: state.holder?.id ?? "", expiresAt: state.expiresAt ?? new Date() }, state.holder?.name), ...state },
            409
          );
        }
        announce(post.id, { type: "lock", postId: post.id, holder: state.holder, expiresAt: state.expiresAt });
        return c.json(state);
      },
    })
  );

  ops.push(
    defineOperation({
      id: "lock-state",
      method: "GET",
      route: "/:id/lock",
      summary: "Who is editing a post",
      description: "Whether someone holds the post's edit lock, who, and until when. The team also hears it on the realtime channel kon:blog:lock:<id>.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamId },
      output: { schema: LockState },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const user = deps.userOf(c);
        const post = await postById(input.params.id);
        if (!post || !(await mayWorkOn(user, post))) return c.json(notFound, 404);
        return c.json(await stateOf(post.id, user?.id));
      },
    })
  );

  ops.push(
    defineOperation({
      id: "release-lock",
      method: "DELETE",
      route: "/:id/lock",
      summary: "Stop editing a post",
      description: "Frees the caller's edit lock on the post. Someone else's lock is left alone.",
      access: "session",
      sensitive: false,
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamId },
      output: { schema: z.object({ released: z.boolean() }) },
      handle: async (input, { c }) => {
        const me = deps.userOf(c)?.id;
        if (!me || !isUuid(input.params.id)) return c.json({ released: false });
        const gone = await db
          .delete(blogPostLocks)
          .where(and(eq(blogPostLocks.postId, input.params.id), eq(blogPostLocks.heldBy, me)))
          .returning();
        if (gone.length) announce(input.params.id, { type: "unlock", postId: input.params.id });
        return c.json({ released: gone.length > 0 });
      },
    })
  );

  // ── Notes ─────────────────────────────────────────────────────────────────

  async function notesOut(rows: Array<typeof blogPostNotes.$inferSelect>) {
    const ids = [...new Set(rows.map((r) => r.authorId).filter((v): v is string => !!v))];
    const accounts = ids.length ? await ctx.auth.usersById(ids) : new Map();
    return rows.map((r) => ({
      id: r.id,
      body: r.body,
      author: r.authorId ? { id: r.authorId, name: accounts.get(r.authorId)?.name ?? null } : null,
      resolved: !!r.resolvedAt,
      resolvedBy: r.resolvedBy,
      resolvedAt: r.resolvedAt,
      createdAt: r.createdAt,
    }));
  }

  ops.push(
    defineOperation({
      id: "list-notes",
      method: "GET",
      route: "/:id/notes",
      summary: "The team's notes on a post",
      description: "Notes left on the post by the team and its writer, oldest first, resolved ones included. Not the public comments.",
      access: "session",
      unpaginated: "The editorial conversation of one post: a few dozen notes at most, read whole.",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamId },
      output: { schema: NoteList },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post || !(await mayWorkOn(deps.userOf(c), post))) return c.json(notFound, 404);
        const rows = await db.select().from(blogPostNotes).where(eq(blogPostNotes.postId, post.id)).orderBy(asc(blogPostNotes.createdAt));
        return c.json({ docs: await notesOut(rows) });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "add-note",
      method: "POST",
      route: "/:id/notes",
      summary: "Leave a note on a post",
      description: `A note for the team on this post (at most ${NOTE_MAX} characters). Readers never see it.`,
      access: "session",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamId, body: noteSchema },
      output: { status: 201, schema: Note },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const user = deps.userOf(c);
        const post = await postById(input.params.id);
        if (!post || !(await mayWorkOn(user, post))) return c.json(notFound, 404);
        const [row] = await db.insert(blogPostNotes).values({ postId: post.id, authorId: user?.id ?? null, body: input.body.body }).returning();
        const [out] = await notesOut([row]);
        return c.json(out, 201);
      },
    })
  );

  ops.push(
    defineOperation({
      id: "resolve-note",
      method: "POST",
      route: "/:id/notes/:noteId/resolve",
      summary: "Mark a note as dealt with",
      description: "Resolves a note (or opens it again with resolved false).",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamNote, body: resolveSchema },
      output: { schema: Note },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const user = deps.userOf(c);
        const post = await postById(input.params.id);
        if (!post || !isUuid(input.params.noteId) || !(await mayWorkOn(user, post))) return c.json({ error: "Note not found" }, 404);
        const resolved = input.body.resolved !== false;
        const [row] = await db
          .update(blogPostNotes)
          .set(resolved ? { resolvedBy: user?.id ?? null, resolvedAt: new Date() } : { resolvedBy: null, resolvedAt: null })
          .where(and(eq(blogPostNotes.id, input.params.noteId), eq(blogPostNotes.postId, post.id)))
          .returning();
        if (!row) return c.json({ error: "Note not found" }, 404);
        const [out] = await notesOut([row]);
        return c.json(out);
      },
    })
  );

  ops.push(
    defineOperation({
      id: "delete-note",
      method: "DELETE",
      route: "/:id/notes/:noteId",
      summary: "Delete a note",
      description: "Deletes a note: the caller's own, or any note for an admin.",
      access: "session",
      sensitive: false,
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamNote },
      output: { schema: z.object({ deleted: z.boolean() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const user = deps.userOf(c);
        const post = await postById(input.params.id);
        if (!post || !isUuid(input.params.noteId) || !(await mayWorkOn(user, post))) return c.json({ error: "Note not found" }, 404);
        const own = and(eq(blogPostNotes.id, input.params.noteId), eq(blogPostNotes.postId, post.id));
        const where = user?.role === "admin" ? own : and(own, eq(blogPostNotes.authorId, user?.id ?? ""));
        const gone = await db.delete(blogPostNotes).where(where).returning();
        if (!gone.length) return c.json({ error: "Note not found" }, 404);
        return c.json({ deleted: true });
      },
    })
  );

  // ── Review ────────────────────────────────────────────────────────────────

  const reviewOut = (p: Post) => ({
    id: p.id,
    reviewState: p.reviewState,
    reviewRequestedBy: p.reviewRequestedBy,
    reviewRequestedAt: p.reviewRequestedAt,
    reviewedBy: p.reviewedBy,
    reviewedAt: p.reviewedAt,
  });

  ops.push(
    defineOperation({
      id: "request-review",
      method: "POST",
      route: "/:id/review/request",
      summary: "Send a draft for review",
      description:
        "Puts a draft in the review queue (review-queue). Its writer, if a contributor, cannot edit it until the team answers with approve-review or request-changes.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "contribute" } },
      input: { params: ParamId },
      output: { schema: Review },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async (input, { c }) => {
        const user = deps.userOf(c);
        const post = await postById(input.params.id);
        if (!post || !(await mayWorkOn(user, post))) return c.json(notFound, 404);
        if (post.status !== "draft") return c.json({ error: "Not a draft", message: "Only a draft is sent for review." }, 409);
        if (post.reviewState === "requested") return c.json(reviewOut(post));
        const [updated] = await db
          .update(blogPosts)
          .set({ reviewState: "requested", reviewRequestedBy: user?.id ?? null, reviewRequestedAt: new Date(), reviewedBy: null, reviewedAt: null })
          .where(eq(blogPosts.id, post.id))
          .returning();
        await invalidate(post.id);
        ctx.events.emit("blog:post:review-requested", { postId: post.id, by: user?.id ?? null });
        return c.json(reviewOut(updated));
      },
    })
  );

  ops.push(
    defineOperation({
      id: "approve-review",
      method: "POST",
      route: "/:id/review/approve",
      summary: "Approve a post under review",
      description:
        "Marks the post approved: ready to publish or schedule (which stay separate steps). Sensitive for an agent: approving is a person's call. 409 when the post is not under review.",
      access: "session",
      sensitive: true,
      permission: { policy: { resource: "blog_post", action: "review" } },
      input: { params: ParamId },
      output: { schema: Review },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        if (post.reviewState !== "requested") return c.json({ error: "Not under review", message: "Nobody asked for a review of this post." }, 409);
        const [updated] = await db
          .update(blogPosts)
          .set({ reviewState: "approved", reviewedBy: deps.userOf(c)?.id ?? null, reviewedAt: new Date() })
          .where(eq(blogPosts.id, post.id))
          .returning();
        await invalidate(post.id);
        ctx.events.emit("blog:post:review-approved", { postId: post.id });
        return c.json(reviewOut(updated));
      },
    })
  );

  ops.push(
    defineOperation({
      id: "request-changes",
      method: "POST",
      route: "/:id/review/changes",
      summary: "Send a post back to its writer",
      description: "Answers a review with changes to make; the optional note is kept on the post (list-notes). The writer can edit it again.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "review" } },
      input: { params: ParamId, body: changesSchema },
      output: { schema: Review },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async (input, { c }) => {
        const user = deps.userOf(c);
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        if (post.reviewState !== "requested" && post.reviewState !== "approved") {
          return c.json({ error: "Not under review", message: "Nobody asked for a review of this post." }, 409);
        }
        const [updated] = await db
          .update(blogPosts)
          .set({ reviewState: "changes_requested", reviewedBy: user?.id ?? null, reviewedAt: new Date() })
          .where(eq(blogPosts.id, post.id))
          .returning();
        if (input.body.note) {
          await db.insert(blogPostNotes).values({ postId: post.id, authorId: user?.id ?? null, body: input.body.note });
        }
        await invalidate(post.id);
        ctx.events.emit("blog:post:review-changes", { postId: post.id });
        return c.json(reviewOut(updated));
      },
    })
  );

  // ── Translation state ─────────────────────────────────────────────────────

  ops.push(
    defineOperation({
      id: "mark-translation-current",
      method: "POST",
      route: "/:id/translation-current",
      summary: "Mark a translation as up to date",
      description:
        "Says this translation now matches the post it was translated from: list-translations stops calling it outdated until that post changes again. 400 for a post that is not a translation.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "update" } },
      input: { params: ParamId },
      output: { schema: z.object({ id: z.guid(), translatedFromId: z.string(), translatedFromAt: servedDate() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await postById(input.params.id);
        if (!post) return c.json(notFound, 404);
        if (!post.translatedFromId) {
          return c.json({ error: "Not a translation", message: "This post was not made with create-translation." }, 400);
        }
        const [updated] = await db
          .update(blogPosts)
          .set({ translatedFromAt: new Date() })
          .where(eq(blogPosts.id, post.id))
          .returning({ id: blogPosts.id, translatedFromId: blogPosts.translatedFromId, translatedFromAt: blogPosts.translatedFromAt });
        return c.json(updated);
      },
    })
  );

  return ops;
}

/** Whether an agent may set this status itself: scheduling and publishing go through a person. */
export function agentMaySetStatus(user: AuthzUser | null, status: string | undefined): boolean {
  return !(isAgent(user) && (status === "published" || status === "scheduled"));
}
