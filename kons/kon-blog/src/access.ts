/**
 * Kon Blog — who may read a post's body, and what the others get
 * ============================================================================
 *
 * A post is `public` (every post before 2.4.0), `members` or `paid` (migration 0015). The writer
 * marks where the free part ends with a `paywall` block (data `{}`). A reader without access
 * gets the blocks drawn BEFORE the first `paywall` block, the excerpt and `gated: true`; with no
 * `paywall` block they get none of the body. What they may not read is never serialized: not in
 * `blocks`, `blocksHtml`, `content`, `faqData` or `blufText`, not in the search vector
 * (migration 0015), not in an RSS item, not in the `blog:post:published` event.
 *
 * ── WHO HAS ACCESS ──────────────────────────────────────────────────────────
 *
 *   · The team (whoever may see drafts: `canViewUnpublished` in routes.ts) reads everything.
 *   · `members`: any signed-in person (an account that is not an agent). That is kon-members'
 *     own rule (`canAccess`: "being registered is enough, even on the free tier"), and since
 *     kon-members 2.0.0 a reader IS a Kitsuden account.
 *   · `paid`: a signed-in person with a live kon-members grant (started, not ended, not revoked)
 *     on an active tier. With `accessTierIds`: one of those tiers, or a tier of a higher level
 *     than the lowest of them, because kon-members' tiers are hierarchical ("level N sees
 *     everything at level <= N": a Pro reader is not shut out of a Plus post). With
 *     `accessTierIds` null: any tier of level 1 or more (kon-members' "any paid tier").
 *   · Anything else (an unknown value) is treated as `paid`, as kon-members does: a mistake
 *     closes too much, never too little.
 *
 * ── HOW IT ASKS KON-MEMBERS ─────────────────────────────────────────────────
 *
 * The core gives a kon no way to call another kon's operation in the request (events are
 * delivered after commit, the queue later). kon-blog does not import kon-members and does not
 * depend on it: like it does with kon-games' tables (src/sites.ts), it reads kon-members'
 * tables with SQL that tolerates their absence (`to_regclass` first). Those tables are closed to
 * an ordinary account by row security, so the read runs as the system, limited to the grants of
 * the account of the request, after the application decided it needs them. Without kon-members,
 * or if the read fails, nobody has paid access: the wall stays up.
 */

import { isAgent, withSavepoint, type AuthzUser } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { sql } from "drizzle-orm";

type Rows = { rows?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
const rowsOf = (r: Rows) => (Array.isArray(r) ? r : (r.rows ?? []));

/** The block type that ends the free part of a post. */
export const PAYWALL_BLOCK = "paywall";

/** The fields of a post the access rule reads. */
export interface AccessFields {
  access?: string | null;
  accessTierIds?: unknown;
}

/** A tier the reader holds a live grant on. */
export interface HeldTier {
  id: string;
  level: number;
}

/** The level of each active tier, by id: what a tier chosen on a post is worth. */
export type TierLevels = Record<string, number>;

/** Who reads: the team, or the account of the request (`null` = anonymous or an agent). */
export interface Reader {
  editor: boolean;
  account: string | null;
}

export function readerOf(user: AuthzUser | null | undefined, editor: boolean): Reader {
  const account = user?.id && !isAgent(user) ? String(user.id) : null;
  return { editor, account };
}

/** A post anyone may read in full. */
export function isPublic(post: AccessFields): boolean {
  return (post.access ?? "public") === "public";
}

/**
 * The blocks in the order the shared renderer draws them: by `order` (a missing one counts as 0),
 * then by position. The cut follows the drawing order, not the array order, or a `paywall` block
 * stored first but drawn last would give the whole post away.
 */
function drawOrder(blocks: unknown[]): unknown[] {
  const orderOf = (b: unknown) => {
    const o = b && typeof b === "object" ? (b as { order?: unknown }).order : undefined;
    return typeof o === "number" && Number.isFinite(o) ? o : 0;
  };
  return blocks
    .map((block, i) => ({ block, i }))
    .sort((a, b) => orderOf(a.block) - orderOf(b.block) || a.i - b.i)
    .map((x) => x.block);
}

function isPaywall(block: unknown): boolean {
  return !!block && typeof block === "object" && (block as { type?: unknown }).type === PAYWALL_BLOCK;
}

/** The blocks drawn before the first `paywall` block; none when there is no such block. */
export function freeBlocks(blocks: unknown): unknown[] {
  if (!Array.isArray(blocks)) return [];
  const drawn = drawOrder(blocks);
  const wall = drawn.findIndex(isPaywall);
  return wall < 0 ? [] : drawn.slice(0, wall);
}

/**
 * The decision, with the tiers the reader holds (only read for a `paid` post: see
 * `createAccess`).
 */
export function mayRead(post: AccessFields, reader: Reader, held: HeldTier[], levels: TierLevels = {}): boolean {
  if (isPublic(post) || reader.editor) return true;
  if (!reader.account) return false;
  if (post.access === "members") return true;
  // `paid`, and any value this version does not know.
  const wanted = Array.isArray(post.accessTierIds)
    ? post.accessTierIds.filter((t): t is string => typeof t === "string" && t.length > 0)
    : [];
  if (wanted.length > 0) {
    if (held.some((t) => wanted.includes(t.id))) return true;
    // Hierarchy: a tier above the lowest chosen one opens it too. A chosen tier that no longer
    // exists (or is inactive) has no level and opens nothing by itself.
    const known = wanted.map((id) => levels[id]).filter((l): l is number => typeof l === "number");
    if (known.length === 0) return false;
    const floor = Math.max(1, Math.min(...known));
    return held.some((t) => t.level >= floor);
  }
  return held.some((t) => t.level >= 1);
}

/**
 * The post as a reader sees it. With access: as it is, `gated: false`. Without: the free blocks,
 * no `content`, `faqData` or `blufText`, `gated: true`. Only the keys the post has are touched
 * (a route that selected a few columns gets no new ones). The input is never mutated.
 */
export function gatePost<T extends Record<string, unknown>>(post: T, allowed: boolean): T & { gated: boolean } {
  if (allowed) return { ...post, gated: false };
  const out: Record<string, unknown> = { ...post, gated: true };
  if ("blocks" in out) out.blocks = freeBlocks(out.blocks);
  if ("content" in out) out.content = null;
  if ("faqData" in out) out.faqData = null;
  if ("blufText" in out) out.blufText = null;
  return out as T & { gated: boolean };
}

/**
 * The live grants of an account, on active tiers, read from kon-members' tables. Empty without
 * kon-members, or when the read fails (logged): the wall stays up.
 */
export async function heldTiers(ctx: KonContext, account: string): Promise<{ held: HeldTier[]; levels: TierLevels }> {
  const db = ctx.db.instance;
  const asSystem = ctx.db.asSystem ?? (<T>(fn: () => Promise<T>) => fn());
  try {
    return await asSystem(() =>
      withSavepoint(async () => {
        const installed = rowsOf(
          (await db.execute(
            sql`SELECT (to_regclass('members') IS NOT NULL
                    AND to_regclass('member_access') IS NOT NULL
                    AND to_regclass('member_tiers') IS NOT NULL) AS ok`
          )) as Rows
        );
        if (installed[0]?.ok !== true) return { held: [], levels: {} };
        const rows = rowsOf(
          (await db.execute(
            sql`SELECT DISTINCT t.id::text AS id, t.level::int AS level
                  FROM members m
                  JOIN member_access a ON a.member_id = m.id
                  JOIN member_tiers t ON t.id = a.tier_id AND t.active
                 WHERE m.auth_user_id = ${account}
                   AND a.starts_at <= now()
                   AND (a.ends_at IS NULL OR a.ends_at > now())
                   AND (a.revoked_at IS NULL OR a.revoked_at > now())`
          )) as Rows
        );
        const tiers = rowsOf(
          (await db.execute(sql`SELECT id::text AS id, level::int AS level FROM member_tiers WHERE active`)) as Rows
        );
        return {
          held: rows.map((r) => ({ id: String(r.id), level: Number(r.level) || 0 })),
          levels: Object.fromEntries(tiers.map((t) => [String(t.id), Number(t.level) || 0])),
        };
      })
    );
  } catch (err) {
    ctx.logger.warn("[blog] Could not read kon-members grants; paid posts stay closed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { held: [], levels: {} };
  }
}

/**
 * The access check of one request: the tiers are read once, and only if a `paid` post asks.
 */
export function createAccess(ctx: KonContext, reader: Reader) {
  let held: Promise<{ held: HeldTier[]; levels: TierLevels }> | null = null;
  const tiers = () =>
    (held ??= reader.account ? heldTiers(ctx, reader.account) : Promise.resolve({ held: [], levels: {} }));
  return {
    reader,
    async mayRead(post: AccessFields): Promise<boolean> {
      if (isPublic(post) || reader.editor || !reader.account) return mayRead(post, reader, []);
      if (post.access === "members") return true;
      const t = await tiers();
      return mayRead(post, reader, t.held, t.levels);
    },
    /** The post as this reader sees it. */
    async gate<T extends Record<string, unknown> & AccessFields>(post: T): Promise<T & { gated: boolean }> {
      return gatePost(post, await this.mayRead(post));
    },
  };
}

export type RequestAccess = ReturnType<typeof createAccess>;
