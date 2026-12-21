/**
 * A reader's newsletter choice between kon-members and kon-newsletter
 * ============================================================================
 *
 * Both kons' migrations in one PGlite and one event bus between them, the way the host delivers
 * events. Neither kon imports the other. What holds:
 *
 *   - a reader who turns the newsletter on in kon-members is `subscribed` in kon-newsletter, with
 *     the consent sealed then (`consent_source = "members"`) and no double opt-in email;
 *   - turning it off unsubscribes and suppresses the address, like any unsubscribe;
 *   - turning it on again lifts only the suppression their own unsubscribe made: a bounce or a
 *     complaint stays, and nothing is sent to that address;
 *   - the unsubscribe link of an email turns the member's flag off in kon-members;
 *   - someone who subscribed through the public form and later makes an account (verified
 *     address) is tied to it, and their member says "subscribed" — not the default "no";
 *   - confirming the form's double opt-in turns on the flag of the member with that address;
 *   - nothing loops: what one kon heard from the other is not announced back.
 */

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { listenToAccounts } from "../../kons/kon-members/index";
import { listenToMembers, readerSubscribed } from "../../kons/kon-newsletter/newsletter.members";
import { createNewsletterRouter } from "../../kons/kon-newsletter/newsletter.routes";
import { suppress } from "../../kons/kon-newsletter/newsletter.service";

import { AGENT_FUNCTIONS } from "./helpers/safe-kons-bench";

let pg: PGlite;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a drizzle over PGlite
let db: any;
const emitted: Array<{ name: string; data: any }> = [];
const jobs: Promise<unknown>[] = [];
const handlers = new Map<string, Array<(d: unknown) => void>>();

const events = {
  emit(name: string, data: unknown) {
    emitted.push({ name, data });
    for (const h of handlers.get(name) ?? []) h(data);
  },
  on(name: string, h: (d: unknown) => void) {
    handlers.set(name, [...(handlers.get(name) ?? []), h]);
  },
  off() {},
};

const settle = async () => {
  while (jobs.length) await jobs.shift();
};

const one = async (sql: string) => (await pg.query<any>(sql)).rows[0];

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(readFileSync(AGENT_FUNCTIONS, "utf8"));
  for (const kon of ["kon-members", "kon-newsletter"]) {
    const dir = resolve(__dirname, `../../kons/${kon}/migrations`);
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
      await pg.exec(readFileSync(resolve(dir, f), "utf8"));
    }
  }
  db = drizzle(pg);
  const ctx = {
    events,
    db: { instance: db, asSystem: <T>(f: () => Promise<T>) => f(), background: (f: () => Promise<unknown>) => jobs.push(f()) },
    logger: { warn: () => undefined, info: () => undefined, error: () => undefined },
  } as never;
  listenToAccounts(ctx);
  listenToMembers(ctx);
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  emitted.length = 0;
  await pg.exec(`DELETE FROM nl_subscriptions; DELETE FROM nl_suppressions; DELETE FROM nl_members; DELETE FROM members;
    DELETE FROM nl_newsletters; INSERT INTO nl_newsletters (slug, name) VALUES ('weekly', 'Weekly');`);
  await pg.exec(`INSERT INTO members (id, email, name, auth_user_id, newsletter_subscribed, source)
    VALUES ('m-ana', 'ana@example.com', 'Ana', 'acc-ana', false, 'account')`);
});

function newsletterApp() {
  const ctx = createTestKonContext({
    db: { instance: db, asSystem: <T>(f: () => Promise<T>) => f() } as any,
    events: events as any,
    auth: { requireAuth: (c: any) => c.json({ error: "Unauthorized" }, 401), optionalAuth: (_c: any, next: any) => next() } as any,
  });
  return createNewsletterRouter(ctx, { name: "nullable" } as any, new Map());
}

/** A row of the public form, with no account. */
async function formSubscriber(email: string, status: "subscribed" | "unsubscribed" | "pending", confirmToken: string | null = null) {
  await pg.query(
    `INSERT INTO nl_members (email, status, unsub_token, consent_source, confirm_token, confirm_sent_at)
     VALUES ($1, $2, $3, 'web', $4, now())`,
    [email, status, `unsub-${email}`, confirmToken]
  );
}

const reader = { memberId: "m-ana", userId: "acc-ana", email: "ana@example.com", name: "Ana" };

describe("kon-members → kon-newsletter", () => {
  it("turning the newsletter on subscribes the reader, consent sealed, no confirmation email", async () => {
    events.emit("members:newsletter.subscribed", reader);
    await settle();
    const m = await one(`SELECT status, user_id, consent_source, consent_at IS NOT NULL AS consent, confirm_token FROM nl_members WHERE email = 'ana@example.com'`);
    expect(m).toEqual({ status: "subscribed", user_id: "acc-ana", consent_source: "members", consent: true, confirm_token: null });
    expect((await one(`SELECT count(*)::int AS n FROM nl_subscriptions`)).n).toBe(1);
    // Not echoed back to kon-members.
    expect(emitted.map((e) => e.name)).toEqual(["members:newsletter.subscribed"]);
  });

  it("turning it off unsubscribes and suppresses; turning it on again lifts only that suppression", async () => {
    events.emit("members:newsletter.subscribed", reader);
    await settle();
    events.emit("members:newsletter.unsubscribed", reader);
    await settle();
    expect((await one(`SELECT status FROM nl_members WHERE email = 'ana@example.com'`)).status).toBe("unsubscribed");
    expect(await one(`SELECT reason, source FROM nl_suppressions WHERE email = 'ana@example.com'`)).toEqual({ reason: "unsubscribe", source: "members" });

    events.emit("members:newsletter.subscribed", reader);
    await settle();
    expect((await one(`SELECT status FROM nl_members WHERE email = 'ana@example.com'`)).status).toBe("subscribed");
    expect(await one(`SELECT count(*)::int AS n FROM nl_suppressions`)).toEqual({ n: 0 });
  });

  it("a bounce or a complaint is not lifted by a click in a profile", async () => {
    await suppress(db, "ana@example.com", "complaint", "resend");
    expect(await readerSubscribed(db, reader)).toBe("suppressed");
    expect(await one(`SELECT count(*)::int AS n FROM nl_members`)).toEqual({ n: 0 });
  });
});

describe("kon-newsletter → kon-members", () => {
  it("the unsubscribe link of an email turns the member's flag off, once", async () => {
    await pg.exec(`UPDATE members SET newsletter_subscribed = true WHERE id = 'm-ana'`);
    events.emit("members:newsletter.subscribed", reader);
    await settle();
    const { unsub_token: token } = await one(`SELECT unsub_token FROM nl_members WHERE email = 'ana@example.com'`);

    const app = newsletterApp();
    expect((await app.request(`/unsubscribe?token=${token}`)).status).toBe(200);
    await settle();

    expect((await one(`SELECT newsletter_subscribed FROM members WHERE id = 'm-ana'`)).newsletter_subscribed).toBe(false);
    const left = emitted.filter((e) => e.name === "newsletter:member.unsubscribed");
    expect(left).toHaveLength(1);
    expect(left[0]!.data).toEqual({ email: "ana@example.com", userId: "acc-ana" });

    // A second click: already unsubscribed, nothing announced.
    await app.request(`/unsubscribe?token=${token}`);
    expect(emitted.filter((e) => e.name === "newsletter:member.unsubscribed")).toHaveLength(1);
  });
});

describe("a subscriber of the public form, before and after having an account", () => {
  const newAccount = (emailVerified: boolean) => ({
    userId: "acc-bea",
    email: "Bea@Example.com",
    name: "Bea",
    emailVerified,
  });
  const memberNames = () => emitted.filter((e) => e.name.startsWith("members:")).map((e) => e.name);

  it("makes an account with a verified address: tied to it, and the member says subscribed", async () => {
    await formSubscriber("bea@example.com", "subscribed");
    events.emit("auth:user.created", newAccount(true));
    await settle();

    expect((await one(`SELECT user_id FROM nl_members WHERE email = 'bea@example.com'`)).user_id).toBe("acc-bea");
    expect(await one(`SELECT auth_user_id, newsletter_subscribed FROM members WHERE email = 'bea@example.com'`)).toEqual({
      auth_user_id: "acc-bea",
      newsletter_subscribed: true,
    });
    expect(emitted.filter((e) => e.name === "newsletter:member.linked").map((e) => e.data)).toEqual([
      { email: "bea@example.com", userId: "acc-bea" },
    ]);
    // Nothing announced back to kon-newsletter.
    expect(memberNames()).toEqual([]);
  });

  it("an address nobody proved is not tied, and no member is made", async () => {
    await formSubscriber("bea@example.com", "subscribed");
    events.emit("auth:user.created", newAccount(false));
    await settle();

    expect((await one(`SELECT user_id FROM nl_members WHERE email = 'bea@example.com'`)).user_id).toBeNull();
    expect(await one(`SELECT count(*)::int AS n FROM members WHERE email = 'bea@example.com'`)).toEqual({ n: 0 });
    expect(emitted.some((e) => e.name === "newsletter:member.linked")).toBe(false);
  });

  it("someone who had left is tied to the account but stays out", async () => {
    await formSubscriber("bea@example.com", "unsubscribed");
    events.emit("auth:user.created", newAccount(true));
    await settle();

    expect((await one(`SELECT user_id FROM nl_members WHERE email = 'bea@example.com'`)).user_id).toBe("acc-bea");
    expect((await one(`SELECT newsletter_subscribed FROM members WHERE email = 'bea@example.com'`)).newsletter_subscribed).toBe(false);
    expect(emitted.some((e) => e.name === "newsletter:member.linked")).toBe(false);
  });

  it("a reader with an account who confirms the form: their member says subscribed, nothing echoes", async () => {
    await formSubscriber("ana@example.com", "pending", "confirm-ana");
    const res = await newsletterApp().request("/confirm?token=confirm-ana");
    expect(res.status).toBe(200);
    await settle();

    expect((await one(`SELECT newsletter_subscribed FROM members WHERE id = 'm-ana'`)).newsletter_subscribed).toBe(true);
    expect(emitted.filter((e) => e.name === "newsletter:member.subscribed")).toHaveLength(1);
    expect(memberNames()).toEqual([]);
  });
});
