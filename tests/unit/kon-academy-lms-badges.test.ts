/**
 * kon-academy-lms 1.4.0 — badges: the catalog, rules on academy events, awards by hand, erasure
 * ============================================================================
 *
 * Over HTTP, against PGlite with the kon's whole migration chain, the core's owner policies and a
 * NON-superuser role behind the host's RLS transaction. The academy's own events are fed through
 * a small bus, as the host delivers them after a request committed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { createAcademyLMSRoutes } from "../../kons/kon-academy-lms/academy-lms.routes";
import { registerAcademyPolicy } from "../../kons/kon-academy-lms/academy.policy";
import { BADGE_EVENTS, earnedBy, listenToBadgeEvents } from "../../kons/kon-academy-lms/services/badges";

import { ACTORS, APP_ROLE, dropToAppRole, migratedBase, requestAs, sqlAs, testAuth } from "./helpers/safe-kons-bench";

const KON = "kon-academy-lms";
const OWNED_TABLES = resolve(__dirname, "../../.kitsuden/apps/api/src/db/rls-owned-tables.sql");
const chain = readdirSync(resolve(__dirname, `../../kons/${KON}/migrations`))
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort();

const A = ACTORS.a.id;
const B = ACTORS.b.id;

let client: PGlite;
let request: ReturnType<typeof requestAs>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the kon context of the test
let ctx: any;

/** A bus like the core's: listeners by name; `emitted` records what the kon emits. */
const listeners = new Map<string, Array<(data: unknown) => void>>();
const emitted: { name: string; payload: Record<string, unknown> }[] = [];
const bus = {
  on: (name: string, fn: (data: unknown) => void) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
  off: () => {},
  emit: (name: string, payload: Record<string, unknown>) => emitted.push({ name, payload }),
};
/** The host delivers an academy event: the listeners run, and this waits until they wrote. */
async function delivered(name: string, payload: Record<string, unknown>) {
  for (const fn of listeners.get(name) ?? []) fn(payload);
  await new Promise((r) => setTimeout(r, 40));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies
type Res = { status: number; body: any };
async function call(
  actor: Parameters<ReturnType<typeof requestAs>>[0],
  method: string,
  route: string,
  body?: unknown
): Promise<Res> {
  const r = await request(actor, method, route, body);
  const text = await r.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, body: parsed };
}

async function superRows<T = Record<string, unknown>>(sql: string): Promise<T[]> {
  await client.exec("RESET ROLE");
  try {
    return (await client.query<T>(sql)).rows;
  } finally {
    await client.exec(`SET ROLE ${APP_ROLE}`);
  }
}

const keys = (awards: Array<{ badge: { key: string }; subject: string }>) =>
  awards.map((w) => `${w.badge.key}:${w.subject}`).sort();

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  await client.exec(`
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES ('pf-staff', '${ACTORS.staff.id}', 'supervisor');
  `);
  const db = await dropToAppRole(client);
  registerAcademyPolicy();
  const auth = testAuth();
  const host = rlsHost(db, auth);
  ctx = createTestKonContext({
    // PGlite has one connection: `background` would wait on an open request transaction. Events
    // here are delivered outside requests, so the listener's own run is the same.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    db: { ...host.db, background: undefined } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    auth: auth as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    events: bus as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  request = requestAs(host.mount(createAcademyLMSRoutes(ctx)));
});

afterAll(async () => {
  await client?.close();
});

describe("rules, without a database", () => {
  it("an event earns a badge when its values match, once per subject", () => {
    const rule = { event: "academy-lms:module.completed" as const, match: { courseId: "c1" }, subject: "moduleId" };
    expect(earnedBy(rule, "academy-lms:module.completed", { courseId: "c1", moduleId: "m1", userId: A })).toEqual({
      userId: A,
      subject: "m1",
    });
    expect(earnedBy(rule, "academy-lms:module.completed", { courseId: "c2", moduleId: "m1", userId: A })).toBeNull();
    expect(earnedBy(rule, "academy-lms:course.completed", { courseId: "c1", userId: A })).toBeNull();
    expect(earnedBy(rule, "academy-lms:module.completed", { courseId: "c1", moduleId: "m1" })).toBeNull();
  });
});

describe("the catalog", () => {
  it("only an academy administrator creates badges; a bad rule or an outside image is refused", async () => {
    const modules = {
      key: "module-c1",
      name: "Module done",
      image: "/media/module.png",
      rule: { event: "academy-lms:module.completed", match: { courseId: "c1" }, subject: "moduleId" },
    };
    expect((await call("a", "POST", "/badges", modules)).status).toBe(403);
    expect((await call("staff", "POST", "/badges", modules)).status).toBe(403);
    expect((await call("admin", "POST", "/badges", modules)).status).toBe(201);
    expect((await call("admin", "POST", "/badges", modules)).status).toBe(409);
    const course = { key: "course-c1", name: "Safety done", rule: { event: "academy-lms:course.completed", match: { courseId: "c1" } } };
    expect((await call("admin", "POST", "/badges", course)).status).toBe(201);
    expect((await call("admin", "POST", "/badges", { key: "mvp", name: "Best question" })).status).toBe(201);

    const otherKon = { key: "chat", name: "Chatty", rule: { event: "dc:message.sent" } };
    expect((await call("admin", "POST", "/badges", otherKon)).status).toBe(400);
    expect((await call("admin", "POST", "/badges", { key: "far", name: "Far", image: "https://evil.example/x.png" })).status).toBe(400);
    expect((await call("admin", "POST", "/badges", { key: "far", name: "Far", image: "//evil.example/x.png" })).status).toBe(400);
  });

  it("everyone reads the active catalog without rules; the rules are the administrators'", async () => {
    const open = await call("anon", "GET", "/badges");
    expect(open.status).toBe(200);
    expect(open.body.badges.map((b: { key: string }) => b.key).sort()).toEqual(["course-c1", "module-c1", "mvp"]);
    expect(JSON.stringify(open.body)).not.toContain("rule");
    expect((await call("a", "GET", "/badges/all")).status).toBe(403);
    const all = await call("admin", "GET", "/badges/all");
    expect(all.body.badges.find((b: { key: string }) => b.key === "module-c1").rule).toMatchObject({ subject: "moduleId" });
  });
});

describe("rules on academy events", () => {
  it("the academy listens to the events a rule may name, once per bus", () => {
    listenToBadgeEvents(ctx);
    listenToBadgeEvents(ctx);
    expect([...listeners.keys()].sort()).toEqual([...BADGE_EVENTS].sort());
    expect(listeners.get("academy-lms:module.completed")).toHaveLength(1);
  });

  it("an event earns the badge once per subject, and says so", async () => {
    await delivered("academy-lms:module.completed", { courseId: "c1", moduleId: "m1", userId: A });
    await delivered("academy-lms:module.completed", { courseId: "c1", moduleId: "m1", userId: A });
    await delivered("academy-lms:module.completed", { courseId: "c1", moduleId: "m2", userId: A });
    await delivered("academy-lms:course.completed", { courseId: "c2", userId: A });
    await delivered("academy-lms:course.completed", { courseId: "c1", userId: A });
    const mine = await call("a", "GET", "/me/badges");
    expect(keys(mine.body.awards)).toEqual(["course-c1:", "module-c1:m1", "module-c1:m2"]);
    expect(emitted.filter((e) => e.name === "academy-lms:badge.awarded")).toHaveLength(3);
  });

  it("awards come in pages when `limit` is sent, every one without it", async () => {
    const all = (await call("a", "GET", "/me/badges")).body;
    expect(all).toMatchObject({ total: 3, hasMore: false });
    const first = (await call("a", "GET", "/me/badges?limit=2")).body;
    const rest = (await call("a", "GET", "/me/badges?limit=2&offset=2")).body;
    expect(first).toMatchObject({ total: 3, hasMore: true });
    expect(rest).toMatchObject({ total: 3, hasMore: false });
    expect([...first.awards, ...rest.awards].map((a: { id: string }) => a.id)).toEqual(
      all.awards.map((a: { id: string }) => a.id)
    );
    expect((await call("admin", "GET", `/people/${A}/badges?limit=1`)).body).toMatchObject({ total: 3, hasMore: true });
  });

  it("a switched-off badge is no longer earned nor listed", async () => {
    expect((await call("admin", "PUT", "/badges/module-c1", { active: false })).status).toBe(200);
    await delivered("academy-lms:module.completed", { courseId: "c1", moduleId: "m3", userId: A });
    expect((await call("a", "GET", "/me/badges")).body.awards).toHaveLength(3);
    expect((await call("anon", "GET", "/badges")).body.badges.map((b: { key: string }) => b.key)).not.toContain("module-c1");
    expect((await call("admin", "PUT", "/badges/nope", { active: false })).status).toBe(404);
  });
});

describe("awards by hand", () => {
  it("an academy administrator awards, once per subject; nobody else", async () => {
    const body = { badge: "mvp", userId: B, subject: "t1", reason: "Best question of the week" };
    expect((await call("a", "POST", "/badge-awards", body)).status).toBe(403);
    expect((await call("staff", "POST", "/badge-awards", body)).status).toBe(403);
    expect((await call("admin", "POST", "/badge-awards", body)).status).toBe(201);
    const again = await call("admin", "POST", "/badge-awards", body);
    expect(again.status).toBe(200);
    expect(again.body.already).toBe(true);
    expect((await call("admin", "POST", "/badge-awards", { ...body, badge: "nope" })).status).toBe(404);
    expect((await call("admin", "POST", "/badge-awards", { ...body, badge: "module-c1" })).status).toBe(404);
  });

  it("awards are their owner's: others read none and nobody writes their own", async () => {
    expect(keys((await call("a", "GET", "/me/badges")).body.awards)).not.toContain("mvp:t1");
    expect(await sqlAs(client, "a", `SELECT id FROM academy_badge_awards WHERE user_id = '${B}'`)).toEqual([]);
    const [badge] = await superRows<{ id: string }>("SELECT id FROM academy_badges WHERE key = 'mvp'");
    const forged = await sqlAs(
      client,
      "a",
      `INSERT INTO academy_badge_awards (id, badge_id, user_id, source) VALUES ('forged', '${badge.id}', '${A}', 'manual') RETURNING id`
    ).catch(() => "refused");
    expect(forged).toBe("refused");
    expect((await call("a", "GET", `/people/${B}/badges`)).status).toBe(403);
    expect((await call("admin", "GET", `/people/${B}/badges`)).body.awards[0]).toMatchObject({
      source: "manual",
      reason: "Best question of the week",
    });
  });

  it("an administrator revokes an award", async () => {
    const [award] = await superRows<{ id: string }>(`SELECT id FROM academy_badge_awards WHERE user_id = '${B}'`);
    expect((await call("a", "DELETE", `/badge-awards/${award.id}`)).status).toBe(403);
    expect((await call("admin", "DELETE", `/badge-awards/${award.id}`)).status).toBe(200);
    expect((await call("admin", "DELETE", `/badge-awards/${award.id}`)).status).toBe(404);
    expect(emitted.some((e) => e.name === "academy-lms:badge.revoked" && e.payload.userId === B)).toBe(true);
  });
});

describe("erasure", () => {
  it("erasing a learner deletes their awards, not anyone else's", async () => {
    await call("admin", "POST", "/badge-awards", { badge: "mvp", userId: B });
    const r = await call("admin", "DELETE", `/people/${A}/data?confirm=${A}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.deleted.academy_badge_awards).toBe(3);
    expect((await call("a", "GET", "/me/badges")).body.awards).toEqual([]);
    expect((await call("b", "GET", "/me/badges")).body.awards).toHaveLength(1);
  });

  it("deleting a badge deletes its awards", async () => {
    const r = await call("admin", "DELETE", "/badges/mvp");
    expect(r.body).toEqual({ ok: true, awards: 1 });
    expect((await call("b", "GET", "/me/badges")).body.awards).toEqual([]);
  });
});
