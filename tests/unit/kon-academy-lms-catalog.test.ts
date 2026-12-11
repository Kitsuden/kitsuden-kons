/**
 * kon-academy-lms 1.4.0 — open catalog, self-enrolment and scene topics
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
import { gradeScene, sceneForLearner, sceneProblem } from "../../kons/kon-academy-lms/services/scene";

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

async function asSuper(sql: string) {
  await client.exec(`RESET ROLE; ${sql}; SET ROLE ${APP_ROLE}`);
}

const SCENE = {
  version: 1,
  size: { width: 1280, height: 720 },
  duration: 20,
  actors: [],
  steps: [],
  quiz: [
    { question: "First step?", options: ["Pull", "Sweep"], answer: 0, explain: "Pull the pin first." },
    { question: "Last step?", options: ["Pull", "Sweep"], answer: 1 },
    { question: "Aim where?", options: ["Base", "Top", "Wall"], answer: 0 },
  ],
};

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  await client.exec(`
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES
      ('pf-a', '${A}', 'student'), ('pf-b', '${B}', 'student');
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

describe("scene services", () => {
  it("a learner's copy of a scene carries no answers", () => {
    const copy = sceneForLearner(SCENE) as typeof SCENE;
    expect(copy.quiz[0]).toEqual({ question: "First step?", options: ["Pull", "Sweep"] });
    expect(JSON.stringify(copy)).not.toContain("Pull the pin first");
    expect(SCENE.quiz[0].answer).toBe(0);
  });

  it("grading needs every answer, and 70% passes", () => {
    expect(gradeScene(SCENE, [0])).toEqual({ error: "Answer all 3 questions, in order" });
    expect(gradeScene(SCENE, [0, 1, 1])).toMatchObject({ percent: 67, passed: false });
    expect(gradeScene(SCENE, [0, 1, 0])).toMatchObject({ percent: 100, passed: true });
  });

  it("a quiz answer must point to one of its options", () => {
    expect(sceneProblem(SCENE)).toBeNull();
    expect(sceneProblem({ ...SCENE, quiz: [{ question: "q", options: ["a", "b"], answer: 2 }] })).toMatch(/question 1/);
    // Nothing that makes every learner's browser fetch from an outside host.
    expect(sceneProblem({ ...SCENE, audio: "https://tracker.example/v.mp3" })).toMatch(/outside/);
    expect(sceneProblem({ ...SCENE, audio: "//tracker.example/v.mp3" })).toMatch(/outside/);
  });
});

describe("the open catalog", () => {
  it("an open course is listed once published, and only then", async () => {
    const open = await call("admin", "POST", "/courses", { title: "Open fire safety", description: "For anyone", enrollment: "open" });
    expect(open.status).toBe(201);
    ids.open = open.body.course.id;
    const closed = await call("admin", "POST", "/courses", { title: "Internal audit", description: "Staff only" });
    ids.closed = closed.body.course.id;
    expect((await call("a", "GET", "/catalog")).body.courses).toEqual([]);

    await asSuper(`UPDATE courses SET status = 'published', published_at = now() WHERE id IN ('${ids.open}', '${ids.closed}')`);
    const catalog = await call("a", "GET", "/catalog");
    expect(catalog.status).toBe(200);
    expect(catalog.body.courses.map((c: { id: string }) => c.id)).toEqual([ids.open]);
    expect(catalog.body.courses[0]).toMatchObject({ enrolled: false });
    expect((await call("a", "GET", "/catalog?q=fire")).body.total).toBe(1);
    expect((await call("a", "GET", "/catalog?q=100%25")).body.total).toBe(0);
  });

  it("a learner enrols, sees the course, and enrolling again changes nothing", async () => {
    expect((await call("a", "GET", `/courses/${ids.open}`)).status).toBe(404);
    const r = await call("a", "POST", `/courses/${ids.open}/enroll`);
    expect(r.status).toBe(201);
    expect(r.body.assignment).toMatchObject({ userId: A, selfEnrolled: true });
    expect(events.some((e) => e.name === "academy-lms:assignment.created" && e.payload.userId === A)).toBe(true);
    expect((await call("a", "GET", `/courses/${ids.open}`)).status).toBe(200);
    expect((await call("a", "POST", `/courses/${ids.open}/enroll`)).body).toMatchObject({ already: true });
    expect((await call("a", "GET", "/catalog")).body.courses[0].enrolled).toBe(true);
  });

  it("a course that is not open cannot be enrolled in", async () => {
    expect((await call("a", "POST", `/courses/${ids.closed}/enroll`)).status).toBe(404);
    expect((await call("a", "POST", "/courses/nope/enroll")).status).toBe(404);
  });

  it("a learner leaves only what they enrolled in", async () => {
    expect((await call("admin", "POST", "/assignments", { courseId: ids.closed, userId: A })).status).toBe(201);
    expect((await call("a", "DELETE", `/courses/${ids.closed}/enroll`)).status).toBe(409);
    expect((await call("a", "DELETE", `/courses/${ids.open}/enroll`)).body).toMatchObject({ enrolled: false });
    expect((await call("a", "GET", `/courses/${ids.open}`)).status).toBe(404);
    expect((await call("a", "POST", `/courses/${ids.open}/enroll`)).status).toBe(201);
  });
});

describe("scene topics", () => {
  it("a scene topic needs a valid scene", async () => {
    const mod = await call("admin", "POST", "/modules", { courseId: ids.open, title: "Before" });
    expect(mod.status).toBe(201);
    ids.module = mod.body.module.id;
    const base = { moduleId: ids.module, title: "PASS", content: "The four steps" };
    expect((await call("admin", "POST", "/topics", { ...base, kind: "scene" })).status).toBe(400);
    expect((await call("admin", "POST", "/topics", { ...base, kind: "scene", scene: { ...SCENE, background: "url(x)" } })).status).toBe(400);
    const ok = await call("admin", "POST", "/topics", { ...base, kind: "scene", scene: SCENE });
    expect(ok.status).toBe(201);
    ids.scene = ok.body.topic.id;
    const text = await call("admin", "POST", "/topics", { ...base, title: "Reading", position: 2 });
    ids.text = text.body.topic.id;
  });

  it("a learner receives the scene without its answers, everywhere", async () => {
    const topic = await call("a", "GET", `/topics/${ids.scene}`);
    expect(topic.status).toBe(200);
    expect(topic.body.topic.scene.quiz[0]).toEqual({ question: "First step?", options: ["Pull", "Sweep"] });
    const course = await call("a", "GET", `/courses/${ids.open}`);
    expect(JSON.stringify(course.body)).not.toContain('"answer"');
    expect(JSON.stringify(course.body)).not.toContain("Pull the pin first");
    // The team sees the whole scene.
    expect((await call("admin", "GET", `/topics/${ids.scene}`)).body.topic.scene.quiz[0].answer).toBe(0);
  });

  it("a scene with questions is completed by passing them, not by marking it", async () => {
    expect((await call("a", "POST", `/topics/${ids.scene}/complete`)).status).toBe(409);
    expect((await call("a", "POST", `/topics/${ids.text}/scene-answers`, { answers: [0] })).status).toBe(409);
    expect((await call("a", "POST", `/topics/${ids.scene}/scene-answers`, { answers: [0, 1] })).status).toBe(400);

    const failed = await call("a", "POST", `/topics/${ids.scene}/scene-answers`, { answers: [1, 1, 0] });
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ percent: 67, passed: false, completed: false });
    expect(failed.body.questions[0]).toMatchObject({ correct: false, answer: 0, explain: "Pull the pin first." });

    const passed = await call("a", "POST", `/topics/${ids.scene}/scene-answers`, { answers: [0, 1, 0] });
    expect(passed.body).toMatchObject({ percent: 100, passed: true, completed: true });
    const topic = await call("a", "GET", `/topics/${ids.scene}`);
    expect(topic.body.completed).toBe(true);
    expect((await call("a", "POST", `/topics/${ids.scene}/complete`)).status).toBe(200);
  });

  it("a learner who cannot open the course cannot answer its scene", async () => {
    expect((await call("b", "POST", `/topics/${ids.scene}/scene-answers`, { answers: [0, 1, 0] })).status).toBe(404);
  });

  it("scene results: the owner reads and adds, never changes; others do not read them", async () => {
    expect(await sqlAs(client, "b", "SELECT id FROM scene_results")).toEqual([]);
    expect((await sqlAs(client, "a", "SELECT id FROM scene_results")).length).toBe(2);
    expect(await sqlAs(client, "a", "UPDATE scene_results SET passed = true RETURNING id")).toEqual([]);
  });
});
