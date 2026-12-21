/**
 * Kon Blog — which site a post is on, the editorial calendar, and save warnings
 * ============================================================================
 *
 * ── WHICH SITE ──────────────────────────────────────────────────────────────
 *
 * A post has no site column. The sites built on one Kitsuden (Valhalla, TodoGachas, Cardback…)
 * each show one game collection, and a post belongs to the collection of its FIRST game that is in
 * a collection; with none, to the hub. That is the sites' rule (`dueno-del-blog.ts` in the starter),
 * and `?collection=` applies it in the database so a writing app can list one site's posts.
 *
 * The collections are kon-games' tables. This kon does not import kon-games and does not depend
 * on it: the tables are asked for first (`to_regclass`, never a query against a table that may
 * not exist, which would abort the request's transaction), as kon-wiki does with `games`. Without
 * kon-games no post is in any collection.
 *
 * "Collection of a game" is computed as the site computes it from `GET /api/games/collections`:
 * the first collection in `display_order` that lists the game, counting published games only.
 *
 * ── WARNINGS ────────────────────────────────────────────────────────────────
 *
 * A block of a type the shared renderer does not know is drawn as nothing on the sites. A save
 * does not refuse it (a site may draw it, or a newer core) but says so: `warnings` on the answer.
 */

import { renderBlocks } from "@kitsuden/shared";
import type { KonContext } from "@kitsuden/shared";
import { sql, type SQL } from "drizzle-orm";

type Db = KonContext["db"]["instance"];
type Rows = { rows?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
const rowsOf = (r: Rows) => (Array.isArray(r) ? r : (r.rows ?? []));

/** A collection slug as kon-games writes them. */
export const COLLECTION_SLUG = /^[a-z0-9][a-z0-9-]{0,199}$/;

/** Are kon-games' collection tables there? */
export async function collectionsInstalled(db: Db): Promise<boolean> {
  try {
    const rows = rowsOf(
      (await db.execute(
        sql`SELECT (to_regclass('game_collections') IS NOT NULL
                AND to_regclass('game_collection_entries') IS NOT NULL
                AND to_regclass('games') IS NOT NULL) AS ok`
      )) as unknown as Rows
    );
    return rows[0]?.ok === true;
  } catch {
    return false;
  }
}

/**
 * SQL for the collection that owns the post whose id is `postIdSql` (a column), or NULL when none
 * of its games is in a collection. Only call it when `collectionsInstalled` said yes.
 */
export function ownerCollectionSql(postIdSql: SQL): SQL {
  return sql`(
    SELECT gc.slug
    FROM blog_posts_to_games bg
    JOIN games g ON g.id = bg.game_id AND g.status = 'published'
    JOIN game_collection_entries e ON e.game_id = bg.game_id
    JOIN game_collections gc ON gc.id = e.collection_id
    WHERE bg.post_id = ${postIdSql}
    ORDER BY bg.position, bg.game_id, gc.display_order, gc.slug
    LIMIT 1
  )`;
}

/**
 * The condition "this post is on that site": owned by `collection`, or (with `withoutCollection`)
 * by no collection at all. `undefined` when neither was asked.
 */
export async function siteCondition(
  db: Db,
  postIdSql: SQL,
  collection: string | undefined,
  withoutCollection: boolean
): Promise<SQL | undefined> {
  if (!collection && !withoutCollection) return undefined;
  if (collection && !COLLECTION_SLUG.test(collection)) return sql`false`;
  if (!(await collectionsInstalled(db))) {
    // No collections anywhere: every post is owned by none.
    return withoutCollection ? undefined : sql`false`;
  }
  const owner = ownerCollectionSql(postIdSql);
  if (collection && withoutCollection) return sql`(${owner} = ${collection} OR ${owner} IS NULL)`;
  if (collection) return sql`${owner} = ${collection}`;
  return sql`${owner} IS NULL`;
}

/** The owning collection of each post (null = none), for the calendar. */
export async function ownersOf(db: Db, ids: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>(ids.map((id) => [id, null]));
  if (ids.length === 0 || !(await collectionsInstalled(db))) return out;
  const rows = rowsOf(
    (await db.execute(
      sql`SELECT p.id::text AS id, ${ownerCollectionSql(sql`p.id`)} AS owner
          FROM blog_posts p
          WHERE p.id IN (${sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `
          )})`
    )) as unknown as Rows
  );
  for (const r of rows) out.set(String(r.id), typeof r.owner === "string" ? r.owner : null);
  return out;
}

// ── Warnings ──────────────────────────────────────────────────────────────

export interface SaveWarning {
  code: "unknown-block-type";
  type: string;
  blockIds: string[];
  message: string;
}

/**
 * Warnings for the blocks of a save: one per block type the shared renderer does not know, with
 * the ids of the blocks of that type. Empty when every block is drawn.
 */
export function blockWarnings(blocks: unknown): SaveWarning[] {
  if (!Array.isArray(blocks) || blocks.length === 0) return [];
  let unknown: string[];
  try {
    // `paywall` marks where the free part ends (src/access.ts): it draws nothing on purpose.
    unknown = renderBlocks(blocks as never).unknownAll.filter((type) => type !== "paywall");
  } catch {
    return [];
  }
  return unknown.map((type) => {
    const bare = type.split(":")[0]!;
    const blockIds = blocks
      .filter((b): b is { id?: unknown; type?: unknown } => !!b && typeof b === "object")
      .filter((b) => b.type === bare)
      .map((b) => (typeof b.id === "string" ? b.id : ""))
      .filter(Boolean);
    return {
      code: "unknown-block-type" as const,
      type,
      blockIds,
      message: `Saved, but the shared renderer does not know "${type}": the sites draw nothing for it unless they add it.`,
    };
  });
}

/** The answer of a save: the post, plus `warnings` when there are any. */
export function withWarnings<T extends Record<string, unknown>>(post: T, blocks: unknown): T & { warnings?: SaveWarning[] } {
  const warnings = blockWarnings(blocks);
  return warnings.length ? { ...post, warnings } : post;
}

// ── The public address of a post ─────────────────────────────────────────────

/**
 * `value` without the slashes it ends in. A loop and not `/\/+$/`: that regex backtracks on a long
 * run of slashes that does not reach the end, and `?baseUrl=` is whatever the caller sends.
 */
export function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return value.slice(0, end);
}

/**
 * The public site's origin, for links that leave the API (RSS, sitemap, the newsletter's "read
 * on the site"): the panel's Site URL (`ctx.site.publicUrl()`), else `SITE_URL`, else the
 * context's `config.siteUrl`. The same order kon-esports and kon-ecommerce use. A route that
 * serves several sites from one Kitsuden takes `?baseUrl=` first, as `/seo/:slug` does.
 */
export async function publicSiteUrl(ctx: Pick<KonContext, "site" | "config">): Promise<string> {
  try {
    const url = await ctx.site?.publicUrl();
    if (url) return withoutTrailingSlashes(url);
  } catch {
    /* without a panel setting, the configured URL */
  }
  return withoutTrailingSlashes(process.env.SITE_URL || ctx.config?.siteUrl || "http://localhost:4321");
}

/**
 * `?baseUrl=` as an origin to build links with: an http(s) URL, without a trailing slash. `null`
 * when it is not one (the route answers 400).
 */
export function baseUrlFrom(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return withoutTrailingSlashes(`${url.origin}${url.pathname}`);
  } catch {
    return null;
  }
}

/** A post's address on the site: `<base>/blog/<slug>`, the canonical rule of seo-utils.ts. */
export function postUrl(base: string, slug: string): string {
  return `${withoutTrailingSlashes(base)}/blog/${encodeURIComponent(slug)}`;
}
