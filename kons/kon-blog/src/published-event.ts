/**
 * Kon Blog — what `blog:post:published` carries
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
 * Every place that emits the event goes through `publishedEvent`: create, update, publish-post
 * (routes.ts) and the scheduler (workflow.ts).
 */

import { renderBlocks } from "@kitsuden/shared";

import { sanitizeBlocks, sanitizeHtml } from "./sanitize";

export interface PublishedEvent<P> {
  postId: string;
  post: P & { contentHtml: string };
}

export function publishedEvent<P extends { id: string; blocks?: unknown; content?: unknown }>(post: P): PublishedEvent<P> {
  const blocks = sanitizeBlocks(post.blocks);
  const drawn = renderBlocks(blocks as never, { sanitizeHtml }).html;
  // An old HTML body still in `content` (none since 0012, but a row may predate it): after the
  // blocks, where the sites put it.
  const legacy = typeof post.content === "string" ? sanitizeHtml(post.content) : "";
  return { postId: post.id, post: { ...post, contentHtml: drawn + legacy } };
}
