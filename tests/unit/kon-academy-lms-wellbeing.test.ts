/**
 * kon-academy-lms 1.4.0 — the break notice
 * ============================================================================
 *
 * Over HTTP, against PGlite with the kon's whole migration chain, the core's owner policies and a
 * NON-superuser role behind the host's RLS transaction. Time signals only; the learner can turn
 * notices off, and the team sees a notice only while the learner shares it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { createAcademyLMSRoutes } from "../../kons/kon-academy-lms/academy-lms.routes";
import { registerAcademyPolicy } from "../../kons/kon-academy-lms/academy.policy";
import { isLate } from "../../kons/kon-academy-lms/routes/wellbeing";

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

const signals = (body: { signals: Array<{ signal: string }> }) => body.signals.map((s) => s.signal).sort();

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  await client.exec(`
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES
      ('pf-a', '${A}', 'student'), ('pf-b', '${B}', 'student'), ('pf-s', '${ACTORS.staff.id}', 'supervisor');
    INSERT INTO assignment_groups (id, name, supervisor_principal_id) VALUES ('g1', 'Night shift', 'pf-s');
    INSERT INTO group_users (group_id, user_id) VALUES ('g1', '${A}');
    INSERT INTO courses (id, title, description, status) VALUES ('c1', 'Safety', 'd', 'published');
    INSERT INTO course_modules (id, course_id, title, position) VALUES ('m1', 'c1', 'One', 1);
    INSERT INTO quizzes (id, module_id, title, min_passing_score) VALUES ('qz1', 'm1', 'Quiz 1', 60);
    INSERT INTO assignments (id, course_id, user_id) VALUES ('as-a', 'c1', '${A}'), ('as-b', 'c1', '${B}');
  `);
  const db = await dropToAppRole(client);
  registerAcademyPolicy();
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const ctx = createTestKonContext({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    db: host.db as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    auth: auth as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    events: { emit: () => {}, on: () => {}, off: () => {} } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  request = requestAs(host.mount(createAcademyLMSRoutes(ctx)));
});

afterAll(async () => {
  await client?.close();
});

describe("late night", () => {
  it("is a window of hours, across midnight too", () => {
    expect(isLate(23, 23, 5)).toBe(true);
    expect(isLate(2, 23, 5)).toBe(true);
    expect(isLate(5, 23, 5)).toBe(false);
    expect(isLate(12, 23, 5)).toBe(false);
    expect(isLate(14, 13, 15)).toBe(true);
    expect(isLate(3, 3, 3)).toBe(false);
  });
});

describe("the thresholds", () => {
  it("are an academy administrator's, within range, and any learner reads them", async () => {
    expect((await call("a", "PUT", "/wellbeing-settings", { sessionMinutes: 60 })).status).toBe(403);
    expect((await call("staff", "PUT", "/wellbeing-settings", { sessionMinutes: 60 })).status).toBe(403);
    expect((await call("admin", "PUT", "/wellbeing-settings", { sessionMinutes: 10 })).status).toBe(400);
    expect((await call("admin", "PUT", "/wellbeing-settings", { lateStartHour: 24 })).status).toBe(400);
    // The late-night window never covers the current hour in UTC, so only the test that wants it sees it.
    const hour = new Date().getUTCHours();
    const r = await call("admin", "PUT", "/wellbeing-settings", {
      sessionMinutes: 60,
      failedAttempts: 3,
      lateStartHour: (hour + 2) % 24,
      lateEndHour: (hour + 3) % 24,
    });
    expect(r.body).toMatchObject({ enabled: true, sessionMinutes: 60, breakMinutes: 15, failedAttempts: 3, failedWindowMinutes: 30 });
    expect((await call("a", "GET", "/wellbeing-settings")).body).toMatchObject({ sessionMinutes: 60 });
  });
});

describe("the signals", () => {
  it("start quiet, with notices on and nothing shared", async () => {
    const r = await call("a", "GET", "/me/wellbeing");
    expect(r.body).toMatchObject({ enabled: true, notices: true, shareWithTeam: false, timeZone: null, signals: [], suggestions: [] });
    const first = await call("a", "POST", "/me/study-activity");
    expect(first.status).toBe(200);
    expect(first.body.signals).toEqual([]);
    expect(first.body.sessionStartedAt).not.toBeNull();
  });

  it("suggest a break after a long session with no pause", async () => {
    await superRows(`UPDATE academy_learner_wellbeing SET session_started_at = now() - interval '70 minutes', last_activity_at = now() - interval '1 minute' WHERE user_id = '${A}'`);
    const r = await call("a", "POST", "/me/study-activity");
    expect(signals(r.body)).toEqual(["long-session"]);
    expect(r.body.signals[0].minutes).toBeGreaterThanOrEqual(70);
    expect(r.body.suggestions[0]).toMatch(/break/);
  });

  it("start a new session after a pause", async () => {
    await superRows(`UPDATE academy_learner_wellbeing SET session_started_at = now() - interval '3 hours', last_activity_at = now() - interval '20 minutes' WHERE user_id = '${A}'`);
    const r = await call("a", "POST", "/me/study-activity");
    expect(r.body.signals).toEqual([]);
    expect(Date.now() - new Date(r.body.sessionStartedAt).getTime()).toBeLessThan(60_000);
  });

  it("see late night in the learner's own time zone", async () => {
    expect((await call("a", "PUT", "/me/wellbeing", { timeZone: "Not/AZone" })).status).toBe(400);
    expect((await call("a", "PUT", "/me/wellbeing", { timeZone: "UTC; DROP" })).status).toBe(400);
    // Etc/GMT-2 is two hours ahead of UTC: there it is the hour the window starts.
    expect((await call("a", "PUT", "/me/wellbeing", { timeZone: "Etc/GMT-2" })).body.timeZone).toBe("Etc/GMT-2");
    const hour = new Date().getUTCHours();
    await call("admin", "PUT", "/wellbeing-settings", { lateStartHour: (hour + 2) % 24, lateEndHour: (hour + 3) % 24 });
    const r = await call("a", "POST", "/me/study-activity");
    expect(signals(r.body)).toEqual(["late-night"]);
    await call("a", "PUT", "/me/wellbeing", { timeZone: null });
  });

  it("count many failed attempts in a short time", async () => {
    await superRows(`INSERT INTO quiz_results (id, user_id, quiz_id, score, score_percent, passed, taken_at) VALUES
      ('r1', '${A}', 'qz1', 0, 0, false, now() - interval '5 minutes'),
      ('r2', '${A}', 'qz1', 0, 0, false, now() - interval '4 minutes'),
      ('r3', '${A}', 'qz1', 0, 0, false, now() - interval '3 minutes'),
      ('r4', '${A}', 'qz1', 0, 0, false, now() - interval '2 hours')`);
    const r = await call("a", "GET", "/me/wellbeing");
    expect(r.body.signals).toEqual([{ signal: "failed-attempts", count: 3, minutes: 30 }]);
  });
});

describe("the learner's choice", () => {
  it("turns notices off: the clock is forgotten and nothing is recorded", async () => {
    const r = await call("a", "PUT", "/me/wellbeing", { notices: false });
    expect(r.body).toMatchObject({ notices: false, sessionStartedAt: null, lastActivityAt: null });
    const activity = await call("a", "POST", "/me/study-activity");
    expect(activity.body.signals).toEqual([]);
    expect(
      await superRows(`SELECT session_started_at, last_activity_at FROM academy_learner_wellbeing WHERE user_id = '${A}'`)
    ).toEqual([{ session_started_at: null, last_activity_at: null }]);
    expect((await call("a", "GET", "/me/wellbeing")).body.signals).toEqual([]);
    await call("a", "PUT", "/me/wellbeing", { notices: true });
  });

  it("keeps the notices from the team unless the learner shares them", async () => {
    await call("a", "POST", "/me/study-activity");
    expect(await superRows(`SELECT 1 FROM academy_wellbeing_notices`)).toEqual([]);
    expect((await call("staff", "GET", "/wellbeing-notices")).body).toMatchObject({ notices: [], total: 0 });
    // Not sharing, the learner cannot write a notice for the team either.
    await expect(
      sqlAs(client, "a", `INSERT INTO academy_wellbeing_notices (user_id, signals) VALUES ('${A}', '[]')`)
    ).rejects.toThrow();
  });

  it("shares only the last notice, with the learner's supervisor and the administrators", async () => {
    await call("a", "PUT", "/me/wellbeing", { shareWithTeam: true });
    const r = await call("a", "POST", "/me/study-activity");
    expect(signals(r.body)).toEqual(["failed-attempts"]);
    const seen = await call("staff", "GET", "/wellbeing-notices");
    expect(seen.body.total).toBe(1);
    expect(seen.body.notices[0]).toMatchObject({ userId: A, signals: [{ signal: "failed-attempts", count: 3, minutes: 30 }] });
    expect(Object.keys(seen.body.notices[0]).sort()).toEqual(["noticedAt", "signals", "userId"]);
    expect((await call("admin", "GET", "/wellbeing-notices")).body.total).toBe(1);
    expect((await call("a", "GET", "/wellbeing-notices")).status).toBe(403);
    expect(await sqlAs(client, "b", "SELECT user_id FROM academy_wellbeing_notices")).toEqual([]);
    // The study clock itself is never the team's.
    expect(await sqlAs(client, "staff", "SELECT user_id FROM academy_learner_wellbeing")).toEqual([]);
  });

  it("stops sharing: the notice leaves the team's view", async () => {
    await call("a", "PUT", "/me/wellbeing", { shareWithTeam: false });
    expect((await call("staff", "GET", "/wellbeing-notices")).body.total).toBe(0);
    expect(await superRows(`SELECT 1 FROM academy_wellbeing_notices`)).toEqual([]);
  });
});

describe("off for the academy", () => {
  it("records nothing and suggests nothing", async () => {
    await call("admin", "PUT", "/wellbeing-settings", { enabled: false });
    await call("b", "POST", "/me/study-activity");
    expect(await superRows(`SELECT 1 FROM academy_learner_wellbeing WHERE user_id = '${B}'`)).toEqual([]);
    expect((await call("a", "GET", "/me/wellbeing")).body).toMatchObject({ enabled: false, signals: [] });
    await call("admin", "PUT", "/wellbeing-settings", { enabled: true });
  });
});

describe("personal data", () => {
  it("goes in the learner's export and is erased with them", async () => {
    await call("a", "PUT", "/me/wellbeing", { shareWithTeam: true });
    await call("a", "POST", "/me/study-activity");
    const exported = await call("a", "GET", "/me/data-export");
    expect(exported.body.tables.academy_learner_wellbeing).toHaveLength(1);
    expect(exported.body.tables.academy_wellbeing_notices).toHaveLength(1);
    const erased = await call("admin", "DELETE", `/people/${A}/data?confirm=${A}`);
    expect(erased.body.deleted).toMatchObject({ academy_learner_wellbeing: 1, academy_wellbeing_notices: 1 });
  });
});
