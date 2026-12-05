/**
 * kon-vlkr: webhook, sync, events, sending from code and agents, destinations, koe answers
 * ============================================================================
 *
 *   · the webhook: a valid signature queues a sync (one per job and event), a bad or missing one is
 *     401, and no secret configured refuses everything;
 *   · the sync reads the job from vlkr (never the webhook body), emits `vlkr:document.read` once however
 *     often it runs, `vlkr:document.corrected` once per new correction, and masks ID numbers;
 *   · the resync schedule picks up what a lost webhook left pending;
 *   · submitDocument and the submit-document operation record where a document came from and send
 *     callback_url + metadata; a source is sent once;
 *   · destinations: ok applies, review waits for a correction, a kon that is not installed is skipped,
 *     a failure is recorded;
 *   · koe answers: another photo, then a person; review and ok notes.
 *
 * PGlite with the kon's migrations, `fetch` stubbed for vlkr and the queue recorded: no network.
 */

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { configureQueue } from "../../.kitsuden/packages/engine/src/queue";
import { signBody } from "../../kons/kon-vlkr/src/client";
import { forgetConnection } from "../../kons/kon-vlkr/src/connection";
import { normalizeAmount, normalizeDate } from "../../kons/kon-vlkr/src/destinations";
import { eventFields, maskId } from "../../kons/kon-vlkr/src/events";
import { registerVlkrPolicy } from "../../kons/kon-vlkr/src/policy";
import { createVlkrRouter } from "../../kons/kon-vlkr/src/routes";
import { vlkrActionHandlers } from "../../kons/kon-vlkr/src/automation";
import { submitDocument } from "../../kons/kon-vlkr/src/submit";
import { resyncTick, syncJob } from "../../kons/kon-vlkr/src/sync";

const MIGRATIONS = resolve(__dirname, "../../kons/kon-vlkr/migrations");
const VLKR = "http://vlkr.internal:8015";
const SECRET = "webhook-secret-0123456789";
const JOB = "a".repeat(32);
const JOB2 = "b".repeat(32);

type Session = { id: string; role: string; scopes?: string[] } | null;
const ADMIN = { id: "u-admin", role: "admin" };
const ANA = { id: "u-ana", role: "editor" };

let client: PGlite;
let app: Hono;
let session: Session = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the test context
let ctx: any;
const events: Array<{ name: string; data: Record<string, unknown> }> = [];
const jobs: Array<{ queue: string; name: string; payload: any; dedupeKey?: string }> = [];
const files = new Map<string, Buffer>();
let calls: Array<{ url: string; method: string; form?: FormData; headers: Record<string, string> }> = [];
let vlkrJobs: Record<string, Record<string, unknown>> = {};
let nextJobId = JOB;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const savedEnv: Record<string, string | undefined> = {};
const ENV = ["VLKR_URL", "VLKR_API_KEY", "VLKR_CALLBACK_URL", "VLKR_WEBHOOK_SECRET"];

beforeAll(async () => {
  for (const k of ENV) savedEnv[k] = process.env[k];
  client = await PGlite.create();
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) await client.exec(readFileSync(resolve(MIGRATIONS, f), "utf8"));
  registerVlkrPolicy();
  const db = drizzle(client);
  ctx = createTestKonContext({
    db: { instance: db, execute: async () => undefined, tableExists: async () => true },
    auth: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Hono middleware double
      requireAuth: (c: any, next: any) => {
        if (!session) return c.json({ error: "no session" }, 401);
        c.set("user", session);
        return next();
      },
    },
    events: {
      emit: (name: string, data: unknown) => void events.push({ name, data: data as Record<string, unknown> }),
      on: () => {},
    },
    storage: {
      put: async (key: string, data: Buffer) => void files.set(key, data),
      get: async (key: string) => files.get(key) ?? null,
    },
    config: { siteUrl: "https://site.test" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  app = new Hono();
  // The host sets the user for every request (session or public).
  app.use("*", async (c, next) => {
    if (session) c.set("user" as never, session as never);
    await next();
  });
  app.route("/", createVlkrRouter(ctx));
});

afterAll(async () => {
  for (const k of ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  configureQueue(null);
  await client?.close();
});

beforeEach(async () => {
  session = null;
  events.length = 0;
  jobs.length = 0;
  calls = [];
  vlkrJobs = {};
  nextJobId = JOB;
  process.env.VLKR_URL = VLKR;
  process.env.VLKR_API_KEY = "server-key";
  process.env.VLKR_CALLBACK_URL = "https://site.test/api/vlkr/webhook";
  process.env.VLKR_WEBHOOK_SECRET = SECRET;
  forgetConnection();
  await client.exec("DELETE FROM vlkr_documents; DELETE FROM vlkr_destinations;");
  configureQueue({
    dispatch: async (queue, name, payload, options) => {
      jobs.push({ queue, name, payload, dedupeKey: options.dedupeKey });
      return { id: `q-${jobs.length}` };
    },
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url, method: init?.method ?? "GET", headers, form: init?.body instanceof FormData ? init.body : undefined });
    if (url === `${VLKR}/v1/jobs` && init?.method === "POST") return json({ job_id: nextJobId, state: "pending" }, 202);
    const one = /\/v1\/jobs\/(\w+)$/.exec(url);
    if (one) return vlkrJobs[one[1]!] ? json(vlkrJobs[one[1]!]) : json({ error: "not found" }, 404);
    return json({}, 404);
  });
});

afterEach(() => vi.unstubAllGlobals());

const row = async (jobId: string) => (await client.query<Record<string, any>>("SELECT * FROM vlkr_documents WHERE job_id = $1", [jobId])).rows[0];
const insertDoc = (jobId: string, extra = "") =>
  client.exec(`INSERT INTO vlkr_documents (job_id, filename, document_type, state, created_by${extra ? ", " + extra.split("|")[0] : ""}) VALUES ('${jobId}', 'f.jpg', 'cedula', 'pending', 'u-ana'${extra ? ", " + extra.split("|")[1] : ""})`);

/** A vlkr job as GET /v1/jobs/{id} answers it. */
function vlkrJob(status: "ok" | "review" | "unreadable", fields: Record<string, string>, review?: { fields: Record<string, string>; corrections: number }) {
  const final = { ...fields, ...(review?.fields ?? {}) };
  return {
    job_id: JOB,
    state: "done",
    status,
    filename: "f.jpg",
    document_type: "cedula",
    needs_review: status === "review",
    backend: "paddle",
    error: null,
    reviewed: Boolean(review),
    result: { status, needs_review: status === "review", confidence: 0.91, timing_ms: 800, route: { backend: "paddle", tier: 1 }, cost: { left_server: false }, fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { value: v, confidence: 0.9 }])) },
    review: review ? { fields: review.fields, corrections: review.corrections, at: 1 } : null,
    fields_final: final,
  };
}

const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(route, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

// ════════════════════════════════════════════════════════════════════════════

describe("the webhook", () => {
  const body = JSON.stringify({ event: "done", job_id: JOB, state: "done", status: "ok" });

  it("queues a sync of the job named by a correctly signed body", async () => {
    const res = await post("/webhook", body, { "x-vlkr-signature": signBody(body, SECRET) });
    expect(res.status).toBe(200);
    expect(jobs).toEqual([expect.objectContaining({ queue: "vlkr:sync", name: "job", payload: { jobId: JOB }, dedupeKey: `${JOB}:done` })]);
    const corrected = JSON.stringify({ event: "corrected", job_id: JOB });
    await post("/webhook", corrected, { "x-vlkr-signature": signBody(corrected, SECRET) });
    expect(jobs[1]!.dedupeKey).toBe(`${JOB}:corrected`);
  });

  it("refuses a wrong, missing or foreign signature, and everything when no secret is set", async () => {
    expect((await post("/webhook", body, { "x-vlkr-signature": signBody(body, "another-secret") })).status).toBe(401);
    expect((await post("/webhook", body)).status).toBe(401);
    expect((await post("/webhook", body, { "x-vlkr-signature": signBody(body + " ", SECRET) })).status).toBe(401);
    delete process.env.VLKR_WEBHOOK_SECRET;
    forgetConnection();
    expect((await post("/webhook", body, { "x-vlkr-signature": signBody(body, SECRET) })).status).toBe(401);
    expect(jobs).toHaveLength(0);
  });

  it("refuses a signed body without a valid job id", async () => {
    const bad = JSON.stringify({ event: "done", job_id: "../admin" });
    expect((await post("/webhook", bad, { "x-vlkr-signature": signBody(bad, SECRET) })).status).toBe(400);
    expect(jobs).toHaveLength(0);
  });
});

describe("the sync", () => {
  it("reads the job from vlkr, updates the mirror and emits document.read once, with the ID masked", async () => {
    await insertDoc(JOB);
    vlkrJobs[JOB] = vlkrJob("ok", { numero: "8-123-4567", nombre: "ANA PEREZ" });
    const first = await syncJob(ctx, JOB);
    expect(first.events).toEqual(["vlkr:document.read"]);
    expect(await row(JOB)).toMatchObject({ state: "done", status: "ok", backend: "paddle", tier: 1, confidence: 0.91, needs_review: false });
    expect(calls.at(-1)).toMatchObject({ url: `${VLKR}/v1/jobs/${JOB}`, headers: expect.objectContaining({ "x-api-key": "server-key" }) });
    const ev = events.find((e) => e.name === "vlkr:document.read")!;
    expect(ev.data).toMatchObject({ jobId: JOB, documentType: "cedula", status: "ok", sourceKind: "user", fields: { numero: "••••••4567", nombre: "ANA PEREZ" } });
    expect(JSON.stringify(events)).not.toContain("8-123-4567");

    // The webhook and the schedule may both sync it: nothing is emitted twice.
    expect((await syncJob(ctx, JOB)).events).toEqual([]);
    expect(events.filter((e) => e.name === "vlkr:document.read")).toHaveLength(1);
  });

  it("emits document.corrected once per new correction, with the final fields", async () => {
    await insertDoc(JOB);
    vlkrJobs[JOB] = vlkrJob("review", { numero: "8-123-4567", nombre: "ANA PERE" });
    await syncJob(ctx, JOB);
    vlkrJobs[JOB] = vlkrJob("review", { numero: "8-123-4567", nombre: "ANA PERE" }, { fields: { nombre: "ANA PEREZ" }, corrections: 1 });
    expect((await syncJob(ctx, JOB)).events).toEqual(["vlkr:document.corrected"]);
    expect((await syncJob(ctx, JOB)).events).toEqual([]);
    vlkrJobs[JOB] = vlkrJob("review", { numero: "8-123-4567", nombre: "ANA PERE" }, { fields: { nombre: "ANA PÉREZ" }, corrections: 2 });
    expect((await syncJob(ctx, JOB)).events).toEqual(["vlkr:document.corrected"]);
    const last = events.filter((e) => e.name === "vlkr:document.corrected").at(-1)!;
    expect(last.data).toMatchObject({ corrections: 2, fields: { nombre: "ANA PÉREZ", numero: "••••••4567" } });
    expect(await row(JOB)).toMatchObject({ reviewed: true, corrections: 2 });
  });

  it("follows only documents sent through Kitsuden, and fails one vlkr forgot", async () => {
    vlkrJobs[JOB2] = vlkrJob("ok", {});
    expect(await syncJob(ctx, JOB2)).toEqual({ found: false, events: [] });
    expect(await row(JOB2)).toBeUndefined();
    await insertDoc(JOB);
    expect((await syncJob(ctx, JOB)).found).toBe(false);
    expect(await row(JOB)).toMatchObject({ state: "failed", error: expect.stringMatching(/does not know/) });
  });

  it("resync queues what a lost webhook left pending (after 2 minutes) and what waits for a correction", async () => {
    await client.exec(
      `INSERT INTO vlkr_documents (job_id, state, updated_at) VALUES ('${JOB}', 'running', now() - interval '10 minutes'), ('${JOB2}', 'pending', now()), ` +
        `('${"c".repeat(32)}', 'done', now() - interval '10 minutes'), ('${"d".repeat(32)}', 'done', now() - interval '10 minutes')`
    );
    await client.exec(`UPDATE vlkr_documents SET apply_state = 'waiting_review' WHERE job_id = '${"d".repeat(32)}'`);
    await resyncTick(ctx, { scheduledAt: new Date() });
    expect(jobs.map((j) => j.payload.jobId).sort()).toEqual([JOB, "d".repeat(32)]);
    expect(jobs.every((j) => j.queue === "vlkr:sync")).toBe(true);
  });
});

describe("sending documents", () => {
  it("submitDocument sends the file with callback_url and metadata, records its source, and sends a source once", async () => {
    files.set("private/x/doc.jpg", Buffer.from("JPEGDATA"));
    const r = await submitDocument(ctx, { storageKey: "private/x/doc.jpg", filename: "doc.jpg", mime: "image/jpeg", documentType: "Cedula", source: { kind: "rule", id: "media-1" }, conversationId: "conv-1" });
    expect(r).toEqual({ jobId: JOB, created: true });
    const sent = calls.find((c) => c.method === "POST")!;
    expect(sent.headers["idempotency-key"]).toBe("kitsuden-rule-media-1");
    expect(sent.form!.get("callback_url")).toBe("https://site.test/api/vlkr/webhook");
    expect(sent.form!.get("document_type")).toBe("cedula");
    expect(JSON.parse(String(sent.form!.get("metadata")))).toEqual({ source: "rule", source_id: "media-1", conversation_id: "conv-1" });
    expect(await row(JOB)).toMatchObject({ source_kind: "rule", source_id: "media-1", conversation_id: "conv-1", created_by: null, document_type: "cedula" });

    const again = await submitDocument(ctx, { bytes: Buffer.from("x"), filename: "doc.jpg", mime: "image/jpeg", source: { kind: "rule", id: "media-1" } });
    expect(again).toEqual({ jobId: JOB, created: false });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("without VLKR_CALLBACK_URL no callback is sent (the schedule picks the result up)", async () => {
    delete process.env.VLKR_CALLBACK_URL;
    forgetConnection();
    await submitDocument(ctx, { bytes: Buffer.from("x"), filename: "a.pdf", mime: "application/pdf", createdBy: "u-ana" });
    expect(calls.find((c) => c.method === "POST")!.form!.get("callback_url")).toBeNull();
    expect(await row(JOB)).toMatchObject({ source_kind: "user", created_by: "u-ana" });
  });

  it("submit-document: the team sends base64 as themselves; anonymous callers and plain users cannot", async () => {
    const body = { filename: "c.jpg", mime: "image/jpeg", contentBase64: Buffer.from("JPEGDATA").toString("base64"), documentType: "cedula" };
    expect((await post("/documents", body)).status).toBe(401);
    session = { id: "u-alta", role: "user" };
    expect((await post("/documents", body)).status).toBe(403);
    session = ANA;
    const res = await post("/documents", body);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.json()).toEqual({ jobId: JOB, created: true });
    expect(await row(JOB)).toMatchObject({ created_by: "u-ana", source_kind: "user" });
    session = ANA;
    expect((await post("/documents", { ...body, storageKey: "private/koe/secret.jpg" })).status).toBe(422);
  });

  it("the proxy adds callback_url and the source to a submission", async () => {
    session = ANA;
    const form = new FormData();
    form.set("file", new File([new Uint8Array([1, 2, 3])], "a.jpg", { type: "image/jpeg" }));
    await app.request("/v1/jobs?document_type=cedula", { method: "POST", body: form });
    const url = new URL(calls.find((c) => c.method === "POST")!.url);
    expect(url.searchParams.get("callback_url")).toBe("https://site.test/api/vlkr/webhook");
    expect(url.searchParams.get("document_type")).toBe("cedula");
    expect(JSON.parse(url.searchParams.get("metadata")!)).toEqual({ source: "user" });
  });
});

describe("destinations", () => {
  const dest = (target: string, extra: Record<string, unknown> = {}) => {
    session = ADMIN;
    return app.request("/destinations", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ documentType: "cedula", target, ...extra }) });
  };

  it("only admins configure them, and a target whose kon is not installed is refused", async () => {
    session = ANA;
    expect((await app.request("/destinations")).status).toBe(403);
    session = ADMIN;
    const list = await (await app.request("/destinations")).json();
    // No CRM or accounting tables in this database.
    expect(list.targets).toEqual(["link"]);
    expect((await dest("crm-contact")).status).toBe(422);
    expect((await dest("link")).status).toBe(200);
  });

  it("keeps at most 200: a new one past that is a 409, an existing one still changes", async () => {
    await client.exec("INSERT INTO vlkr_destinations (document_type, target) SELECT 'bulk-' || g, 'link' FROM generate_series(1, 200) g;");
    expect((await dest("link")).status).toBe(409);
    expect((await dest("link", { documentType: "bulk-7", onReview: "skip" })).status).toBe(200);
  });

  it("ok: the koe contact's document is linked to the contact, and document.applied says so", async () => {
    expect((await dest("link")).status).toBe(200);
    await insertDoc(JOB, "source_kind, contact_id, conversation_id|'koe', 'contact-1', 'conv-1'");
    vlkrJobs[JOB] = vlkrJob("ok", { numero: "8-1-2", nombre: "ANA" });
    const out = await syncJob(ctx, JOB);
    expect(out.applied).toBe("applied");
    expect(await row(JOB)).toMatchObject({ apply_state: "applied", entity_type: "koe-contact", entity_id: "contact-1" });
    expect(events.map((e) => e.name)).toEqual(["vlkr:document.read", "vlkr:document.applied"]);
    // Again: nothing new.
    await syncJob(ctx, JOB);
    expect(events.filter((e) => e.name === "vlkr:document.applied")).toHaveLength(1);
  });

  it("review waits for a person; the correction applies with the final fields; onReview skip never does", async () => {
    await dest("link");
    await insertDoc(JOB, "contact_id|'contact-1'");
    vlkrJobs[JOB] = vlkrJob("review", { nombre: "AN" });
    expect((await syncJob(ctx, JOB)).applied).toBe("waiting_review");
    expect((await row(JOB)).apply_state).toBe("waiting_review");
    vlkrJobs[JOB] = vlkrJob("review", { nombre: "AN" }, { fields: { nombre: "ANA" }, corrections: 1 });
    expect((await syncJob(ctx, JOB)).applied).toBe("applied");

    await client.exec("DELETE FROM vlkr_destinations");
    await dest("link", { onReview: "skip" });
    await insertDoc(JOB2, "contact_id|'contact-2'");
    vlkrJobs[JOB2] = { ...vlkrJob("review", { nombre: "B" }), job_id: JOB2 };
    expect((await syncJob(ctx, JOB2)).applied).toBeUndefined();
    expect((await row(JOB2)).apply_state).toBe("none");
  });

  it("a target that throws is recorded as failed with its reason, and document.apply-failed is emitted", async () => {
    // A crm_contacts table that is not kon-crm's: the bridge loads, and its query fails.
    await client.exec("CREATE TABLE crm_contacts (id TEXT PRIMARY KEY)");
    try {
      await client.exec("INSERT INTO vlkr_destinations (document_type, target) VALUES ('cedula', 'crm-contact')");
      await insertDoc(JOB, "entity_type, entity_id|'crm-contact', 'c1'");
      vlkrJobs[JOB] = vlkrJob("ok", { numero: "8-1-2" });
      const out = await syncJob(ctx, JOB);
      expect(out.applied).toBe("failed");
      expect(await row(JOB)).toMatchObject({ apply_state: "failed", apply_error: expect.stringMatching(/^crm-contact: /) });
      expect(events.find((e) => e.name === "vlkr:document.apply-failed")?.data).toMatchObject({ jobId: JOB, error: expect.stringMatching(/crm-contact/) });
      // An admin applies it again once fixed; the owner alone may not.
      session = ANA;
      expect((await post(`/documents/${JOB}/sync`, { reapply: true })).status).toBe(403);
      session = ADMIN;
      expect((await post(`/documents/${JOB}/sync`, { reapply: true })).status).toBe(200);
      expect((await row(JOB)).apply_state).toBe("failed");
    } finally {
      await client.exec("DROP TABLE crm_contacts");
    }
  });

  it("reads amounts and dates the way receipts write them", () => {
    expect(normalizeAmount("B/. 1,234.50")).toBe("1234.50");
    expect(normalizeAmount("1.234,50")).toBe("1234.50");
    expect(normalizeAmount("$20")).toBe("20.00");
    expect(normalizeAmount("abc")).toBeNull();
    expect(normalizeDate("03/12/2026")).toBe("2026-12-03");
    expect(normalizeDate("2026-12-03T10:00")).toBe("2026-12-03");
  });
});

describe("koe answers", () => {
  const koeDoc = (jobId: string, attempt: number, intake: Record<string, unknown> = { reply: true, maxAttempts: 2 }) =>
    client.query(
      "INSERT INTO vlkr_documents (job_id, document_type, state, source_kind, source_id, conversation_id, contact_id, attempt, intake) VALUES ($1, 'cedula', 'pending', 'koe', $2, 'conv-1', 'contact-1', $3, $4)",
      [jobId, `m-${jobId.slice(0, 4)}`, attempt, JSON.stringify(intake)]
    );
  const answers = () => jobs.filter((j) => j.queue === "koe:document-replies").map((j) => j.payload);

  it("unreadable: asks for another photo, then hands over to a person at the limit; once per document", async () => {
    await koeDoc(JOB, 1);
    vlkrJobs[JOB] = vlkrJob("unreadable", {});
    await syncJob(ctx, JOB);
    await syncJob(ctx, JOB);
    expect(answers()).toEqual([expect.objectContaining({ jobId: JOB, conversationId: "conv-1", reply: expect.stringMatching(/otra/), handoff: false, note: expect.stringMatching(/Attempt 1 of 2/) })]);
    expect(jobs.find((j) => j.queue === "koe:document-replies")!.dedupeKey).toBe(`vlkr:${JOB}`);

    await koeDoc(JOB2, 2);
    vlkrJobs[JOB2] = { ...vlkrJob("unreadable", {}), job_id: JOB2 };
    await syncJob(ctx, JOB2);
    expect(answers()[1]).toMatchObject({ reply: expect.stringMatching(/persona/), handoff: true });
  });

  it("review: a note with the Studio link; ok: a note with what was read (ID masked); reply false: notes only", async () => {
    await koeDoc(JOB, 1, { reply: false, maxAttempts: 2, texts: { ok: "Gracias" } });
    vlkrJobs[JOB] = vlkrJob("review", { numero: "8-123-4567" });
    await syncJob(ctx, JOB);
    expect(answers()[0]).toMatchObject({ reply: null, note: expect.stringContaining(`https://site.test/api/vlkr/studio/review/${JOB}`) });

    await koeDoc(JOB2, 1, { reply: true, maxAttempts: 2, texts: { ok: "Gracias" } });
    vlkrJobs[JOB2] = { ...vlkrJob("ok", { numero: "8-123-4567", nombre: "ANA" }), job_id: JOB2 };
    await syncJob(ctx, JOB2);
    expect(answers()[1]).toMatchObject({ reply: "Gracias", handoff: false });
    expect(answers()[1].note).toContain("numero: ••••••4567");
    expect(answers()[1].note).not.toContain("8-123-4567");
  });

  it("the read-media step queues one submission per file, and skips voice notes", async () => {
    const step = vlkrActionHandlers().find((s) => s.id === "read-media")!;
    expect(step.validate!({ documentType: "cedula", maxAttempts: 9 })).toMatch(/maxAttempts/);
    expect(step.validate!({ documentType: "cedula", reply: false })).toBeNull();
    const input = (kind: string, mime: string) => ({ config: { documentType: "Cedula", retryText: "Otra, por favor" }, event: { name: "koe:media.ready", data: { mediaId: "m1", conversationId: "conv-1", contactId: "contact-1", kind, mime } }, rule: { id: "r1", name: "IDs" }, actorUserId: "u-admin" });
    expect(await step.run(input("voice", "audio/ogg"), ctx)).toMatchObject({ queued: false });
    expect(await step.run(input("image", "image/jpeg"), ctx)).toMatchObject({ queued: true });
    expect(jobs).toEqual([
      expect.objectContaining({
        queue: "vlkr:submit",
        name: "koe-media",
        dedupeKey: "koe:m1",
        payload: expect.objectContaining({ mediaId: "m1", documentType: "cedula", actorUserId: "u-admin", intake: expect.objectContaining({ reply: true, maxAttempts: 2, texts: { retry: "Otra, por favor" }, ruleId: "r1" }) }),
      }),
    ]);
  });
});

describe("masking", () => {
  it("masks personal ID numbers to their last 4 characters and nothing else", () => {
    expect(maskId("8-123-4567")).toBe("••••••4567");
    expect(maskId("123")).toBe("•••");
    expect(eventFields("cedula", { numero: "8-123-4567", nombre: "ANA" })).toEqual({ numero: "••••••4567", nombre: "ANA" });
    expect(eventFields("factura", { numero: "F-0001", ruc: "155-1-2", total: "10.00" })).toEqual({ numero: "F-0001", ruc: "155-1-2", total: "10.00" });
    expect(eventFields("anything", { dni: "12345678" })).toEqual({ dni: "••••5678" });
  });
});
