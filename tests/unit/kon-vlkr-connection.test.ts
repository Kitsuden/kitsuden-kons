/**
 * kon-vlkr — the connection set from the panel, and a kon that follows its own jobs
 * ============================================================================
 *
 *   · where vlkr is and its key come from the panel (`PUT /connection`), else the environment, else
 *     the default; the key is stored SEALED (ctx.secrets) and no response ever carries it
 *   · a stored key never travels to a new address unasked
 *   · no webhook needed: every job the kon sends is looked at again (delayed vlkr:sync "follow" jobs)
 *     until vlkr is done
 *   · the webhook, when on, needs nothing copied into vlkr: the kon makes the secret and sends it
 *     with each job (header), and checks webhooks with it
 *   · the retention for originals travels with each job
 *   · another kon (kon-ingest) reads text through kon-vlkr's bridge: the panel's address and key,
 *     which it never sees; nothing when vlkr was never set up; its own variables without kon-vlkr
 *
 * kon-vlkr's migrations on PGlite, a fake secrets battery, vlkr answered by a stubbed fetch.
 */

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { configureQueue } from "../../.kitsuden/packages/engine/src/queue";
import { signBody } from "../../kons/kon-vlkr/src/client";
import { forgetConnection, trimSlash } from "../../kons/kon-vlkr/src/connection";
import { registerVlkrPolicy } from "../../kons/kon-vlkr/src/policy";
import { createVlkrRouter } from "../../kons/kon-vlkr/src/routes";
import { submitDocument } from "../../kons/kon-vlkr/src/submit";
import { FOLLOW_DELAYS_MS, processSync } from "../../kons/kon-vlkr/src/sync";
import { registerVlkrReader, unregisterVlkrReader, vlkrReader } from "../../kons/kon-vlkr/vlkr.bridge";
import { CannotExtract, extractText } from "../../kons/kon-ingest/extract";

const MIGRATIONS = resolve(__dirname, "../../kons/kon-vlkr/migrations");
const VLKR = "http://vlkr.internal:8015";
const JOB = "c".repeat(32);
const ADMIN = { id: "u-admin", role: "admin" };
const EDITOR = { id: "u-ed", role: "editor" };
const ENV = ["VLKR_URL", "VLKR_API_KEY", "VLKR_CALLBACK_URL", "VLKR_WEBHOOK_SECRET", "OCR_SIDECAR_URL"];

let client: PGlite;
let app: Hono;
let session: { id: string; role: string } | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the test context
let ctx: any;
const saved: Record<string, string | undefined> = {};
const opened: string[] = [];
const jobs: Array<{ queue: string; name: string; payload: any; delayMs?: number; dedupeKey?: string }> = [];
let calls: Array<{ url: string; method: string; headers: Record<string, string>; form?: FormData }> = [];
let vlkrJob: Record<string, unknown> = { job_id: JOB, state: "pending" };
let jobsAnswer = 200;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Not encryption: enough to tell a sealed value from the plain one and to count openings. */
const secrets = {
  seal: (kon: string, plain: string) => ({ v: 1, kon, valueEncrypted: Buffer.from(plain).toString("base64").split("").reverse().join(""), iv: String(Math.random()), authTag: "t" }),
  open: async (kon: string, sealed: { valueEncrypted: string }, access: { purpose: string }) => {
    opened.push(`${kon}:${access.purpose}`);
    return Buffer.from(sealed.valueEncrypted.split("").reverse().join(""), "base64").toString();
  },
};

const send = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(route, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  client = await PGlite.create();
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) await client.exec(readFileSync(resolve(MIGRATIONS, f), "utf8"));
  registerVlkrPolicy();
  ctx = createTestKonContext({
    db: { instance: drizzle(client), execute: async () => undefined, tableExists: async () => true },
    auth: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Hono middleware double
      requireAuth: (c: any, next: any) => {
        if (!session) return c.json({ error: "no session" }, 401);
        c.set("user", session);
        return next();
      },
    },
    events: { emit: () => {}, on: () => {} },
    config: { siteUrl: "https://site.test" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  ctx.secrets = secrets;
  app = new Hono();
  app.use("*", async (c, next) => {
    if (session) c.set("user" as never, session as never);
    await next();
  });
  app.route("/", createVlkrRouter(ctx));
});

afterAll(async () => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  configureQueue(null);
  unregisterVlkrReader();
  await client?.close();
});

beforeEach(async () => {
  session = ADMIN;
  opened.length = 0;
  jobs.length = 0;
  calls = [];
  vlkrJob = { job_id: JOB, state: "pending" };
  jobsAnswer = 200;
  for (const k of ENV) delete process.env[k];
  process.env.VLKR_URL = VLKR;
  await client.exec(
    "DELETE FROM vlkr_documents; UPDATE vlkr_settings SET url = NULL, api_secret = NULL, webhook_enabled = false, callback_url = NULL, webhook_secret = NULL, input_retention_days = 30;"
  );
  forgetConnection();
  configureQueue({
    dispatch: async (queue, name, payload, options) => {
      jobs.push({ queue, name, payload, delayMs: options.delayMs, dedupeKey: options.dedupeKey });
      return { id: `q-${jobs.length}` };
    },
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url, method: init?.method ?? "GET", headers, form: init?.body instanceof FormData ? init.body : undefined });
    const path = new URL(url).pathname;
    if (path === "/health") return json({ status: "ok" });
    if (path === "/v1/jobs" && init?.method === "POST") return json({ job_id: JOB, state: "pending" }, 202);
    if (path === "/v1/jobs") return jobsAnswer === 200 ? json({ data: [] }) : json({ error: "no" }, jobsAnswer);
    if (path === `/v1/jobs/${JOB}`) return json(vlkrJob);
    if (path === "/v1/schemas") return json({ data: [] });
    return json({}, 404);
  });
});

afterEach(() => vi.unstubAllGlobals());

const view = async () => (await (await send("GET", "/connection")).json()) as Record<string, any>;

describe("the connection", () => {
  it("falls back to the environment, then to the default, and says where each value comes from", async () => {
    process.env.VLKR_API_KEY = "env-key";
    forgetConnection();
    expect(await view()).toMatchObject({ url: VLKR, urlSource: "env", keySet: true, keySource: "env", inputRetentionDays: 30, webhook: { enabled: false, source: "off" }, secretsKey: true, migrated: true });
    for (const k of ENV) delete process.env[k];
    forgetConnection();
    expect(await view()).toMatchObject({ url: "http://vlkr:8015", urlSource: "default", keySet: false, keySource: "none" });
  });

  it("stores the key sealed, never returns it, and uses it for every call to vlkr", async () => {
    const res = await send("PUT", "/connection", { url: "http://vlkr.lan:8015/", apiKey: "panel-key-123" });
    expect(res.status, await res.clone().text()).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("panel-key-123");
    expect(JSON.parse(text)).toMatchObject({ url: "http://vlkr.lan:8015", urlSource: "settings", keySet: true, keySource: "settings" });
    const [row] = (await client.query<{ api_secret: unknown }>("SELECT api_secret FROM vlkr_settings")).rows;
    expect(JSON.stringify(row!.api_secret)).not.toContain("panel-key-123");
    expect(JSON.stringify(await view())).not.toContain("panel-key-123");

    // The proxy carries the panel's key to the panel's address.
    await send("GET", "/v1/schemas");
    const call = calls.find((c) => c.url.includes("/v1/schemas"))!;
    expect(call.url).toBe("http://vlkr.lan:8015/v1/schemas");
    expect(call.headers["x-api-key"]).toBe("panel-key-123");
    // Opened once, then kept a minute: the audit is not flooded.
    await send("GET", "/v1/schemas");
    expect(opened.filter((o) => o === "kon-vlkr:call-vlkr")).toHaveLength(1);
  });

  it("a stored key never travels to a new address unasked; only admins change any of it", async () => {
    await send("PUT", "/connection", { url: VLKR, apiKey: "panel-key-123" });
    const moved = await send("PUT", "/connection", { url: "https://elsewhere.example" });
    expect(moved.status).toBe(422);
    expect(await moved.text()).toContain("needs its key again");
    expect((await send("PUT", "/connection", { url: "ftp://x" })).status).toBe(422);
    expect((await send("PUT", "/connection", { url: "http://user:pw@vlkr:8015" })).status).toBe(422);
    expect((await send("PUT", "/connection", { url: "https://elsewhere.example", apiKey: null })).status).toBe(200);
    expect(await view()).toMatchObject({ url: "https://elsewhere.example", keySet: false });

    session = EDITOR;
    expect((await send("PUT", "/connection", { apiKey: "mine" })).status).toBe(403);
    expect((await send("GET", "/connection")).status).toBe(403);
  });

  it("tries the connection: reachable, and whether vlkr accepts the key", async () => {
    expect(await (await send("POST", "/connection/check", {})).json()).toEqual({ reachable: true, status: "ok", keyAccepted: true, problem: null });
    jobsAnswer = 401;
    expect(await (await send("POST", "/connection/check", {})).json()).toEqual({ reachable: true, status: "ok", keyAccepted: false, problem: "vlkr asks for a key" });
  });
});

describe("results without a webhook", () => {
  const sendOne = () => submitDocument(ctx, { bytes: Buffer.from("x"), filename: "doc.jpg", mime: "image/jpeg", documentType: "cedula", createdBy: "u-admin" });

  it("each job is followed until vlkr is done, with the retention for the original and no callback", async () => {
    await sendOne();
    const form = calls.find((c) => c.method === "POST")!.form!;
    expect(form.get("input_retention_days")).toBe("30");
    expect(form.get("callback_url")).toBeNull();
    expect(jobs).toEqual([{ queue: "vlkr:sync", name: "follow", payload: { jobId: JOB, step: 0 }, delayMs: FOLLOW_DELAYS_MS[0], dedupeKey: `${JOB}:follow:0` }]);

    // Still running: look again later.
    await processSync(ctx, { id: "q", name: "follow", payload: { jobId: JOB, step: 0 } } as never);
    expect(jobs.at(-1)).toMatchObject({ name: "follow", payload: { jobId: JOB, step: 1 }, delayMs: FOLLOW_DELAYS_MS[1] });

    // Done: no more looks, and the mirror has it.
    vlkrJob = { job_id: JOB, state: "done", status: "ok", document_type: "cedula", result: { status: "ok", fields: {} }, fields_final: {} };
    const before = jobs.length;
    await processSync(ctx, { id: "q", name: "follow", payload: { jobId: JOB, step: 1 } } as never);
    expect(jobs.slice(before).filter((j) => j.name === "follow")).toHaveLength(0);
    expect((await client.query<{ state: string }>("SELECT state FROM vlkr_documents WHERE job_id = $1", [JOB])).rows[0]!.state).toBe("done");

    // The last look hands over to the schedule.
    vlkrJob = { job_id: JOB, state: "running" };
    const n = jobs.length;
    await processSync(ctx, { id: "q", name: "follow", payload: { jobId: JOB, step: FOLLOW_DELAYS_MS.length - 1 } } as never);
    expect(jobs.length).toBe(n);
  });

  it("retention 0 is not sent: vlkr's own setting applies", async () => {
    await send("PUT", "/connection", { inputRetentionDays: 0 });
    await sendOne();
    expect(calls.find((c) => c.method === "POST")!.form!.get("input_retention_days")).toBeNull();
  });
});

describe("the optional webhook", () => {
  it("on: the kon makes the secret, sends it with each job as a header, and checks webhooks with it", async () => {
    const res = await send("PUT", "/connection", { webhookEnabled: true });
    expect(await res.json()).toMatchObject({ webhook: { enabled: true, source: "settings", url: "https://site.test/api/vlkr/webhook", customUrl: null } });

    await submitDocument(ctx, { bytes: Buffer.from("x"), filename: "doc.jpg", mime: "image/jpeg", createdBy: "u-admin" });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.form!.get("callback_url")).toBe("https://site.test/api/vlkr/webhook");
    const secret = post.headers["x-vlkr-callback-secret"]!;
    expect(secret.length).toBeGreaterThanOrEqual(40);
    expect(post.url).not.toContain(secret);

    session = null;
    const body = JSON.stringify({ event: "done", job_id: JOB });
    expect((await send("POST", "/webhook", body, { "x-vlkr-signature": signBody(body, secret) })).status).toBe(200);
    expect((await send("POST", "/webhook", body, { "x-vlkr-signature": signBody(body, "guess-0123456789") })).status).toBe(401);
    expect((await send("POST", "/webhook", body)).status).toBe(401);
  });

  it("the proxy adds the same options to a submission from Studio, and the secret only as a header", async () => {
    await send("PUT", "/connection", { webhookEnabled: true, callbackUrl: "https://api.site.test/api/vlkr/webhook" });
    const form = new FormData();
    form.set("file", new Blob(["x"], { type: "image/jpeg" }), "a.jpg");
    await app.request("/v1/jobs?callback_url=https://evil.test/x&input_retention_days=1", { method: "POST", body: form });
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/v1/jobs"))!;
    const url = new URL(post.url);
    expect(url.searchParams.getAll("callback_url")).toEqual(["https://api.site.test/api/vlkr/webhook"]);
    expect(url.searchParams.getAll("input_retention_days")).toEqual(["30"]);
    expect(post.headers["x-vlkr-callback-secret"]).toBeTruthy();
    expect(post.url).not.toContain(post.headers["x-vlkr-callback-secret"]!);
    // And the kon follows the job it just sent.
    expect(jobs).toContainEqual(expect.objectContaining({ name: "follow", payload: { jobId: JOB, step: 0 } }));
  });
});

describe("other kons read through kon-vlkr's bridge", () => {
  const PNG = Buffer.from("not really a png").toString("base64");
  let ocrAnswer: () => Response = () => json({ text: "Cedula 8-123-456" });

  beforeEach(() => {
    ocrAnswer = () => json({ text: "Cedula 8-123-456" });
    registerVlkrReader(ctx);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      calls.push({ url, method: init?.method ?? "GET", headers });
      return new URL(url).pathname === "/ocr" || new URL(url).pathname === "/read" ? ocrAnswer() : json({}, 404);
    });
  });

  it("kon-ingest reads an image with the panel's address and key, which it never sees", async () => {
    delete process.env.VLKR_URL;
    await send("PUT", "/connection", { url: "http://vlkr.lan:8015", apiKey: "panel-key-123" });
    calls = [];
    expect(await extractText("image/png", PNG)).toBe("Cedula 8-123-456");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://vlkr.lan:8015/ocr?format=text");
    expect(calls[0]!.headers["x-api-key"]).toBe("panel-key-123");
    expect(calls[0]!.headers["content-type"]).toBe("image/png");
    expect(process.env.VLKR_API_KEY).toBeUndefined();

    // A sidecar still wins, and never receives vlkr's key.
    process.env.OCR_SIDECAR_URL = "http://ocr.test/read";
    calls = [];
    await extractText("image/png", PNG);
    expect(calls[0]!.url).toBe("http://ocr.test/read");
    expect(calls[0]!.headers["x-api-key"]).toBeUndefined();
  });

  // With unpdf installed a PDF is read locally first; this checks the path without it.
  const hasUnpdf = (() => {
    try {
      createRequire(resolve(__dirname, "../../kons/kon-ingest/extract.ts")).resolve("unpdf");
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(hasUnpdf)("without unpdf, a PDF goes to the same vlkr", async () => {
    delete process.env.VLKR_URL;
    await send("PUT", "/connection", { url: "http://vlkr.lan:8015", apiKey: "panel-key-123" });
    calls = [];
    expect(await extractText("application/pdf", Buffer.from("%PDF-1.4 scan").toString("base64"))).toBe("Cedula 8-123-456");
    expect(calls[0]!.url).toBe("http://vlkr.lan:8015/ocr?format=text");
    expect(calls[0]!.headers["content-type"]).toBe("application/pdf");
    expect(calls[0]!.headers["x-api-key"]).toBe("panel-key-123");
  });

  it("says nothing when vlkr was never set up, so kon-ingest does not guess a host", async () => {
    delete process.env.VLKR_URL;
    forgetConnection();
    expect(await vlkrReader()).toBeNull();
    const err = await extractText("image/png", PNG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CannotExtract);
    expect((err as Error).message).toContain("kon-vlkr");
    expect(calls).toHaveLength(0);
  });

  it("without kon-vlkr running, kon-ingest uses its own variables", async () => {
    unregisterVlkrReader();
    expect(await vlkrReader()).toBeNull();
    process.env.VLKR_URL = "http://own.test:8015/";
    process.env.VLKR_API_KEY = "own-key";
    await extractText("image/png", PNG);
    expect(calls[0]!.url).toBe("http://own.test:8015/ocr?format=text");
    expect(calls[0]!.headers["x-api-key"]).toBe("own-key");
  });

  it("an answer without text is final; a failure of vlkr is left to retry", async () => {
    ocrAnswer = () => json({ words: [] });
    await expect(extractText("image/png", PNG)).rejects.toBeInstanceOf(CannotExtract);
    ocrAnswer = () => new Response("busy", { status: 503 });
    const err = await extractText("image/png", PNG).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(CannotExtract);
    expect((err as Error).message).toContain("503");
  });

  it("a second copy of the bridge file (another path to kon-vlkr) finds the reader the started kon registered", async () => {
    vi.resetModules();
    const copy = (await import("../../kons/kon-vlkr/vlkr.bridge")) as typeof import("../../kons/kon-vlkr/vlkr.bridge");
    const reader = await copy.vlkrReader();
    expect(reader).not.toBeNull();
    expect(await reader!.readText(Buffer.from("x"), "image/png")).toBe("Cedula 8-123-456");
    expect(calls[0]!.url).toBe(`${VLKR}/ocr?format=text`);
  });
});

describe("trimSlash", () => {
  it("drops every trailing slash, and only those, in linear time", () => {
    expect(trimSlash("https://vlkr.example///")).toBe("https://vlkr.example");
    expect(trimSlash("https://vlkr.example/a/b")).toBe("https://vlkr.example/a/b");
    expect(trimSlash("///")).toBe("");
    // The input CodeQL flagged for /\/+$/: a long run of "/" followed by something else.
    const slow = `${"/".repeat(200_000)}x`;
    const start = Date.now();
    expect(trimSlash(slow)).toBe(slow);
    expect(Date.now() - start).toBeLessThan(200);
  });
});
