/**
 * kon-academy-lms 1.4.0 — personal paths and their recalibration
 * ============================================================================
 *
 * Over HTTP, against PGlite with the kon's whole migration chain, the core's owner policies and a
 * NON-superuser role behind the host's RLS transaction. A path is advice: these tests also check
 * that building, adjusting and resetting one never opens a module or marks anything as done.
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

/** Five questions of 20 points per quiz; the right option of each is `o-<question>-r`. */
const QUIZZES = ["qz1", "qz2", "qz3"];
const questionsOf = (quiz: string) => [1, 2, 3, 4, 5].map((n) => `${quiz}-q${n}`);
/** Answers `right` questions of the quiz right and the rest wrong. */
const answersFor = (quiz: string, right: number) =>
  Object.fromEntries(questionsOf(quiz).map((q, i) => [q, i < right ? `o-${q}-r` : `o-${q}-w`]));

/** The path's steps as "kind:module[:gap|:status]". */
const shape = (body: { steps: Array<{ kind: string; moduleId: string; gap?: string; status?: string }> }) =>
  body.steps.map((s) => (s.kind === "reinforce" ? `r:${s.moduleId}:${s.gap}` : `${s.moduleId}:${s.status}`));

const pathEvents = () => events.filter((e) => e.name === "academy-lms:path.changed");

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  const questions = QUIZZES.flatMap(questionsOf);
  await client.exec(`
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES ('pf-a', '${A}', 'student'), ('pf-b', '${B}', 'student');
    INSERT INTO courses (id, title, description, status) VALUES ('c1', 'Physics', 'd', 'published');
    INSERT INTO course_modules (id, course_id, title, position, active) VALUES
      ('m1', 'c1', 'Units', 1, true), ('m2', 'c1', 'Forces', 2, true), ('m3', 'c1', 'Energy', 3, true),
      ('m4', 'c1', 'Waves (hidden)', 4, false);
    INSERT INTO topics (id, module_id, title, content, position) VALUES
      ('t1', 'm1', 'Metres', 'x', 1), ('t2', 'm2', 'Newton', 'y', 1), ('t3', 'm3', 'Work', 'z', 1), ('t4', 'm4', 'Sound', 'w', 1);
    INSERT INTO quizzes (id, module_id, title, min_passing_score) VALUES
      ('qz1', 'm1', 'Q1', 60), ('qz2', 'm2', 'Q2', 60), ('qz3', 'm3', 'Q3', 60);
    INSERT INTO questions (id, quiz_id, text, score) VALUES
      ${questions.map((q) => `('${q}', '${q.split("-")[0]}', 'Question ${q}', 20)`).join(",\n      ")};
    INSERT INTO question_options (id, question_id, text, is_correct) VALUES
      ${questions.map((q) => `('o-${q}-r', '${q}', 'yes', true), ('o-${q}-w', '${q}', 'no', false)`).join(",\n      ")};
    INSERT INTO assignments (id, course_id, user_id) VALUES ('as-a', 'c1', '${A}'), ('as-b', 'c1', '${B}');
    -- A's diagnostic: Units placed, Forces far below the passing score, Energy close to it.
    INSERT INTO academy_diagnostic_attempts (id, user_id, course_id, question_ids, submitted_at, results, placed_modules) VALUES
      ('da-a', '${A}', 'c1', '[]', now(),
       '[{"moduleId":"m1","percent":100,"passed":true},{"moduleId":"m2","percent":0,"passed":false},{"moduleId":"m3","percent":40,"passed":false}]', 1);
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
    events: {
      emit: (name: string, payload: Record<string, unknown>) => events.push({ name, payload }),
      on: () => {},
      off: () => {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    agents: fakeAgents as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  request = requestAs(host.mount(createAcademyLMSRoutes(ctx)));
});

afterAll(async () => {
  await client?.close();
});

describe("the thresholds", () => {
  it("are an academy administrator's, within range", async () => {
    expect((await call("a", "PUT", "/courses/c1/path-settings", { farGap: 30 })).status).toBe(403);
    expect((await call("admin", "PUT", "/courses/c1/path-settings", { farGap: 0 })).status).toBe(400);
    expect((await call("admin", "PUT", "/courses/c1/path-settings", { aheadMargin: 101 })).status).toBe(400);
    const r = await call("admin", "PUT", "/courses/c1/path-settings", { farGap: 30 });
    expect(r.body).toEqual({ courseId: "c1", enabled: true, farGap: 30, aheadMargin: 20 });
    expect((await call("admin", "PUT", "/courses/nope/path-settings", { farGap: 30 })).status).toBe(404);
  });
});

describe("a personal path", () => {
  it("is the course's own order until the learner asks for one", async () => {
    const r = await call("a", "GET", "/courses/c1/path");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ personal: false, source: "course", revision: 0, countsTowardCertificate: false });
    expect(shape(r.body)).toEqual(["m1:todo", "m2:todo", "m3:todo"]);
    expect((await call("member", "GET", "/courses/c1/path")).status).toBe(404);
    expect((await call("member", "POST", "/courses/c1/path")).status).toBe(404);
  });

  it("is built by rules from the diagnostic: known modules last, reinforcement where it failed", async () => {
    const progressBefore = await superRows(`SELECT * FROM topic_progress WHERE user_id = '${A}'`);
    const r = await call("a", "POST", "/courses/c1/path");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ personal: true, source: "rules", revision: 1, countsTowardCertificate: false });
    // Forces: 0% is 60 points below (far, gap 30); Energy: 40% is 20 below (close). Units is known.
    expect(shape(r.body)).toEqual(["r:m2:far", "m2:todo", "r:m3:close", "m3:todo", "m1:known"]);
    // The hidden module never appears; reinforcement points at the module's quiz and topics.
    const reinforce = r.body.steps.find((s: { kind: string; moduleId: string }) => s.kind === "reinforce" && s.moduleId === "m3");
    expect(reinforce).toMatchObject({ practiceQuizId: "qz3", topicIds: ["t3"], reason: "diagnostic" });
    // Nothing opened, nothing marked.
    expect(await superRows(`SELECT * FROM topic_progress WHERE user_id = '${A}'`)).toEqual(progressBefore);
    expect(pathEvents().at(-1)?.payload).toMatchObject({ userId: A, courseId: "c1", change: "built", revision: "1" });
  });

  it("drops close reinforcement for a learner who says they are advanced", async () => {
    await call("b", "PUT", "/me/learner-profile", { level: "advanced" });
    await superRows(`INSERT INTO academy_diagnostic_attempts (id, user_id, course_id, question_ids, submitted_at, results)
      VALUES ('da-b', '${B}', 'c1', '[]', now(), '[{"moduleId":"m2","percent":0,"passed":false},{"moduleId":"m3","percent":40,"passed":false}]')`);
    const r = await call("b", "POST", "/courses/c1/path");
    expect(shape(r.body)).toEqual(["m1:todo", "r:m2:far", "m2:todo", "m3:todo"]);
  });

  it("is its owner's alone", async () => {
    expect(await sqlAs(client, "b", `SELECT user_id FROM academy_learner_paths WHERE user_id = '${A}'`)).toEqual([]);
    expect(await sqlAs(client, "staff", "SELECT user_id FROM academy_learner_paths")).toEqual([]);
    expect(
      await sqlAs(client, "b", `UPDATE academy_learner_paths SET steps = '[]' WHERE user_id = '${A}' RETURNING user_id`)
    ).toEqual([]);
  });
});

describe("recalibration after each quiz result", () => {
  it("makes reinforcement far after a result far below the passing score", async () => {
    const before = pathEvents().length;
    const r = await call("a", "POST", "/quizzes/qz3/answer", { answers: answersFor("qz3", 1) });
    expect(r.body.result).toMatchObject({ percent: 20, passed: false });
    const path = await call("a", "GET", "/courses/c1/path");
    expect(shape(path.body)).toEqual(["r:m2:far", "m2:todo", "r:m3:far", "m3:todo", "m1:known"]);
    expect(path.body.lastChange).toMatchObject({ type: "reinforce", moduleId: "m3", gap: "far" });
    expect(pathEvents().slice(before)).toEqual([
      {
        name: "academy-lms:path.changed",
        payload: { userId: A, courseId: "c1", revision: "2", change: "reinforce", moduleId: "m3" },
      },
    ]);
  });

  it("brings it back to close, and says nothing when a result changes nothing", async () => {
    await call("a", "POST", "/quizzes/qz3/answer", { answers: answersFor("qz3", 2) });
    expect(shape((await call("a", "GET", "/courses/c1/path")).body)).toContain("r:m3:close");
    const before = pathEvents().length;
    await call("a", "POST", "/quizzes/qz3/answer", { answers: answersFor("qz3", 2) });
    expect(pathEvents().length).toBe(before);
    expect((await call("a", "GET", "/courses/c1/path")).body.revision).toBe(3);
  });

  it("moves ahead on a pass well above the threshold, without marking anything as passed by itself", async () => {
    const r = await call("a", "POST", "/quizzes/qz2/answer", { answers: answersFor("qz2", 5) });
    expect(r.body.result).toMatchObject({ percent: 100, passed: true });
    const path = await call("a", "GET", "/courses/c1/path");
    // Forces' reinforcement goes, and so does Energy's close one: the learner moves ahead.
    expect(shape(path.body)).toEqual(["m2:todo", "m3:todo", "m1:known"]);
    expect(path.body.lastChange).toMatchObject({ type: "ahead", moduleId: "m2" });
    // The path never writes progress: Energy's topic is not done, and its quiz is not passed.
    expect(await superRows(`SELECT 1 FROM topic_progress WHERE user_id = '${A}' AND topic_id = 't3' AND completed`)).toEqual([]);
    expect(await superRows(`SELECT 1 FROM quiz_results WHERE user_id = '${A}' AND quiz_id = 'qz3' AND passed`)).toEqual([]);
  });

  it("follows the course: a module it opens appears, one it hides goes, nothing locked is opened", async () => {
    await superRows(`UPDATE course_modules SET active = true WHERE id = 'm4'`);
    expect(shape((await call("a", "GET", "/courses/c1/path")).body)).toEqual(["m2:todo", "m3:todo", "m4:todo", "m1:known"]);
    await superRows(`UPDATE course_modules SET active = false WHERE id = 'm3'`);
    expect(shape((await call("a", "GET", "/courses/c1/path")).body)).toEqual(["m2:todo", "m4:todo", "m1:known"]);
    await superRows(`UPDATE course_modules SET active = true WHERE id = 'm3'`);
  });
});

describe("the AI's proposal", () => {
  it("needs AI help on and the learner's consent", async () => {
    expect((await call("a", "POST", "/ai/courses/c1/path")).status).toBe(409);
    await call("admin", "PUT", "/ai/settings", { authorAgentId: "author-agent", tutorAgentId: "tutor-agent", learnerFeatures: true });
    expect((await call("a", "POST", "/ai/courses/c1/path")).status).toBe(409);
    expect(runs).toHaveLength(0);
    await call("a", "PUT", "/ai/consent", { granted: true });
  });

  it("may only reorder the course's own modules: anything else is refused and nothing is written", async () => {
    const before = (await call("a", "GET", "/courses/c1/path")).body.revision;
    answers.push(JSON.stringify({ order: ["m3", "m2"] }));
    expect((await call("a", "POST", "/ai/courses/c1/path")).status).toBe(502);
    answers.push(JSON.stringify({ order: ["m3", "m2", "m4", "m9"] }));
    expect((await call("a", "POST", "/ai/courses/c1/path")).status).toBe(502);
    answers.push(JSON.stringify({ order: ["m3", "m3", "m2"] }));
    expect((await call("a", "POST", "/ai/courses/c1/path")).status).toBe(502);
    expect((await call("a", "GET", "/courses/c1/path")).body.revision).toBe(before);
  });

  it("orders the steps the rules found, with a note for each reinforcement", async () => {
    answers.push(
      JSON.stringify({ order: ["m3", "m4", "m2"], notes: { m3: "Review what work is first.", m2: "Start with free-body diagrams." } })
    );
    const r = await call("a", "POST", "/ai/courses/c1/path");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ source: "ai", personal: true, countsTowardCertificate: false });
    expect(shape(r.body)).toEqual(["r:m3:close", "m3:todo", "m4:todo", "r:m2:far", "m2:todo", "m1:known"]);
    expect(r.body.steps[0]).toMatchObject({ note: "Review what work is first.", reason: "ai" });
    // The model reads module ids and titles and the diagnostic's gaps: not who the learner is.
    const sent = JSON.stringify(runs.at(-1));
    expect(sent).not.toContain(A);
    expect(sent).not.toContain(ACTORS.a.name);
    expect(sent).toContain("Energy");
  });
});

describe("going back to the course's order", () => {
  it("deletes the path, and quiz results no longer adjust anything", async () => {
    const r = await call("a", "DELETE", "/courses/c1/path");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ personal: false, source: "course" });
    expect(pathEvents().at(-1)?.payload).toMatchObject({ change: "reset", revision: "0" });
    const before = pathEvents().length;
    await call("a", "POST", "/quizzes/qz1/answer", { answers: answersFor("qz1", 0) });
    expect(await superRows(`SELECT 1 FROM academy_learner_paths WHERE user_id = '${A}'`)).toEqual([]);
    expect(pathEvents().length).toBe(before);
  });

  it("stops with paths off in the course, which keeps the learners' paths", async () => {
    await call("admin", "PUT", "/courses/c1/path-settings", { enabled: false });
    expect((await call("a", "POST", "/courses/c1/path")).status).toBe(409);
    expect((await call("b", "GET", "/courses/c1/path")).body).toMatchObject({ enabled: false, personal: false });
    expect(await superRows(`SELECT 1 FROM academy_learner_paths WHERE user_id = '${B}'`)).toHaveLength(1);
    const before = pathEvents().length;
    await call("b", "POST", "/quizzes/qz2/answer", { answers: answersFor("qz2", 0) });
    expect(pathEvents().length).toBe(before);
    await call("admin", "PUT", "/courses/c1/path-settings", { enabled: true });
  });
});

describe("personal data", () => {
  it("goes in the learner's export and is erased with them", async () => {
    const exported = await call("b", "GET", "/me/data-export");
    expect(exported.body.tables.academy_learner_paths).toHaveLength(1);
    const erased = await call("admin", "DELETE", `/people/${B}/data?confirm=${B}`);
    expect(erased.body.deleted).toMatchObject({ academy_learner_paths: 1 });
    expect(await superRows(`SELECT 1 FROM academy_learner_paths WHERE user_id = '${B}'`)).toEqual([]);
  });
});
