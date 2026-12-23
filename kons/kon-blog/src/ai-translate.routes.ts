/**
 * Kon Blog — translate posts with AI (2.5.0): settings, one post, many posts in the background
 * ============================================================================
 *
 * On the site's own key, like kon-academy-lms 1.4.0: a site administrator picks the core agent
 * identity that translates and a daily limit of model calls (`PUT /ai/settings`). Every model call
 * goes through src/ai-translate.ts.
 *
 * ── WHAT THE AI MAY WRITE ──────────────────────────────────────────────────
 *
 * Nothing the AI writes is published, and no live row is overwritten:
 *
 *   · A language the post's translation group LACKS gets a new DRAFT post, made as
 *     `create-translation` makes one (same group, tags, games, categories, images; `translatedFromId`
 *     and `translatedFromAt` set), with its text translated. An editorial note on it says it was
 *     made by AI and with which agent, model and trace.
 *   · A language that HAS a version translated from this post (outdated or not): the post is not
 *     touched. The fresh translation is stored as the requester's AUTOSAVE of that post (the
 *     mechanism `save-autosave` uses), with a note saying so. The editor reviews it in the editor,
 *     saves it with `update-post`, then calls `mark-translation-current` as today. Someone who
 *     already has unsaved work on that post gets a 409: their work is never replaced.
 *
 * Every translation, single or bulk, is a row of `blog_ai_translations` with its provenance
 * (`generated`: agentId, provider, model, traceId, at): that row is what marks a post as AI-made.
 *
 * ── BULK ───────────────────────────────────────────────────────────────────
 *
 * `POST /ai/translation-jobs` takes post ids or a filter and a list of languages, plans every
 * post × language at once (what would be a new draft, a fresh translation, or nothing and why),
 * stores the plan and queues ONE core queue job per item on `blog:ai-translations`
 * (`ctx.queue`, docs/kons/queues.md). The core runs each job as the person or agent who asked,
 * in its own transaction; an item that fails is marked `failed` with the reason and the others go
 * on. `GET /ai/translation-jobs/:jobId` is the progress.
 */
import {
  defineOperation,
  definePolicy,
  isAgent,
  isUuid,
  messageOf,
  withSavepoint,
  type AnyOperation,
  type AuthzUser,
} from "@kitsuden/kon-sdk";
import { z } from "@kitsuden/kon-sdk/zod";
import type { KonContext, KonQueueJob } from "@kitsuden/shared";
import { agentSignature } from "@kitsuden/shared";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";

import { ASSIST_TASKS, ASSIST_TEXT_MAX, assistText } from "./ai-assist";
import { AiProblem, assertEngine, callsLeftToday, translateFields, useQuota, type TranslatableFields } from "./ai-translate";
import {
  blogAiJobs,
  blogAiSettings,
  blogAiTranslations,
  type AiTranslationKind,
  type BlogAiJob,
  type BlogAiSettings,
  type BlogAiTranslation,
} from "./ai-translate.schema";
import { isTeam } from "./blog.policy";
import { glossaryEntries } from "./glossary";
import { recordRevision, type EditorialDeps } from "./editorial";
import {
  blogPostNotes,
  blogPostRevisions,
  blogPosts,
  blogPostsToCategories,
  blogPostsToGames,
  blogPostsToTags,
} from "./schema";
import { ParamId } from "./schemas";
import { siteCondition } from "./sites";

type Db = KonContext["db"]["instance"];
type Post = typeof blogPosts.$inferSelect;

/** The queue the bulk items run on (the kon's own namespace, `blog:`). */
export const AI_TRANSLATION_QUEUE = "blog:ai-translations";
/** Posts one bulk request may name or match. */
export const MAX_SOURCES = 50;
/** Translations one bulk request may queue (posts × languages, skipped ones not counted). */
export const MAX_ITEMS = 100;
/** Languages one bulk request may ask for. */
export const MAX_LOCALES = 10;
/** A `running` item older than this is taken as stopped when its job is cancelled. */
const STUCK_MINUTES = 15;

const LOCALE = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'A language is a code like "es", "en" or "pt-BR"');
const servedDate = () => z.string().datetime({ offset: true });

// ═══════════════════════════════════════════════════════════════════════════
// POLICY
// ═══════════════════════════════════════════════════════════════════════════

/**
 * `blog_ai`: reading the settings and translating are the team's (as `isTeam` in blog.policy.ts);
 * choosing the agent and the limit is a human site administrator's: an agent runs on its own key
 * and budget. Registered with the operations, because `resetAuthz()` empties the registry.
 */
export function registerBlogAiPolicy(): void {
  definePolicy("blog_ai", {
    viewSettings: (u) => isTeam(u),
    configure: (u) => u?.role === "admin",
    translate: (u) => isTeam(u),
    // Writing help writes nothing: the team asks, the editor keeps what they want (ai-assist.ts).
    assist: (u) => isTeam(u),
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════

const Settings = z.object({
  translatorAgentId: z.string().nullable().describe("The core agent identity that translates; null = AI translation is off"),
  dailyLimit: z.number().int().describe("Model calls the blog may make a day (a long post takes several)"),
  updatedBy: z.string().nullable(),
  updatedAt: servedDate().nullable(),
});
const SettingsOut = z.object({
  settings: Settings,
  engine: z.boolean().describe("Whether this installation has an agent engine at all"),
  ready: z.boolean().describe("true = an engine and a chosen agent: translation can run"),
  callsLeftToday: z.number().int(),
  queue: z.boolean().describe("Whether this installation has a job queue (bulk translation needs it)"),
});
const SettingsBody = z
  .object({
    translatorAgentId: z.string().min(1).max(128).nullable().optional().describe("Core agent id; null turns AI translation off"),
    dailyLimit: z.number().int().min(0).max(100_000).optional().describe("Model calls a day (default 200)"),
  })
  .strict();

const Generated = z
  .object({ agentId: z.string(), provider: z.string(), model: z.string(), traceId: z.string(), at: z.string() })
  .nullable()
  .describe("Who made it: agent identity, provider, model, trace and when");

const TranslationRow = z.object({
  id: z.guid(),
  jobId: z.string().nullable(),
  sourcePostId: z.string().nullable(),
  targetLocale: z.string(),
  kind: z
    .enum(["draft", "autosave"])
    .describe("draft = a new draft post; autosave = a fresh translation kept as the requester's autosave of an existing one"),
  status: z.enum(["queued", "running", "done", "failed", "skipped", "cancelled"]),
  targetPostId: z.string().nullable().describe("The draft made, or the existing translation the autosave is on"),
  autosaveId: z.string().nullable(),
  error: z.string().nullable().describe("Why it failed or was skipped"),
  generated: Generated,
  calls: z.number().int().describe("Model calls it took"),
  requestedBy: z.string().nullable(),
  createdAt: servedDate(),
  startedAt: servedDate().nullable(),
  finishedAt: servedDate().nullable(),
});

const Counts = z.object({
  queued: z.number().int(),
  running: z.number().int(),
  done: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
  cancelled: z.number().int(),
});
const Job = z.object({
  id: z.guid(),
  requestedBy: z.string().nullable(),
  authorId: z.string().describe("The account new drafts are signed by"),
  locales: z.array(z.string()),
  total: z.number().int(),
  createdAt: servedDate(),
  cancelledAt: servedDate().nullable(),
  finished: z.boolean().describe("true = no item is queued or running"),
  finishedAt: servedDate().nullable(),
  counts: Counts,
});
const JobOut = z.object({ job: Job, items: z.array(TranslationRow) });
const JobStarted = JobOut.extend({
  notFound: z.array(z.string()).describe("Ids of postIds that are no post"),
});
const JobList = z.object({
  docs: z.array(Job),
  limit: z.number().int(),
  offset: z.number().int(),
  hasMore: z.boolean(),
});
const TranslationList = z.object({
  docs: z.array(TranslationRow),
  limit: z.number().int(),
  offset: z.number().int(),
  hasMore: z.boolean(),
});

const ParamJob = z.object({ jobId: z.string().describe("Job id (uuid; anything else is a 404)") });
const PageQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20).describe("1-100, default 20"),
    offset: z.coerce.number().int().min(0).default(0).describe("Rows to skip"),
  })
  .strict();

const authorField = z
  .string()
  .optional()
  .describe("Account that signs new drafts. Default: the caller's account. Required for an agent without a signer");

const TranslateBody = z
  .object({
    locale: LOCALE.describe("The language to translate into"),
    authorId: authorField,
  })
  .strict();

const JobBody = z
  .object({
    postIds: z.array(z.guid()).min(1).max(MAX_SOURCES).optional().describe(`The posts to translate (at most ${MAX_SOURCES})`),
    filter: z
      .object({
        status: z.enum(["draft", "published", "scheduled", "archived", "all"]).optional().describe("Default all"),
        locale: LOCALE.optional().describe("Only posts written in this language"),
        collection: z.string().max(200).optional().describe("Only the posts of that site (a kon-games collection slug), as list-posts"),
        withoutCollection: z.boolean().optional().describe("Also (or, without collection, only) the hub's posts"),
      })
      .strict()
      .optional()
      .describe(`Instead of postIds: the originals (posts that are not themselves translations) that match; at most ${MAX_SOURCES}`),
    locales: z.array(LOCALE).min(1).max(MAX_LOCALES).describe("The languages to translate into"),
    includeCurrent: z
      .boolean()
      .optional()
      .describe("Default false: an existing translation that is up to date is skipped; true translates it again (into an autosave)"),
    authorId: authorField,
  })
  .strict()
  .refine((b) => Boolean(b.postIds) !== Boolean(b.filter), "Send postIds or filter, one of the two");

const AssistBody = z
  .object({
    task: z
      .enum(ASSIST_TASKS)
      .describe("shorten, lengthen or proofread the text; or propose seo-title, excerpt or meta-description suggestions for it"),
    text: z.string().min(1).max(ASSIST_TEXT_MAX).describe(`The text to work on (Markdown or HTML), at most ${ASSIST_TEXT_MAX} characters; for suggestions, the article's text`),
    locale: LOCALE.describe("The text's language: the answer is in it"),
    title: z.string().max(500).optional().describe("The article's title, as context"),
    postId: z.guid().optional().describe("The post the text is from: the glossaries of its games go along"),
    gameIds: z.array(z.guid()).max(10).optional().describe("Instead of postId (a post not saved yet): the games whose glossaries go along"),
  })
  .strict();

const AssistResult = z.object({
  task: z.enum(ASSIST_TASKS),
  result: z.string().nullable().describe("shorten, lengthen, proofread: the rewritten text; null for suggestions"),
  suggestions: z.array(z.string()).describe("seo-title, excerpt, meta-description: up to 3 proposals; empty for rewrites"),
  glossaryTerms: z.number().int().describe("Terms of the games' glossaries that were given to the model"),
  generated: Generated,
});

const TranslateResult = z.object({
  translation: TranslationRow,
  post: z.record(z.string(), z.unknown()).nullable().describe("The new draft (kind draft)"),
  autosave: z
    .object({ id: z.guid(), postId: z.guid() })
    .nullable()
    .describe("The autosave written (kind autosave): read it with get-autosave, as the caller"),
});

const AI_ERRORS = ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT", "KITSUDEN_E_BAD_GATEWAY"] as const;
const AI_NOTE =
  " Uses the blog's AI (the agent chosen in PUT /api/blog/ai/settings, on the site's own key): 409 with no agent engine or no agent chosen, 429 past today's limit of model calls, 502 when the model's answer is not usable (nothing is written), 422 when a filter stopped it.";

// ═══════════════════════════════════════════════════════════════════════════
// THE WORK, shared by the operations and the queue handler
// ═══════════════════════════════════════════════════════════════════════════

const DEFAULT_SETTINGS: BlogAiSettings = {
  id: "blog",
  translatorAgentId: null,
  dailyLimit: 200,
  updatedBy: null,
  updatedAt: null,
};

/** What would translating `source` into `locale` do. */
type Plan =
  | { kind: "draft" }
  | { kind: "autosave"; target: Post; outdated: boolean }
  | { skip: string; code: "same_locale" | "other_source"; existingId?: string };

function fieldsOf(post: Post): TranslatableFields {
  return {
    title: post.title,
    excerpt: post.excerpt,
    blufText: post.blufText,
    faqData: post.faqData,
    metaTitle: post.metaTitle,
    metaDescription: post.metaDescription,
    seoOverrides: post.seoOverrides,
    blocks: post.blocks ?? [],
  };
}

function translationOut(row: BlogAiTranslation) {
  return {
    id: row.id,
    jobId: row.jobId ?? null,
    sourcePostId: row.sourcePostId ?? null,
    targetLocale: row.targetLocale,
    kind: row.kind,
    status: row.status,
    targetPostId: row.targetPostId ?? null,
    autosaveId: row.autosaveId ?? null,
    error: row.error ?? null,
    generated: row.generated ?? null,
    calls: row.calls,
    requestedBy: row.requestedBy ?? null,
    createdAt: row.createdAt,
    startedAt: row.startedAt ?? null,
    finishedAt: row.finishedAt ?? null,
  };
}

/** The pieces of translation work: the operations and the queue handler use the same ones. */
export function aiTranslationWork(ctx: KonContext) {
  const db: Db = ctx.db.instance;

  async function settingsOf(): Promise<BlogAiSettings> {
    const [row] = await db.select().from(blogAiSettings).where(eq(blogAiSettings.id, "blog")).limit(1);
    return row ?? DEFAULT_SETTINGS;
  }

  /** The quota, in its own short transaction (see useQuota). */
  const quotaOf = (limit: number) => (calls: number) =>
    ctx.db.background
      ? ctx.db.background(() => useQuota(ctx.db.instance, limit, calls))
      : useQuota(db, limit, calls);

  async function postById(id: string | null | undefined): Promise<Post | null> {
    if (!id || !isUuid(id)) return null;
    const [post] = await db.select().from(blogPosts).where(eq(blogPosts.id, id)).limit(1);
    return post ?? null;
  }

  async function planFor(source: Post, locale: string): Promise<Plan> {
    if (locale === source.locale) return { skip: `The post is already in «${locale}»`, code: "same_locale" };
    if (!source.translationGroupId) return { kind: "draft" };
    const [member] = await db
      .select()
      .from(blogPosts)
      .where(
        and(eq(blogPosts.translationGroupId, source.translationGroupId), eq(blogPosts.locale, locale), ne(blogPosts.id, source.id))
      )
      .limit(1);
    if (!member) return { kind: "draft" };
    if (member.translatedFromId !== source.id) {
      return {
        skip: `The «${locale}» version (${member.id}) was not translated from this post: translate from ${member.translatedFromId ?? "it, it is an original"} instead`,
        code: "other_source",
        existingId: member.id,
      };
    }
    // Outdated as list-translations says it: the original has a newer revision than the translation knows.
    const [latest] = await db
      .select({ at: blogPostRevisions.createdAt })
      .from(blogPostRevisions)
      .where(and(eq(blogPostRevisions.postId, source.id), eq(blogPostRevisions.kind, "revision")))
      .orderBy(desc(blogPostRevisions.createdAt))
      .limit(1);
    const known = member.translatedFromAt ? new Date(member.translatedFromAt).getTime() : 0;
    const outdated = !!latest?.at && new Date(latest.at).getTime() > known;
    return { kind: "autosave", target: member, outdated };
  }

  async function hasAutosave(postId: string, who: string): Promise<boolean> {
    const [row] = await db
      .select({ id: blogPostRevisions.id })
      .from(blogPostRevisions)
      .where(and(eq(blogPostRevisions.postId, postId), eq(blogPostRevisions.kind, "autosave"), eq(blogPostRevisions.savedBy, who)))
      .limit(1);
    return !!row;
  }

  const unsavedWork = (postId: string) =>
    new AiProblem(
      409,
      "You have unsaved work (an autosave) on that translation: save or discard it first, so the AI translation does not replace it",
      { code: "unsaved_work", existingId: postId }
    );

  const provenance = (g: { agentId: string; model: string; traceId: string } | null) =>
    g ? `agent ${g.agentId}, model ${g.model}, trace ${g.traceId}` : "no text to translate";

  /**
   * Translates `source` into `locale` as `plan` says and writes the result: a draft post, or an
   * autosave of the existing translation. Never touches a live row. Throws AiProblem.
   */
  async function execute(args: {
    source: Post;
    locale: string;
    plan: Exclude<Plan, { skip: string }>;
    requestedBy: string | null;
    authorId: string | null;
    settings: BlogAiSettings;
  }): Promise<{
    kind: AiTranslationKind;
    targetPostId: string;
    autosaveId: string | null;
    generated: BlogAiTranslation["generated"];
    calls: number;
    post: Post | null;
  }> {
    const { source, locale, plan, requestedBy, authorId, settings } = args;
    assertEngine(ctx, settings.translatorAgentId);

    // Checks before the model runs, so a call that could not be written is not paid for.
    let slug = "";
    if (plan.kind === "autosave") {
      if (!requestedBy) throw new AiProblem(409, "An autosave needs the account or agent that asked for it");
      if (await hasAutosave(plan.target.id, requestedBy)) throw unsavedWork(plan.target.id);
    } else {
      if (!authorId) throw new AiProblem(409, "A new draft needs an author: send authorId");
      slug = `${source.slug}-${locale.toLowerCase()}`;
      const [taken] = await db.select({ id: blogPosts.id }).from(blogPosts).where(eq(blogPosts.slug, slug)).limit(1);
      if (taken) throw new AiProblem(409, `The slug «${slug}» is taken`, { code: "slug_taken", existingId: taken.id });
    }

    const translated = await translateFields(ctx, {
      agentId: settings.translatorAgentId,
      from: source.locale,
      to: locale,
      fields: fieldsOf(source),
      takeQuota: quotaOf(settings.dailyLimit),
      glossary: await glossaryEntries(db, { postId: source.id }),
    });
    const t = translated.fields;
    const g = translated.generated;

    if (plan.kind === "autosave") {
      const target = plan.target;
      const autosaveId = await withSavepoint(async () => {
        // Again, inside the write: the writer may have autosaved while the model answered.
        if (await hasAutosave(target.id, requestedBy!)) throw unsavedWork(target.id);
        const [row] = await db
          .insert(blogPostRevisions)
          .values({
            postId: target.id,
            kind: "autosave",
            savedBy: requestedBy,
            // Only the fields an autosave carries (save-autosave's): applying it is an ordinary save.
            snapshot: {
              title: t.title,
              excerpt: t.excerpt,
              blufText: t.blufText,
              faqData: t.faqData,
              metaTitle: t.metaTitle,
              metaDescription: t.metaDescription,
              seoOverrides: t.seoOverrides,
              blocks: t.blocks,
            },
            postUpdatedAt: target.updatedAt,
          })
          .returning({ id: blogPostRevisions.id });
        await db.insert(blogPostNotes).values({
          postId: target.id,
          authorId: requestedBy,
          body:
            `AI translation from «${source.title}» (${source.locale} → ${locale}) is waiting in the autosave of ${requestedBy}: review it in the editor, save it, then mark the translation as current. ` +
            `Nothing was changed on this post (${provenance(g)}).`,
        });
        return row!.id as string;
      });
      ctx.logger.info("Blog AI translation kept as an autosave", { postId: target.id, from: source.id, locale });
      return { kind: "autosave", targetPostId: target.id, autosaveId, generated: g, calls: translated.calls, post: null };
    }

    const groupId = source.translationGroupId ?? source.id;
    let created: Post;
    try {
      created = await withSavepoint(async () => {
        // The original joins the group WITHOUT moving its `updatedAt` (as create-translation does).
        if (!source.translationGroupId) {
          await db.update(blogPosts).set({ translationGroupId: groupId }).where(eq(blogPosts.id, source.id));
        }
        const [row] = await db
          .insert(blogPosts)
          .values({
            title: t.title,
            slug,
            content: source.content,
            excerpt: t.excerpt,
            blufText: t.blufText,
            faqData: t.faqData,
            metaTitle: t.metaTitle,
            metaDescription: t.metaDescription,
            blocks: (t.blocks as unknown[]) ?? [],
            seoOverrides: t.seoOverrides,
            status: "draft",
            authorId: authorId!,
            featuredImageId: source.featuredImageId,
            featuredImageFocalPoint: source.featuredImageFocalPoint,
            ogImageId: source.ogImageId,
            layout: source.layout,
            commentsEnabled: source.commentsEnabled,
            access: source.access,
            accessTierIds: source.accessTierIds,
            gamePatch: source.gamePatch,
            locale,
            translationGroupId: groupId,
            translatedFromId: source.id,
            translatedFromAt: new Date(),
          })
          .returning();
        const tags = await db.select({ tagId: blogPostsToTags.tagId }).from(blogPostsToTags).where(eq(blogPostsToTags.postId, source.id));
        if (tags.length) await db.insert(blogPostsToTags).values(tags.map((x: { tagId: string }) => ({ postId: row.id, tagId: x.tagId })));
        const games = await db
          .select({ gameId: blogPostsToGames.gameId, position: blogPostsToGames.position })
          .from(blogPostsToGames)
          .where(eq(blogPostsToGames.postId, source.id));
        if (games.length) {
          await db
            .insert(blogPostsToGames)
            .values(games.map((x: { gameId: string; position: number }) => ({ postId: row.id, gameId: x.gameId, position: x.position })));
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
        await db.insert(blogPostNotes).values({
          postId: row.id,
          authorId: requestedBy,
          body: `Translated with AI from «${source.title}» (${source.locale} → ${locale}); ${provenance(g)}. A draft: review it before publishing.`,
        });
        return row as Post;
      });
    } catch (err) {
      if (err instanceof AiProblem) throw err;
      if (messageOf(err)?.includes("unique")) {
        throw new AiProblem(409, `The group already has a post in «${locale}», or the slug «${slug}» is taken`, { code: "exists" });
      }
      throw err;
    }
    await recordRevision(ctx, { before: null, after: created, savedBy: requestedBy });
    ctx.events.emit("blog:post:created", { postId: created.id, title: created.title });
    await ctx.cache.invalidate("blog:list:*");
    await ctx.cache.invalidate(`blog:post:${source.id}`);
    ctx.logger.info("Blog AI translation created as a draft", { postId: created.id, from: source.id, locale });
    return { kind: "draft", targetPostId: created.id, autosaveId: null, generated: g, calls: translated.calls, post: created };
  }

  async function jobOut(job: BlogAiJob) {
    const items: BlogAiTranslation[] = await db
      .select()
      .from(blogAiTranslations)
      .where(eq(blogAiTranslations.jobId, job.id))
      .orderBy(asc(blogAiTranslations.createdAt), asc(blogAiTranslations.id));
    const counts = { queued: 0, running: 0, done: 0, failed: 0, skipped: 0, cancelled: 0 };
    let last = 0;
    for (const i of items) {
      counts[i.status] += 1;
      if (i.finishedAt) last = Math.max(last, new Date(i.finishedAt).getTime());
    }
    const finished = counts.queued + counts.running === 0;
    return {
      job: {
        id: job.id,
        requestedBy: job.requestedBy ?? null,
        authorId: job.authorId,
        locales: job.locales,
        total: job.total,
        createdAt: job.createdAt,
        cancelledAt: job.cancelledAt ?? null,
        finished,
        finishedAt: finished ? (last ? new Date(last) : (job.cancelledAt ?? job.createdAt)) : null,
        counts,
      },
      items: items.map(translationOut),
    };
  }

  return { db, settingsOf, quotaOf, postById, planFor, execute, jobOut };
}

// ═══════════════════════════════════════════════════════════════════════════
// THE QUEUE HANDLER
// ═══════════════════════════════════════════════════════════════════════════

/**
 * One bulk item. Idempotent: an item that is not `queued` (done, failed, cancelled, or taken by
 * another run) is left alone. A failure is written on the item and the handler returns normally,
 * so the queue does not retry a call that was already paid for; the work runs in a savepoint so a
 * database error leaves the transaction alive to record it.
 */
export async function processAiTranslationItem(ctx: KonContext, job: KonQueueJob<{ itemId?: string }>): Promise<void> {
  const work = aiTranslationWork(ctx);
  const { db } = work;
  const itemId = job.payload?.itemId;
  if (!itemId || !isUuid(itemId)) return;
  const [item] = await db.select().from(blogAiTranslations).where(eq(blogAiTranslations.id, itemId)).limit(1);
  if (!item || item.status !== "queued" || !item.jobId) return;
  const [jobRow] = await db.select().from(blogAiJobs).where(eq(blogAiJobs.id, item.jobId)).limit(1);

  const finish = (fields: Partial<BlogAiTranslation>) =>
    db
      .update(blogAiTranslations)
      .set({ ...fields, finishedAt: new Date() })
      .where(eq(blogAiTranslations.id, item.id));

  if (!jobRow || jobRow.cancelledAt) {
    await finish({ status: "cancelled" });
    return;
  }
  // The core re-reads who asked before running the job; this is the blog's own rule on top.
  const actor = job.actor as AuthzUser | null;
  if (!actor?.id || !isTeam(actor)) {
    await finish({ status: "failed", error: "Whoever asked for this translation may no longer translate posts" });
    return;
  }

  await db.update(blogAiTranslations).set({ status: "running", startedAt: new Date() }).where(eq(blogAiTranslations.id, item.id));
  try {
    const result = await withSavepoint(async () => {
      const source = await work.postById(item.sourcePostId);
      if (!source) throw new AiProblem(404, "The post no longer exists");
      const plan = await work.planFor(source, item.targetLocale);
      if ("skip" in plan) throw new AiProblem(409, plan.skip);
      return work.execute({
        source,
        locale: item.targetLocale,
        plan,
        requestedBy: actor.id ?? null,
        authorId: jobRow.authorId,
        settings: await work.settingsOf(),
      });
    });
    await finish({
      status: "done",
      kind: result.kind,
      targetPostId: result.targetPostId,
      autosaveId: result.autosaveId,
      generated: result.generated,
      calls: result.calls,
      error: null,
    });
  } catch (err) {
    const error = err instanceof AiProblem ? err.message : `Unexpected error: ${messageOf(err) ?? String(err)}`;
    if (!(err instanceof AiProblem)) ctx.logger.warn("[Blog] AI translation item failed", { itemId, error });
    await finish({ status: "failed", error: error.slice(0, 1000) });
  }
}

/** Registers the bulk queue's handler (onStartup). Without a queue, bulk translation answers 409. */
export function registerBlogAiQueue(ctx: KonContext): void {
  try {
    ctx.queue?.handle<{ itemId?: string }>(AI_TRANSLATION_QUEUE, (job) => processAiTranslationItem(ctx, job), {
      concurrency: 2,
    });
  } catch (err) {
    // A refused queue costs bulk translation, never the blog's startup.
    ctx.logger.warn("[Blog] The AI translation queue could not be registered", { error: messageOf(err) });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// OPERATIONS
// ═══════════════════════════════════════════════════════════════════════════

/** Turns an AiProblem into its JSON answer; anything else goes on to the host. */
async function guarded(c: { json: (b: unknown, s: number) => Response }, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AiProblem) return c.json({ error: err.message, ...err.extra }, err.status);
    throw err;
  }
}

/** The author of new drafts, by create-translation's rule; a Response when it is refused. */
async function authorFor(
  deps: EditorialDeps,
  c: { json: (b: unknown, s: number) => Response },
  user: AuthzUser | null,
  requested: string | undefined
): Promise<string | Response> {
  const signature = agentSignature(user, requested, "requested");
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
          ? "An agent key must send authorId: the id of an existing account the translations are written for."
          : "That author does not exist",
      },
      400
    );
  }
  return author;
}

/** The literal paths (`/ai/...`): `routes.ts` declares them BEFORE `/:id`. */
export function aiLiteralOperations(ctx: KonContext, deps: EditorialDeps): AnyOperation[] {
  registerBlogAiPolicy();
  const work = aiTranslationWork(ctx);
  const { db } = work;
  const ops: AnyOperation[] = [];

  ops.push(
    defineOperation({
      id: "get-ai-settings",
      method: "GET",
      route: "/ai/settings",
      summary: "The blog's AI translation settings",
      description:
        "Which core agent identity translates posts and the daily limit of model calls; `ready` says whether translation can run (an agent engine and a chosen agent), `queue` whether bulk translation can, and `callsLeftToday` how many calls remain. The model and its key are the chosen agent's (the panel's Secrets).",
      access: "session",
      permission: { policy: { resource: "blog_ai", action: "viewSettings" } },
      output: { schema: SettingsOut },
      handle: async (_input, { c }) => {
        const settings = await work.settingsOf();
        return c.json({
          settings: {
            translatorAgentId: settings.translatorAgentId ?? null,
            dailyLimit: settings.dailyLimit,
            updatedBy: settings.updatedBy ?? null,
            updatedAt: settings.updatedAt ?? null,
          },
          engine: Boolean(ctx.agents),
          ready: Boolean(ctx.agents && settings.translatorAgentId),
          callsLeftToday: await callsLeftToday(db, settings.dailyLimit),
          queue: Boolean(ctx.queue),
        });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "update-ai-settings",
      method: "PUT",
      route: "/ai/settings",
      summary: "Choose the agent that translates posts, and the daily limit",
      description:
        "Sets the core agent identity the blog's AI translation runs as (`translatorAgentId`; null turns it off) and how many model calls a day it may make (`dailyLimit`, 0 to 100000, default 200). A site administrator (a person) only: an agent runs on its own key and budget.",
      access: "session",
      permission: { policy: { resource: "blog_ai", action: "configure" } },
      mcp: { exclude: "Choosing which agent and key the site's AI spends on is a site administrator's decision, made in the panel" },
      input: { body: SettingsBody },
      output: { schema: SettingsOut },
      handle: async (input, { c }) => {
        const user = deps.userOf(c);
        // `admin` scopes reach the policy route too: only a human administrator chooses.
        if (user?.role !== "admin") {
          return c.json({ error: "Forbidden", message: "Only a site administrator chooses the blog's AI agent" }, 403);
        }
        const values = {
          ...(input.body.translatorAgentId !== undefined ? { translatorAgentId: input.body.translatorAgentId } : {}),
          ...(input.body.dailyLimit !== undefined ? { dailyLimit: input.body.dailyLimit } : {}),
          updatedBy: user.id ?? null,
          updatedAt: new Date(),
        };
        const [row] = await db
          .insert(blogAiSettings)
          .values({ id: "blog", ...values })
          .onConflictDoUpdate({ target: blogAiSettings.id, set: values })
          .returning();
        return c.json({
          settings: {
            translatorAgentId: row.translatorAgentId ?? null,
            dailyLimit: row.dailyLimit,
            updatedBy: row.updatedBy ?? null,
            updatedAt: row.updatedAt ?? null,
          },
          engine: Boolean(ctx.agents),
          ready: Boolean(ctx.agents && row.translatorAgentId),
          callsLeftToday: await callsLeftToday(db, row.dailyLimit),
          queue: Boolean(ctx.queue),
        });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "assist-with-ai",
      method: "POST",
      route: "/ai/assist",
      summary: "Help with a piece of text: shorten, lengthen, proofread, or propose a title, excerpt or description",
      description:
        "Runs one writing task on `text` with the blog's AI and returns the answer WITHOUT writing anything: the editor decides what to keep. `shorten`, `lengthen` (develops what the text says, adds no facts) and `proofread` (spelling, grammar, punctuation only) return `result`; `seo-title` (≤60 characters), `excerpt` (≤300) and `meta-description` (≤160) return up to 3 `suggestions`. With `postId` (or `gameIds`) the glossaries of those games go along: names that are never translated and official names. An answer that adds a link the text did not have is refused (502). One model call, counted against the daily limit." +
        AI_NOTE,
      access: "session",
      permission: { policy: { resource: "blog_ai", action: "assist" } },
      cost: 2,
      input: { body: AssistBody },
      output: { schema: AssistResult },
      errors: [...AI_ERRORS],
      handle: async (input, { c }) =>
        guarded(c, async () => {
          const body = input.body;
          const settings = await work.settingsOf();
          assertEngine(ctx, settings.translatorAgentId);
          const glossary = await glossaryEntries(db, body.postId ? { postId: body.postId } : { gameIds: body.gameIds });
          const answer = await assistText(ctx, {
            agentId: settings.translatorAgentId,
            task: body.task,
            text: body.text,
            locale: body.locale,
            title: body.title ?? null,
            glossary,
            takeQuota: work.quotaOf(settings.dailyLimit),
          });
          return c.json(answer);
        }),
    })
  );

  ops.push(
    defineOperation({
      id: "start-ai-translation-job",
      method: "POST",
      route: "/ai/translation-jobs",
      summary: "Translate many posts with AI, in the background",
      description:
        `Plans every post × language at once and queues the work: \`postIds\` (at most ${MAX_SOURCES}) or a \`filter\` (the originals that match, at most ${MAX_SOURCES}), and \`locales\` (at most ${MAX_LOCALES}). For each pair: a language the post's group lacks becomes a new DRAFT post; a version translated from that post that is outdated gets a fresh translation in the caller's AUTOSAVE of it (the post is not touched; \`includeCurrent: true\` also redoes up-to-date ones); the post's own language, an up-to-date version, or a version translated from another post is \`skipped\` with the reason. At most ${MAX_ITEMS} translations per request (400 above), and no more than the model calls left today (429). Answers 202 with the job and its items; follow it with get-ai-translation-job. A failed item says why and never stops the others. Nothing is published. 409 without a job queue.` +
        AI_NOTE,
      access: "session",
      permission: { policy: { resource: "blog_ai", action: "translate" } },
      // It spends the site's AI budget on up to 100 posts: for an agent, a person approves it.
      sensitive: true,
      cost: 10,
      input: { body: JobBody },
      output: { status: 202, schema: JobStarted },
      errors: [...AI_ERRORS],
      handle: async (input, { c }) =>
        guarded(c, async () => {
          const user = deps.userOf(c);
          const body = input.body;
          const settings = await work.settingsOf();
          assertEngine(ctx, settings.translatorAgentId);
          if (!ctx.queue) {
            throw new AiProblem(409, "This installation has no job queue for kons: translate one post at a time (POST /api/blog/:id/ai-translations)");
          }
          if (!user?.id) return c.json({ error: "Unauthorized", message: "Session required" }, 401);
          const author = await authorFor(deps, c, user, body.authorId);
          if (author instanceof Response) return author;

          // The posts.
          let sources: Post[];
          let notFound: string[] = [];
          if (body.postIds) {
            const ids = [...new Set(body.postIds)];
            sources = await db.select().from(blogPosts).where(inArray(blogPosts.id, ids));
            const found = new Set(sources.map((p) => p.id));
            notFound = ids.filter((id) => !found.has(id));
            const order = new Map(ids.map((id, i) => [id, i]));
            sources.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
          } else {
            const f = body.filter!;
            const conditions: SQL[] = [isNull(blogPosts.translatedFromId)];
            if (f.status && f.status !== "all") conditions.push(eq(blogPosts.status, f.status));
            if (f.locale) conditions.push(eq(blogPosts.locale, f.locale));
            const site = await siteCondition(db, sql`${blogPosts.id}`, f.collection, f.withoutCollection === true);
            if (site) conditions.push(site);
            sources = await db
              .select()
              .from(blogPosts)
              .where(and(...conditions))
              .orderBy(desc(blogPosts.updatedAt), asc(blogPosts.id))
              .limit(MAX_SOURCES + 1);
            if (sources.length > MAX_SOURCES) {
              return c.json(
                { error: "Validation failed", field: "filter", message: `The filter matches more than ${MAX_SOURCES} posts: narrow it, or send postIds` },
                400
              );
            }
          }

          // The plan.
          const locales = [...new Set(body.locales)];
          type Planned = typeof blogAiTranslations.$inferInsert;
          const planned: Planned[] = [];
          for (const source of sources) {
            for (const locale of locales) {
              const plan = await work.planFor(source, locale);
              const base = { sourcePostId: source.id, targetLocale: locale, requestedBy: user.id };
              if ("skip" in plan) {
                planned.push({ ...base, kind: plan.code === "same_locale" ? "draft" : "autosave", status: "skipped", targetPostId: plan.existingId ?? null, error: plan.skip });
              } else if (plan.kind === "autosave" && !plan.outdated && !body.includeCurrent) {
                planned.push({ ...base, kind: "autosave", status: "skipped", targetPostId: plan.target.id, error: "Already up to date with the original (includeCurrent: true translates it again)" });
              } else {
                planned.push({ ...base, kind: plan.kind, status: "queued", targetPostId: plan.kind === "autosave" ? plan.target.id : null });
              }
            }
          }
          const queued = planned.filter((p) => p.status === "queued");
          if (queued.length > MAX_ITEMS) {
            return c.json(
              { error: "Validation failed", field: "locales", message: `That is ${queued.length} translations: at most ${MAX_ITEMS} per request` },
              400
            );
          }
          const left = await callsLeftToday(db, settings.dailyLimit);
          if (queued.length > left) {
            return c.json(
              { error: "Too many requests", message: `That is ${queued.length} translations and the blog has ${left} AI calls left today`, callsLeft: left },
              429
            );
          }

          const job = await withSavepoint(async () => {
            const [row] = await db
              .insert(blogAiJobs)
              .values({ requestedBy: user.id ?? null, authorId: author, locales, total: planned.length })
              .returning();
            if (planned.length) {
              const items = await db
                .insert(blogAiTranslations)
                .values(planned.map((p) => ({ ...p, jobId: row.id })))
                .returning({ id: blogAiTranslations.id, status: blogAiTranslations.status });
              // Queued in the request's transaction: no job without its rows, no rows without their job.
              for (const item of items) {
                if (item.status !== "queued") continue;
                await ctx.queue!.add(AI_TRANSLATION_QUEUE, "translate", { itemId: item.id }, {
                  reason: "kon-blog: translate a post with AI",
                  attempts: 2,
                  dedupeKey: `blog-ai-translation:${item.id}`,
                });
              }
            }
            return row as BlogAiJob;
          });
          ctx.logger.info("Blog AI translation job queued", { jobId: job.id, items: queued.length, total: planned.length });
          return c.json({ ...(await work.jobOut(job)), notFound }, 202);
        }),
    })
  );

  ops.push(
    defineOperation({
      id: "list-ai-translation-jobs",
      method: "GET",
      route: "/ai/translation-jobs",
      summary: "The bulk AI translation jobs, newest first",
      description: "Each job with its languages, how many items are queued, running, done, failed, skipped or cancelled, and whether it is finished. Read one with get-ai-translation-job for its items.",
      access: "session",
      permission: { policy: { resource: "blog_ai", action: "translate" } },
      input: { query: PageQuery },
      output: { schema: JobList },
      handle: async (input, { c }) => {
        const { limit, offset } = input.query;
        const rows: BlogAiJob[] = await db
          .select()
          .from(blogAiJobs)
          .orderBy(desc(blogAiJobs.createdAt), desc(blogAiJobs.id))
          .limit(limit + 1)
          .offset(offset);
        const docs = [];
        for (const row of rows.slice(0, limit)) docs.push((await work.jobOut(row)).job);
        return c.json({ docs, limit, offset, hasMore: rows.length > limit });
      },
    })
  );

  ops.push(
    defineOperation({
      id: "get-ai-translation-job",
      method: "GET",
      route: "/ai/translation-jobs/:jobId",
      summary: "The progress of a bulk AI translation",
      description:
        "The job, its counts and every item: the post, the language, `kind` (draft or autosave), `status`, the post written (`targetPostId`), the autosave (`autosaveId`), why it failed or was skipped (`error`) and who made it (`generated`: agent, provider, model, trace).",
      access: "session",
      permission: { policy: { resource: "blog_ai", action: "translate" } },
      input: { params: ParamJob },
      output: { schema: JobOut },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        if (!isUuid(input.params.jobId)) return c.json({ error: "Job not found" }, 404);
        const [job] = await db.select().from(blogAiJobs).where(eq(blogAiJobs.id, input.params.jobId)).limit(1);
        if (!job) return c.json({ error: "Job not found" }, 404);
        return c.json(await work.jobOut(job));
      },
    })
  );

  ops.push(
    defineOperation({
      id: "cancel-ai-translation-job",
      method: "POST",
      route: "/ai/translation-jobs/:jobId/cancel",
      summary: "Stop a bulk AI translation",
      description: `Marks the job's queued items \`cancelled\` (they will not run), and running items that started more than ${STUCK_MINUTES} minutes ago \`failed\` (their worker stopped). What was already written stays: drafts and autosaves are the editor's to keep or delete.`,
      access: "session",
      permission: { policy: { resource: "blog_ai", action: "translate" } },
      // It stops work, it destroys nothing.
      sensitive: false,
      input: { params: ParamJob },
      output: { schema: JobOut },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        if (!isUuid(input.params.jobId)) return c.json({ error: "Job not found" }, 404);
        const [found] = await db.select().from(blogAiJobs).where(eq(blogAiJobs.id, input.params.jobId)).limit(1);
        if (!found) return c.json({ error: "Job not found" }, 404);
        const now = new Date();
        const [job] = await db
          .update(blogAiJobs)
          .set({ cancelledAt: found.cancelledAt ?? now })
          .where(eq(blogAiJobs.id, found.id))
          .returning();
        await db
          .update(blogAiTranslations)
          .set({ status: "cancelled", finishedAt: now })
          .where(and(eq(blogAiTranslations.jobId, found.id), eq(blogAiTranslations.status, "queued")));
        await db
          .update(blogAiTranslations)
          .set({ status: "failed", error: "Stopped: its worker did not finish", finishedAt: now })
          .where(
            and(
              eq(blogAiTranslations.jobId, found.id),
              eq(blogAiTranslations.status, "running"),
              sql`${blogAiTranslations.startedAt} < ${new Date(now.getTime() - STUCK_MINUTES * 60_000).toISOString()}::timestamptz`
            )
          );
        return c.json(await work.jobOut(job as BlogAiJob));
      },
    })
  );

  return ops;
}

/** The paths under a post (`/:id/ai-translations`): `routes.ts` declares them after the literals. */
export function aiPostOperations(ctx: KonContext, deps: EditorialDeps): AnyOperation[] {
  registerBlogAiPolicy();
  const work = aiTranslationWork(ctx);
  const { db } = work;
  const ops: AnyOperation[] = [];

  ops.push(
    defineOperation({
      id: "translate-post-with-ai",
      method: "POST",
      route: "/:id/ai-translations",
      summary: "Translate one post with AI",
      description:
        "Translates this post into `locale` and waits for the model. When the post's translation group has no version in that language, it creates a DRAFT post as create-translation does (group, tags, games, categories, images), with the title, excerpt, BLUF, FAQ, SEO fields, image alt texts and captions and the text of the blocks translated; Markdown, links, block ids and the other blocks stay as they are. When a version translated from this post exists, that post is NOT touched: the translation becomes the caller's autosave of it (409 if the caller already has unsaved work there); review and save it, then call mark-translation-current. Each result gets an editorial note and a row with its provenance (list-post-ai-translations). 400 for the post's own language, 409 when that language's version was translated from another post or the slug is taken. Nothing is published." +
        AI_NOTE,
      access: "session",
      permission: { policy: { resource: "blog_ai", action: "translate" } },
      cost: 3,
      input: { params: ParamId, body: TranslateBody },
      output: { status: 201, schema: TranslateResult },
      errors: [...AI_ERRORS],
      handle: async (input, { c }) =>
        guarded(c, async () => {
          const source = await work.postById(input.params.id);
          if (!source) return c.json({ error: "Post not found" }, 404);
          const user = deps.userOf(c);
          const { locale } = input.body;
          const settings = await work.settingsOf();
          assertEngine(ctx, settings.translatorAgentId);

          const plan = await work.planFor(source, locale);
          if ("skip" in plan) {
            return plan.code === "same_locale"
              ? c.json({ error: "Validation failed", field: "locale", message: plan.skip }, 400)
              : c.json({ error: "That translation was made from another post", message: plan.skip, existingId: plan.existingId }, 409);
          }
          let author: string | null = null;
          if (plan.kind === "draft") {
            const resolved = await authorFor(deps, c, user, input.body.authorId);
            if (resolved instanceof Response) return resolved;
            author = resolved;
          }
          const result = await work.execute({
            source,
            locale,
            plan,
            requestedBy: user?.id ?? null,
            authorId: author,
            settings,
          });
          const [row] = await db
            .insert(blogAiTranslations)
            .values({
              sourcePostId: source.id,
              targetLocale: locale,
              kind: result.kind,
              status: "done",
              targetPostId: result.targetPostId,
              autosaveId: result.autosaveId,
              generated: result.generated,
              calls: result.calls,
              requestedBy: user?.id ?? null,
              startedAt: new Date(),
              finishedAt: new Date(),
            })
            .returning();
          return c.json(
            {
              translation: translationOut(row as BlogAiTranslation),
              post: result.post,
              autosave: result.autosaveId ? { id: result.autosaveId, postId: result.targetPostId } : null,
            },
            201
          );
        }),
    })
  );

  ops.push(
    defineOperation({
      id: "list-post-ai-translations",
      method: "GET",
      route: "/:id/ai-translations",
      summary: "The AI translations of a post, and whether it was made by AI",
      description:
        "Every AI translation this post was the source or the result of, newest first, with its status and provenance (`generated`). A post is AI-made when a `draft` row has it as `targetPostId`.",
      access: "session",
      permission: { policy: { resource: "blog_post", action: "viewUnpublished" } },
      input: { params: ParamId, query: PageQuery },
      output: { schema: TranslationList },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async (input, { c }) => {
        const post = await work.postById(input.params.id);
        if (!post) return c.json({ error: "Post not found" }, 404);
        const { limit, offset } = input.query;
        const rows: BlogAiTranslation[] = await db
          .select()
          .from(blogAiTranslations)
          .where(or(eq(blogAiTranslations.sourcePostId, post.id), eq(blogAiTranslations.targetPostId, post.id)))
          .orderBy(desc(blogAiTranslations.createdAt), desc(blogAiTranslations.id))
          .limit(limit + 1)
          .offset(offset);
        return c.json({ docs: rows.slice(0, limit).map(translationOut), limit, offset, hasMore: rows.length > limit });
      },
    })
  );

  return ops;
}
