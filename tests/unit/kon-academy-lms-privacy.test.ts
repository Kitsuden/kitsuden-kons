/**
 * kon-academy-lms 1.4.0 — a learner's data: export and erasure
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
import { ACCOUNT_DELETED, listenToAccountDeletion } from "../../kons/kon-academy-lms/routes/privacy";

import { ACTORS, APP_ROLE, dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

const KON = "kon-academy-lms";
const OWNED_TABLES = resolve(__dirname, "../../.kitsuden/apps/api/src/db/rls-owned-tables.sql");
const chain = readdirSync(resolve(__dirname, `../../kons/${KON}/migrations`))
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort();

const A = ACTORS.a.id;
const B = ACTORS.b.id;

let client: PGlite;
let request: ReturnType<typeof requestAs>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the host db double
let hostDb: any;
const events: { name: string; payload: Record<string, unknown> }[] = [];

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies
type Res = { status: number; body: any };
async function call(actor: Parameters<ReturnType<typeof requestAs>>[0], method: string, route: string): Promise<Res> {
  const r = await request(actor, method, route);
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

/** One person's academy footprint, in the tables a learner touches. */
function footprint(user: string, tag: string) {
  return `
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES ('pf-${tag}', '${user}', 'student');
    INSERT INTO assignments (id, course_id, user_id, assigned_by_id) VALUES ('as-${tag}', 'c1', '${user}', '${ACTORS.admin.id}');
    INSERT INTO course_progress (id, user_id, course_id, progress_percent) VALUES ('cp-${tag}', '${user}', 'c1', 100);
    INSERT INTO topic_progress (id, user_id, topic_id, completed) VALUES ('tp-${tag}', '${user}', 't1', true);
    INSERT INTO feedback (id, user_id, topic_id, rating, comment) VALUES ('fb-${tag}', '${user}', 't1', 5, 'Great, I am ${tag}');
    INSERT INTO certificates (id, user_id, course_id, code, data_json)
      VALUES ('ce-${tag}', '${user}', 'c1', 'CERT-AAAAAAAA-BBBBBBBB-${tag.toUpperCase()}', '{"userName": "Name ${tag}", "courseName": "Safety"}');
    INSERT INTO satisfaction_surveys (id, user_id, course_id, department, job_title, presenter, usefulness,
      satisfaction, learned, place, role, recommendation, course_comments)
      VALUES ('sv-${tag}', '${user}', 'c1', 'LEGAL', 'Analyst', 5, true, 4, 'I learned ${tag}', 'OFFICE',
      'Participant', 'Tell ${tag}', 'Comments by ${tag}');
    INSERT INTO ai_consents (user_id, granted, granted_at) VALUES ('${user}', true, now());
    INSERT INTO ai_learner_items (id, user_id, course_id, kind, source_id, content, generated)
      VALUES ('ai-${tag}', '${user}', 'c1', 'tutor', 'c1', '{"question": "q"}', '{}');
    INSERT INTO ai_usage (day, subject, uses) VALUES (current_date, '${user}', 2);
    INSERT INTO academy_activity_log (id, user_id, type, description) VALUES ('al-${tag}', '${user}', 'course_completed', 'done');
  `;
}

beforeAll(async () => {
  client = await migratedBase(KON, chain);
  await client.exec(readFileSync(OWNED_TABLES, "utf8"));
  await client.exec(`
    INSERT INTO courses (id, title, description, status) VALUES ('c1', 'Safety', 'd', 'published');
    INSERT INTO course_modules (id, course_id, title) VALUES ('m1', 'c1', 'M');
    INSERT INTO topics (id, module_id, title, content) VALUES ('t1', 'm1', 'T', 'x');
    INSERT INTO training_user_profiles (id, user_id, training_role) VALUES ('pf-staff', '${ACTORS.staff.id}', 'supervisor');
    ${footprint(A, "a")}
    ${footprint(B, "b")}
  `);
  const db = await dropToAppRole(client);
  registerAcademyPolicy();
  const auth = testAuth();
  const host = rlsHost(db, auth);
  hostDb = host.db;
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

describe("export", () => {
  it("a learner downloads everything of theirs, and nothing of anyone else", async () => {
    const r = await call("a", "GET", "/me/data-export");
    expect(r.status).toBe(200);
    expect(r.body.userId).toBe(A);
    const t = r.body.tables;
    for (const name of ["training_user_profiles", "assignments", "course_progress", "topic_progress", "feedback",
      "certificates", "satisfaction_surveys", "ai_consents", "ai_learner_items", "ai_usage", "academy_activity_log"]) {
      expect(t[name], name).toHaveLength(1);
    }
    expect(JSON.stringify(r.body)).not.toContain(B);
  });

  it("an administrator downloads a person's; nobody else does", async () => {
    const r = await call("admin", "GET", `/people/${B}/data-export`);
    expect(r.status).toBe(200);
    expect(r.body.tables.feedback[0].comment).toBe("Great, I am b");
    expect((await call("a", "GET", `/people/${B}/data-export`)).status).toBe(403);
    expect((await call("staff", "GET", `/people/${B}/data-export`)).status).toBe(403);
  });
});

describe("erasure", () => {
  it("needs the id again, and is an administrator's, never the person's own", async () => {
    expect((await call("admin", "DELETE", `/people/${A}/data`)).status).toBe(422);
    expect((await call("admin", "DELETE", `/people/${A}/data?confirm=${B}`)).status).toBe(400);
    expect((await call("a", "DELETE", `/people/${A}/data?confirm=${A}`)).status).toBe(403);
    expect((await call("staff", "DELETE", `/people/${A}/data?confirm=${A}`)).status).toBe(403);
    expect(await superRows(`SELECT id FROM feedback WHERE user_id = '${A}'`)).toHaveLength(1);
  });

  it("deletes the person's rows, keeps their certificates verifiable and their ratings counted", async () => {
    const r = await call("admin", "DELETE", `/people/${A}/data?confirm=${A}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.deleted).toMatchObject({ feedback: 1, assignments: 1, ai_usage: 1, ai_learner_items: 1, ai_consents: 1 });
    expect(r.body.anonymized).toEqual({
      certificates: 1,
      satisfaction_surveys: 1,
      topic_posts: 0,
      academy_challenges: 0,
      academy_challenge_reports: 0,
    });
    expect(events.some((e) => e.name === "academy-lms:learner.erased" && e.payload.userId === A)).toBe(true);

    // Nothing left that points to the person.
    const left = await superRows<{ n: number }>(`
      SELECT (SELECT count(*) FROM training_user_profiles WHERE user_id = '${A}')
           + (SELECT count(*) FROM course_progress WHERE user_id = '${A}')
           + (SELECT count(*) FROM topic_progress WHERE user_id = '${A}')
           + (SELECT count(*) FROM academy_activity_log WHERE user_id = '${A}')
           + (SELECT count(*) FROM certificates WHERE user_id = '${A}')
           + (SELECT count(*) FROM satisfaction_surveys WHERE user_id = '${A}') AS n`);
    expect(Number(left[0].n)).toBe(0);

    // The certificate still verifies by its code, without the name.
    const verify = await call("anon", "GET", "/certificates/verify/CERT-AAAAAAAA-BBBBBBBB-A");
    expect(verify.status).toBe(200);
    expect(verify.body.certificate.course).toBe("Safety");
    expect(JSON.stringify(verify.body)).not.toContain("Name a");
    expect(verify.body.certificate.data).toMatchObject({ courseName: "Safety", erased: true });

    // The survey keeps its ratings, not its words.
    const [survey] = await superRows<Record<string, unknown>>("SELECT * FROM satisfaction_surveys WHERE id = 'sv-a'");
    expect(survey).toMatchObject({ user_id: null, satisfaction: 4, presenter: 5, learned: "", course_comments: "", recommendation: null });

    // Someone else's data is untouched.
    expect(await superRows(`SELECT id FROM feedback WHERE user_id = '${B}'`)).toHaveLength(1);
    expect((await call("b", "GET", "/me/data-export")).body.tables.certificates).toHaveLength(1);
  });

  it("erasing again finds nothing", async () => {
    const r = await call("admin", "DELETE", `/people/${A}/data?confirm=${A}`);
    expect(r.status).toBe(200);
    expect(Object.values(r.body.deleted).every((n) => n === 0)).toBe(true);
  });
});

describe("when the core deletes the account", () => {
  it("auth:user.deleted erases the person's academy data the same way, on its own", async () => {
    const handlers = new Map<string, (payload: unknown) => void>();
    const emitted: { name: string; payload: Record<string, unknown> }[] = [];
    const ctx = createTestKonContext({
      db: hostDb,
      events: {
        emit: (name: string, payload: Record<string, unknown>) => emitted.push({ name, payload }),
        on: (name: string, fn: (payload: unknown) => void) => handlers.set(name, fn),
        off: () => {},
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- double
      } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
    } as any);
    listenToAccountDeletion(ctx);
    listenToAccountDeletion(ctx); // once per bus
    expect([...handlers.keys()]).toEqual([ACCOUNT_DELETED]);

    handlers.get(ACCOUNT_DELETED)!({ userId: "" }); // nothing to erase
    handlers.get(ACCOUNT_DELETED)!({ userId: B });
    for (let i = 0; i < 100 && !emitted.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(emitted).toEqual([{ name: "academy-lms:learner.erased", payload: { userId: B } }]);

    expect(await superRows(`SELECT id FROM feedback WHERE user_id = '${B}'`)).toHaveLength(0);
    expect(await superRows(`SELECT subject FROM ai_usage WHERE subject = '${B}'`)).toHaveLength(0);
    const [cert] = await superRows<Record<string, unknown>>("SELECT user_id, data_json FROM certificates WHERE id = 'ce-b'");
    expect(String(cert.user_id)).toMatch(/^erased:/);
    expect(cert.data_json).toMatchObject({ courseName: "Safety", erased: true });
    expect((await call("anon", "GET", "/certificates/verify/CERT-AAAAAAAA-BBBBBBBB-B")).status).toBe(200);
  });
});
