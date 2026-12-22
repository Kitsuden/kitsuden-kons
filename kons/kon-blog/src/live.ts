/**
 * Kon Blog — the public feed `kon:blog:published`
 * ============================================================================
 *
 * A site listens to it with no account and refetches a post the moment it changes, instead of
 * waiting for its cache to expire. Only addresses travel, never content: the site rereads the
 * post through the API, which applies every rule (access tiers, the reader's session).
 *
 *   post:changed  a published post changed (or was just published): `id`, `slug`, `locale`,
 *                 `previousSlug` when its address moved.
 *   post:gone     a post left the public site (unpublished, deleted): under the address it had.
 *
 * A post that was never published is never announced, its address included.
 *
 * Announcements go out AFTER COMMIT: they are emitted as the kon's own event
 * (`blog:post:live`, which the core delivers after the request's transaction) and a listener
 * broadcasts them, so a site that refetches finds the change.
 */
import type { KonContext } from "@kitsuden/shared";

export const PUBLISHED_CHANNEL = "kon:blog:published";
const LIVE_EVENT = "blog:post:live";

/** What the feed reads of a post. */
export interface LivePost {
  id: string;
  slug: string;
  locale?: string | null;
  status: string;
}

const isPublic = (post: LivePost | null | undefined): post is LivePost =>
  post?.status === "published";

/**
 * What the feed says about a post that went from `before` to `after` (`null`: did not exist /
 * was deleted), or `null` to stay silent.
 */
export function livePostMessage(
  before: LivePost | null | undefined,
  after: LivePost | null | undefined,
): Record<string, unknown> | null {
  const at = new Date().toISOString();
  if (isPublic(after)) {
    const moved = isPublic(before) && before.slug !== after.slug;
    return {
      type: "post:changed",
      id: after.id,
      slug: after.slug,
      locale: after.locale ?? null,
      ...(moved ? { previousSlug: before.slug } : {}),
      at,
    };
  }
  if (isPublic(before)) {
    return {
      type: "post:gone",
      id: before.id,
      slug: before.slug,
      locale: before.locale ?? null,
      at,
    };
  }
  return null;
}

/** Announces a change of a post on the public feed, after commit. Never throws. */
export function announcePost(
  ctx: KonContext,
  before: LivePost | null | undefined,
  after: LivePost | null | undefined,
): void {
  const message = livePostMessage(before, after);
  if (!message) return;
  try {
    ctx.events.emit(LIVE_EVENT, message);
  } catch {
    // A host without events: the site's cache still expires on its own.
  }
}

/** The context the feed broadcasts through: the latest one the kon was built with. */
let feedCtx: KonContext | null = null;
let listening = false;

/** Relays `blog:post:live` to the public channel. Listening is registered once per process. */
export function wireLiveFeed(ctx: KonContext): void {
  feedCtx = ctx;
  if (listening || !ctx.events?.on) return;
  listening = true;
  ctx.events.on(LIVE_EVENT, (message) => {
    try {
      feedCtx?.realtime?.broadcast(PUBLISHED_CHANNEL, message);
    } catch {
      // A host without realtime.
    }
  });
}

/**
 * Who may listen to kon-blog's channels: anyone to the public feed, the team to the edit
 * locks (`lock:<post>`, and the presence room of the same name).
 */
export function blogChannelAuthorizer(
  rest: string,
  user: { id: string | null; role: string | null },
): boolean {
  if (rest === "published") return true;
  return (
    rest.startsWith("lock:") &&
    (user.role === "admin" || user.role === "editor")
  );
}
