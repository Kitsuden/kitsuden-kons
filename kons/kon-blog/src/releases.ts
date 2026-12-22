/**
 * Kon Blog — `blog:post`: a post inside a content release
 * ============================================================================
 *
 * A release (the core's `/api/releases`) publishes a patch day together: the patch notes, the
 * updated guides, the game's new `currentPatch`. This kind is the blog's side:
 *
 *   publish    the post goes live (`publishedAt` kept if it had one, otherwise now).
 *   unpublish  the post goes back to draft (an outdated guide the release retires).
 *
 * Both write only through the release's transaction, so one failing change leaves nothing of
 * the others. After commit, a published post is announced as any publication is:
 * `blog:post:published` (kon-newsletter's auto-send, webhooks) and the public feed. A revert
 * puts each post's status back; an email already sent stays sent.
 *
 * `ctx.releases` arrived with the core's content releases; an older host leaves it undefined
 * and the kind is simply not offered.
 */
import { eq } from "drizzle-orm";
import type { KonContext } from "@kitsuden/shared";

import { announcePost, type LivePost } from "./live";
import { publishedEventFor } from "./published-event";
import { blogPosts } from "./schema";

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
}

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
    actions: ["publish", "unpublish"],
    describe: async ({ ref }) => {
      const post = await postOf(ref);
      return post ? { title: post.title } : null;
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
      // A publish reverted takes the post off the site; an unpublish reverted puts it back.
      const was: LivePost = {
        ...(post as LivePost),
        status: item.action === "publish" ? "published" : "draft",
      };
      announcePost(ctx, was, post as LivePost);
    },
  });
}
