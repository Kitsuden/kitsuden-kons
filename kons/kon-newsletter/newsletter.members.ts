/**
 * kon-newsletter ↔ kon-members: the readers' subscription
 * ============================================================================
 *
 * A reader of the publication is a Kitsuden account, and kon-members keeps whether they want
 * the newsletter (`members.newsletter_subscribed`). This kon does not keep a second opinion
 * about it: it follows kon-members' events, and tells it when the reader leaves from an email.
 *
 *   members:newsletter.subscribed    → the address is `subscribed` here, with the consent
 *                                      sealed now (`consent_source = "members"`): the reader
 *                                      chose it while signed in, with a proven address, so no
 *                                      double opt-in email. A suppression the reader caused by
 *                                      unsubscribing (`reason = 'unsubscribe'`) is lifted; a
 *                                      bounce, a complaint or a manual one is not, and nothing
 *                                      is sent to that address.
 *   members:newsletter.unsubscribed  → `unsubscribed` here, and suppressed like any unsubscribe.
 *   (unsubscribe link, one-click, a provider's unsubscribe or complaint)
 *                                    → `newsletter:member.unsubscribed` { email, userId }, and
 *                                      kon-members turns the member's flag off.
 *   (the public form's double opt-in confirmed)
 *                                    → `newsletter:member.subscribed` { …, email, userId }, and
 *                                      kon-members turns on the flag of the member with that
 *                                      address, if there is one.
 *   auth:user.created (core)         → someone who subscribed through the form before having an
 *                                      account: their row here is tied to the new account, only
 *                                      when its address is verified, and if they are subscribed,
 *                                      `newsletter:member.linked` { email, userId } tells
 *                                      kon-members, which links or creates the member with the
 *                                      flag on. Without this, their profile said "no newsletter"
 *                                      while they kept receiving it.
 *
 * `nl_members` stays as this kon's delivery record: the consent proof, the unsubscribe token,
 * the per-newsletter subscriptions, the deliveries. A visitor without an account still signs up
 * through the public form with double opt-in; a reader does not need to.
 *
 * Neither kon imports the other (docs/kons/events.md).
 */

import type { KonContext } from "@kitsuden/shared";
import { and, eq, isNull } from "drizzle-orm";

import { nlMembers, nlSuppressions } from "./newsletter.schema";
import { linkNewsletters, newToken, resolveNewsletters, suppress } from "./newsletter.service";
import { defaultLocale, normalizeEmail } from "./newsletter.types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a Drizzle instance or transaction
type Db = any;

export const MEMBERS_SUBSCRIBED = "members:newsletter.subscribed";
export const MEMBERS_UNSUBSCRIBED = "members:newsletter.unsubscribed";
/** Told to kon-members when the reader leaves from an email or the provider says so. */
export const MEMBER_UNSUBSCRIBED = "newsletter:member.unsubscribed";
/** Told to kon-crm and kon-members when the public form's double opt-in is confirmed. */
export const MEMBER_SUBSCRIBED = "newsletter:member.subscribed";
/** Told to kon-members when a subscriber of the form gets an account with the same address. */
export const MEMBER_LINKED = "newsletter:member.linked";
/** The core's, when an account is created. */
export const ACCOUNT_CREATED = "auth:user.created";

export interface AccountCreatedPayload {
  userId?: string | null;
  email?: string | null;
  emailVerified?: boolean | null;
}

export interface ReaderPayload {
  memberId?: string | null;
  userId?: string | null;
  email?: string | null;
  name?: string | null;
}

export type ReaderSubscribeResult = "subscribed" | "suppressed" | "ignored";

/** `members:newsletter.subscribed`: the reader is subscribed here, consent sealed now. */
export async function readerSubscribed(db: Db, payload: ReaderPayload): Promise<ReaderSubscribeResult> {
  if (!payload.email) return "ignored";
  const email = normalizeEmail(payload.email);

  // Their own unsubscribe is undone by their own subscribe. Nothing else is.
  await db.delete(nlSuppressions).where(and(eq(nlSuppressions.email, email), eq(nlSuppressions.reason, "unsubscribe")));
  const [still] = await db.select({ id: nlSuppressions.id }).from(nlSuppressions).where(eq(nlSuppressions.email, email)).limit(1);
  if (still) return "suppressed";

  const now = new Date();
  const consent = { status: "subscribed", consentAt: now, consentIp: null, consentSource: "members", confirmToken: null, updatedAt: now };
  const [existing] = await db.select().from(nlMembers).where(eq(nlMembers.email, email)).limit(1);
  let memberId: string;
  if (existing) {
    // A bounced address (`cleaned`) is not revived by a click in a profile.
    if (existing.status === "cleaned") return "suppressed";
    await db
      .update(nlMembers)
      .set({ ...consent, userId: payload.userId ?? existing.userId, name: existing.name ?? payload.name ?? null })
      .where(eq(nlMembers.id, existing.id));
    memberId = existing.id;
  } else {
    const [created] = await db
      .insert(nlMembers)
      .values({
        email,
        name: payload.name ?? null,
        locale: defaultLocale(),
        userId: payload.userId ?? null,
        unsubToken: newToken(),
        ...consent,
      })
      .returning({ id: nlMembers.id });
    memberId = created.id;
  }

  const newsletters = await resolveNewsletters(db, undefined, { publicOnly: true });
  await linkNewsletters(
    db,
    memberId,
    newsletters.map((n: { id: string }) => n.id)
  );
  return "subscribed";
}

/** `members:newsletter.unsubscribed`: unsubscribed and suppressed, as from an email. */
export async function readerUnsubscribed(db: Db, payload: ReaderPayload): Promise<boolean> {
  if (!payload.email) return false;
  const email = normalizeEmail(payload.email);
  const rows = await db
    .update(nlMembers)
    .set({ status: "unsubscribed", updatedAt: new Date() })
    .where(eq(nlMembers.email, email))
    .returning({ id: nlMembers.id });
  await suppress(db, email, "unsubscribe", "members");
  return rows.length > 0;
}

/**
 * `auth:user.created`: a row of the form with the new account's address and no account yet is
 * tied to it, only when the address is verified (a social provider may hand over one nobody
 * proved). Returns what to tell kon-members when that row is subscribed, else null.
 */
export async function accountCreated(
  db: Db,
  payload: AccountCreatedPayload
): Promise<{ email: string; userId: string } | null> {
  if (!payload.userId || !payload.email || payload.emailVerified !== true) return null;
  const email = normalizeEmail(payload.email);
  const [row] = await db
    .update(nlMembers)
    .set({ userId: payload.userId, updatedAt: new Date() })
    .where(and(eq(nlMembers.email, email), isNull(nlMembers.userId)))
    .returning({ status: nlMembers.status });
  return row?.status === "subscribed" ? { email, userId: payload.userId } : null;
}

const listening = new WeakSet<object>();

/** Follows kon-members. Outside any request, as the system, after its transaction committed. */
export function listenToMembers(ctx: KonContext): void {
  if (!ctx.events?.on || listening.has(ctx.events)) return;
  listening.add(ctx.events);
  const run = <T>(what: string, fn: (db: Db) => Promise<T>, then?: (result: T) => void) => {
    const job = async () => {
      const asSystem = ctx.db.asSystem ?? (<R>(f: () => Promise<R>) => f());
      try {
        const result = await asSystem(() => fn(ctx.db.instance));
        // After the work committed, so kon-members reads what was written.
        then?.(result);
      } catch (err) {
        ctx.logger.warn(`[Newsletter] could not follow a reader who ${what}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    void (ctx.db.background ? ctx.db.background(job) : job());
  };
  ctx.events.on(MEMBERS_SUBSCRIBED, (data: unknown) =>
    run("subscribed", (db) => readerSubscribed(db, (data ?? {}) as ReaderPayload))
  );
  ctx.events.on(MEMBERS_UNSUBSCRIBED, (data: unknown) =>
    run("unsubscribed", (db) => readerUnsubscribed(db, (data ?? {}) as ReaderPayload))
  );
  ctx.events.on(ACCOUNT_CREATED, (data: unknown) =>
    run(
      "created an account",
      (db) => accountCreated(db, (data ?? {}) as AccountCreatedPayload),
      (linked) => {
        if (linked) ctx.events.emit(MEMBER_LINKED, linked);
      }
    )
  );
}
