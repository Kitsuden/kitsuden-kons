/**
 * Kon Members — portal and backoffice router
 * ============================================================================
 *
 * Against PGlite (embedded Postgres), with no Docker or network.
 *
 * What is pinned down here is not "CRUD works": it is the three properties that,
 * if they fail, have real consequences for people.
 *
 *   1. The reader is a Kitsuden account: a member is linked to it only through a verified
 *      address, never to an agent (2.0.0; the core signs the reader in).
 *   2. A reader changes only their own name and newsletter choice, and the choice is announced.
 *   3. An ordinary account does NOT open the backoffice.
 */

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";

import { respondError } from "@kitsuden/engine";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";

import { createKonMembers, listenToAccounts, registerMembersPolicy } from "../../kons/kon-members/index";
import { syncSubscriptionAccess, upsertMember } from "../../kons/kon-members/members.service";

const EDITOR = { id: "u1", role: "editor", email: "editor@example.com" };

let app: ReturnType<typeof createKonMembers>;
let client: PGlite;
let db: ReturnType<typeof drizzle>;
/** Emitted events. */
const events: { name: string; payload: any }[] = [];

async function body(res: Response): Promise<any> {
  return (await res.json()) as any;
}

function fakeRequireAuth(c: any, next: any) {
  c.set("user", EDITOR);
  return next();
}

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  events.length = 0;
  registerMembersPolicy();
});

beforeAll(async () => {
  client = new PGlite();
  db = drizzle(client);

  const sql = (await import("node:fs")).readFileSync(
    (await import("node:path")).resolve(
      __dirname,
      "../../kons/kon-members/migrations/0001_members.sql"
    ),
    "utf8"
  );
  await client.exec(sql);

  const ctx = createTestKonContext({
    db: { instance: db } as any,
    auth: { requireAuth: fakeRequireAuth } as any,
    events: {
      emit: (name: string, payload: unknown) => {
        events.push({ name, payload });
      },
      on: () => {},
      off: () => {},
    } as any,
  });

  app = createKonMembers(ctx);
  app.onError((err, c) => respondError(c, err));
});

// ── Portal ───────────────────────────────────────────────────────────────────

describe("planes", () => {
  test("they are public: the pricing page needs them without a session", async () => {
    const res = await app.request("/tiers");
    expect(res.status).toBe(200);
    const { data } = await body(res);
    // The migration seeds the free plan.
    expect(data.some((t: { slug: string }) => t.slug === "free")).toBe(true);
  });
});

describe("the reader is a Kitsuden account (2.0.0)", () => {
  const READERS: Record<string, any> = {
    ana: { id: "acc-ana", role: "user", email: "Ana@Example.com", name: "Ana", emailVerified: true },
    unverified: { id: "acc-unv", role: "user", email: "unv@example.com", emailVerified: false },
    thief: { id: "acc-thief", role: "user", email: "press@example.com", emailVerified: false },
    press: { id: "acc-press", role: "user", email: "press@example.com", emailVerified: true },
    agent: { id: "key-1", role: "agent", email: "bot@example.com", emailVerified: true },
  };
  let readerApp: Hono;
  const as = (who: string | null, path: string, init: RequestInit = {}) =>
    readerApp.request(path, { ...init, headers: { ...(init.headers ?? {}), ...(who ? { "x-who": who } : {}) } });

  beforeAll(() => {
    const ctx = createTestKonContext({
      db: { instance: db } as any,
      auth: { requireAuth: (c: any, next: any) => (c.get("user") ? next() : c.json({ error: "Unauthorized" }, 401)) } as any,
      events: { emit: (name: string, payload: unknown) => void events.push({ name, payload }), on: () => {}, off: () => {} } as any,
    });
    const members = createKonMembers(ctx);
    members.onError((err, c) => respondError(c, err));
    readerApp = new Hono();
    readerApp.use("*", async (c, next) => {
      const who = c.req.header("x-who");
      if (who) c.set("user" as never, READERS[who] as never);
      await next();
    });
    readerApp.route("/", members);
  });

  test("/me without a session is null; the old sign-in routes are gone", async () => {
    expect((await body(await as(null, "/me"))).data).toBeNull();
    for (const path of ["/signin", "/signin/verify", "/signout"]) {
      expect((await as(null, path, { method: "POST" })).status).toBe(404);
    }
  });

  test("the first /me of a verified account creates its member, linked, without the newsletter", async () => {
    const { data, level } = await body(await as("ana", "/me"));
    expect(data.email).toBe("ana@example.com");
    expect(data.newsletterSubscribed).toBe(false);
    expect(level).toBe(0);
    const rows: any = await client.query("SELECT auth_user_id, source FROM members WHERE email = 'ana@example.com'");
    expect(rows.rows).toEqual([{ auth_user_id: "acc-ana", source: "account" }]);
    // Again: the same member, no second row.
    expect((await body(await as("ana", "/me"))).data.id).toBe(data.id);
  });

  test("a member from before (press, import) is linked only to an account that proved the address", async () => {
    const press = await upsertMember(db, { email: "press@example.com", source: "admin" });
    expect((await body(await as("thief", "/me"))).data).toBeNull();
    expect((await body(await as("press", "/me"))).data.id).toBe(press.id);
    // Linked now: the unverified account with the same address still gets nothing.
    expect((await body(await as("thief", "/me"))).data).toBeNull();
  });

  test("no member for an agent or an unverified address", async () => {
    expect((await body(await as("agent", "/me"))).data).toBeNull();
    expect((await body(await as("unverified", "/me"))).data).toBeNull();
    const rows: any = await client.query("SELECT count(*)::int AS n FROM members WHERE email IN ('bot@example.com', 'unv@example.com')");
    expect(rows.rows[0].n).toBe(0);
  });

  test("/me does NOT expose the team's internal notes", async () => {
    await client.query("UPDATE members SET note = 'internal' WHERE auth_user_id = 'acc-ana'");
    const { data } = await body(await as("ana", "/me"));
    expect(data).not.toHaveProperty("note");
    expect(data).not.toHaveProperty("labels");
    expect(data).not.toHaveProperty("source");
  });

  test("PATCH /me: the reader turns the newsletter on and off, and it is announced once each time", async () => {
    const patch = (b: unknown, who = "ana") =>
      as(who, "/me", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    expect((await patch({ newsletterSubscribed: true })).status).toBe(200);
    expect((await patch({ newsletterSubscribed: true })).status).toBe(200); // no change, no event
    const on = events.filter((e) => e.name === "members:newsletter.subscribed");
    expect(on).toHaveLength(1);
    expect(on[0]!.payload).toMatchObject({ userId: "acc-ana", email: "ana@example.com" });

    const off = await patch({ newsletterSubscribed: false, name: "Ana B" });
    expect((await body(off)).data).toMatchObject({ newsletterSubscribed: false, name: "Ana B" });
    expect(events.filter((e) => e.name === "members:newsletter.unsubscribed")).toHaveLength(1);
  });

  test("PATCH /me needs a session, a reader, and only its own fields", async () => {
    const patch = (who: string | null, b: unknown) =>
      as(who, "/me", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    expect((await patch(null, { newsletterSubscribed: true })).status).toBe(401);
    expect((await patch("unverified", { newsletterSubscribed: true })).status).toBe(404);
    expect((await patch("ana", { status: "paid" })).status).toBe(422);
  });

  test("/gate decides for the signed-in reader", async () => {
    const res = await as("ana", "/gate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ visibility: "members" }),
    });
    expect((await body(res)).data.allowed).toBe(true);
  });
});

// ── The wall ─────────────────────────────────────────────────────────────────

describe("/gate", () => {
  test("public content passes for anyone", async () => {
    const res = await app.request("/gate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ visibility: "public" }),
    });
    expect((await body(res)).data.allowed).toBe(true);
  });

  test("paid content is denied to an anonymous user, with a reason", async () => {
    const res = await app.request("/gate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ visibility: "paid" }),
    });
    const { data } = await body(res);
    expect(data.allowed).toBe(false);
    expect(data.reason).toBe("anonymous");
  });
});

// ── Bridge with payments ─────────────────────────────────────────────────────

describe("synchronization with kon-payments", () => {
  test("an active subscription grants access and marks the member as paying", async () => {
    const member = await upsertMember(db, { email: "pago@example.com" });
    await client.exec(
      "INSERT INTO member_tiers (id, slug, name, level) VALUES ('tier_pro', 'pro', 'Pro', 2) ON CONFLICT (slug) DO NOTHING"
    );

    const result = await syncSubscriptionAccess(db, {
      memberId: member.id,
      tierId: "tier_pro",
      subscription: {
        id: "sub_1",
        status: "active",
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });

    expect(result.action).toBe("granted");
    const rows: any = await client.query("SELECT status FROM members WHERE id = $1", [member.id]);
    expect(rows.rows[0].status).toBe("paid");
  });

  test("it is IDEMPOTENT: a retried webhook does not duplicate the access", async () => {
    // Payment providers retry aggressively. Without idempotency,
    // this would duplicate grants and leave them orphaned on cancel.
    const member = await upsertMember(db, { email: "idem@example.com" });
    const subscription = {
      id: "sub_idem",
      status: "active",
      currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
    };

    await syncSubscriptionAccess(db, { memberId: member.id, tierId: "tier_pro", subscription });
    const second = await syncSubscriptionAccess(db, {
      memberId: member.id,
      tierId: "tier_pro",
      subscription,
    });

    expect(second.action).toBe("updated");
    const rows: any = await client.query(
      "SELECT count(*)::int AS n FROM member_access WHERE subscription_id = 'sub_idem'"
    );
    expect(rows.rows[0].n).toBe(1);
  });

  test("a missed payment revokes access but keeps the history", async () => {
    const member = await upsertMember(db, { email: "impago@example.com" });
    const subscription = {
      id: "sub_impago",
      status: "active",
      currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
    };
    await syncSubscriptionAccess(db, { memberId: member.id, tierId: "tier_pro", subscription });

    const result = await syncSubscriptionAccess(db, {
      memberId: member.id,
      tierId: "tier_pro",
      subscription: { ...subscription, status: "unpaid" },
    });

    expect(result.action).toBe("revoked");
    // The row is still there: it is what lets us answer "when did they stop paying?".
    const rows: any = await client.query(
      "SELECT revoked_at FROM member_access WHERE subscription_id = 'sub_impago'"
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].revoked_at).not.toBeNull();
  });
});

// ── Security (review 2026-10-15) ─────────────────────────────────────────────

describe("backoffice with any account (sign-up is public)", () => {
  let userApp: ReturnType<typeof createKonMembers>;

  beforeAll(() => {
    const ctx = createTestKonContext({
      db: { instance: db } as any,
      auth: {
        requireAuth: (c: any, next: any) => {
          c.set("user", { id: "cualquiera", role: "user", email: "x@example.com" });
          return next();
        },
      } as any,
      events: { emit: () => {}, on: () => {}, off: () => {} } as any,
    });
    userApp = createKonMembers(ctx);
    userApp.onError((err, c) => respondError(c, err));
  });

  test("does not list the email base", async () => {
    expect((await userApp.request("/admin/members")).status).toBe(403);
  });

  test("does not read another member's record", async () => {
    const other = await upsertMember(db, { email: "ficha@example.com" });
    expect((await userApp.request(`/admin/members/${other.id}`)).status).toBe(404);
  });

  test("paid access is neither gifted nor removed", async () => {
    const yo = await upsertMember(db, { email: "listo@example.com" });
    const gift = await userApp.request("/admin/access/comp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ memberId: yo.id, tierId: "tier_free" }),
    });
    expect(gift.status).toBe(403);
    const remove = await userApp.request("/admin/access/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ memberId: yo.id, tierId: "tier_free" }),
    });
    expect(remove.status).toBe(403);
  });

  test("does not create plans", async () => {
    const res = await userApp.request("/admin/tiers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "gratis-total", name: "x", level: 100 }),
    });
    expect(res.status).toBe(403);
  });
});

describe("following the core and kon-newsletter (events)", () => {
  const handlers = new Map<string, (data: unknown) => void>();
  const settle = () => new Promise((r) => setTimeout(r, 50));

  beforeAll(() => {
    const ctx = createTestKonContext({
      db: { instance: db } as any,
      events: { emit: () => {}, on: (name: string, fn: (d: unknown) => void) => void handlers.set(name, fn), off: () => {} } as any,
    });
    listenToAccounts(ctx);
  });

  test("auth:user.created links or creates the member at once, only with a verified address", async () => {
    handlers.get("auth:user.created")!({ userId: "acc-new", email: "new@example.com", name: "New", emailVerified: true });
    handlers.get("auth:user.created")!({ userId: "acc-discord", email: "disc@example.com", emailVerified: false });
    await settle();
    const rows: any = await client.query(
      "SELECT email, auth_user_id FROM members WHERE email IN ('new@example.com', 'disc@example.com')"
    );
    expect(rows.rows).toEqual([{ email: "new@example.com", auth_user_id: "acc-new" }]);
  });

  test("newsletter:member.unsubscribed turns the member's flag off, by account or by address", async () => {
    await client.query("UPDATE members SET newsletter_subscribed = true WHERE email = 'new@example.com'");
    handlers.get("newsletter:member.unsubscribed")!({ userId: "acc-new", email: "new@example.com" });
    await settle();
    const rows: any = await client.query("SELECT newsletter_subscribed FROM members WHERE email = 'new@example.com'");
    expect(rows.rows[0].newsletter_subscribed).toBe(false);
  });
});
