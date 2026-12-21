/**
 * kon-newsletter — the blog's posts by mail
 * ============================================================================
 *
 * Two events of kon-blog, followed without importing it (the payload is structural, below):
 *
 *   · `blog:post:published` → the post's campaign, once per post (the unique index on
 *     `nl_campaigns.post_id`: republishing, or two workers seeing one event, resends nothing).
 *   · `blog:post.email-test` → ONE copy of that mail to the address kon-blog took from the
 *     session of whoever asked. No campaign, delivery, subscriber or statistic is written.
 *
 * ── WHETHER A POST IS MAILED (kon-blog 2.4.0 `emailMode`) ──────────────────
 *
 *   · `null` or absent (every post before kon-blog 2.4.0): as before 1.5.0, mailed to the first
 *     newsletter only when `NEWSLETTER_AUTO_SEND=true`.
 *   · `web_and_email` / `email_only`: mailed, whatever `NEWSLETTER_AUTO_SEND` says: the writer
 *     asked for it on this post. To `emailNewsletterId` when set (it must exist and be active, or
 *     nothing is sent and the reason is logged: never a different list than the one chosen), else
 *     to the first newsletter. `email_only` is kon-blog's business (it keeps the post off the web).
 *   · `none`: never mailed.
 *
 * ── WHAT IS MAILED ──────────────────────────────────────────────────────────
 *
 * A public post: its body (`contentHtml`). A members or paid post: its excerpt and a link to it on
 * the site (`post.url`), never the body. Mailing the whole of a gated post only to the readers
 * who may read it is not done here: a campaign goes to a whole newsletter.
 */

import type { SentMessage } from "@kitsuden/kon-sdk";
import { eq } from "drizzle-orm";

import type { NewsletterDb } from "./newsletter.db";
import { nlCampaigns, nlNewsletters, type NlNewsletter } from "./newsletter.schema";

/** The minimum this kon needs from a post (kon-blog's `blog:post:published` payload). */
export interface BlogPostLike {
  id: string | number;
  title: string;
  slug?: string | null;
  excerpt?: string | null;
  content?: string | null;
  contentHtml?: string | null;
  /** kon-blog 2.4.0: public | members | paid. Absent = public (an older kon-blog). */
  access?: string | null;
  /** kon-blog 2.4.0: the body was cut at its paywall. */
  gated?: boolean | null;
  emailMode?: string | null;
  emailNewsletterId?: string | null;
  /** The post's address on the public site. */
  url?: string | null;
}

export type MailPlan = { send: false; reason: string } | { send: true; newsletterId: string | null };

/** The post out of an event payload (`{ post }` or the post itself), or null. */
export function postOf(payload: unknown): BlogPostLike | null {
  const raw = payload as { post?: BlogPostLike } | BlogPostLike | undefined;
  const post = (raw && typeof raw === "object" && "post" in raw ? raw.post : raw) as BlogPostLike | undefined;
  if (!post || typeof post !== "object" || !post.id || typeof post.title !== "string" || !post.title) return null;
  return post;
}

/** Whether a published post is mailed, and to which newsletter (`null` = the first one). */
export function mailPlan(post: BlogPostLike, autoSend: boolean): MailPlan {
  const mode = post.emailMode ?? null;
  if (mode === null) return autoSend ? { send: true, newsletterId: null } : { send: false, reason: "auto-send is off" };
  if (mode === "none") return { send: false, reason: "the post is not mailed (emailMode none)" };
  if (mode === "web_and_email" || mode === "email_only") {
    return { send: true, newsletterId: typeof post.emailNewsletterId === "string" ? post.emailNewsletterId : null };
  }
  return { send: false, reason: `unknown emailMode "${String(mode)}"` };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/** A post anyone may read. A post from a kon-blog older than 2.4.0 has no `access`: public. */
export function isPublicPost(post: BlogPostLike): boolean {
  return (post.access ?? "public") === "public" && post.gated !== true;
}

/**
 * The mail's HTML: the body of a public post; the excerpt and a link for one that is not (its
 * body is never mailed, even if a listener got it whole).
 */
export function mailHtml(post: BlogPostLike): string {
  if (isPublicPost(post)) return post.contentHtml ?? post.content ?? "";
  const excerpt = post.excerpt ? `<p>${escapeHtml(post.excerpt)}</p>` : "";
  const url = typeof post.url === "string" && /^https?:\/\//i.test(post.url) ? post.url : null;
  const link = url ? `<p><a href="${escapeHtml(url)}">Read the whole post on the site</a></p>` : "";
  return excerpt + link;
}

/**
 * The newsletter a post goes to: the one named (it must exist and be active), or the first one.
 * `null` when there is none.
 */
export async function pickNewsletter(db: NewsletterDb, id: string | null): Promise<NlNewsletter | null> {
  if (id === null) {
    const [first] = await db.select().from(nlNewsletters).limit(1);
    return first ?? null;
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const [named] = await db.select().from(nlNewsletters).where(eq(nlNewsletters.id, id)).limit(1);
  return named && named.active ? named : null;
}

export interface BlogMailDeps {
  logger: {
    info(m: string, meta?: Record<string, unknown>): void;
    warn(m: string, meta?: Record<string, unknown>): void;
  };
  /** Prepares and sends a campaign (prepareCampaign + sendCampaign in index.ts). */
  sendCampaign(campaignId: string): Promise<unknown>;
}

/**
 * The campaign of a published post. Returns the campaign id it created, or `null` (not mailed,
 * no newsletter, or already mailed).
 */
export async function mailPublishedPost(
  db: NewsletterDb,
  post: BlogPostLike,
  autoSend: boolean,
  deps: BlogMailDeps
): Promise<string | null> {
  const plan = mailPlan(post, autoSend);
  if (!plan.send) {
    if (post.emailMode != null) deps.logger.info("[Newsletter] Post not mailed", { postId: post.id, reason: plan.reason });
    return null;
  }

  const newsletter = await pickNewsletter(db, plan.newsletterId);
  if (!newsletter) {
    deps.logger.warn(
      plan.newsletterId
        ? "[Newsletter] The post's newsletter does not exist or is not active; not mailed"
        : "[Newsletter] Auto-send is active but no newsletter has been created",
      { postId: post.id, newsletterId: plan.newsletterId }
    );
    return null;
  }

  const [campaign] = await db
    .insert(nlCampaigns)
    .values({
      newsletterId: newsletter.id,
      postId: String(post.id),
      subject: post.title,
      previewText: post.excerpt ? post.excerpt.slice(0, 300) : undefined,
      html: mailHtml(post),
      status: "draft",
    })
    .onConflictDoNothing()
    .returning();

  // A campaign already existed for this post: it is a republication, not a premiere. It is not
  // resent.
  if (!campaign) {
    deps.logger.info("[Newsletter] The post already had a campaign; not resending", { postId: post.id });
    return null;
  }

  await deps.sendCampaign(campaign.id);
  return campaign.id;
}

/** What kon-blog's `blog:post.email-test` carries. */
export interface EmailTestRequest {
  to: string;
  post: BlogPostLike;
}

export function emailTestOf(payload: unknown): EmailTestRequest | null {
  const raw = payload as { to?: unknown; post?: unknown } | undefined;
  if (!raw || typeof raw !== "object") return null;
  const to = typeof raw.to === "string" ? raw.to.trim() : "";
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to) || to.length > 320) return null;
  const post = postOf(raw.post);
  return post ? { to, post } : null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "localhost";
  }
}

/**
 * The test copy: the mail a subscriber of the post's newsletter would get, to `to` only, marked
 * as a test, with no unsubscribe link (the address is not a subscriber) and no tracking.
 */
export function testMessage(
  request: EmailTestRequest,
  newsletter: NlNewsletter | null,
  options: { appUrl: string; from?: string }
): SentMessage {
  const from =
    newsletter?.fromEmail && newsletter?.fromName
      ? `${newsletter.fromName} <${newsletter.fromEmail}>`
      : (newsletter?.fromEmail ?? options.from ?? `no-reply@${hostOf(options.appUrl)}`);
  const note = `<p style="font-size:12px;color:#6b7280">Test copy${newsletter ? ` of ${escapeHtml(newsletter.name)}` : ""}: only you received it.</p>`;
  return {
    mailable: `newsletter.post-test:${String(request.post.id)}`,
    to: [request.to],
    from,
    cc: [],
    bcc: [],
    replyTo: newsletter?.replyTo ?? undefined,
    subject: `[Test] ${request.post.title}`,
    html: note + mailHtml(request.post),
    text: "",
    attachments: [],
    headers: {},
    locale: "en",
    tag: `post-test-${String(request.post.id)}`,
    sentAt: new Date().toISOString(),
  };
}

/** Sends the test copy through `send` (the bulk transport). Writes nothing. */
export async function sendTestCopy(
  db: NewsletterDb,
  request: EmailTestRequest,
  send: (message: SentMessage) => Promise<{ ok: boolean; error?: string }>,
  options: { appUrl: string; from?: string }
): Promise<{ ok: boolean; error?: string }> {
  const wanted = typeof request.post.emailNewsletterId === "string" ? request.post.emailNewsletterId : null;
  // The newsletter the post would go to, for its sender; the first one when it names none.
  const newsletter = (await pickNewsletter(db, wanted)) ?? (wanted ? await pickNewsletter(db, null) : null);
  return send(testMessage(request, newsletter, options));
}
