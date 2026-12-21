/**
 * The post's history and unsaved work ON THE SERVER (the kon's `src/editorial.ts`).
 *
 * The local draft (./autosave.svelte.ts) lives in one browser. These are the pieces that make the
 * same work reachable from another device, and that give a post a history any writer can go back
 * to. Pure functions: what travels in an autosave, and how a stored snapshot goes back into the
 * form.
 */
import { withTextBlock } from "./body-blocks";
import { buildPostBody, withGroupsInText, type PostForm } from "./post-body";

/** A revision or an autosave as the API lists it. */
export interface RevisionSummary {
  id: string;
  kind: "revision" | "autosave";
  savedBy: string | null;
  writer: { id: string; name: string; image: string | null } | null;
  title: string | null;
  words: number;
  createdAt: string;
}

export interface ServerAutosave {
  id: string;
  snapshot: Record<string, unknown>;
  savedAt: string;
  postUpdatedAt: string | null;
  /** The post was saved by someone else after this autosave started. */
  stale: boolean;
}

/**
 * The body of `PUT /api/blog/:id/autosave`: the editorial fields of the form, exactly as a save
 * would send them (same trimming, same SEO object), and nothing else. The API refuses a status,
 * a date or a relation in an autosave. Null when the form cannot build a body at all.
 */
export function autosaveBody(form: PostForm, loadedVersion: string | null): Record<string, unknown> | null {
  let body: Record<string, unknown>;
  try {
    // A draft status: an autosave carries no date, so a scheduled post without one must not throw.
    body = buildPostBody({ ...form, status: "draft" }, { postId: "autosave", loadedVersion: null, gameKonOn: false, gameIdsLoaded: false });
  } catch {
    return null;
  }
  const out: Record<string, unknown> = {
    title: body.title,
    content: body.content,
    excerpt: body.excerpt,
    blocks: body.blocks,
    layout: body.layout,
    seoOverrides: body.seoOverrides,
    featuredImageId: form.featuredImageId || null,
  };
  if (loadedVersion) out.baseUpdatedAt = loadedVersion;
  return out;
}

/** What identifies the content of an autosave body: two equal keys need no second request. */
export function autosaveKey(body: Record<string, unknown> | null): string {
  if (!body) return "";
  const { baseUpdatedAt: _base, ...content } = body;
  return JSON.stringify(content);
}

/**
 * The form with a stored snapshot (a revision or an autosave) written over it. Only the fields
 * a snapshot keeps move; status, slug, language, author, tags and the rest stay as they are.
 */
export function formWithSnapshot(form: PostForm, snapshot: Record<string, unknown>): PostForm {
  const next: PostForm = { ...form, seoOverrides: { ...form.seoOverrides } };
  if (typeof snapshot.title === "string") next.title = snapshot.title;
  if (typeof snapshot.content === "string") next.content = snapshot.content;
  else if (snapshot.content && typeof snapshot.content === "object") next.content = JSON.stringify(snapshot.content, null, 2);
  if (typeof snapshot.excerpt === "string") next.excerpt = snapshot.excerpt;
  else if (snapshot.excerpt === null) next.excerpt = "";
  if (Array.isArray(snapshot.blocks)) next.blocks = withTextBlock(snapshot.blocks);
  if (snapshot.layout === "tips" || snapshot.layout === "article") next.layout = snapshot.layout;
  if ("featuredImageId" in snapshot) {
    const id = typeof snapshot.featuredImageId === "string" ? snapshot.featuredImageId : "";
    if (id !== form.featuredImageId) {
      next.featuredImageId = id;
      // The snapshot keeps the id, not the address: the cover shows its id until the post reloads.
      next.featuredImageUrl = "";
    }
  }
  if (snapshot.seoOverrides && typeof snapshot.seoOverrides === "object") {
    next.seoOverrides = withGroupsInText(form.seoOverrides, snapshot.seoOverrides as Record<string, unknown>);
  }
  return next;
}

/** Whether a snapshot would change anything the form holds. */
export function snapshotDiffers(form: PostForm, snapshot: Record<string, unknown>): boolean {
  return autosaveKey(autosaveBody(form, null)) !== autosaveKey(autosaveBody(formWithSnapshot(form, snapshot), null));
}
