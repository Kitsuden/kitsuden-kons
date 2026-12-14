/**
 * kon-academy-lms 1.3.0 — quizzes that teach, flashcards, versions, certificates, tasks, appeals
 * ============================================================================
 *
 * Over HTTP, against PGlite with the kon's whole migration chain, the core's owner policies and a
 * NON-superuser role behind the host's RLS transaction: the row security of migration 0010 is
 * part of what is tested, not bypassed. One course is followed from draft to a revoked
 * certificate; each step depends on the one before.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { createAcademyLMSRoutes } from "../../kons/kon-academy-lms/academy-lms.routes";
import { registerAcademyPolicy } from "../../kons/kon-academy-lms/academy.policy";
import { runAcademyReminders } from "../../kons/kon-academy-lms/academy.schedules";
import {
  canonicalJson,
  certificateHash,
  generateIssuerKey,
  didKeyOf,
  openBadgeCredential,
  signCredential,
  verifyCredential,
} from "../../kons/kon-academy-lms/services/credential";
import { generateCertificatePdf } from "../../kons/kon-academy-lms/services/pdf.service";
import { SM2_START, sm2, streakOf } from "../../kons/kon-academy-lms/services/sm2";

import {
  ACTORS,
  APP_ROLE,
  dropToAppRole,
  migratedBase,
  requestAs,
  sqlAs,
  testAuth,
} from "./helpers/safe-kons-bench";

const KON = "kon-academy-lms";
const OWNED_TABLES = resolve(__dirname, "../../.kitsuden/apps/api/src/db/rls-owned-tables.sql");
const chain = readdirSync(resolve(__dirname, `../../kons/${KON}/migrations`))
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort();

const A = ACTORS.a.id;
const B = ACTORS.b.id;
const AGENT = { agent: ["academy:manage"] };

let client: PGlite;
let request: ReturnType<typeof requestAs>;
const events: { name: string; payload: Record<string, unknown> }[] = [];
const opened: { purpose: string; subject?: string }[] = [];

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies
type Res = { status: number; body: any; headers: Headers };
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
  return { status: r.status, body: parsed, headers: r.headers };
}

/** Runs SQL as the superuser (to move a date, to look at rows) and goes back to the app role. */
async function asSuper(sql: string) {
  await client.exec(`RESET ROLE; ${sql}; SET ROLE ${APP_ROLE}`);
}

const emitted = (name: string) => events.filter((e) => e.name === name);

/** Seals by encoding: enough to see that the kon stores what it sealed and opens it back. */
const secrets = {
  seal: (kon: string, plaintext: string) => ({
    v: 1 as const,
    kon,
    valueEncrypted: Buffer.from(plaintext).toString("base64"),
    iv: "test",
    authTag: "test",
  }),
  open: async (
    kon: string,
    sealed: { kon: string; valueEncrypted: string },
    access: { purpose: string; subject?: string }
  ) => {
    if (sealed.kon !== kon) throw new Error("sealed for another kon");
    opened.push(access);
    return Buffer.from(sealed.valueEncrypted, "base64").toString("utf8");
  },
};

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  await client.exec(`
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES
      ('pf-a', '${A}', 'student'), ('pf-b', '${B}', 'student'),
      ('pf-s', '${ACTORS.staff.id}', 'supervisor');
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
    secrets: secrets as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  request = requestAs(host.mount(createAcademyLMSRoutes(ctx)));
});

afterAll(async () => {
  await client?.close();
});

const ids: Record<string, string> = {};

describe("1. a course is a draft until it is published", () => {
  it("a new course is a draft, invisible to the learner it is assigned to", async () => {
    const course = await call("admin", "POST", "/courses", {
      title: "Safety",
      description: "Safety at work",
      certificateValidityDays: 365,
    });
    expect(course.status).toBe(201);
    expect(course.body.course.status).toBe("draft");
    ids.course = course.body.course.id;
    for (const userId of [A, B]) {
      expect((await call("admin", "POST", "/assignments", { courseId: ids.course, userId })).status).toBe(201);
    }
    expect(emitted("academy-lms:assignment.created").length).toBeGreaterThanOrEqual(2);

    const mine = await call("a", "GET", "/courses");
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).not.toContain(ids.course);
    expect((await call("a", "GET", `/courses/${ids.course}`)).status).toBe(404);
  });

  it("a learning path does not list a draft to whoever does not manage the academy", async () => {
    const path = await call("admin", "POST", "/learning-paths", {
      name: "Onboarding",
      courses: [{ courseId: ids.course, position: 1 }],
    });
    expect(path.status).toBe(201);
    ids.path = path.body.learningPath.id;
    const seen = await call("b", "GET", `/learning-paths/${ids.path}`);
    expect(seen.status).toBe(200);
    expect(seen.body.courses).toEqual([]);
    expect(JSON.stringify(seen.body)).not.toContain("Safety");
    const managed = await call("admin", "GET", `/learning-paths/${ids.path}`);
    expect(managed.body.courses).toHaveLength(1);
  });

  it("bulk assignment refuses oversized lists", async () => {
    const many = Array.from({ length: 101 }, () => ids.course);
    expect(
      (await call("admin", "POST", "/assignments/multiple", { courseIds: many, userIds: [A] })).status
    ).toBe(400);
    const users = Array.from({ length: 1001 }, (_, i) => `u-${i}`);
    expect(
      (await call("admin", "POST", `/learning-paths/${ids.path}/assign`, { userIds: users })).status
    ).toBe(400);
  });

  it("an empty course does not publish: 422 with what blocks it", async () => {
    const r = await call("admin", "POST", `/courses/${ids.course}/publish`);
    expect(r.status).toBe(422);
    expect(r.body.checklist.ready).toBe(false);
    expect(r.body.checklist.blockers.join(" ")).toMatch(/no active module/);
  });

  it("with content it publishes as version 1; an unchanged course makes no new version", async () => {
    ids.module = (await call("admin", "POST", "/modules", { courseId: ids.course, title: "M1" })).body.module.id;
    ids.topic = (
      await call("admin", "POST", "/topics", { moduleId: ids.module, title: "T1", content: "<p>Helmets</p>" })
    ).body.topic.id;
    ids.quiz = (await call("admin", "POST", "/quizzes", { moduleId: ids.module, title: "Q1" })).body.quiz.id;
    const q = await call("admin", "POST", `/quizzes/${ids.quiz}/questions`, {
      text: "What protects your head?",
      explanation: "A helmet absorbs the impact.",
    });
    expect(q.status).toBe(201);
    ids.question = q.body.question.id;
    ids.good = (
      await call("admin", "POST", `/questions/${ids.question}/options`, { text: "A helmet", isCorrect: true })
    ).body.option.id;
    ids.bad = (await call("admin", "POST", `/questions/${ids.question}/options`, { text: "A cap" })).body.option.id;

    // A task without points in its rubric is refused before it reaches the checklist.
    expect(
      (
        await call("admin", "POST", "/tasks", {
          moduleId: ids.module,
          title: "Plan",
          prompt: "Write a safety plan",
          rubric: [],
        })
      ).status
    ).toBe(400);
    const task = await call("admin", "POST", "/tasks", {
      moduleId: ids.module,
      title: "Plan",
      prompt: "Write a safety plan",
      rubric: [
        { id: "clarity", title: "Clarity", maxPoints: 10 },
        { id: "accuracy", title: "Accuracy", maxPoints: 10 },
      ],
      minPassingScore: 70,
    });
    expect(task.status).toBe(201);
    ids.task = task.body.task.id;

    const checklist = await call("staff", "GET", `/courses/${ids.course}/checklist`);
    expect(checklist.status).toBe(200);
    expect(checklist.body.ready).toBe(true);

    // A supervisor manages, it does not publish.
    expect((await call("staff", "POST", `/courses/${ids.course}/publish`)).status).toBe(403);
    const published = await call("admin", "POST", `/courses/${ids.course}/publish`);
    expect(published.status).toBe(200);
    expect(published.body).toMatchObject({ version: 1, newVersion: true });
    expect(published.body.contentHash).toMatch(/^[0-9a-f]{64}$/);
    const again = await call("admin", "POST", `/courses/${ids.course}/publish`);
    expect(again.body).toMatchObject({ version: 1, newVersion: false });
    expect(emitted("academy-lms:course.published")).toHaveLength(2);
  });

  it("the version keeps the content as published, answers included; later edits show as a change", async () => {
    const v1 = await call("admin", "GET", `/courses/${ids.course}/versions/1`);
    expect(v1.status).toBe(200);
    expect(JSON.stringify(v1.body)).toContain("A helmet absorbs the impact.");
    expect((await call("a", "GET", `/courses/${ids.course}/versions/1`)).status).toBe(403);

    const before = await call("admin", "GET", `/courses/${ids.course}/versions`);
    expect(before.body.changedSinceLastVersion).toBe(false);
    await call("admin", "PUT", `/topics/${ids.topic}`, { content: "<p>Helmets and boots</p>" });
    const after = await call("admin", "GET", `/courses/${ids.course}/versions`);
    expect(after.body.changedSinceLastVersion).toBe(true);
    expect(after.body.versions).toHaveLength(1);
  });

  it("the learner now sees it, without the correct option or the explanation", async () => {
    expect(JSON.stringify((await call("a", "GET", "/courses")).body)).toContain(ids.course);
    const detail = await call("a", "GET", `/courses/${ids.course}`);
    expect(detail.status).toBe(200);
    const text = JSON.stringify(detail.body);
    expect(text).not.toContain("isCorrect");
    expect(text).not.toContain("A helmet absorbs the impact.");
    expect(JSON.stringify((await call("a", "GET", `/quizzes/${ids.quiz}`)).body)).not.toContain(
      "absorbs the impact"
    );
  });
});

describe("2. quizzes that teach", () => {
  it("after an attempt: right or wrong per question and why, never which option is right", async () => {
    const r = await call("a", "POST", `/quizzes/${ids.quiz}/answer`, { answers: { [ids.question]: ids.bad } });
    expect(r.status).toBe(200);
    expect(r.body.result.passed).toBe(false);
    expect(r.body.result.questions).toEqual([
      { questionId: ids.question, correct: false, explanation: "A helmet absorbs the impact." },
    ]);
    expect(JSON.stringify(r.body)).not.toContain(ids.good);
    expect(r.body.result.attemptsLeft).toBe(2);
    ids.failedResult = r.body.result.id;
  });

  it("the window allows 3 attempts; the 4th is a 429 that says when", async () => {
    for (let i = 0; i < 2; i++) {
      expect(
        (await call("a", "POST", `/quizzes/${ids.quiz}/answer`, { answers: { [ids.question]: ids.bad } })).status
      ).toBe(200);
    }
    const spent = await call("a", "POST", `/quizzes/${ids.quiz}/answer`, { answers: { [ids.question]: ids.good } });
    expect(spent.status).toBe(429);
    expect(Number(spent.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(spent.body.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("in score mode the attempt says nothing per question", async () => {
    expect(
      (await call("admin", "PUT", `/quizzes/${ids.quiz}`, { attemptsPerWindow: 10, feedbackMode: "score" })).status
    ).toBe(200);
    const r = await call("b", "POST", `/quizzes/${ids.quiz}/answer`, { answers: { [ids.question]: ids.bad } });
    expect(r.status).toBe(200);
    expect(r.body.result.questions).toBeUndefined();
    await call("admin", "PUT", `/quizzes/${ids.quiz}`, { feedbackMode: "questions" });
  });

  it("passing announces it, and a passed quiz is not retaken", async () => {
    const r = await call("a", "POST", `/quizzes/${ids.quiz}/answer`, { answers: { [ids.question]: ids.good } });
    expect(r.status).toBe(200);
    expect(r.body.result.passed).toBe(true);
    expect(emitted("academy-lms:quiz.passed").at(-1)?.payload).toMatchObject({ quizId: ids.quiz, userId: A });
    expect(
      (await call("a", "POST", `/quizzes/${ids.quiz}/answer`, { answers: { [ids.question]: ids.good } })).status
    ).toBe(409);
  });
});

describe("3. flashcards", () => {
  it("only from quizzes you passed: none for Beto, and he cannot review the card", async () => {
    const due = await call("b", "GET", "/flashcards/due");
    expect(due.status).toBe(200);
    expect(due.body.cards).toEqual([]);
    expect((await call("b", "POST", `/flashcards/${ids.question}/review`, { quality: 5 })).status).toBe(404);
  });

  it("Ana's card has the answer and the explanation; a review schedules it and starts the streak", async () => {
    const due = await call("a", "GET", "/flashcards/due");
    expect(due.body.totalDue).toBe(1);
    expect(due.body.cards[0]).toMatchObject({
      questionId: ids.question,
      front: "What protects your head?",
      back: { answer: "A helmet", explanation: "A helmet absorbs the impact." },
      state: null,
    });
    expect((await call("a", "POST", `/flashcards/${ids.question}/review`, { quality: 9 })).status).toBe(400);
    const review = await call("a", "POST", `/flashcards/${ids.question}/review`, { quality: 5 });
    expect(review.status).toBe(200);
    expect(review.body.state).toMatchObject({ intervalDays: 1, repetitions: 1 });
    expect(review.body.streak).toMatchObject({ current: 1, reviewedToday: true });
    expect((await call("a", "GET", "/flashcards/due")).body.totalDue).toBe(0);
    expect((await call("a", "GET", "/flashcards/streak")).body).toMatchObject({ current: 1, longest: 1 });
  });
});

describe("4. open tasks, grades and appeals", () => {
  it("a learner submits once at a time", async () => {
    const task = await call("a", "GET", `/tasks/${ids.task}`);
    expect(task.status).toBe(200);
    expect(task.body.task.rubric).toHaveLength(2);
    const sub = await call("a", "POST", `/tasks/${ids.task}/submissions`, { answer: "Wear a helmet." });
    expect(sub.status).toBe(201);
    ids.submission = sub.body.submission.id;
    expect((await call("a", "POST", `/tasks/${ids.task}/submissions`, { answer: "Again" })).status).toBe(409);
    expect(emitted("academy-lms:task.submitted")).toHaveLength(1);
  });

  it("a learner cannot grade; a supervisor only grades learners of its groups", async () => {
    const grade = { scores: { clarity: 10, accuracy: 10 } };
    expect((await call("b", "POST", `/submissions/${ids.submission}/grade`, grade)).status).toBe(403);
    // Row security hides the submission from a supervisor outside her groups: not found.
    expect((await call("staff", "POST", `/submissions/${ids.submission}/grade`, grade)).status).toBe(404);
    expect((await call("staff", "GET", "/submissions")).body.total).toBe(0);
  });

  it("an agent only proposes: the submission still waits for a person", async () => {
    const r = await call(AGENT, "POST", `/submissions/${ids.submission}/grade`, {
      scores: { clarity: 9, accuracy: 9 },
      feedback: "Good",
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ proposal: true, proposedScore: 90 });
    expect(r.body.submission.status).toBe("submitted");
    const queue = await call("admin", "GET", "/submissions");
    expect(queue.body.submissions[0]).toMatchObject({ id: ids.submission, proposedScores: { clarity: 9 } });
    // The learner does not see the proposal.
    expect(JSON.stringify((await call("a", "GET", `/tasks/${ids.task}`)).body)).not.toContain("proposed");
  });

  it("a person's grade is checked against the rubric and is final", async () => {
    expect(
      (await call("admin", "POST", `/submissions/${ids.submission}/grade`, { scores: { clarity: 11, accuracy: 1 } }))
        .status
    ).toBe(400);
    expect(
      (await call("admin", "POST", `/submissions/${ids.submission}/grade`, { scores: { clarity: 5 } })).status
    ).toBe(400);
    const r = await call("admin", "POST", `/submissions/${ids.submission}/grade`, {
      scores: { clarity: 5, accuracy: 6 },
      feedback: "Too short",
    });
    expect(r.status).toBe(200);
    expect(r.body.submission).toMatchObject({ status: "graded", score: 55, passed: false });
    expect(
      (await call("admin", "POST", `/submissions/${ids.submission}/grade`, { scores: { clarity: 10, accuracy: 10 } }))
        .status
    ).toBe(409);
    expect(emitted("academy-lms:task.graded").at(-1)?.payload).toMatchObject({ passed: false, score: 55 });
  });

  it("nobody grades their own submission", async () => {
    const own = await call("admin", "POST", `/tasks/${ids.task}/submissions`, { answer: "Mine" });
    expect(own.status).toBe(201);
    expect(
      (await call("admin", "POST", `/submissions/${own.body.submission.id}/grade`, { scores: { clarity: 10, accuracy: 10 } }))
        .status
    ).toBe(403);
  });

  it("one appeal per grade; only your own; a person resolves it", async () => {
    expect(
      (await call("b", "POST", "/appeals", { submissionId: ids.submission, reason: "Not mine but" })).status
    ).toBe(404);
    const appeal = await call("a", "POST", "/appeals", { submissionId: ids.submission, reason: "I covered both" });
    expect(appeal.status).toBe(201);
    ids.appeal = appeal.body.appeal.id;
    expect((await call("a", "POST", "/appeals", { submissionId: ids.submission, reason: "Again" })).status).toBe(409);
    const quizAppeal = await call("a", "POST", "/appeals", { quizResultId: ids.failedResult, reason: "Ambiguous" });
    expect(quizAppeal.status).toBe(201);
    ids.quizAppeal = quizAppeal.body.appeal.id;

    expect(
      (await call(AGENT, "POST", `/appeals/${ids.appeal}/resolve`, { decision: "rejected", resolution: "No" })).status
    ).toBe(403);
    expect(
      (await call("admin", "POST", `/appeals/${ids.appeal}/resolve`, { decision: "accepted", resolution: "Yes" }))
        .status
    ).toBe(400);
    const ok = await call("admin", "POST", `/appeals/${ids.appeal}/resolve`, {
      decision: "accepted",
      resolution: "You did cover both.",
      scores: { clarity: 8, accuracy: 8 },
    });
    expect(ok.status).toBe(200);
    expect(
      (await call("admin", "POST", `/appeals/${ids.appeal}/resolve`, { decision: "rejected", resolution: "No" })).status
    ).toBe(409);
    expect(
      (await call("admin", "POST", `/appeals/${ids.quizAppeal}/resolve`, { decision: "rejected", resolution: "Clear" }))
        .status
    ).toBe(200);

    const mine = await call("a", "GET", "/appeals/mine");
    expect(mine.body.appeals.map((x: { status: string }) => x.status).sort()).toEqual(["accepted", "rejected"]);
    const task = await call("a", "GET", `/tasks/${ids.task}`);
    expect(task.body.submissions[0]).toMatchObject({ score: 80, passed: true });
    expect(emitted("academy-lms:appeal.resolved")).toHaveLength(2);
  });
});

describe("5. certificates: issued, signed, expired, renewed, revoked", () => {
  const survey = () => ({
    courseId: ids.course,
    department: "TECHNOLOGY",
    jobTitle: "Analyst",
    presenter: 5,
    usefulness: true,
    satisfaction: 5,
    learned: "a lot",
    place: "HOME",
    role: "Participant",
    courseComments: "fine",
  });
  const certOf = (r: Res) => r.body.certificate ?? r.body;

  it("completing topics, quiz and task, and the survey, issues it with its version and hash", async () => {
    expect((await call("a", "POST", `/topics/${ids.topic}/complete`)).status).toBe(200);
    expect(emitted("academy-lms:course.completed").at(-1)?.payload).toMatchObject({ userId: A });
    expect((await call("a", "POST", "/surveys", survey())).status).toBe(201);
    // One survey per course: a second one would weigh twice in the averages.
    expect((await call("a", "POST", "/surveys", survey())).status).toBe(409);
    const r = await call("a", "GET", `/certificates/${ids.course}`);
    expect(r.status).toBe(200);
    const cert = certOf(r);
    expect(cert).toMatchObject({ status: "valid", courseVersion: 1 });
    expect(cert.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(new Date(cert.expiresAt).getTime()).toBeGreaterThan(Date.now() + 360 * 86_400_000);
    ids.code = cert.code;
    expect(emitted("academy-lms:certificate.issued")).toHaveLength(1);

    const verify = await call("anon", "GET", `/certificates/verify/${ids.code}`);
    expect(verify.status).toBe(200);
    expect(verify.body).toMatchObject({ valid: true, status: "valid" });
  });

  it("the signed credential verifies offline, and only its owner (or a manager of hers) gets it", async () => {
    expect((await call("anon", "GET", "/credentials/issuer")).status).toBe(404);
    const r = await call("a", "GET", `/credentials/${ids.code}`);
    expect(r.status).toBe(200);
    expect(r.body.type).toContain("OpenBadgeCredential");
    expect(r.body.proof.cryptosuite).toBe("eddsa-jcs-2022");
    expect(verifyCredential(r.body)).toBe(true);
    expect(verifyCredential({ ...r.body, name: "Something else" })).toBe(false);
    expect(opened.at(-1)?.purpose).toBe("sign-certificate-credential");

    const issuer = await call("anon", "GET", "/credentials/issuer");
    expect(issuer.status).toBe(200);
    expect(r.body.issuer.id).toBe(issuer.body.id);
    expect(JSON.stringify(issuer.body)).not.toMatch(/private|pkcs8|valueEncrypted/i);

    expect((await call("b", "GET", `/credentials/${ids.code}`)).status).toBe(404);
    expect((await call("staff", "GET", `/credentials/${ids.code}`)).status).toBe(404);
    expect((await call("admin", "GET", `/credentials/${ids.code}`)).status).toBe(200);
    // The same key signs the second time.
    const second = await call("a", "GET", `/credentials/${ids.code}`);
    expect(second.body.issuer.id).toBe(r.body.issuer.id);
  });

  it("an expired certificate verifies as expired and is renewed by a recertification", async () => {
    await asSuper(`UPDATE certificates SET expires_at = now() - interval '1 day' WHERE code = '${ids.code}'`);
    expect((await call("anon", "GET", `/certificates/verify/${ids.code}`)).body).toMatchObject({
      valid: false,
      status: "expired",
    });
    expect((await call("a", "GET", `/credentials/${ids.code}`)).status).toBe(410);
    expect((await call("a", "GET", `/certificates/${ids.course}`)).status).toBe(403);

    // Nobody recertifies someone they do not manage.
    expect((await call("b", "POST", `/certificates/${ids.course}/recertify`, { userId: A })).status).toBe(404);
    const re = await call("a", "POST", `/certificates/${ids.course}/recertify`, {});
    expect(re.status).toBe(200);
    expect(re.body.setAside).toBeGreaterThanOrEqual(1);
    // Once per expiry: calling it again would reset the attempt window on demand.
    expect((await call("a", "POST", `/certificates/${ids.course}/recertify`, {})).status).toBe(409);
    expect((await call("a", "GET", `/certificates/${ids.course}`)).status).toBe(403);
    // Cards of the quiz go away with the result they came from.
    expect((await call("a", "GET", "/flashcards/due")).body.cards).toEqual([]);

    const pass = await call("a", "POST", `/quizzes/${ids.quiz}/answer`, { answers: { [ids.question]: ids.good } });
    expect(pass.status).toBe(200);
    expect(pass.body.result.passed).toBe(true);
    const renewed = await call("a", "GET", `/certificates/${ids.course}`);
    expect(renewed.status).toBe(200);
    expect(certOf(renewed)).toMatchObject({ status: "valid", reissued: true });
    expect(certOf(renewed).code).not.toBe(ids.code);
    expect((await call("anon", "GET", `/certificates/verify/${ids.code}`)).body).toMatchObject({
      valid: false,
      status: "replaced",
    });
    ids.oldCode = ids.code;
    ids.code = certOf(renewed).code;
  });

  it("the daily reminders announce a certificate 30 days before it expires", async () => {
    const at = new Date();
    const expires = new Date(at.getTime() + 30 * 86_400_000 + 3_600_000).toISOString();
    await asSuper(`UPDATE certificates SET expires_at = '${expires}' WHERE code = '${ids.code}'`);
    const seen: { name: string; payload: Record<string, unknown> }[] = [];
    await client.exec("RESET ROLE");
    try {
      const sent = await runAcademyReminders(
        {
          db: { instance: drizzle(client) },
          events: { emit: (name: string, payload: Record<string, unknown>) => seen.push({ name, payload }) },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial context
        } as any,
        at
      );
      expect(sent).toBe(1);
    } finally {
      await client.exec(`SET ROLE ${APP_ROLE}`);
    }
    expect(seen[0]).toMatchObject({
      name: "academy-lms:certificate.expiring",
      payload: { userId: A, courseId: ids.course, daysLeft: 30 },
    });
  });

  it("revoking belongs to an administrator; a revoked certificate stays revoked", async () => {
    expect((await call("a", "POST", `/certificates/${ids.code}/revoke`, { reason: "x" })).status).toBe(403);
    expect((await call("staff", "POST", `/certificates/${ids.code}/revoke`, { reason: "x" })).status).toBe(403);
    expect((await call("admin", "POST", `/certificates/${ids.code}/revoke`, {})).status).toBe(400);
    const r = await call("admin", "POST", `/certificates/${ids.code}/revoke`, { reason: "Copied the task" });
    expect(r.status).toBe(200);
    expect((await call("admin", "POST", `/certificates/${ids.code}/revoke`, { reason: "again" })).status).toBe(409);
    const v = await call("anon", "GET", `/certificates/verify/${ids.code}`);
    expect(v.body).toMatchObject({ valid: false, status: "revoked" });
    expect(JSON.stringify(v.body)).not.toContain("Copied the task");
    expect((await call("a", "GET", `/certificates/${ids.course}`)).status).toBe(403);
    expect((await call("a", "GET", `/credentials/${ids.code}`)).status).toBe(410);
    expect((await call("a", "POST", `/certificates/${ids.course}/recertify`, {})).status).toBe(409);
    expect(emitted("academy-lms:certificate.revoked")).toHaveLength(1);
  });
});

describe("6. placement", () => {
  it("in a course that allows it, passing a module's quiz completes its topics", async () => {
    const course = (
      await call("admin", "POST", "/courses", { title: "Basics", description: "Basics", allowPlacement: true })
    ).body.course;
    const mod = (await call("admin", "POST", "/modules", { courseId: course.id, title: "M" })).body.module;
    for (const title of ["T1", "T2"]) {
      await call("admin", "POST", "/topics", { moduleId: mod.id, title, content: "c" });
    }
    const quiz = (await call("admin", "POST", "/quizzes", { moduleId: mod.id, title: "Q" })).body.quiz;
    const question = (await call("admin", "POST", `/quizzes/${quiz.id}/questions`, { text: "1+1?" })).body.question;
    const good = (await call("admin", "POST", `/questions/${question.id}/options`, { text: "2", isCorrect: true }))
      .body.option;
    await call("admin", "POST", `/questions/${question.id}/options`, { text: "3" });
    expect((await call("admin", "POST", `/courses/${course.id}/publish`)).status).toBe(200);
    await call("admin", "POST", "/assignments", { courseId: course.id, userId: B });

    const r = await call("b", "POST", `/quizzes/${quiz.id}/answer`, { answers: { [question.id]: good.id } });
    expect(r.status).toBe(200);
    expect(r.body.result.placedTopics).toBe(2);
    const rows = await sqlAs<{ n: number }>(
      client,
      "b",
      "SELECT count(*)::int AS n FROM topic_progress WHERE user_id = $1 AND via_placement",
      [B]
    );
    expect(rows[0].n).toBe(2);
  });
});

describe("7. row security of the new tables (non-superuser role)", () => {
  it("each learner reads only their own reviews, submissions and appeals", async () => {
    for (const table of ["flashcard_reviews", "review_days", "task_submissions", "grade_appeals"]) {
      const rows = await sqlAs(client, "b", `SELECT user_id FROM ${table} WHERE user_id = $1`, [A]);
      expect(rows, table).toEqual([]);
      const own = await sqlAs(client, "a", `SELECT user_id FROM ${table} WHERE user_id = $1`, [A]);
      expect(own.length, table).toBeGreaterThan(0);
    }
  });

  it("a learner cannot grade herself in SQL, nor submit for someone else", async () => {
    const changed = await sqlAs(
      client,
      "a",
      "UPDATE task_submissions SET score = 100, passed = true WHERE user_id = $1 RETURNING id",
      [A]
    );
    expect(changed).toEqual([]);
    const resolved = await sqlAs(
      client,
      "a",
      "UPDATE grade_appeals SET status = 'accepted' WHERE user_id = $1 RETURNING id",
      [A]
    );
    expect(resolved).toEqual([]);
    await expect(
      sqlAs(client, "a", "INSERT INTO task_submissions (id, task_id, user_id, answer) VALUES ('x', $1, $2, 'x')", [
        ids.task,
        B,
      ])
    ).rejects.toThrow(/row-level security/);
  });

  it("nobody writes an academy role for themselves: not in SQL, not through a fine-scoped agent", async () => {
    const own = await sqlAs(
      client,
      "a",
      "UPDATE training_user_profiles SET training_role = 'administrator' WHERE user_id = $1 RETURNING id",
      [A]
    );
    expect(own).toEqual([]);
    // A supervisor reads its learners' profiles but no longer writes them.
    expect(
      await sqlAs(client, "staff", "UPDATE training_user_profiles SET training_role = 'administrator' RETURNING id")
    ).toEqual([]);
    const agent = { agent: ["kon:academy-lms:change-profile-role", "kon:academy-lms:create-profile"] };
    expect(
      (await call(agent, "PUT", "/profiles/agente-de-prueba/role", { role: "administrator" })).status
    ).toBe(403);
    expect(
      (await call(agent, "POST", "/profiles", { userId: "agente-de-prueba", trainingRole: "administrator" })).status
    ).toBe(403);
    // An administrator still assigns roles.
    expect((await call("admin", "PUT", `/profiles/${B}/role`, { role: "student" })).status).toBe(200);
  });

  it("a group assignment is read by its group's members, not by every account", async () => {
    await asSuper(`
      INSERT INTO assignment_groups (id, name) VALUES ('grp-rls', 'Other team');
      INSERT INTO group_users (group_id, user_id) VALUES ('grp-rls', '${B}');
      INSERT INTO assignments (id, course_id, group_id) VALUES ('asg-rls', '${ids.course}', 'grp-rls')
    `);
    const q = "SELECT id FROM assignments WHERE id = 'asg-rls'";
    expect(await sqlAs(client, "a", q)).toEqual([]);
    expect(await sqlAs(client, "staff", q)).toEqual([]);
    expect(await sqlAs(client, "b", q)).toHaveLength(1);
    expect(await sqlAs(client, "admin", q)).toHaveLength(1);
  });

  it("the signing key is out of reach of every account, administrators included", async () => {
    for (const actor of ["a", "admin"] as const) {
      expect(await sqlAs(client, actor, "SELECT id FROM academy_issuer_keys")).toEqual([]);
    }
    await client.exec("RESET ROLE");
    const stored = await client.query<{ private_key: { valueEncrypted?: string } }>(
      "SELECT private_key FROM academy_issuer_keys"
    );
    await client.exec(`SET ROLE ${APP_ROLE}`);
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].private_key.valueEncrypted).toBeTruthy();
  });
});

describe("services", () => {
  it("a certificate clips a huge name instead of paginating it", async () => {
    const pdf = await generateCertificatePdf({
      userName: "x".repeat(200_000),
      courseName: "y".repeat(50_000),
      completedAt: new Date(),
      durationHours: 1,
      code: "CERT-TEST",
    });
    const pages = (b: Buffer) => (b.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length;
    // Bounded: as many pages as a name and title at the cap, not thousands.
    const atCap = await generateCertificatePdf({
      userName: "x".repeat(119),
      courseName: "y".repeat(119),
      completedAt: new Date(),
      durationHours: 1,
      code: "CERT-TEST",
    });
    expect(pages(pdf)).toBe(pages(atCap));
    expect(pages(pdf)).toBeLessThanOrEqual(3);
  });

  it("SM-2: a lapse starts the card again; good answers stretch it; ease never drops below 1.3", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const one = sm2(SM2_START, 4, now);
    expect(one).toMatchObject({ repetitions: 1, intervalDays: 1 });
    const two = sm2(one, 4, now);
    expect(two.intervalDays).toBe(6);
    const three = sm2(two, 5, now);
    expect(three.intervalDays).toBe(Math.round(6 * three.easeFactor));
    expect(sm2(three, 1, now)).toMatchObject({ repetitions: 0, intervalDays: 1 });
    let s = { ...SM2_START };
    for (let i = 0; i < 20; i++) s = sm2(s, 0, now);
    expect(s.easeFactor).toBe(1.3);
    expect(() => sm2(SM2_START, 6, now)).toThrow(RangeError);
  });

  it("streaks count consecutive UTC days and survive until the day after", () => {
    const days = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-05"];
    expect(streakOf(days, new Date("2026-01-06T12:00:00Z"))).toEqual({
      current: 1,
      longest: 3,
      reviewedToday: false,
    });
    expect(streakOf(days, new Date("2026-01-07T00:00:01Z")).current).toBe(0);
    expect(streakOf([], new Date()).current).toBe(0);
  });

  it("canonical JSON sorts keys, so the hash does not depend on their order", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: "x" }] })).toBe('{"a":[2,{"c":"x","d":1}],"b":1}');
    const facts = {
      code: "CERT-1",
      userId: "u",
      userName: null,
      courseId: "c",
      courseName: "C",
      courseVersion: 1,
      completedAt: null,
      issuedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: null,
    };
    expect(certificateHash(facts)).toBe(certificateHash({ ...facts }));
    expect(certificateHash(facts)).not.toBe(certificateHash({ ...facts, courseVersion: 2 }));
  });

  it("a credential signed with one key does not verify under another", () => {
    const k1 = generateIssuerKey();
    const k2 = generateIssuerKey();
    const doc = openBadgeCredential(
      {
        code: "CERT-1",
        userId: "u",
        userName: "Ana",
        courseId: "c",
        courseName: "C",
        courseVersion: 1,
        completedAt: null,
        issuedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: null,
        contentHash: "0".repeat(64),
      },
      didKeyOf(k1.publicKeyMultibase).did
    );
    const signed = signCredential(doc, k1);
    expect(verifyCredential(signed)).toBe(true);
    const forged = signCredential({ ...doc, issuer: { ...doc.issuer, id: didKeyOf(k2.publicKeyMultibase).did } }, k1);
    expect(verifyCredential(forged)).toBe(false);
    expect(didKeyOf(k1.publicKeyMultibase).did).toMatch(/^did:key:z6Mk/);
  });
});
