/**
 * Members — service: accounts, access resolution and the payments bridge
 * ============================================================================
 *
 * The logic of WHO SEES WHAT lives in `members.access.ts`, pure and already
 * tested. Here is what needs a database: the member of a Kitsuden account, the
 * reader's own changes, and translating payment subscriptions into grants.
 */

import { and, eq, gt, isNull, ne, or } from "drizzle-orm";

import {
  grantFromSubscription,
  type AccessGrant,
  type SubscriptionLike,
} from "./members.access.js";
import { memberAccess, memberTiers, members, type Member } from "./members.schema.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- the drizzle executor
   arrives typed as `any` from KonContext; narrowing it here would require exporting
   the host's full schema, which is exactly the coupling kons avoid. */
type Db = any;

// ── Members ──────────────────────────────────────────────────────────────────

/** Normalizes the email: a member's identity cannot depend on casing. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function findMemberByEmail(db: Db, email: string): Promise<Member | null> {
  const [row] = await db
    .select()
    .from(members)
    .where(eq(members.email, normalizeEmail(email)))
    .limit(1);
  return row ?? null;
}

/** Creates the member if it does not exist. Idempotent by email. */
export async function upsertMember(
  db: Db,
  input: { email: string; name?: string | null; source?: string; newsletterSubscribed?: boolean }
): Promise<Member> {
  const email = normalizeEmail(input.email);
  const existing = await findMemberByEmail(db, email);
  if (existing) return existing;

  const [created] = await db
    .insert(members)
    .values({
      email,
      name: input.name ?? null,
      source: input.source ?? "portal",
      // Requesting a sign-in link is NOT consenting to marketing email. The column
      // defaults to `true`, and with that anyone who typed someone else's email
      // into the portal signed them up to the newsletter without their knowledge.
      newsletterSubscribed: input.newsletterSubscribed ?? false,
    })
    .returning();
  return created;
}

// ── Accounts ─────────────────────────────────────────────────────────────────

/**
 * The reader is a Kitsuden account (2.0.0). The core signs them in (a magic link with
 * `KITSUDEN_SIGNUP=readers`, or any other sign-in); this kon keeps what makes them a member:
 * tiers, grants, labels, notes. `members.auth_user_id` is the link, and it is what kon-payments
 * already pays by.
 */
export interface AccountLike {
  id?: string | null;
  email?: string | null;
  name?: string | null;
  emailVerified?: boolean | null;
  role?: string | null;
}

/**
 * The member of an account, linking or creating it the first time.
 *
 *   · already linked (`auth_user_id`): that member.
 *   · a member with the same address and no account (a reader from before 2.0.0, a press
 *     contact gifted access, an import): linked to this account, ONLY if the account's address
 *     is verified. A social provider may hand over an address nobody proved, and linking on it
 *     would give a stranger someone else's paid access.
 *   · no member: created (`source: "account"`, not subscribed to the newsletter), again only
 *     with a verified address.
 *
 * `null` for an agent, an account with no verified address, or an address another account
 * already holds. Runs as the system: the caller limits it to the account of the session or
 * of the `auth:user.created` event.
 */
export async function memberForAccount(db: Db, account: AccountLike | null | undefined): Promise<Member | null> {
  if (!account?.id || account.role === "agent") return null;

  const [linked] = await db.select().from(members).where(eq(members.authUserId, account.id)).limit(1);
  if (linked) return linked;

  if (!account.email || !account.emailVerified) return null;
  const email = normalizeEmail(account.email);

  const existing = await findMemberByEmail(db, email);
  if (existing) {
    // Linked to this same account between the two reads (its own event and `/me`, or two
    // `/me` at once): it is theirs. Linked to another account: not this one's to take.
    if (existing.authUserId) return existing.authUserId === account.id ? existing : null;
    const [claimed] = await db
      .update(members)
      .set({ authUserId: account.id, updatedAt: new Date() })
      .where(and(eq(members.id, existing.id), isNull(members.authUserId)))
      .returning();
    if (claimed) return claimed;
    const [again] = await db.select().from(members).where(eq(members.authUserId, account.id)).limit(1);
    return again ?? null;
  }

  const [created] = await db
    .insert(members)
    .values({
      email,
      name: account.name ?? null,
      authUserId: account.id,
      source: "account",
      newsletterSubscribed: false,
    })
    .onConflictDoNothing()
    .returning();
  if (created) return created;
  // Two requests of the same new reader at once: the other one made it.
  const [again] = await db.select().from(members).where(eq(members.authUserId, account.id)).limit(1);
  return again ?? null;
}

/** What a reader may change about themselves. `null` leaves it as it is. */
export async function updateReader(
  db: Db,
  memberId: string,
  change: { name?: string | null; newsletterSubscribed?: boolean }
): Promise<{ member: Member; newsletterChanged: boolean }> {
  const [before] = await db.select().from(members).where(eq(members.id, memberId)).limit(1);
  const set: Partial<typeof members.$inferInsert> = { updatedAt: new Date() };
  if (change.name !== undefined) set.name = change.name;
  if (change.newsletterSubscribed !== undefined) set.newsletterSubscribed = change.newsletterSubscribed;
  const [member] = await db.update(members).set(set).where(eq(members.id, memberId)).returning();
  return {
    member,
    newsletterChanged:
      change.newsletterSubscribed !== undefined && before?.newsletterSubscribed !== change.newsletterSubscribed,
  };
}

/**
 * kon-newsletter says this reader subscribed (the form's double opt-in, or a subscriber who got
 * an account). Sets the flag, by account or by address; creates no member and announces nothing.
 */
export async function newsletterJoined(db: Db, who: { userId?: string | null; email?: string | null }): Promise<boolean> {
  // Either names the same person: the address is unique among members, and kon-newsletter
  // proved it (double opt-in, or a verified account).
  const by = [
    ...(who.userId ? [eq(members.authUserId, who.userId)] : []),
    ...(who.email ? [eq(members.email, normalizeEmail(who.email))] : []),
  ];
  if (!by.length) return false;
  const where = by.length === 1 ? by[0]! : or(...by)!;
  const rows = await db
    .update(members)
    .set({ newsletterSubscribed: true, updatedAt: new Date() })
    .where(and(where, eq(members.newsletterSubscribed, false)))
    .returning({ id: members.id });
  return rows.length > 0;
}

/**
 * The reader unsubscribed in kon-newsletter (its unsubscribe link, a complaint): the member's
 * flag follows, without announcing it back. By account when the event names one, else by address.
 */
export async function newsletterLeft(db: Db, who: { userId?: string | null; email?: string | null }): Promise<boolean> {
  const where = who.userId
    ? eq(members.authUserId, who.userId)
    : who.email
      ? eq(members.email, normalizeEmail(who.email))
      : null;
  if (!where) return false;
  const rows = await db
    .update(members)
    .set({ newsletterSubscribed: false, updatedAt: new Date() })
    .where(and(where, eq(members.newsletterSubscribed, true)))
    .returning({ id: members.id });
  return rows.length > 0;
}

// ── Access ───────────────────────────────────────────────────────────────────

/** A member's grants, in the shape `members.access.ts` expects. */
export async function loadGrants(db: Db, memberId: string): Promise<AccessGrant[]> {
  const rows = await db.select().from(memberAccess).where(eq(memberAccess.memberId, memberId));

  return rows.map((r: typeof memberAccess.$inferSelect) => ({
    tierId: r.tierId,
    startsAt: r.startsAt,
    endsAt: r.endsAt,
    revokedAt: r.revokedAt,
  }));
}

export async function loadTiers(db: Db) {
  return db
    .select()
    .from(memberTiers)
    .where(eq(memberTiers.active, true))
    .orderBy(memberTiers.level);
}

/**
 * Syncs a `kon-payments` subscription with the access grants.
 *
 * Idempotent by `subscriptionId`: payment providers **retry webhooks
 * aggressively**, and processing twice would duplicate access or leave
 * orphaned grants on cancellation.
 *
 * If the subscription stops granting (non-payment), the existing grant is
 * revoked instead of deleted: the history is what allows answering later "when
 * did they stop paying?".
 */
export async function syncSubscriptionAccess(
  db: Db,
  input: { memberId: string; tierId: string; subscription: SubscriptionLike }
): Promise<{ action: "granted" | "updated" | "revoked" | "noop" }> {
  const { memberId, tierId, subscription } = input;
  const grant = grantFromSubscription(subscription, tierId);

  const [existing] = await db
    .select()
    .from(memberAccess)
    .where(
      and(eq(memberAccess.subscriptionId, subscription.id), eq(memberAccess.source, "subscription"))
    )
    .limit(1);

  // A canceled subscription may still grant until the paid period ends, but the member is no
  // longer a paying one: their status says so now, their access ends with the period.
  const canceled = subscription.status?.toLowerCase() === "canceled";

  if (!grant) {
    if (!existing || existing.revokedAt) {
      if (canceled) await settleStatusAfterSubscription(db, memberId, subscription.id, "canceled");
      return { action: "noop" };
    }
    await db
      .update(memberAccess)
      .set({ revokedAt: new Date() })
      .where(eq(memberAccess.id, existing.id));
    await settleStatusAfterSubscription(
      db,
      existing.memberId,
      subscription.id,
      canceled ? "canceled" : "free"
    );
    return { action: "revoked" };
  }

  if (existing) {
    await db
      .update(memberAccess)
      .set({ tierId, endsAt: grant.endsAt, revokedAt: null })
      .where(eq(memberAccess.id, existing.id));
    if (canceled)
      await settleStatusAfterSubscription(db, existing.memberId, subscription.id, "canceled");
    else await db.update(members).set({ status: "paid" }).where(eq(members.id, existing.memberId));
    return { action: "updated" };
  }

  await db.insert(memberAccess).values({
    memberId,
    tierId,
    source: "subscription",
    subscriptionId: subscription.id,
    startsAt: grant.startsAt,
    endsAt: grant.endsAt,
  });

  // The member's status reflects that they are now paying (or that they already cancelled).
  if (canceled) await settleStatusAfterSubscription(db, memberId, subscription.id, "canceled");
  else await db.update(members).set({ status: "paid" }).where(eq(members.id, memberId));

  return { action: "granted" };
}

/**
 * A member's status once a subscription stops paying: `paid` if another live subscription grant
 * remains, `comped` if a live gifted one does, otherwise `otherwise` (`canceled` when the
 * subscription was cancelled, `free` when it lapsed for non-payment). Grants of the subscription
 * that just stopped do not count, even while its paid period runs out.
 */
async function settleStatusAfterSubscription(
  db: Db,
  memberId: string,
  subscriptionId: string,
  otherwise: "canceled" | "free"
): Promise<void> {
  const now = new Date();
  const live = await db
    .select({ source: memberAccess.source, subscriptionId: memberAccess.subscriptionId })
    .from(memberAccess)
    .where(
      and(
        eq(memberAccess.memberId, memberId),
        isNull(memberAccess.revokedAt),
        or(isNull(memberAccess.endsAt), gt(memberAccess.endsAt, now)),
        or(isNull(memberAccess.subscriptionId), ne(memberAccess.subscriptionId, subscriptionId))
      )
    );
  const status = live.some((g: { source: string }) => g.source === "subscription")
    ? "paid"
    : live.some((g: { source: string }) => g.source === "comp")
      ? "comped"
      : otherwise;
  await db.update(members).set({ status, updatedAt: now }).where(eq(members.id, memberId));
}

// ── Payments bridge ──────────────────────────────────────────────────────────

/**
 * Which tier each payment plan grants: `MEMBERS_PLAN_TIERS`, comma-separated `planId:tierSlug`
 * pairs (`price_123:supporter,price_456:pro`). Read on each event. It lives on the server on
 * purpose: checkout metadata is chosen by the buyer, and a tier read from it would sell the top
 * tier at the price of the cheapest plan.
 */
export function planTiers(env: Record<string, string | undefined> = process.env): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of (env.MEMBERS_PLAN_TIERS ?? "").split(",")) {
    const at = pair.lastIndexOf(":");
    if (at <= 0) continue;
    const plan = pair.slice(0, at).trim();
    const slug = pair.slice(at + 1).trim();
    if (plan && slug) out.set(plan, slug);
  }
  return out;
}

/** The part of a kon-payments `payment:<type>` event this kon reads. Structural: no import of that kon. */
export interface PaymentSubscriptionEvent {
  /** CMS account that pays (kon-payments never attributes by e-mail). */
  userId?: string | null;
  subscription?: {
    id: string;
    status: string;
    planId?: string | null;
    currentPeriodEnd?: string | null;
  } | null;
}

export type PaymentSyncResult =
  | { action: "granted" | "updated" | "revoked" | "noop" }
  | { skipped: "no-subscription" | "no-member" | "unmapped-plan" };

/**
 * Follows a kon-payments subscription event into the member's grants.
 *
 * The member is the one linked to the paying CMS account (`members.auth_user_id`); a payment is
 * never matched to a member by e-mail. The tier comes from `MEMBERS_PLAN_TIERS`; an event that
 * names no plan (a cancellation, a refund) keeps the tier of the grant the subscription already has.
 */
export async function syncPaymentSubscription(
  db: Db,
  payload: PaymentSubscriptionEvent,
  plans: Map<string, string> = planTiers()
): Promise<PaymentSyncResult> {
  const sub = payload.subscription;
  if (!sub?.id || !payload.userId) return { skipped: "no-subscription" };

  const [member] = await db
    .select({ id: members.id })
    .from(members)
    .where(eq(members.authUserId, payload.userId))
    .limit(1);
  if (!member) return { skipped: "no-member" };

  let tierId: string | undefined;
  const slug = sub.planId ? plans.get(sub.planId) : undefined;
  if (slug) {
    const [tier] = await db
      .select({ id: memberTiers.id })
      .from(memberTiers)
      .where(eq(memberTiers.slug, slug))
      .limit(1);
    tierId = tier?.id;
  }
  if (!tierId) {
    const [existing] = await db
      .select({ tierId: memberAccess.tierId })
      .from(memberAccess)
      .where(and(eq(memberAccess.subscriptionId, sub.id), eq(memberAccess.source, "subscription")))
      .limit(1);
    tierId = existing?.tierId;
  }
  if (!tierId) return { skipped: "unmapped-plan" };

  return syncSubscriptionAccess(db, {
    memberId: member.id,
    tierId,
    subscription: {
      id: sub.id,
      status: sub.status,
      currentPeriodEnd: sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null,
    },
  });
}

/** Gifts access with no payment behind it (press, contributors, support). */
export async function compAccess(
  db: Db,
  input: { memberId: string; tierId: string; endsAt?: Date | null }
): Promise<void> {
  await db.insert(memberAccess).values({
    memberId: input.memberId,
    tierId: input.tierId,
    source: "comp",
    endsAt: input.endsAt ?? null,
  });
  await db.update(members).set({ status: "comped" }).where(eq(members.id, input.memberId));
}

/** Revokes all of a member's live grants for a tier. */
export async function revokeAccess(db: Db, memberId: string, tierId: string): Promise<void> {
  await db
    .update(memberAccess)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(memberAccess.memberId, memberId),
        eq(memberAccess.tierId, tierId),
        or(isNull(memberAccess.revokedAt))
      )
    );
}
