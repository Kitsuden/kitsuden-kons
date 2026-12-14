/**
 * kon-academy-lms 1.4.0 — the initial diagnostic of a course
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

/** The right option of each question is `o-<question>-r`, the wrong one `o-<question>-w`. */
const right = (q: string) => `o-${q}-r`;
const wrong = (q: string) => `o-${q}-w`;

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  const questions = ["q11", "q12", "q13", "q21", "q22", "q23"];
  await client.exec(`
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES ('pf-a', '${A}', 'student'), ('pf-b', '${B}', 'student');
    INSERT INTO courses (id, title, description, status) VALUES ('c1', 'Safety', 'd', 'published');
    INSERT INTO course_modules (id, course_id, title, position) VALUES ('m1', 'c1', 'One', 1), ('m2', 'c1', 'Two', 2);
    INSERT INTO topics (id, module_id, title, content, position) VALUES
      ('t1', 'm1', 'First', 'x', 1), ('t1b', 'm1', 'First, more', 'x', 2), ('t2', 'm2', 'Second', 'y', 1);
    INSERT INTO quizzes (id, module_id, title, min_passing_score) VALUES ('qz1', 'm1', 'Quiz 1', 60), ('qz2', 'm2', 'Quiz 2', 60);
    INSERT INTO questions (id, quiz_id, text, score) VALUES
      ('q11', 'qz1', 'One one', 10), ('q12', 'qz1', 'One two', 10), ('q13', 'qz1', 'One three', 10),
      ('q21', 'qz2', 'Two one', 10), ('q22', 'qz2', 'Two two', 10), ('q23', 'qz2', 'Two three', 10);
    INSERT INTO question_options (id, question_id, text, is_correct) VALUES
      ${questions.map((q) => `('${right(q)}', '${q}', 'yes', true), ('${wrong(q)}', '${q}', 'no', false)`).join(",\n      ")};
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

const ids: Record<string, string> = {};

describe("the diagnostic", () => {
  it("is off until an academy administrator offers it", async () => {
    expect((await call("a", "GET", "/courses/c1/diagnostic")).body).toMatchObject({ enabled: false, attemptsLeft: 1 });
    expect((await call("a", "POST", "/courses/c1/diagnostic")).status).toBe(409);
    expect((await call("a", "PUT", "/courses/c1/diagnostic-settings", { enabled: true })).status).toBe(403);
    expect((await call("admin", "PUT", "/courses/c1/diagnostic-settings", { attempts: 9 })).status).toBe(400);
    const r = await call("admin", "PUT", "/courses/c1/diagnostic-settings", { enabled: true, attempts: 2, questionsPerModule: 2 });
    expect(r.body).toEqual({ courseId: "c1", enabled: true, attempts: 2, questionsPerModule: 2 });
  });

  it("only a learner of the course takes it", async () => {
    expect((await call("member", "GET", "/courses/c1/diagnostic")).status).toBe(404);
    expect((await call("member", "POST", "/courses/c1/diagnostic")).status).toBe(404);
  });

  it("draws questions per module without saying which option is right", async () => {
    const r = await call("a", "POST", "/courses/c1/diagnostic");
    expect(r.status).toBe(201);
    ids.first = r.body.attempt.id;
    expect(r.body.modules.map((m: { moduleId: string }) => m.moduleId)).toEqual(["m1", "m2"]);
    for (const m of r.body.modules) {
      expect(m.questions).toHaveLength(2);
      for (const q of m.questions) expect(q.options).toHaveLength(2);
    }
    expect(JSON.stringify(r.body)).not.toMatch(/isCorrect|is_correct|explanation/);
    // Starting again returns the same open attempt, never a new draw.
    const again = await call("a", "POST", "/courses/c1/diagnostic");
    expect(again.status).toBe(200);
    expect(again.body.attempt.id).toBe(ids.first);
    expect(again.body.modules).toEqual(
      r.body.modules.map((m: { questions: Array<{ id: string }> }) =>
        expect.objectContaining({ questions: m.questions.map((q) => expect.objectContaining({ id: q.id })) })
      )
    );
    ids.served = JSON.stringify(r.body.modules.flatMap((m: { questions: Array<{ id: string }> }) => m.questions.map((q) => q.id)));
  });

  it("is graded per module on the server; a module passed is known, by placement", async () => {
    const served: string[] = JSON.parse(ids.served);
    const answers: Record<string, string> = {};
    for (const q of served) answers[q] = q.startsWith("q1") ? right(q) : wrong(q);
    expect((await call("b", "POST", `/diagnostic-attempts/${ids.first}/answers`, { answers })).status).toBe(404);
    const r = await call("a", "POST", `/diagnostic-attempts/${ids.first}/answers`, { answers });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      placedModules: 1,
      placedTopics: 2,
      results: [
        { moduleId: "m1", percent: 100, passed: true },
        { moduleId: "m2", percent: 0, passed: false },
      ],
    });
    expect(JSON.stringify(r.body)).not.toMatch(/o-q\d+-[rw]/);
    const topics = await superRows<{ topic_id: string; via_placement: boolean }>(
      `SELECT topic_id, via_placement FROM topic_progress WHERE user_id = '${A}' ORDER BY topic_id`
    );
    expect(topics).toEqual([
      { topic_id: "t1", via_placement: true },
      { topic_id: "t1b", via_placement: true },
    ]);
    expect((await call("a", "POST", `/diagnostic-attempts/${ids.first}/answers`, { answers })).status).toBe(409);
    expect((await call("a", "GET", "/courses/c1/diagnostic")).body).toMatchObject({
      attemptsUsed: 1,
      attemptsLeft: 1,
      open: null,
      last: { placedModules: 1 },
    });
  });

  it("an option counts only for its own question, and only questions served count", async () => {
    const r = await call("a", "POST", "/courses/c1/diagnostic");
    expect(r.status).toBe(201);
    const m2: string[] = r.body.modules.find((m: { moduleId: string }) => m.moduleId === "m2").questions.map((q: { id: string }) => q.id);
    const other = ["q21", "q22", "q23"].find((q) => !m2.includes(q))!;
    // The right option of ANOTHER question for each served one, and the right one of a question not served.
    const answers: Record<string, string> = { [m2[0]]: right(m2[1]), [m2[1]]: right(m2[0]), [other]: right(other) };
    const graded = await call("a", "POST", `/diagnostic-attempts/${r.body.attempt.id}/answers`, { answers });
    expect(graded.body.results.find((x: { moduleId: string }) => x.moduleId === "m2")).toMatchObject({ percent: 0, passed: false });
    expect(await superRows(`SELECT id FROM topic_progress WHERE user_id = '${A}' AND topic_id = 't2'`)).toEqual([]);
  });

  it("the attempts run out", async () => {
    const r = await call("a", "POST", "/courses/c1/diagnostic");
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/attempts/);
  });

  it("attempts are the learner's to read and nobody's to rewrite", async () => {
    expect((await sqlAs(client, "a", "SELECT user_id FROM academy_diagnostic_attempts")).length).toBe(2);
    expect(await sqlAs(client, "b", "SELECT user_id FROM academy_diagnostic_attempts")).toEqual([]);
    expect(
      await sqlAs(client, "a", `UPDATE academy_diagnostic_attempts SET submitted_at = NULL RETURNING id`)
    ).toEqual([]);
    await expect(
      sqlAs(
        client,
        "b",
        `INSERT INTO academy_diagnostic_attempts (id, user_id, course_id, question_ids) VALUES ('x', '${B}', 'c1', '[]')`
      )
    ).rejects.toThrow();
  });

  it("export and erasure take the attempts", async () => {
    const mine = await call("a", "GET", "/me/data-export");
    expect(mine.body.tables.academy_diagnostic_attempts).toHaveLength(2);
    const r = await call("admin", "DELETE", `/people/${A}/data?confirm=${A}`);
    expect(r.body.deleted.academy_diagnostic_attempts).toBe(2);
  });
});
