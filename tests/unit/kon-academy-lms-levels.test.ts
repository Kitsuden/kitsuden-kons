/**
 * kon-academy-lms 1.4.0 — levels and ranks from the community points
 * ============================================================================
 *
 * Over HTTP, against PGlite with the kon's whole migration chain, the core's owner policies and a
 * NON-superuser role behind the host's RLS transaction. The bus is a double like the core's:
 * `delivered` runs the kon's listeners as the host does after a commit.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { createAcademyLMSRoutes } from "../../kons/kon-academy-lms/academy-lms.routes";
import { registerAcademyPolicy } from "../../kons/kon-academy-lms/academy.policy";
import { listenToBadgeEvents } from "../../kons/kon-academy-lms/services/badges";
import { listenToLevelEvents } from "../../kons/kon-academy-lms/services/levels";
import { DEFAULT_TIERS, levelFor, TiersSchema } from "../../kons/kon-academy-lms/services/points";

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

const listeners = new Map<string, Array<(data: unknown) => void>>();
const emitted: { name: string; payload: Record<string, unknown> }[] = [];
const bus = {
  on: (name: string, fn: (data: unknown) => void) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
  off: () => {},
  emit: (name: string, payload: Record<string, unknown>) => emitted.push({ name, payload }),
};
async function delivered(name: string, payload: Record<string, unknown>) {
  for (const fn of listeners.get(name) ?? []) fn(payload);
  await new Promise((r) => setTimeout(r, 60));
}
const named = (name: string) => emitted.filter((e) => e.name === name);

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
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  await client.exec(`
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES ('pf-a', '${A}', 'student'), ('pf-b', '${B}', 'student');
    INSERT INTO courses (id, title, description, status) VALUES ('c1', 'Safety', 'd', 'published'), ('c2', 'First aid', 'd', 'published');
    INSERT INTO course_modules (id, course_id, title, position) VALUES ('m1', 'c1', 'One', 1), ('m2', 'c1', 'Two', 2);
    INSERT INTO quizzes (id, module_id, title) VALUES ('qz1', 'm1', 'Quiz'), ('qz2', 'm2', 'Quiz 2');
  `);
  const db = await dropToAppRole(client);
  registerAcademyPolicy();
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const ctx = createTestKonContext({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    db: { ...host.db, background: undefined } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    auth: auth as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    events: bus as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  request = requestAs(host.mount(createAcademyLMSRoutes(ctx)));
  listenToLevelEvents(ctx);
  listenToBadgeEvents(ctx);
});

afterAll(async () => {
  await client?.close();
});

describe("tiers, without a database", () => {
  it("a level is the highest tier the points reach, with the next one to go", () => {
    expect(levelFor(0, DEFAULT_TIERS)).toMatchObject({ level: 1, name: "Newcomer", next: { level: 2, pointsToGo: 100 } });
    expect(levelFor(110, DEFAULT_TIERS)).toMatchObject({ level: 2, name: "Learner", next: { level: 3, pointsToGo: 190 } });
    expect(levelFor(99_999, DEFAULT_TIERS)).toMatchObject({ level: 5, name: "Master", next: null });
  });

  it("tiers start at 0 and climb", () => {
    expect(TiersSchema.safeParse([{ name: "A", minPoints: 0 }, { name: "B", minPoints: 10 }]).success).toBe(true);
    expect(TiersSchema.safeParse([{ name: "A", minPoints: 5 }]).success).toBe(false);
    expect(TiersSchema.safeParse([{ name: "A", minPoints: 0 }, { name: "B", minPoints: 0 }]).success).toBe(false);
    expect(TiersSchema.safeParse([]).success).toBe(false);
    expect(TiersSchema.safeParse([{ name: "", minPoints: 0 }]).success).toBe(false);
  });
});

describe("levels over HTTP", () => {
  it("are off until an administrator turns them on, with the tiers they choose", async () => {
    expect((await call("a", "GET", "/levels")).body).toMatchObject({ enabled: false, custom: false, points: { course: 100, quiz: 10 } });
    expect((await call("a", "GET", "/me/level")).status).toBe(409);
    expect((await call("a", "PUT", "/levels", { enabled: true })).status).toBe(403);
    expect((await call("admin", "PUT", "/levels", { tiers: [{ name: "X", minPoints: 3 }] })).status).toBe(400);
    const r = await call("admin", "PUT", "/levels", {
      enabled: true,
      tiers: [
        { name: "Seed", minPoints: 0 },
        { name: "Sprout", minPoints: 20 },
        { name: "Tree", minPoints: 100 },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ enabled: true, custom: true, tiers: [{ level: 1, name: "Seed" }, { level: 2 }, { level: 3, minPoints: 100 }] });
    // Levels have their own route; the community settings say only whether they are on.
    const settings = await call("a", "GET", "/community/settings");
    expect(settings.body.levelsEnabled).toBe(true);
    expect(settings.body.tiers).toBeUndefined();
  });

  it("a learner reads their own level from courses and quizzes passed", async () => {
    await superRows(`
      INSERT INTO quiz_results (id, user_id, quiz_id, score, score_percent, passed) VALUES
        ('r1', '${A}', 'qz1', 10, 100, true), ('r2', '${A}', 'qz1', 10, 100, true), ('r3', '${A}', 'qz2', 0, 0, false)`);
    // The same quiz passed twice counts once.
    expect((await call("a", "GET", "/me/level")).body).toMatchObject({ points: 10, quizzes: 1, level: 1, name: "Seed", next: { pointsToGo: 10 } });
    await superRows(`INSERT INTO course_progress (id, user_id, course_id, completed, completed_at) VALUES ('cp-a', '${A}', 'c1', true, now())`);
    expect((await call("a", "GET", "/me/level")).body).toMatchObject({ points: 110, courses: 1, level: 3, name: "Tree", next: null });
    expect((await call("b", "GET", "/me/level")).body).toMatchObject({ points: 0, level: 1 });
  });

  it("the ranking shows the level of who joined, over all time", async () => {
    await call("admin", "PUT", "/community/settings", { rankingEnabled: true });
    await call("a", "PUT", "/ranking/me", { displayName: "Ana A." });
    const r = await call("b", "GET", "/ranking?period=30");
    expect(r.body.entries[0]).toMatchObject({ displayName: "Ana A.", points: 110, level: 3, levelName: "Tree" });
    await call("admin", "PUT", "/levels", { enabled: false });
    expect((await call("b", "GET", "/ranking")).body.entries[0].level).toBeUndefined();
    await call("admin", "PUT", "/levels", { enabled: true });
  });
});

describe("level.reached", () => {
  it("is said once per level, after the commit, and never while levels are off", async () => {
    await delivered("academy-lms:course.completed", { courseId: "c1", userId: A });
    expect(named("academy-lms:level.reached").map((e) => e.payload)).toEqual([
      { userId: A, level: "2", name: "Sprout" },
      { userId: A, level: "3", name: "Tree" },
    ]);
    await delivered("academy-lms:quiz.passed", { quizId: "qz1", userId: A });
    expect(named("academy-lms:level.reached")).toHaveLength(2);
    expect(await superRows(`SELECT level, points FROM academy_learner_levels WHERE user_id = '${A}'`)).toEqual([{ level: 3, points: 110 }]);

    await call("admin", "PUT", "/levels", { enabled: false });
    await superRows(`INSERT INTO course_progress (id, user_id, course_id, completed, completed_at) VALUES ('cp-b', '${B}', 'c2', true, now())`);
    await delivered("academy-lms:course.completed", { courseId: "c2", userId: B });
    expect(named("academy-lms:level.reached")).toHaveLength(2);
    await call("admin", "PUT", "/levels", { enabled: true });
  });

  it("a badge rule may name a level", async () => {
    const badge = await call("admin", "POST", "/badges", {
      key: "grown",
      name: "Grown",
      rule: { event: "academy-lms:level.reached", match: { level: "3" } },
    });
    expect(badge.status).toBe(201);
    await delivered("academy-lms:course.completed", { courseId: "c2", userId: B });
    const reached = named("academy-lms:level.reached").filter((e) => e.payload.userId === B);
    expect(reached.map((e) => e.payload.level)).toEqual(["2", "3"]);
    for (const e of reached) await delivered(e.name, e.payload);
    expect(named("academy-lms:badge.awarded").map((e) => [e.payload.key, e.payload.userId])).toEqual([["grown", B]]);
  });

  it("the mark of a level is the learner's to read and nobody's to write", async () => {
    expect(await sqlAs(client, "a", "SELECT user_id FROM academy_learner_levels")).toEqual([{ user_id: A }]);
    expect(await sqlAs(client, "a", `UPDATE academy_learner_levels SET level = 1 WHERE user_id = '${A}' RETURNING level`)).toEqual([]);
    await expect(
      sqlAs(client, "member", `INSERT INTO academy_learner_levels (user_id, level, points) VALUES ('${ACTORS.member.id}', 9, 0)`)
    ).rejects.toThrow();
  });

  it("erasing a learner takes their level mark with it", async () => {
    const r = await call("admin", "DELETE", `/people/${B}/data?confirm=${B}`);
    expect(r.body.deleted.academy_learner_levels).toBe(1);
  });
});
