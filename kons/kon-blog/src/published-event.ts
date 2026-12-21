/**
 * Kon Blog — what `blog:post:published` (and the test mail) carries
 * ============================================================================
 *
 * The post's row, and its body already drawn as HTML in `post.contentHtml`.
 *
 * Why: kon-newsletter mails a post when it is published, and it read the body from `contentHtml`
 * or `content`. The row has no `contentHtml`, and since migration 0012 the body lives in `blocks`
 * and `content` is empty, so the newsletter went out with no body. A listener should not have to
 * know how blocks are drawn: the blog draws them once, here, with the same renderer and
 * sanitizer that serve the post (`renderBlocks` + this kon's `sanitizeHtml`).
 *
 * 2.4.0: the row carries `access`, `emailMode` and `emailNewsletterId` (kon-newsletter honours
 * the last two), and `post.url` is its address on the public site (src/sites.ts). The event is
 * public (any kon may hear it), so a post that is not public travels as an anonymous reader sees
 * it (src/access.ts): its blocks and `contentHtml` stop at the first `paywall` block, with
 * `gated: true`. kon-newsletter mails such a post as its excerpt and a link.
 *
 * Every place that emits the event goes through `publishedEventFor`: create, update,
 * publish-post (routes.ts) and the scheduler (workflow.ts).
 */

import { renderBlocks } from "@kitsuden/shared";
import type { KonContext } from "@kitsuden/shared";

import { gatePost, isPublic } from "./access";
import { sanitizeBlocks, sanitizeHtml } from "./sanitize";
import { postUrl, publicSiteUrl } from "./sites";

export interface PublishedEvent<P> {
  postId: string;
  post: P & { contentHtml: string; url?: string; gated: boolean };
}

type EventPost = {
  id: string;
  blocks?: unknown;
  content?: unknown;
  access?: string | null;
  accessTierIds?: unknown;
  slug?: string | null;
};

export function publishedEvent<P extends EventPost>(post: P, url?: string): PublishedEvent<P> {
  // A post that is not public: what an anonymous reader sees, never the part behind the wall.
  const readable = gatePost(post as P & Record<string, unknown>, isPublic(post));
  const blocks = sanitizeBlocks(readable.blocks);
  const drawn = renderBlocks(blocks as never, { sanitizeHtml }).html;
  // An old HTML body still in `content` (none since 0012, but a row may predate it): after the
  // blocks, where the sites put it.
  const legacy = typeof readable.content === "string" ? sanitizeHtml(readable.content) : "";
  return {
    postId: post.id,
    post: { ...readable, ...(url ? { url } : {}), contentHtml: drawn + legacy },
  };
}

/** The event, with the post's public address. */
export async function publishedEventFor<P extends EventPost>(
  ctx: Pick<KonContext, "site" | "config">,
  post: P
): Promise<PublishedEvent<P>> {
  const url = post.slug ? postUrl(await publicSiteUrl(ctx), post.slug) : undefined;
  return publishedEvent(post, url);
}
