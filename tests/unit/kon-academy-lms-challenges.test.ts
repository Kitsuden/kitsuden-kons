/**
 * kon-academy-lms 1.4.0 — 1-vs-1 challenges, turn-based
 * ============================================================================
 *
 * Over HTTP, against PGlite with the kon's whole migration chain, the core's owner policies and a
 * NON-superuser role behind the host's RLS transaction.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { createAcademyLMSRoutes } from "../../kons/kon-academy-lms/academy-lms.routes";
import { registerAcademyPolicy } from "../../kons/kon-academy-lms/academy.policy";

import { ACTORS, APP_ROLE, dropToAppRole, migratedBase, requestAs, sqlAs, testAuth } from "./helpers/safe-kons-bench";

const KON = "kon-academy-lms";
const OWNED_TABLES = resolve(__dirname, "../../.kitsuden/apps/api/src/db/rls-owned-tables.sql");
const chain = readdirSync(resolve(__dirname, `../../kons/${KON}/migrations`))
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort();

const A = ACTORS.a.id;
const B = ACTORS.b.id;
const M = ACTORS.member.id;

let client: PGlite;
let request: ReturnType<typeof requestAs>;
const events: { name: string; payload: Record<string, unknown> }[] = [];
const named = (name: string) => events.filter((e) => e.name === name);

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

const QUESTIONS = ["q1", "q2", "q3", "q4", "q5"];
const right = (q: string) => `o-${q}-r`;
const wrong = (q: string) => `o-${q}-w`;
/** Answers to a challenge's questions: the first `n` right, the rest wrong. */
async function answersFor(actor: "a" | "b", id: string, n: number) {
  const r = await call(actor, "GET", `/challenges/${id}/questions`);
  expect(r.status).toBe(200);
  const out: Record<string, string> = {};
  r.body.questions.forEach((q: { id: string }, i: number) => (out[q.id] = i < n ? right(q.id) : wrong(q.id)));
  return out;
}

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  await client.exec(`
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES
      ('pf-a', '${A}', 'student'), ('pf-b', '${B}', 'student'), ('pf-m', '${M}', 'student'),
      ('pf-s', '${ACTORS.staff.id}', 'supervisor');
    INSERT INTO courses (id, title, description, status) VALUES ('c1', 'Safety', 'd', 'published'), ('c2', 'Other', 'd', 'published');
    INSERT INTO course_modules (id, course_id, title, position) VALUES ('m1', 'c1', 'One', 1);
    INSERT INTO quizzes (id, module_id, title) VALUES ('qz1', 'm1', 'Quiz');
    INSERT INTO questions (id, quiz_id, text, score) VALUES
      ${QUESTIONS.map((q) => `('${q}', 'qz1', 'Question ${q}', 10)`).join(", ")};
    INSERT INTO question_options (id, question_id, text, is_correct) VALUES
      ${QUESTIONS.map((q) => `('${right(q)}', '${q}', 'yes', true), ('${wrong(q)}', '${q}', 'no', false)`).join(",\n      ")};
    INSERT INTO assignments (id, course_id, user_id) VALUES ('as-a', 'c1', '${A}'), ('as-b', 'c1', '${B}'), ('as-m', 'c2', '${M}');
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
    events: {
      emit: (name: string, payload: Record<string, unknown>) => events.push({ name, payload }),
      on: () => {},
      off: () => {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  request = requestAs(host.mount(createAcademyLMSRoutes(ctx)));
});

afterAll(async () => {
  await client?.close();
});

const ids: Record<string, string> = {};

describe("joining", () => {
  it("challenges are off until an administrator turns them on", async () => {
    expect((await call("a", "GET", "/challenges/me")).body).toMatchObject({ enabled: false, joined: false });
    expect((await call("a", "PUT", "/challenges/me", { displayName: "Ana A." })).status).toBe(409);
    expect((await call("a", "PUT", "/community/settings", { challengesEnabled: true })).status).toBe(403);
    expect((await call("admin", "PUT", "/community/settings", { challengeQuestions: 2 })).status).toBe(400);
    const r = await call("admin", "PUT", "/community/settings", {
      challengesEnabled: true,
      challengesPerDay: 2,
      challengeQuestions: 3,
      challengeHours: 2,
    });
    expect(r.body).toMatchObject({ challengesEnabled: true, challengesPerDay: 2, challengeQuestions: 3, challengeHours: 2 });
  });

  it("nobody is listed, nor challenged, without joining", async () => {
    expect((await call("a", "PUT", "/challenges/me", { displayName: "Ana A." })).body).toMatchObject({ joined: true });
    expect((await call("a", "GET", "/courses/c1/challengers")).body.players).toEqual([]);
    const b = await call("b", "PUT", "/challenges/me", { displayName: "Beto B." });
    ids.playerB = b.body.playerId;
    const m = await call("member", "PUT", "/challenges/me", { displayName: "Mia" });
    ids.playerM = m.body.playerId;
    const list = await call("a", "GET", "/courses/c1/challengers");
    // Only players enrolled in the course, never the caller, never an account id.
    expect(list.body.players).toEqual([{ playerId: ids.playerB, displayName: "Beto B." }]);
    expect(JSON.stringify(list.body)).not.toContain(B);
    expect((await call("member", "GET", "/courses/c1/challengers")).status).toBe(404);
  });
});

describe("a challenge", () => {
  it("goes only to a player enrolled in the same course", async () => {
    const mine = (await call("a", "GET", "/challenges/me")).body.playerId;
    expect((await call("a", "POST", "/courses/c1/challenges", { opponent: ids.playerM })).status).toBe(404);
    expect((await call("a", "POST", "/courses/c1/challenges", { opponent: mine })).status).toBe(404);
    expect((await call("a", "POST", "/courses/c1/challenges", { opponent: "nobody" })).status).toBe(404);
    const r = await call("a", "POST", "/courses/c1/challenges", { opponent: ids.playerB });
    expect(r.status).toBe(201);
    expect(r.body.challenge).toMatchObject({ status: "pending", role: "challenger", opponentName: "Beto B.", questions: 3, maxScore: 30 });
    ids.c1 = r.body.challenge.id;
    expect((await call("a", "POST", "/courses/c1/challenges", { opponent: ids.playerB })).status).toBe(409);
    const theirs = await call("b", "GET", "/challenges");
    expect(theirs.body.challenges[0]).toMatchObject({ id: ids.c1, role: "opponent", opponentName: "Ana A." });
    expect((await call("member", "GET", `/challenges/${ids.c1}`)).status).toBe(404);
  });

  it("only the invited player accepts; questions come once accepted, without solutions", async () => {
    expect((await call("b", "GET", `/challenges/${ids.c1}/questions`)).status).toBe(409);
    expect((await call("a", "POST", `/challenges/${ids.c1}/accept`)).status).toBe(409);
    const r = await call("b", "POST", `/challenges/${ids.c1}/accept`);
    expect(r.body.challenge.status).toBe("active");
    expect((await call("b", "POST", `/challenges/${ids.c1}/accept`)).status).toBe(409);
    const q = await call("a", "GET", `/challenges/${ids.c1}/questions`);
    expect(q.body.questions).toHaveLength(3);
    expect(JSON.stringify(q.body)).not.toMatch(/isCorrect|is_correct/);
    expect((await call("member", "GET", `/challenges/${ids.c1}/questions`)).status).toBe(404);
  });

  it("the server grades both, says who won, and never sends the answers back", async () => {
    const mine = await call("a", "POST", `/challenges/${ids.c1}/answers`, { answers: await answersFor("a", ids.c1, 3) });
    expect(mine.status).toBe(200);
    expect(mine.body.challenge).toMatchObject({ status: "active", answered: true, yourScore: 30 });
    expect(mine.body.challenge.opponentScore).toBeUndefined();
    expect(JSON.stringify(mine.body)).not.toMatch(/o-q\d-[rw]/);
    expect((await call("a", "GET", `/challenges/${ids.c1}/questions`)).status).toBe(409);
    expect((await call("a", "POST", `/challenges/${ids.c1}/answers`, { answers: {} })).status).toBe(409);
    expect(named("academy-lms:challenge.ended")).toEqual([]);

    const theirs = await call("b", "POST", `/challenges/${ids.c1}/answers`, { answers: await answersFor("b", ids.c1, 1) });
    expect(theirs.body.challenge).toMatchObject({ status: "finished", yourScore: 10, opponentScore: 30, result: "lost" });
    expect((await call("a", "GET", `/challenges/${ids.c1}`)).body.challenge).toMatchObject({ result: "won", yourScore: 30, opponentScore: 10 });
    expect(named("academy-lms:challenge.ended").map((e) => e.payload)).toEqual([
      { challengeId: ids.c1, courseId: "c1", userId: A, result: "won", score: "30", maxScore: "30" },
      { challengeId: ids.c1, courseId: "c1", userId: B, result: "lost", score: "10", maxScore: "30" },
    ]);
  });

  it("an option of another question earns nothing", async () => {
    const r = await call("a", "POST", "/courses/c1/challenges", { opponent: ids.playerB });
    ids.c2 = r.body.challenge.id;
    await call("b", "POST", `/challenges/${ids.c2}/accept`);
    const q = (await call("b", "GET", `/challenges/${ids.c2}/questions`)).body.questions.map((x: { id: string }) => x.id);
    const swapped = { [q[0]]: right(q[1]), [q[1]]: right(q[2]), [q[2]]: right(q[0]) };
    expect((await call("b", "POST", `/challenges/${ids.c2}/answers`, { answers: swapped })).body.challenge.yourScore).toBe(0);
  });

  it("a learner starts at most the academy's daily number", async () => {
    // Ana started 2 today: the limit, counted before anything else.
    const sent = await call("a", "POST", "/courses/c1/challenges", { opponent: ids.playerB });
    expect(sent.status).toBe(429);
    expect(sent.body.error).toMatch(/2 challenges a day/);
    await superRows(`UPDATE academy_challenges SET status = 'finished' WHERE id = '${ids.c2}'`);
    expect((await call("a", "POST", "/courses/c1/challenges", { opponent: ids.playerB })).status).toBe(429);
  });

  it("past its deadline an invitation expires and an accepted challenge goes to who answered", async () => {
    const r = await call("b", "POST", "/courses/c1/challenges", { opponent: (await call("a", "GET", "/challenges/me")).body.playerId });
    ids.c3 = r.body.challenge.id;
    await superRows(`UPDATE academy_challenges SET deadline = now() - interval '1 minute' WHERE id = '${ids.c3}'`);
    expect((await call("a", "GET", `/challenges/${ids.c3}`)).body.challenge.status).toBe("expired");
    expect((await call("a", "POST", `/challenges/${ids.c3}/accept`)).status).toBe(409);

    const s = await call("b", "POST", "/courses/c1/challenges", { opponent: (await call("a", "GET", "/challenges/me")).body.playerId });
    ids.c4 = s.body.challenge.id;
    await call("a", "POST", `/challenges/${ids.c4}/accept`);
    await call("b", "POST", `/challenges/${ids.c4}/answers`, { answers: await answersFor("b", ids.c4, 2) });
    await superRows(`UPDATE academy_challenges SET deadline = now() - interval '1 minute' WHERE id = '${ids.c4}'`);
    const late = await call("a", "GET", "/challenges");
    expect(late.body.challenges.find((x: { id: string }) => x.id === ids.c4)).toMatchObject({ status: "finished", result: "lost", yourScore: 0, opponentScore: 20 });
    expect((await call("a", "POST", `/challenges/${ids.c4}/answers`, { answers: {} })).status).toBe(409);
  });

  it("challenges, answers and reports are written only by the routes", async () => {
    expect((await sqlAs(client, "a", "SELECT user_id FROM academy_challenge_answers")).every((r) => r.user_id === A)).toBe(true);
    expect(await sqlAs(client, "member", "SELECT id FROM academy_challenges")).toEqual([]);
    expect(await sqlAs(client, "a", `UPDATE academy_challenges SET winner_id = '${A}' RETURNING id`)).toEqual([]);
    await expect(
      sqlAs(
        client,
        "a",
        `INSERT INTO academy_challenges (id, course_id, challenger_id, opponent_id, question_ids, max_score, deadline)
         VALUES ('forged', 'c1', '${A}', '${B}', '[]', 0, now())`
      )
    ).rejects.toThrow();
    expect(await sqlAs(client, "b", `UPDATE academy_challenge_answers SET score = 999 RETURNING id`)).toEqual([]);
  });
});

describe("reports and moderation", () => {
  it("a participant reports once; the team reads it with both names", async () => {
    expect((await call("member", "POST", `/challenges/${ids.c1}/report`, { reason: "x" })).status).toBe(404);
    const r = await call("a", "POST", `/challenges/${ids.c1}/report`, { reason: "Offensive name" });
    expect(r.status).toBe(201);
    ids.report = r.body.report.id;
    expect((await call("a", "POST", `/challenges/${ids.c1}/report`, { reason: "again" })).status).toBe(409);
    expect((await call("b", "GET", "/challenge-reports")).status).toBe(403);
    // A supervisor with no groups supervises nobody.
    expect((await call("staff", "GET", "/challenge-reports")).body.reports).toEqual([]);
    const list = await call("admin", "GET", "/challenge-reports");
    expect(list.body.reports).toEqual([
      expect.objectContaining({ id: ids.report, reporterName: "Ana A.", reportedName: "Beto B.", reason: "Offensive name", status: "open" }),
    ]);
  });

  it("removing the reported player cancels their open challenges", async () => {
    const open = await call("a", "POST", "/courses/c1/challenges", { opponent: ids.playerB });
    expect(open.status).toBe(429); // still Ana's daily limit
    await superRows(`UPDATE academy_challenges SET created_at = now() - interval '2 days' WHERE challenger_id = '${A}'`);
    ids.c5 = (await call("a", "POST", "/courses/c1/challenges", { opponent: ids.playerB })).body.challenge.id;
    expect((await call("staff", "POST", `/challenge-reports/${ids.report}/resolve`, { action: "remove" })).status).toBe(404);
    const r = await call("admin", "POST", `/challenge-reports/${ids.report}/resolve`, { action: "remove" });
    expect(r.body.report).toMatchObject({ status: "removed", cancelled: 1 });
    expect((await call("b", "GET", "/challenges/me")).body.joined).toBe(false);
    expect((await call("a", "GET", `/challenges/${ids.c5}`)).body.challenge.status).toBe("cancelled");
    expect((await call("admin", "POST", `/challenge-reports/${ids.report}/resolve`, { action: "dismiss" })).status).toBe(409);
  });
});

describe("leaving and erasure", () => {
  it("leaving cancels one's open challenges", async () => {
    await call("b", "PUT", "/challenges/me", { displayName: "Beto B." });
    const c = await call("a", "POST", "/courses/c1/challenges", { opponent: (await call("b", "GET", "/challenges/me")).body.playerId });
    expect(c.status).toBe(201);
    expect((await call("b", "DELETE", "/challenges/me")).body).toEqual({ joined: false, cancelled: 1 });
  });

  it("erasure keeps the other player's challenges, without this person", async () => {
    const exported = await call("a", "GET", "/me/data-export");
    expect(exported.body.tables.academy_challenges.length).toBeGreaterThanOrEqual(5);
    expect(exported.body.tables.academy_challenge_reports).toHaveLength(1);
    const r = await call("admin", "DELETE", `/people/${A}/data?confirm=${A}`);
    expect(r.body.anonymized.academy_challenges).toBeGreaterThanOrEqual(5);
    expect(r.body.anonymized.academy_challenge_reports).toBe(1);
    expect(r.body.deleted.academy_challenge_players).toBe(1);
    expect(r.body.deleted.academy_challenge_answers).toBeGreaterThanOrEqual(1);
    expect(await superRows(`SELECT id FROM academy_challenges WHERE '${A}' IN (challenger_id, opponent_id, coalesce(winner_id, ''))`)).toEqual([]);
    const won = await superRows<{ winner_id: string }>(`SELECT winner_id FROM academy_challenges WHERE id = '${ids.c1}'`);
    expect(won[0].winner_id).toMatch(/^erased:/);
    expect((await call("b", "GET", `/challenges/${ids.c1}`)).body.challenge).toMatchObject({ result: "lost", opponentName: "Former player" });
  });
});
