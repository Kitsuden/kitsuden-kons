/**
 * kon-academy-lms 1.4.0 — the learner profile and the broader forum
 * ============================================================================
 *
 * Over HTTP, against PGlite with the kon's whole migration chain, the core's owner policies and a
 * NON-superuser role behind the host's RLS transaction, with a double of the core's agent engine
 * that records what reaches the model.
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what the engine was asked
const runs: any[] = [];
const answers: string[] = [];
const fakeAgents = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- KonAgentRun
  run: async (options: any) => {
    runs.push(options);
    const response = answers.shift();
    if (response === undefined) throw new Error("the test queued no answer");
    return { response, sessionId: "s", traceId: `t-${runs.length}`, provider: "test", model: "m", tokensIn: 1, tokensOut: 1, toolCalls: [] };
  },
};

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
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES
      ('pf-a', '${A}', 'student'), ('pf-b', '${B}', 'student'), ('pf-s', '${ACTORS.staff.id}', 'supervisor');
    INSERT INTO courses (id, title, description, status) VALUES ('c1', 'Safety', 'd', 'published'), ('c2', 'Other', 'd', 'published');
    INSERT INTO course_modules (id, course_id, title, position) VALUES ('m1', 'c1', 'One', 1);
    INSERT INTO topics (id, module_id, title, content, position) VALUES ('t1', 'm1', 'Extinguishers', 'Pull, aim, squeeze, sweep.', 1);
    INSERT INTO assignments (id, course_id, user_id) VALUES ('as-a', 'c1', '${A}'), ('as-b', 'c1', '${B}');
  `);
  const db = await dropToAppRole(client);
  registerAcademyPolicy();
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const ctx = createTestKonContext({
    // PGlite has one connection: the AI quota's own transaction would wait on the request's.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    db: { ...host.db, background: undefined } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial test context
    auth: auth as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    events: { emit: () => {}, on: () => {}, off: () => {} } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    agents: fakeAgents as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  request = requestAs(host.mount(createAcademyLMSRoutes(ctx)));
});

afterAll(async () => {
  await client?.close();
});

describe("the learner profile", () => {
  it("starts empty and takes only what it knows", async () => {
    expect((await call("b", "GET", "/me/learner-profile")).body).toMatchObject({ goal: null, level: null, useForAi: true });
    expect((await call("b", "PUT", "/me/learner-profile", { level: "guru" })).status).toBe(400);
    expect((await call("b", "PUT", "/me/learner-profile", { language: "es; DROP" })).status).toBe(400);
    expect((await call("b", "PUT", "/me/learner-profile", { hoursPerWeek: 200 })).status).toBe(400);
    expect((await call("b", "PUT", "/me/learner-profile", { userId: A })).status).toBe(400);
    const r = await call("b", "PUT", "/me/learner-profile", {
      goal: "Pass the fire warden exam",
      level: "beginner",
      language: "es",
      hoursPerWeek: 3,
      explanationStyle: "examples",
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ goal: "Pass the fire warden exam", level: "beginner", explanationStyle: "examples" });
    expect((await call("b", "PUT", "/me/learner-profile", { hoursPerWeek: null })).body).toMatchObject({ hoursPerWeek: null, level: "beginner" });
  });

  it("is its owner's alone", async () => {
    expect((await call("a", "GET", "/me/learner-profile")).body.goal).toBeNull();
    expect(await sqlAs(client, "a", "SELECT user_id FROM academy_learner_profiles")).toEqual([]);
    expect(await sqlAs(client, "staff", "SELECT user_id FROM academy_learner_profiles")).toEqual([]);
    expect(await sqlAs(client, "a", `UPDATE academy_learner_profiles SET goal = 'x' WHERE user_id = '${B}' RETURNING user_id`)).toEqual([]);
  });

  it("reaches the tutor only with consent, without the learner's name or id", async () => {
    await call("admin", "PUT", "/ai/settings", { authorAgentId: "author-agent", tutorAgentId: "tutor-agent", learnerFeatures: true });
    const before = runs.length;
    expect((await call("b", "POST", "/ai/courses/c1/tutor", { message: "Which way do I sweep?" })).status).toBe(409);
    expect(runs).toHaveLength(before);

    await call("b", "PUT", "/ai/consent", { granted: true });
    answers.push("Side to side.");
    expect((await call("b", "POST", "/ai/courses/c1/tutor", { message: "Which way do I sweep?" })).status).toBe(200);
    const run = runs.at(-1);
    expect(run.message).toContain("Level: beginner");
    expect(run.message).toContain("Prefers explanations with examples");
    expect(run.message).toContain("Answer in the language: es");
    expect(run.message).toContain("Pass the fire warden exam");
    for (const text of [run.context, run.message]) {
      expect(text).not.toContain(B);
      expect(text).not.toContain(ACTORS.b.name);
      expect(text).not.toContain(ACTORS.b.email);
    }
  });

  it("stays out of the model when the learner says so", async () => {
    await call("b", "PUT", "/me/learner-profile", { useForAi: false });
    answers.push("Side to side.");
    await call("b", "POST", "/ai/courses/c1/tutor", { message: "Again?" });
    expect(runs.at(-1).message).not.toContain("Pass the fire warden exam");
    expect(runs.at(-1).message).not.toContain("Level: beginner");
  });

  it("is in the export and goes with erasure", async () => {
    const mine = await call("b", "GET", "/me/data-export");
    expect(mine.body.tables.academy_learner_profiles).toEqual([expect.objectContaining({ goal: "Pass the fire warden exam" })]);
    expect((await call("b", "DELETE", "/me/learner-profile")).body).toEqual({ ok: true });
    await call("b", "PUT", "/me/learner-profile", { goal: "Again" });
    const r = await call("admin", "DELETE", `/people/${B}/data?confirm=${B}`);
    expect(r.body.deleted.academy_learner_profiles).toBe(1);
    expect(await superRows(`SELECT user_id FROM academy_learner_profiles`)).toEqual([]);
    // Assignments went with B's data: give the course back for the forum below.
    await superRows(`INSERT INTO assignments (id, course_id, user_id) VALUES ('as-b2', 'c1', '${B}')`);
  });
});

const ids: Record<string, string> = {};

describe("the forum", () => {
  it("administrators keep the categories", async () => {
    expect((await call("a", "POST", "/forum/categories", { name: "General" })).status).toBe(403);
    const general = await call("admin", "POST", "/forum/categories", { name: "General", description: "Anything", position: 1 });
    expect(general.status).toBe(201);
    ids.general = general.body.category.id;
    const old = await call("admin", "POST", "/forum/categories", { name: "Old", position: 2 });
    ids.old = old.body.category.id;
    expect((await call("admin", "PUT", `/forum/categories/${ids.old}`, { active: false })).body.category.active).toBe(false);
    expect((await call("a", "GET", "/forum/categories")).body.categories.map((c: { name: string }) => c.name)).toEqual(["General"]);
    expect((await call("admin", "GET", "/forum/categories")).body.categories).toHaveLength(2);
    expect(await sqlAs(client, "a", `UPDATE academy_forum_categories SET name = 'x' RETURNING id`)).toEqual([]);
  });

  it("learners of a course ask about the whole course, in a category", async () => {
    const q = await call("a", "POST", "/courses/c1/questions", { body: "Is there an exam?", categoryId: ids.general });
    expect(q.status).toBe(201);
    expect(q.body.post).toMatchObject({ topicId: null, courseId: "c1", categoryId: ids.general, parentId: null });
    ids.q = q.body.post.id;
    expect((await call("a", "POST", "/courses/c1/questions", { body: "x", categoryId: ids.old })).status).toBe(404);
    expect((await call("a", "POST", "/courses/c2/questions", { body: "x" })).status).toBe(404);
    expect((await call("member", "GET", "/courses/c1/questions")).status).toBe(404);

    const t = await call("a", "POST", "/topics/t1/questions", { body: "Which way?", categoryId: ids.general });
    expect(t.body.post).toMatchObject({ topicId: "t1", courseId: "c1", categoryId: ids.general });
    // A topic's question is not one about the whole course.
    const course = await call("b", "GET", "/courses/c1/questions");
    expect(course.body.questions.map((x: { id: string }) => x.id)).toEqual([ids.q]);
    expect((await call("b", "GET", `/topics/t1/questions?categoryId=${ids.general}`)).body.questions).toHaveLength(1);
    expect((await call("b", "GET", `/courses/c1/questions?categoryId=${ids.old}`)).body.questions).toEqual([]);
  });

  it("answers, the accepted answer and moderation work as with topics", async () => {
    const a = await call("b", "POST", `/topic-posts/${ids.q}/answers`, { body: "Yes, at the end." });
    expect(a.status).toBe(201);
    expect(a.body.post).toMatchObject({ courseId: "c1", topicId: null, parentId: ids.q });
    expect((await call("member", "POST", `/topic-posts/${ids.q}/answers`, { body: "x" })).status).toBe(404);
    expect((await call("a", "POST", `/topic-posts/${a.body.post.id}/accept`)).body.post.accepted).toBe(true);
    expect((await call("admin", "POST", `/topic-posts/${ids.q}/moderate`, { status: "hidden" })).status).toBe(200);
    const seen = await call("b", "GET", "/courses/c1/questions");
    expect(seen.body.questions[0]).toMatchObject({ body: "[removed by moderation]", authorName: null });
    expect(seen.body.questions[0].answers[0]).toMatchObject({ body: "Yes, at the end.", accepted: true });
    expect(await sqlAs(client, "b", `UPDATE topic_posts SET body = 'x' WHERE id = '${ids.q}' RETURNING id`)).toEqual([]);
  });

  it("a post must be about a topic or a course", async () => {
    await expect(
      superRows(`INSERT INTO topic_posts (id, user_id, body) VALUES ('nowhere', '${A}', 'x')`)
    ).rejects.toThrow(/topic_posts_about_something/);
  });

  it("deleting a category leaves its questions without one", async () => {
    expect((await call("admin", "DELETE", `/forum/categories/${ids.general}`)).body).toEqual({ ok: true });
    expect(await superRows(`SELECT category_id FROM topic_posts WHERE id = '${ids.q}'`)).toEqual([{ category_id: null }]);
    expect((await call("admin", "DELETE", `/forum/categories/${ids.general}`)).status).toBe(404);
  });
});
