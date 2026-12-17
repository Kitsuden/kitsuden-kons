import { defineKonSdk } from "@kitsuden/kon-sdk";
import type { KonContext, KonEventsDeclaration } from "@kitsuden/shared";
import type { Hono } from "hono";

import { registerMembersPolicy } from "./members.policy.js";
import { createMembersRouter, MEMBER_EVENTS, membersOperations } from "./members.routes.js";
import {
  memberForAccount,
  newsletterJoined,
  newsletterLeft,
  syncPaymentSubscription,
  type AccountLike,
  type PaymentSubscriptionEvent,
} from "./members.service.js";
import { KON_ID } from "./operations.js";
import manifest from "./kon.json" with { type: "json" };

/** Version and tables come from kon.json, the one place they are written (tests/guards/kon-single-source). */
const konTables = manifest.tables.map((t: string | { name: string }) => (typeof t === "string" ? t : t.name));

export * from "./members.schema.js";
export * from "./members.access.js";
export * from "./members.service.js";
export { registerMembersPolicy, MEMBER_EVENTS };

/**
 * Members — the paid memberships layer.
 *
 * What Ghost has and a blog CMS does not: tiers, members and content access control.
 * The reader signs in with a Kitsuden account (`KITSUDEN_SIGNUP=readers` in the core lets
 * them create one by magic link); a member is what this kon keeps about that account.
 *
 * Deliberately GENERIC: it does not know what a "post" is. Content declares
 * what it requires (`visibility`) and `members.access.ts` decides. That way
 * the blog, an academy or a downloads kon use it equally.
 */
export function createKonMembers(ctx: KonContext): Hono {
  return createMembersRouter(ctx);
}

/** kon-payments events that can change a subscription's state. */
export const PAYMENT_SUBSCRIPTION_EVENTS = [
  "payment:subscription.created",
  "payment:subscription.updated",
  "payment:subscription.canceled",
  "payment:subscription.payment_succeeded",
  "payment:subscription.payment_failed",
  "payment:payment.failed",
  "payment:payment.refunded",
] as const;

/** Once per event bus: a kon reactivated without a restart runs `onStartup` again. */
const listening = new WeakSet<object>();

/**
 * Follows kon-payments (an optional kon) through the core event bus: each subscription event
 * becomes a grant, an update or a revocation in `member_access` (`syncPaymentSubscription`).
 * Nothing is imported from kon-payments; without it installed no event arrives.
 *
 * Outside any request, with the system connection: the webhook's transaction is already committed
 * when kon events are delivered. A failure is logged and never reaches the payment.
 */
export function listenToPayments(ctx: KonContext): void {
  if (listening.has(ctx.events)) return;
  listening.add(ctx.events);
  const handle = (data: unknown): void => {
    const payload = (data ?? {}) as PaymentSubscriptionEvent;
    if (!payload.subscription || !payload.userId) return;
    const run = async () => {
      try {
        const result = await syncPaymentSubscription(ctx.db.instance, payload);
        if ("skipped" in result && result.skipped !== "no-subscription") {
          ctx.logger.warn("[members] a subscription event did not change any access", {
            subscriptionId: payload.subscription?.id,
            reason: result.skipped,
          });
        }
      } catch (err) {
        ctx.logger.error("[members] could not sync a subscription", {
          subscriptionId: payload.subscription?.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    void (ctx.db.background ? ctx.db.background(run) : run());
  };
  for (const name of PAYMENT_SUBSCRIPTION_EVENTS) ctx.events.on(name, handle);
}

/** The core announces each new account: its member is linked or created at once. */
export const ACCOUNT_CREATED = "auth:user.created";
/** kon-newsletter announces an unsubscribe: the member's flag follows. */
export const NEWSLETTER_LEFT = "newsletter:member.unsubscribed";
/** kon-newsletter: someone confirmed the public form's double opt-in. */
export const NEWSLETTER_JOINED = "newsletter:member.subscribed";
/** kon-newsletter: a subscriber of the form got an account with the same, verified address. */
export const NEWSLETTER_LINKED = "newsletter:member.linked";

const listeningToAccounts = new WeakSet<object>();

/**
 * Follows the core's new accounts and kon-newsletter's subscribers. Outside any request, as the
 * system, after the other side's transaction committed. A failure is logged: `/me` links the
 * account anyway on the reader's first visit. What arrives from kon-newsletter only sets the
 * member's flag; nothing is announced back.
 */
export function listenToAccounts(ctx: KonContext): void {
  if (!ctx.events?.on || listeningToAccounts.has(ctx.events)) return;
  listeningToAccounts.add(ctx.events);
  const asSystem = ctx.db.asSystem ?? (<T>(fn: () => Promise<T>) => fn());
  const background = (what: string, fn: () => Promise<unknown>) => {
    const run = async () => {
      try {
        await asSystem(fn);
      } catch (err) {
        ctx.logger.error(`[members] could not ${what}`, { error: err instanceof Error ? err.message : String(err) });
      }
    };
    void (ctx.db.background ? ctx.db.background(run) : run());
  };
  ctx.events.on(ACCOUNT_CREATED, (data: unknown) => {
    const p = (data ?? {}) as { userId?: string; email?: string; name?: string | null; emailVerified?: boolean };
    if (!p.userId) return;
    const account: AccountLike = { id: p.userId, email: p.email, name: p.name, emailVerified: p.emailVerified };
    background("link a new account to its member", () => memberForAccount(ctx.db.instance, account));
  });
  ctx.events.on(NEWSLETTER_LEFT, (data: unknown) => {
    const p = (data ?? {}) as { userId?: string | null; email?: string | null };
    background("follow a newsletter unsubscribe", () => newsletterLeft(ctx.db.instance, p));
  });
  // The public form, confirmed: the member with that address (if any) is subscribed too.
  ctx.events.on(NEWSLETTER_JOINED, (data: unknown) => {
    const p = (data ?? {}) as { userId?: string | null; email?: string | null };
    background("follow a newsletter subscribe", () => newsletterJoined(ctx.db.instance, p));
  });
  // A subscriber of the form made an account: kon-newsletter checked the address was verified.
  // The member may not exist yet (the account's own event can arrive later), so it is made here.
  ctx.events.on(NEWSLETTER_LINKED, (data: unknown) => {
    const p = (data ?? {}) as { userId?: string | null; email?: string | null };
    if (!p.userId || !p.email) return;
    const account: AccountLike = { id: p.userId, email: p.email, emailVerified: true };
    background("link a newsletter subscriber to their account", async () => {
      const member = await memberForAccount(ctx.db.instance, account);
      if (member) await newsletterJoined(ctx.db.instance, { userId: p.userId });
    });
  });
}

const reader = "{ memberId, userId (the Kitsuden account), email, name }";

/** What this kon announces (docs/kons/events.md). */
export const membersEvents: KonEventsDeclaration = {
  emits: {
    [MEMBER_EVENTS.newsletterSubscribed]: {
      description: "A signed-in reader turned the newsletter on (their own choice: consent).",
      payload: { reader },
    },
    [MEMBER_EVENTS.newsletterUnsubscribed]: {
      description: "A signed-in reader turned the newsletter off.",
      payload: { reader },
    },
  },
  listens: [ACCOUNT_CREATED, NEWSLETTER_LEFT, NEWSLETTER_JOINED, NEWSLETTER_LINKED, ...PAYMENT_SUBSCRIPTION_EVENTS],
};

/**
 * SDK kon (docs/kons/README.md): each route is a declared operation
 * (`membersOperations`), with its OpenAPI, its MCP tool and its fine-grained scope.
 */
export const kon = defineKonSdk({
  id: KON_ID,
  name: "Members",
  version: manifest.version,
  description: "Paid memberships: tiers, members and content access control",
  icon: "Users",
  mountPath: "/api/members",
  // No sign-in of its own since 2.0.0: the core's magic link has its own limit
  // (`/api/auth/sign-in/magic-link`, 5 per hour).
  operations: (ctx: KonContext) => membersOperations(ctx),

  tables: konTables,
  events: membersEvents,

  admin: {
    category: "content",
    views: [
      { id: "grid", type: "grid", title: "Members", table: "members" },
      { id: "tiers", type: "grid", title: "Plans", table: "member_tiers" },
    ],
  },

  dependencies: {
    kons: [],
    core: ["auth"],
  },

  hooks: {
    onStartup: async (ctx) => {
      // The policy registry is a process singleton: re-registering here
      // avoids depending on the import effect surviving a resetAuthz().
      registerMembersPolicy();
      listenToPayments(ctx);
      listenToAccounts(ctx);
      ctx.logger.info("👥 Members kon initialized");
    },
  },
});

export default kon;
