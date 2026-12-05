/**
 * kon-vlkr (/api/vlkr): people, agents, the mirror and the bridge to vlkr
 * ============================================================================
 *
 *   · anonymous callers, plain accounts, editors and the admin on every operation and proxy shape;
 *   · AGENT keys with and without the kon's scopes; a denial beats `admin`; a scope never opens
 *     someone else's document;
 *   · the mirror: a submission records its sender, a re-submission never takes a document from its
 *     owner, a job id that could form another route is never stored, a finished read copies its
 *     verdict, a correction marks the document reviewed;
 *   · corrections are forwarded only for documents the caller may edit, with the same body;
 *   · the bridge: worker routes are not forwarded, session headers and client keys never travel,
 *     the 30 s headers timeout is a 504, the health probe says nothing about where vlkr is.
 *
 * PGlite with the kon's migration and `fetch` stubbed: nothing here touches the network.
 */

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { registerVlkrPolicy } from "../../kons/kon-vlkr/src/policy";
import { forgetConnection } from "../../kons/kon-vlkr/src/connection";
import { createVlkrRouter } from "../../kons/kon-vlkr/src/routes";

const MIGRATIONS = resolve(__dirname, "../../kons/kon-vlkr/migrations");

type Session = { id: string; role: string; scopes?: string[] } | null;

let client: PGlite;
let app: Hono;
let session: Session = null;

const ADMIN = { id: "u-admin", role: "admin" };
const ANA = { id: "u-ana", role: "editor" };
const BEA = { id: "u-bea", role: "editor" };
const ANYONE = { id: "u-alta", role: "user" };
const agent = (...scopes: string[]): Session => ({ id: "ag-ocr", role: "agent", scopes });

const ANA_JOB = "1".repeat(32);
const BEA_JOB = "2".repeat(32);
const NEW_JOB = "3".repeat(32);
const AGENT_JOB = "4".repeat(32);
const VLKR = "http://vlkr.internal:8015";

let calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
let answer: (url: string, init?: RequestInit) => Response | Promise<Response>;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["VLKR_URL", "VLKR_API_KEY"];

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  client = await PGlite.create();
  // An `ocr_documents` table from kon-vekstudio, to check the migration carries its links over.
  await client.exec(
    "CREATE TABLE ocr_documents (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), job_id VARCHAR(64) NOT NULL UNIQUE, filename TEXT, state VARCHAR(16) NOT NULL DEFAULT 'PENDING', engine VARCHAR(64), confidence DOUBLE PRECISION, processing_time_ms INTEGER, error TEXT, entity_type VARCHAR(64), entity_id VARCHAR(64), reviewed BOOLEAN NOT NULL DEFAULT false, created_by VARCHAR(64), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());" +
      `INSERT INTO ocr_documents (job_id, filename, state, entity_type, entity_id, reviewed, created_by) VALUES ('${"9".repeat(32)}', 'old.pdf', 'SUCCESS', 'client', '42', true, 'u-ana');`
  );
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    await client.exec(readFileSync(resolve(MIGRATIONS, file), "utf8"));
  }
  registerVlkrPolicy();
  const ctx = createTestKonContext({
    db: { instance: drizzle(client), execute: async () => undefined, tableExists: async () => true },
    auth: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Hono middleware double
      requireAuth: (c: any, next: any) => {
        if (!session) return c.json({ error: "no session" }, 401);
        c.set("user", session);
        return next();
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
    } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
  } as any);
  app = new Hono();
  app.route("/", createVlkrRouter(ctx));
});

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await client?.close();
});

beforeEach(async () => {
  registerVlkrPolicy();
  session = null;
  calls = [];
  process.env.VLKR_URL = VLKR;
  process.env.VLKR_API_KEY = "server-key";
  forgetConnection();
  await client.exec("DELETE FROM vlkr_documents");
  await client.exec(
    "INSERT INTO vlkr_documents (job_id, filename, created_by, created_at) VALUES " +
      `('${ANA_JOB}', 'cedula-ana.jpg', 'u-ana', now() - interval '2 hours'), ` +
      `('${BEA_JOB}', 'factura-bea.pdf', 'u-bea', now() - interval '1 hour')`
  );
  // By path: the proxy adds `metadata` (and `callback_url`) to a submission's query.
  answer = (url, init) =>
    init?.method === "POST" && (new URL(url).pathname.endsWith("/v1/jobs") || new URL(url).pathname.endsWith("/v1/read"))
      ? jsonResponse({ job_id: NEW_JOB, state: "pending" }, 202)
      : jsonResponse({});
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url, method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : undefined });
    return answer(url, init);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const request = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(route, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });

const row = async (jobId: string) =>
  (await client.query<Record<string, unknown>>("SELECT * FROM vlkr_documents WHERE job_id = $1", [jobId])).rows[0];

// ════════════════════════════════════════════════════════════════════════════

describe("the migration", () => {
  it("carried kon-vekstudio's links over: sender, record and reviewed, with vlkr's state", async () => {
    // beforeEach empties the table; read what the migration copied from a fresh run of it.
    const fresh = await PGlite.create();
    await fresh.exec(
      "CREATE TABLE ocr_documents (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), job_id VARCHAR(64) NOT NULL UNIQUE, filename TEXT, state VARCHAR(16) NOT NULL DEFAULT 'PENDING', engine VARCHAR(64), confidence DOUBLE PRECISION, processing_time_ms INTEGER, error TEXT, entity_type VARCHAR(64), entity_id VARCHAR(64), reviewed BOOLEAN NOT NULL DEFAULT false, created_by VARCHAR(64), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());" +
        `INSERT INTO ocr_documents (job_id, filename, state, entity_type, entity_id, reviewed, created_by) VALUES ('${"9".repeat(32)}', 'old.pdf', 'SUCCESS', 'client', '42', true, 'u-ana');`
    );
    for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
      await fresh.exec(readFileSync(resolve(MIGRATIONS, file), "utf8"));
    }
    const r = (await fresh.query<Record<string, unknown>>("SELECT * FROM vlkr_documents")).rows;
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ state: "done", entity_type: "client", entity_id: "42", reviewed: true, created_by: "u-ana" });
    await fresh.close();
  });
});

describe("without a session", () => {
  it.each([
    ["GET", "/documents"],
    ["GET", `/documents/${ANA_JOB}`],
    ["PATCH", `/documents/${ANA_JOB}`],
    ["GET", "/summary"],
    ["GET", "/v1/jobs"],
    ["POST", "/v1/read"],
    ["GET", `/v1/jobs/${ANA_JOB}`],
    ["GET", "/studio/"],
  ])("%s %s is a 401 and never reaches vlkr", async (method, route) => {
    expect((await request(method, route, method === "GET" ? undefined : { reviewed: true })).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("the health probe is public", async () => {
    answer = () => jsonResponse({ status: "ok" });
    expect(await (await request("GET", "/health")).json()).toEqual({ kon: "kon-vlkr", status: "ok" });
  });
});

describe("people", () => {
  it("a plain account sends nothing, opens no Studio and reaches no global route", async () => {
    session = ANYONE;
    expect((await request("POST", "/v1/read", {})).status).toBe(403);
    expect((await request("GET", "/studio/")).status).toBe(403);
    expect((await request("GET", "/v1/schemas")).status).toBe(403);
    expect((await request("GET", "/v1/jobs")).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("an editor sends documents, reads recipes and opens Studio, but not the global routes", async () => {
    session = ANA;
    expect((await request("POST", "/v1/jobs", {})).status).toBe(202);
    expect((await row(NEW_JOB))!.created_by).toBe("u-ana");
    expect((await request("GET", "/v1/schemas")).status).toBe(200);
    expect((await request("GET", "/studio/")).status).toBe(200);
    for (const route of ["/v1/jobs", "/v1/events", "/v1/corrections/stats", "/v1/corrections/export", "/v1/training/jobs", "/v1/analytics/summary", "/v1/pools", "/v1/models"]) {
      expect((await request("GET", route)).status, route).toBe(403);
    }
    expect((await request("POST", "/v1/training/trigger", {})).status).toBe(403);
    expect((await request("GET", "/summary")).status).toBe(403);
  });

  it("a document is seen and corrected only by its sender and the admin (404 for others, without reaching vlkr)", async () => {
    session = BEA;
    expect((await request("GET", `/v1/jobs/${ANA_JOB}`)).status).toBe(404);
    expect((await request("GET", `/v1/jobs/${ANA_JOB}/input`)).status).toBe(404);
    expect((await request("POST", "/v1/corrections", { job_id: ANA_JOB, fields: { total: "1" } })).status).toBe(404);
    expect(calls).toEqual([]);
    session = ANA;
    expect((await request("GET", `/v1/jobs/${ANA_JOB}/input`)).status).toBe(200);
    session = ADMIN;
    expect((await request("GET", `/v1/jobs/${BEA_JOB}`)).status).toBe(200);
  });

  it("the admin reaches every global route, with the server's key", async () => {
    session = ADMIN;
    expect((await request("GET", "/v1/jobs?limit=5")).status).toBe(200);
    expect(calls[0]).toMatchObject({ url: `${VLKR}/v1/jobs?limit=5`, method: "GET" });
    expect(calls[0]!.headers["x-api-key"]).toBe("server-key");
  });

  it("GET /documents: newest first; each editor sees their own; `status` filters", async () => {
    session = ADMIN;
    const all = await (await request("GET", "/documents")).json();
    expect(all.map((d: { jobId: string }) => d.jobId)).toEqual([BEA_JOB, ANA_JOB]);
    session = ANA;
    const mine = await (await request("GET", "/documents")).json();
    expect(mine.map((d: { jobId: string }) => d.jobId)).toEqual([ANA_JOB]);
    await client.exec(`UPDATE vlkr_documents SET status = 'review' WHERE job_id = '${ANA_JOB}'`);
    session = ADMIN;
    const review = await (await request("GET", "/documents?status=review")).json();
    expect(review.map((d: { jobId: string }) => d.jobId)).toEqual([ANA_JOB]);
  });

  it("PATCH: only the allowed fields, a 422 lists every problem, a 404 for whoever may not see it", async () => {
    session = ANA;
    const bad = await request("PATCH", `/documents/${ANA_JOB}`, { entityType: "bad type!", owner: "x" });
    expect(bad.status).toBe(422);
    expect((await bad.json()).issues.length).toBeGreaterThanOrEqual(2);
    session = BEA;
    expect((await request("PATCH", `/documents/${ANA_JOB}`, { owner: "x" })).status).toBe(404);
    session = ANA;
    const ok = await request("PATCH", `/documents/${ANA_JOB}`, { entityType: "client", entityId: "7", reviewed: true });
    expect(ok.status).toBe(200);
    expect(await row(ANA_JOB)).toMatchObject({ entity_type: "client", entity_id: "7", reviewed: true, created_by: "u-ana" });
  });
});

describe("agent keys", () => {
  it("a key with no vlkr scope reaches nothing", async () => {
    session = agent("mcp:connect");
    expect((await request("GET", "/documents")).status).toBe(403);
    expect((await request("GET", `/documents/${ANA_JOB}`)).status).toBe(403);
    expect((await request("POST", "/v1/read", {})).status).toBe(403);
    expect((await request("GET", "/v1/models")).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("`vlkr:submit` sends documents in its own name and lists only those", async () => {
    session = agent("vlkr:submit");
    expect(await (await request("GET", "/documents")).json()).toEqual([]);
    expect((await request("POST", "/v1/read", {})).status).toBe(202);
    expect((await row(NEW_JOB))!.created_by).toBe("ag-ocr");
    const listed = await (await request("GET", "/documents")).json();
    expect(listed.map((d: { jobId: string }) => d.jobId)).toEqual([NEW_JOB]);
    expect((await request("GET", "/v1/jobs")).status).toBe(403);
  });

  it("`vlkr:*` is the kon's admin", async () => {
    session = agent("vlkr:*");
    expect(await (await request("GET", "/documents")).json()).toHaveLength(2);
    expect((await request("GET", "/v1/analytics/summary")).status).toBe(200);
  });

  it.each([
    ["kon:vlkr:get-document", "kon:vlkr:update-document"],
    ["vlkr:view", "vlkr:edit"],
    ["vlkr:submit", "user:act"],
  ])("an agent with %s + %s neither reads nor edits another account's document (404)", async (...scopes) => {
    await client.exec(`INSERT INTO vlkr_documents (job_id, filename, created_by) VALUES ('${AGENT_JOB}', 'agent.pdf', 'ag-ocr')`);
    session = agent(...scopes);
    expect((await request("GET", `/documents/${ANA_JOB}`)).status).toBe(404);
    expect((await request("PATCH", `/documents/${ANA_JOB}`, { reviewed: true })).status).toBe(404);
    expect((await request("GET", `/v1/jobs/${ANA_JOB}`)).status).toBe(404);
    expect((await row(ANA_JOB))!.reviewed).toBe(false);
    expect(calls).toEqual([]);
  });

  it("a denial beats `admin`", async () => {
    session = agent("admin", "!kon:vlkr:update-document", "!vlkr:list-documents");
    expect((await request("PATCH", `/documents/${ANA_JOB}`, { reviewed: true })).status).toBe(403);
    expect((await request("GET", "/documents")).status).toBe(403);
    expect((await request("GET", `/documents/${ANA_JOB}`)).status).toBe(200);
  });
});

describe("the mirror follows vlkr", () => {
  it("a finished read copies its verdict, backend, tier and whether the document left the server", async () => {
    answer = () =>
      jsonResponse({
        job_id: NEW_JOB,
        state: "done",
        status: "review",
        document_type: "cedula",
        needs_review: true,
        confidence: 0.71,
        route: { backend: "tesseract", tier: 1 },
        cost: { left_server: false },
        source: { filename: "cedula.jpg" },
        timing_ms: 840,
      });
    session = ANA;
    expect((await request("POST", "/v1/read", {})).status).toBe(200);
    expect(await row(NEW_JOB)).toMatchObject({
      state: "done",
      status: "review",
      document_type: "cedula",
      needs_review: true,
      backend: "tesseract",
      tier: 1,
      left_server: false,
      filename: "cedula.jpg",
      processing_time_ms: 840,
      created_by: "u-ana",
    });
  });

  it("reading a job copies its state from vlkr, and never its owner", async () => {
    answer = () =>
      jsonResponse({ job_id: ANA_JOB, state: "done", status: "ok", backend: "gpu", result: { route: { backend: "gpu", tier: 2 }, cost: { left_server: true } } });
    session = ANA;
    expect((await request("GET", `/v1/jobs/${ANA_JOB}`)).status).toBe(200);
    expect(await row(ANA_JOB)).toMatchObject({ state: "done", status: "ok", backend: "gpu", tier: 2, left_server: true, created_by: "u-ana" });
  });

  it("a re-submission that comes back with an existing job id does not take it from its owner", async () => {
    answer = () => jsonResponse({ job_id: ANA_JOB, state: "pending" }, 202);
    session = BEA;
    expect((await request("POST", "/v1/jobs", {})).status).toBe(202);
    expect((await row(ANA_JOB))!.created_by).toBe("u-ana");
  });

  it.each([["../../admin"], ["x".repeat(65)], [12345], [null]])("a job id %s from vlkr is never stored", async (jobId) => {
    answer = () => jsonResponse({ job_id: jobId, state: "pending" }, 202);
    session = ANA;
    await request("POST", "/v1/jobs", {});
    const n = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM vlkr_documents");
    expect(n.rows[0]!.n).toBe(2);
  });

  it("an upstream error is passed on and stores nothing", async () => {
    answer = () => jsonResponse({ error: "file too large", code: "VLKR_E_TOO_LARGE" }, 413);
    session = ANA;
    expect((await request("POST", "/v1/read", {})).status).toBe(413);
    expect(await row(NEW_JOB)).toBeUndefined();
  });

  it("a correction is forwarded with the same body and marks the document reviewed", async () => {
    answer = () => jsonResponse({ saved: true, job_id: ANA_JOB });
    session = ANA;
    const body = { job_id: ANA_JOB, fields: { numero: "8-123-456" }, gold: true };
    expect((await request("POST", "/v1/corrections", body)).status).toBe(200);
    expect(calls[0]).toMatchObject({ url: `${VLKR}/v1/corrections`, method: "POST" });
    expect(JSON.parse(calls[0]!.body!)).toEqual(body);
    expect((await row(ANA_JOB))!.reviewed).toBe(true);
  });

  it("a correction without a valid job_id is refused before reaching vlkr", async () => {
    session = ADMIN;
    expect((await request("POST", "/v1/corrections", "not json")).status).toBe(400);
    expect((await request("POST", "/v1/corrections", { job_id: "../x" })).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("the bridge", () => {
  it.each(["/v1/workers/register", "/v1/workers/x/next", "/v1/", "/v1/admin", "/v1/jobs//x", "/v1/jobs/a%20b"])(
    "%s is not forwarded (404, no call)",
    async (route) => {
      session = ADMIN;
      expect((await request("GET", route)).status).toBe(404);
      expect(calls).toEqual([]);
    }
  );

  it("drops the session and forwarding headers, and a client key never replaces the server's", async () => {
    session = ADMIN;
    await request("GET", "/v1/models", undefined, {
      authorization: "Bearer user-session",
      cookie: "session=abc",
      "x-api-key": "client-key",
      "x-forwarded-for": "10.0.0.1",
      "x-trace": "keep-me",
    });
    const sent = calls[0]!.headers;
    expect(sent.authorization).toBeUndefined();
    expect(sent.cookie).toBeUndefined();
    expect(sent["x-forwarded-for"]).toBeUndefined();
    expect(sent["x-trace"]).toBe("keep-me");
    expect(sent["x-api-key"]).toBe("server-key");
    delete process.env.VLKR_API_KEY;
    forgetConnection();
    calls = [];
    await request("GET", "/v1/models", undefined, { "x-api-key": "client-key" });
    expect(calls[0]!.headers["x-api-key"]).toBeUndefined();
  });

  it("Studio's files come from vlkr's /studio", async () => {
    session = ANA;
    await request("GET", "/studio/_app/immutable/start.js");
    expect(calls[0]!.url).toBe(`${VLKR}/studio/_app/immutable/start.js`);
    expect((await request("POST", "/studio/x", {})).status).toBe(405);
  });

  it("vlkr that does not send headers within 30 s is a 504", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    answer = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    session = ADMIN;
    const pending = request("GET", "/v1/models");
    await vi.advanceTimersByTimeAsync(30_000);
    const res = await pending;
    expect(res.status).toBe(504);
    expect((await res.json()).code).toBe("KITSUDEN_E_TIMEOUT");
  });

  it("a network failure does not return the internal host", async () => {
    answer = () => {
      throw new Error("connect ECONNREFUSED vlkr.internal:8015");
    };
    session = ADMIN;
    const res = await request("GET", "/v1/models");
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("vlkr.internal");
  });
});

describe("the summary", () => {
  it("joins analytics, corrections and workers; a part that fails is null", async () => {
    answer = (url) =>
      url.includes("/analytics/") ? jsonResponse({ total: 3 }) : url.includes("/corrections/") ? jsonResponse({}, 500) : jsonResponse({ workers: [] });
    session = ADMIN;
    const s = await (await request("GET", "/summary?days=30")).json();
    expect(s).toEqual({ analytics: { total: 3 }, corrections: null, pools: { workers: [] } });
    expect(calls.map((c) => c.url)).toContain(`${VLKR}/v1/analytics/summary?days=30`);
  });
});

describe("the health probe", () => {
  it.each([
    ["vlkr says ok", () => jsonResponse({ status: "ok" }), "ok"],
    ["vlkr answers 503", () => jsonResponse({ status: "ok" }, 503), "degraded"],
    ["vlkr answers HTML", () => new Response("<html>", { status: 200 }), "degraded"],
    [
      "vlkr is down",
      () => {
        throw new Error("connect ECONNREFUSED 10.1.2.3:8015");
      },
      "degraded",
    ],
  ])("%s → %s, and nothing about where it is", async (_label, upstream, status) => {
    answer = upstream as typeof answer;
    const res = await request("GET", "/health");
    expect(await res.json()).toEqual({ kon: "kon-vlkr", status });
    expect(calls[0]!.url).toBe(`${VLKR}/health`);
    expect(calls[0]!.headers["x-api-key"]).toBeUndefined();
  });
});
