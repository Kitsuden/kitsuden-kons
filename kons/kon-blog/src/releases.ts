/**
 * Kon Blog — `blog:post`: a post inside a content release
 * ============================================================================
 *
 * A release (the core's `/api/releases`) publishes a patch day together: the patch notes, the
 * updated guides, the game's new `currentPatch`. This kind is the blog's side:
 *
 *   publish        the post goes live (`publishedAt` kept if it had one, otherwise now).
 *   unpublish      the post goes back to draft (an outdated guide the release retires).
 *   apply-pending  the post's pending version (save-pending-version: a published guide's new text,
 *                  saved for the patch) is written over the post. Its status does not change. A
 *                  revert puts the old text back and the pending version with it.
 *
 * Both write only through the release's transaction, so one failing change leaves nothing of
 * the others. After commit, a published post is announced as any publication is:
 * `blog:post:published` (kon-newsletter's auto-send, webhooks) and the public feed. A revert
 * puts each post's status back; an email already sent stays sent.
 *
 * `ctx.releases` arrived with the core's content releases; an older host leaves it undefined
 * and the kind is simply not offered.
 */
import { and, eq } from "drizzle-orm";
import { KonError, type KonContext } from "@kitsuden/shared";

import { pendingFields, snapshotOf } from "./editorial";
import { announcePost, type LivePost } from "./live";
import { publishedEventFor } from "./published-event";
import { blogPostRevisions, blogPosts } from "./schema";

/** The part of a release item this kind reads. */
interface Item {
  ref: string;
  action: string;
  payload: Record<string, unknown>;
}

/** `ctx.releases` as the core gives it (structural: older hosts lack the type). */
interface Releases {
  kind(definition: {
    kind: string;
    label: string;
    actions: string[];
    describe(item: Omit<Item, "id">): Promise<{ title: string } | null>;
    apply(item: Item, tools: { tx: unknown }): Promise<unknown>;
    revert(
      item: Item,
      snapshot: unknown,
      tools: { tx: unknown },
    ): Promise<void>;
    afterPublish?(item: Item): void | Promise<void>;
    afterRevert?(item: Item): void | Promise<void>;
  }): void;
}

/** What `apply` keeps to put the post back. */
export interface PostSnapshot {
  status: string;
  publishedAt: string | null;
  slug: string;
  locale: string | null;
  /** `apply-pending`: the post's editorial fields before, and the pending version it applied. */
  fields?: Record<string, unknown>;
  pending?: { snapshot: Record<string, unknown>; savedBy: string | null; postUpdatedAt: string | null };
}

/** The pending version of a post, through `db` (the kon's instance or the release's tx). */
const pendingRow = async (db: Db, postId: string) =>
  (
    await db
      .select()
      .from(blogPostRevisions)
      .where(and(eq(blogPostRevisions.postId, postId), eq(blogPostRevisions.kind, "pending")))
      .limit(1)
  )[0] ?? null;

const IS_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the kon's drizzle instance or the release's tx
type Db = any;

export function registerBlogPostKind(ctx: KonContext): void {
  const releases = (ctx as unknown as { releases?: Releases }).releases;
  if (!releases) return;
  const db: Db = ctx.db.instance;

  const postOf = async (id: string) =>
    IS_UUID.test(id)
      ? ((
          await db.select().from(blogPosts).where(eq(blogPosts.id, id)).limit(1)
        )[0] ?? null)
      : null;

  const purge = (id: string) =>
    Promise.all([
      ctx.cache.invalidate("blog:list:*"),
      ctx.cache.invalidate(`blog:post:${id}`),
    ]);

  releases.kind({
    kind: "post",
    label: "Blog post",
    actions: ["publish", "unpublish", "apply-pending"],
    describe: async ({ ref, action }) => {
      const post = await postOf(ref);
      if (!post) return null;
      if (action === "apply-pending" && !(await pendingRow(db, post.id))) {
        throw new KonError(
          `"${post.title}" has no pending version: save one first (PUT /api/blog/${post.id}/pending)`,
          "KITSUDEN_E_CONFLICT",
          409,
        );
      }
      return { title: post.title };
    },
    apply: async (item, { tx }) => {
      const t = tx as Db;
      const [post] = IS_UUID.test(item.ref)
        ? await t
            .select()
            .from(blogPosts)
            .where(eq(blogPosts.id, item.ref))
            .limit(1)
        : [];
      if (!post) throw new Error(`Post ${item.ref} no longer exists`);
      const snapshot: PostSnapshot = {
        status: post.status,
        publishedAt: post.publishedAt
          ? new Date(post.publishedAt).toISOString()
          : null,
        slug: post.slug,
        locale: post.locale ?? null,
      };
      if (item.action === "apply-pending") {
        const pending = await pendingRow(t, post.id);
        if (!pending) {
          throw new Error(
            `"${post.title}" has no pending version any more: save it again or take it out of the release`,
          );
        }
        snapshot.fields = snapshotOf(post);
        snapshot.pending = {
          snapshot: pending.snapshot,
          savedBy: pending.savedBy ?? null,
          postUpdatedAt: pending.postUpdatedAt
            ? new Date(pending.postUpdatedAt).toISOString()
            : null,
        };
        const after = { ...snapshot.fields, ...pendingFields(pending.snapshot) };
        await t
          .update(blogPosts)
          .set({ ...pendingFields(pending.snapshot), updatedAt: new Date() })
          .where(eq(blogPosts.id, post.id));
        // The pending version is now the post's text: it joins the history, and stops waiting.
        await t.insert(blogPostRevisions).values({
          postId: post.id,
          kind: "revision",
          savedBy: pending.savedBy ?? null,
          snapshot: after,
          postUpdatedAt: new Date(),
        });
        await t.delete(blogPostRevisions).where(eq(blogPostRevisions.id, pending.id));
        return snapshot;
      }
      const set =
        item.action === "publish"
          ? {
              status: "published",
              publishedAt: post.publishedAt ?? new Date(),
              updatedAt: new Date(),
            }
          : { status: "draft", updatedAt: new Date() };
      // A post scheduled by hand is taken over by the release: it no longer publishes on its own.
      await t
        .update(blogPosts)
        .set({ ...set, scheduledBy: null })
        .where(eq(blogPosts.id, post.id));
      return snapshot;
    },
    revert: async (item, snapshot, { tx }) => {
      const before = snapshot as PostSnapshot | null;
      if (!before?.status) return;
      if (item.action === "apply-pending") {
        const t = tx as Db;
        if (before.fields) {
          await t
            .update(blogPosts)
            .set({ ...pendingFields(before.fields), updatedAt: new Date() })
            .where(eq(blogPosts.id, item.ref));
        }
        // The new text waits again, so the release (or another) can send it out later.
        if (before.pending && !(await pendingRow(t, item.ref))) {
          await t.insert(blogPostRevisions).values({
            postId: item.ref,
            kind: "pending",
            savedBy: before.pending.savedBy,
            snapshot: before.pending.snapshot,
            postUpdatedAt: before.pending.postUpdatedAt
              ? new Date(before.pending.postUpdatedAt)
              : null,
          });
        }
        return;
      }
      await (tx as Db)
        .update(blogPosts)
        .set({
          status: before.status,
          publishedAt: before.publishedAt ? new Date(before.publishedAt) : null,
          updatedAt: new Date(),
        })
        .where(eq(blogPosts.id, item.ref));
    },
    afterPublish: async (item) => {
      await purge(item.ref);
      const post = await postOf(item.ref);
      if (!post) return;
      if (item.action === "apply-pending") {
        // Same post, same status, new text: the site re-reads it; nobody is mailed again.
        if (post.status === "published") announcePost(ctx, post as LivePost, post as LivePost);
        return;
      }
      if (item.action === "publish" && post.status === "published") {
        ctx.events.emit(
          "blog:post:published",
          await publishedEventFor(ctx, post),
        );
        announcePost(ctx, null, post as LivePost);
      } else if (item.action === "unpublish" && post.publishedAt) {
        // A post that was once published left the site; a draft nobody saw stays unannounced.
        announcePost(
          ctx,
          { ...(post as LivePost), status: "published" },
          post as LivePost,
        );
      }
    },
    afterRevert: async (item) => {
      await purge(item.ref);
      const post = await postOf(item.ref);
      if (!post) return;
      if (item.action === "apply-pending") {
        if (post.status === "published") announcePost(ctx, post as LivePost, post as LivePost);
        return;
      }
      // A publish reverted takes the post off the site; an unpublish reverted puts it back.
      const was: LivePost = {
        ...(post as LivePost),
        status: item.action === "publish" ? "published" : "draft",
      };
      announcePost(ctx, was, post as LivePost);
    },
  });
}
