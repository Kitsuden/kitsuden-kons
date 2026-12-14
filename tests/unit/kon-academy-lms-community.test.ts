/**
 * kon-academy-lms 1.4.0 — questions per topic, the opt-in ranking, module completion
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
const events: { name: string; payload: Record<string, unknown> }[] = [];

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

const named = (name: string) => events.filter((e) => e.name === name);

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  await client.exec(`
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES
      ('pf-a', '${A}', 'student'), ('pf-b', '${B}', 'student'), ('pf-s', '${ACTORS.staff.id}', 'supervisor');
    INSERT INTO courses (id, title, description, status) VALUES ('c1', 'Safety', 'd', 'published');
    INSERT INTO course_modules (id, course_id, title, position) VALUES ('m1', 'c1', 'One', 1), ('m2', 'c1', 'Two', 2);
    INSERT INTO topics (id, module_id, title, content, position) VALUES
      ('t1', 'm1', 'First', 'x', 1), ('t2', 'm2', 'Second', 'y', 1);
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

describe("questions per topic", () => {
  it("learners of the course ask and answer; others cannot even read", async () => {
    const q = await call("a", "POST", "/topics/t1/questions", { body: "Why pull the pin first?" });
    expect(q.status).toBe(201);
    expect(q.body.post).toMatchObject({ authorName: "Ana", byTeam: false, mine: true, parentId: null });
    ids.q = q.body.post.id;
    expect((await call("member", "GET", "/topics/t1/questions")).status).toBe(404);
    expect((await call("member", "POST", "/topics/t1/questions", { body: "x" })).status).toBe(404);

    const a = await call("b", "POST", `/topic-posts/${ids.q}/answers`, { body: "Or it will not spray." });
    expect(a.status).toBe(201);
    ids.a = a.body.post.id;
    expect((await call("b", "POST", `/topic-posts/${ids.a}/answers`, { body: "nested" })).status).toBe(422);

    const thread = await call("b", "GET", "/topics/t1/questions");
    expect(thread.status).toBe(200);
    expect(thread.body.questions).toHaveLength(1);
    expect(thread.body.questions[0]).toMatchObject({ body: "Why pull the pin first?", mine: false });
    expect(thread.body.questions[0].answers[0]).toMatchObject({ body: "Or it will not spray.", mine: true });
    expect(JSON.stringify(thread.body)).not.toContain(A);
  });

  it("only the author edits; only the question's author or the team accepts", async () => {
    expect((await call("b", "PUT", `/topic-posts/${ids.q}`, { body: "hijacked" })).status).toBe(404);
    expect((await call("a", "PUT", `/topic-posts/${ids.q}`, { body: "Why the pin, first?" })).status).toBe(200);
    expect((await call("b", "POST", `/topic-posts/${ids.a}/accept`)).status).toBe(403);
    const ok = await call("a", "POST", `/topic-posts/${ids.a}/accept`);
    expect(ok.status).toBe(200);
    expect(ok.body.post.accepted).toBe(true);
    // Through the database too: a learner cannot touch someone else's post.
    expect(await sqlAs(client, "b", `UPDATE topic_posts SET body = 'x' WHERE id = '${ids.q}' RETURNING id`)).toEqual([]);
  });

  it("the team hides a post; learners see its place, not its words", async () => {
    // A supervisor with no groups supervises nobody.
    expect((await call("staff", "POST", `/topic-posts/${ids.q}/moderate`, { status: "hidden" })).status).toBe(404);
    expect((await call("a", "POST", `/topic-posts/${ids.q}/moderate`, { status: "hidden" })).status).toBe(403);
    expect((await call("admin", "POST", `/topic-posts/${ids.q}/moderate`, { status: "hidden" })).status).toBe(200);
    const thread = await call("b", "GET", "/topics/t1/questions");
    expect(thread.body.questions[0]).toMatchObject({ body: "[removed by moderation]", authorName: null });
    expect(JSON.stringify(thread.body)).not.toContain("Why the pin");
    expect((await call("admin", "GET", "/topics/t1/questions")).body.questions[0].body).toBe("Why the pin, first?");
    expect((await call("b", "POST", `/topic-posts/${ids.q}/answers`, { body: "more" })).status).toBe(404);
    await call("admin", "POST", `/topic-posts/${ids.q}/moderate`, { status: "visible" });
  });

  it("a question others answered is hidden, not deleted; a lone post is deleted", async () => {
    const r = await call("a", "DELETE", `/topic-posts/${ids.q}`);
    expect(r.body).toMatchObject({ ok: true, hidden: true });
    expect((await call("b", "GET", "/topics/t1/questions")).body.questions[0].answers).toHaveLength(1);
    expect((await call("a", "DELETE", `/topic-posts/${ids.a}`)).status).toBe(404);
    expect((await call("b", "DELETE", `/topic-posts/${ids.a}`)).body).toEqual({ ok: true });
  });

  it("an administrator turns questions off and on", async () => {
    expect((await call("a", "PUT", "/community/settings", { questionsEnabled: false })).status).toBe(403);
    expect((await call("admin", "PUT", "/community/settings", { questionsEnabled: false })).status).toBe(200);
    expect((await call("a", "GET", "/topics/t1/questions")).body).toMatchObject({ enabled: false, questions: [] });
    expect((await call("a", "POST", "/topics/t1/questions", { body: "x" })).status).toBe(409);
    await call("admin", "PUT", "/community/settings", { questionsEnabled: true });
  });

  it("a learner writes at most 20 posts an hour", async () => {
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await call("b", "POST", "/topics/t2/questions", { body: `q${i}` })).status;
    expect(last).toBe(429);
    await superRows(`DELETE FROM topic_posts WHERE user_id = '${B}' AND topic_id = 't2'`);
  });
});

describe("module completion", () => {
  it("is said once per module, and the course after it", async () => {
    expect((await call("a", "POST", "/topics/t1/complete")).status).toBe(200);
    expect(named("academy-lms:module.completed").map((e) => e.payload)).toEqual([{ courseId: "c1", moduleId: "m1", userId: A }]);
    await call("a", "POST", "/topics/t1/complete");
    expect(named("academy-lms:module.completed")).toHaveLength(1);
    expect(named("academy-lms:course.completed")).toHaveLength(0);
    await call("a", "POST", "/topics/t2/complete");
    expect(named("academy-lms:module.completed").map((e) => e.payload.moduleId)).toEqual(["m1", "m2"]);
    expect(named("academy-lms:course.completed")).toHaveLength(1);
  });

  it("module progress is as private as course progress", async () => {
    expect((await sqlAs(client, "a", "SELECT module_id FROM module_progress")).length).toBe(2);
    expect(await sqlAs(client, "b", "SELECT module_id FROM module_progress")).toEqual([]);
  });
});

describe("the ranking", () => {
  it("is off until an administrator turns it on", async () => {
    expect((await call("a", "GET", "/ranking")).status).toBe(409);
    expect((await call("a", "PUT", "/ranking/me", { displayName: "Ana A." })).status).toBe(409);
    expect((await call("admin", "PUT", "/community/settings", { rankingEnabled: true })).body.rankingEnabled).toBe(true);
  });

  it("lists only who joined, under the name they chose", async () => {
    expect((await call("b", "GET", "/ranking")).body).toMatchObject({ entries: [], joined: false, you: null });
    expect((await call("a", "PUT", "/ranking/me", { displayName: "Ana A." })).status).toBe(200);
    const r = await call("b", "GET", "/ranking");
    expect(r.body.entries).toEqual([{ rank: 1, displayName: "Ana A.", points: 100, courses: 1, quizzes: 0, you: false }]);
    expect(JSON.stringify(r.body)).not.toContain(A);

    await call("b", "PUT", "/ranking/me", { displayName: "B" });
    const both = await call("b", "GET", "/ranking");
    expect(both.body.you).toMatchObject({ rank: 2, displayName: "B", points: 0, you: true });
    expect((await call("b", "GET", "/ranking?groupId=nope")).status).toBe(404);
  });

  it("a learner's entry is theirs alone", async () => {
    expect(await sqlAs(client, "b", `SELECT user_id FROM ranking_entries WHERE user_id = '${A}'`)).toEqual([]);
    expect((await call("a", "DELETE", "/ranking/me")).body).toEqual({ joined: false });
    expect((await call("b", "GET", "/ranking")).body.entries.map((e: { displayName: string }) => e.displayName)).toEqual(["B"]);
  });
});

describe("erasure and the community", () => {
  it("a question others answered stays, without its author; the rest goes", async () => {
    const q = await call("a", "POST", "/topics/t2/questions", { body: "My name is Ana, why?" });
    await call("b", "POST", `/topic-posts/${q.body.post.id}/answers`, { body: "Because." });
    await call("a", "POST", "/topics/t2/questions", { body: "Lonely question" });
    await call("a", "PUT", "/ranking/me", { displayName: "Ana A." });

    const r = await call("admin", "DELETE", `/people/${A}/data?confirm=${A}`);
    expect(r.status).toBe(200);
    expect(r.body.anonymized.topic_posts).toBeGreaterThanOrEqual(1);
    expect(r.body.deleted.ranking_entries).toBe(1);
    const left = await superRows<{ body: string; user_id: string; author_name: string | null }>(
      `SELECT body, user_id, author_name FROM topic_posts WHERE parent_id IS NULL AND topic_id = 't2'`
    );
    expect(left).toEqual([{ body: "[deleted]", user_id: expect.stringMatching(/^erased:/), author_name: null }]);
    expect(await superRows(`SELECT id FROM topic_posts WHERE user_id = '${A}'`)).toEqual([]);
    expect(await superRows(`SELECT id FROM topic_posts WHERE user_id = '${B}' AND body = 'Because.'`)).toHaveLength(1);
  });
});
