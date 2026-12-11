/**
 * kon-badges 0.1.0 — the catalog, awards by hand and by rules, erasure
 * ============================================================================
 *
 * Over HTTP, against PGlite with the kon's migrations and a NON-superuser role behind the
 * host's RLS transaction. Rules are fed through a small event bus, as another kon would emit.
 */
import { readdirSync } from "node:fs";
import { resolve } from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import { respondError } from "@kitsuden/engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { earnedBy } from "../../kons/kon-badges/badges.engine";
import { registerBadgesPolicy } from "../../kons/kon-badges/badges.policy";
import { createKonBadges, listenToRules } from "../../kons/kon-badges/badges.routes";

import { ACTORS, APP_ROLE, dropToAppRole, migratedBase, requestAs, sqlAs, testAuth } from "./helpers/safe-kons-bench";

const KON = "kon-badges";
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
/** Another kon emits: the kon's listeners run, and this waits until they wrote. */
async function otherKonEmits(name: string, payload: Record<string, unknown>) {
  for (const fn of listeners.get(name) ?? []) fn(payload);
  await new Promise((r) => setTimeout(r, 30));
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

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  const db = await dropToAppRole(client);
  registerBadgesPolicy();
  const auth = testAuth();
  const host = rlsHost(db, auth);
  ctx = createTestKonContext({
    // PGlite has one connection: `background` would wait on an open request transaction. Events
    // here are emitted outside requests, so the listener's own run is the same.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    db: { ...host.db, background: undefined } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    auth: auth as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    events: bus as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  const app = host.mount(createKonBadges(ctx));
  app.onError((err, c) => respondError(c, err));
  request = requestAs(app);
});

beforeEach(() => registerBadgesPolicy());

afterAll(async () => {
  await client?.close();
});

describe("rules, without a database", () => {
  const rule = { event: "academy-lms:module.completed", match: { courseId: "c1" }, subject: "moduleId" };
  it("an event earns a badge when its values match, once per subject", () => {
    expect(earnedBy(rule, "academy-lms:module.completed", { courseId: "c1", moduleId: "m1", userId: A })).toEqual({ userId: A, subject: "m1" });
    expect(earnedBy(rule, "academy-lms:module.completed", { courseId: "c2", moduleId: "m1", userId: A })).toBeNull();
    expect(earnedBy(rule, "academy-lms:course.completed", { courseId: "c1", moduleId: "m1", userId: A })).toBeNull();
    expect(earnedBy(rule, "academy-lms:module.completed", { courseId: "c1", moduleId: "m1" })).toBeNull();
    expect(earnedBy(rule, "academy-lms:module.completed", { courseId: { $ne: 1 }, moduleId: "m1", userId: A })).toBeNull();
    expect(earnedBy({ event: "x:y", match: {} }, "x:y", { userId: A })).toEqual({ userId: A, subject: "" });
  });
});

describe("the catalog", () => {
  it("only an administrator creates badges; a bad rule or an outside image is refused", async () => {
    const body = { key: "module-finisher", name: "Module finisher", rule: { event: "academy-lms:module.completed", subject: "moduleId" } };
    expect((await call("anon", "POST", "/badges", body)).status).toBe(401);
    expect((await call("a", "POST", "/badges", body)).status).toBe(403);
    expect((await call("admin", "POST", "/badges", { ...body, key: "x", rule: { event: "not an event" } })).status).toBe(422);
    expect((await call("admin", "POST", "/badges", { ...body, key: "x", image: "https://tracker.example/b.png" })).status).toBe(422);
    const r = await call("admin", "POST", "/badges", body);
    expect(r.status).toBe(201);
    expect((await call("admin", "POST", "/badges", body)).status).toBe(409);
    await call("admin", "POST", "/badges", { key: "safety-c1", name: "Safety graduate", rule: { event: "academy-lms:course.completed", match: { courseId: "c1" } } });
    await call("admin", "POST", "/badges", { key: "mvp", name: "Tournament MVP", image: "/media/mvp.png" });
  });

  it("everyone reads the active catalog; the rules are the administrator's", async () => {
    const list = await call("anon", "GET", "/badges");
    expect(list.status).toBe(200);
    expect(list.body.badges.map((b: { key: string }) => b.key)).toEqual(["module-finisher", "safety-c1", "mvp"]);
    expect(list.body.badges[0].rule).toBeUndefined();
    expect((await call("admin", "GET", "/badges")).body.badges[0].rule).toMatchObject({ event: "academy-lms:module.completed" });
  });
});

describe("rules on other kons' events", () => {
  it("the kon listens to the events its rules name", async () => {
    expect([...listeners.keys()].sort()).toEqual(["academy-lms:course.completed", "academy-lms:module.completed"]);
    await listenToRules(ctx);
    expect(listeners.get("academy-lms:module.completed")).toHaveLength(1);
    expect([...listeners.keys()]).toContain("academy-lms:learner.erased");
    expect([...listeners.keys()]).toContain("auth:user.deleted");
  });

  it("an event earns the badge once per subject, and says so", async () => {
    await otherKonEmits("academy-lms:module.completed", { courseId: "c1", moduleId: "m1", userId: A });
    await otherKonEmits("academy-lms:module.completed", { courseId: "c1", moduleId: "m1", userId: A });
    await otherKonEmits("academy-lms:module.completed", { courseId: "c1", moduleId: "m2", userId: A });
    await otherKonEmits("academy-lms:course.completed", { courseId: "c2", userId: A });
    await otherKonEmits("academy-lms:course.completed", { courseId: "c1", userId: A });
    const mine = await call("a", "GET", "/me/awards");
    expect(mine.status).toBe(200);
    expect(mine.body.awards.map((w: { badge: { key: string }; subject: string }) => `${w.badge.key}/${w.subject}`).sort()).toEqual([
      "module-finisher/m1",
      "module-finisher/m2",
      "safety-c1/",
    ]);
    expect(emitted.filter((e) => e.name === "badges:badge.awarded")).toHaveLength(3);
  });

  it("a switched-off badge is no longer earned", async () => {
    expect((await call("admin", "PATCH", "/badges/module-finisher", { active: false })).status).toBe(200);
    await otherKonEmits("academy-lms:module.completed", { courseId: "c1", moduleId: "m3", userId: A });
    expect((await call("a", "GET", "/me/awards")).body.awards).toHaveLength(3);
    expect((await call("anon", "GET", "/badges/module-finisher")).status).toBe(404);
    await call("admin", "PATCH", "/badges/module-finisher", { active: true });
  });
});

describe("awards by hand", () => {
  it("an administrator or an agent with the scope awards; nobody else", async () => {
    const body = { badge: "mvp", userId: B, subject: "cup-2026", reason: "Final MVP" };
    expect((await call("a", "POST", "/awards", body)).status).toBe(403);
    expect((await call({ agent: ["kon:badges:list-badges"] }, "POST", "/awards", body)).status).toBe(403);
    const bot = await call({ agent: ["kon:badges:award-badge"] }, "POST", "/awards", body);
    expect(bot.status).toBe(201);
    expect((await call("admin", "POST", "/awards", body)).body).toMatchObject({ already: true });
    expect((await call("admin", "POST", "/awards", { ...body, badge: "nope" })).status).toBe(404);
    expect((await call("anon", "GET", "/badges/mvp")).body.awarded).toBe(1);
  });

  it("awards are their owner's: others read none and nobody writes their own", async () => {
    expect((await call("a", "GET", "/me/awards")).body.awards.some((w: { badge: { key: string } }) => w.badge.key === "mvp")).toBe(false);
    expect(await sqlAs(client, "a", `SELECT id FROM badge_awards WHERE user_id = '${B}'`)).toEqual([]);
    const [badge] = await superRows<{ id: string }>("SELECT id FROM badges WHERE key = 'mvp'");
    const forged = await sqlAs(client, "a", `INSERT INTO badge_awards (badge_id, user_id, source) VALUES ('${badge.id}', '${A}', 'manual') RETURNING id`).catch(() => "refused");
    expect(forged).toBe("refused");
    expect((await call("a", "GET", `/users/${B}/awards`)).status).toBe(403);
    expect((await call("admin", "GET", `/users/${B}/awards`)).body.awards[0]).toMatchObject({ source: "manual", reason: "Final MVP" });
  });

  it("an administrator revokes an award", async () => {
    const [award] = await superRows<{ id: string }>(`SELECT id FROM badge_awards WHERE user_id = '${B}'`);
    expect((await call("admin", "DELETE", `/awards/${award.id}`)).status).toBe(200);
    expect((await call("admin", "DELETE", `/awards/${award.id}`)).status).toBe(404);
    expect(emitted.some((e) => e.name === "badges:badge.revoked" && e.payload.userId === B)).toBe(true);
  });
});

describe("erasure", () => {
  it("the academy erasing a learner erases the badges earned in the academy, not the others", async () => {
    await call("admin", "POST", "/awards", { badge: "mvp", userId: A });
    await otherKonEmits("academy-lms:learner.erased", { userId: A });
    const left = (await call("admin", "GET", `/users/${A}/awards`)).body.awards;
    expect(left.map((w: { badge: { key: string } }) => w.badge.key)).toEqual(["mvp"]);
  });

  it("an administrator erases everything of a person, confirming the id", async () => {
    expect((await call("admin", "DELETE", `/users/${A}/awards?confirm=${B}`)).status).toBe(400);
    const r = await call("admin", "DELETE", `/users/${A}/awards?confirm=${A}`);
    expect(r.body).toEqual({ deleted: 1 });
    expect((await call("a", "GET", "/me/awards")).body.awards).toEqual([]);
  });

  it("deleting a badge deletes its awards", async () => {
    await otherKonEmits("academy-lms:course.completed", { courseId: "c1", userId: B });
    const r = await call("admin", "DELETE", "/badges/safety-c1");
    expect(r.body).toEqual({ ok: true, awards: 1 });
  });

  it("the core deleting the account erases every award of the person, manual ones included", async () => {
    await otherKonEmits("academy-lms:module.completed", { courseId: "c1", moduleId: "m9", userId: B });
    await call("admin", "POST", "/awards", { badge: "mvp", userId: B, subject: "cup-2027" });
    await call("admin", "POST", "/awards", { badge: "mvp", userId: A, subject: "cup-2027" });
    expect((await call("admin", "GET", `/users/${B}/awards`)).body.awards).toHaveLength(2);
    await otherKonEmits("auth:user.deleted", { userId: B });
    expect((await call("admin", "GET", `/users/${B}/awards`)).body.awards).toEqual([]);
    expect((await call("admin", "GET", `/users/${A}/awards`)).body.awards).toHaveLength(1);
  });
});
