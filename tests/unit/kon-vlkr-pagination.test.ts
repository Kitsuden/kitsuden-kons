/**
 * kon-vlkr: pages of `GET /api/vlkr/documents` (list-documents)
 * ============================================================================
 *
 * The list reads the local `vlkr_documents` mirror (a SQL table, not vlkr) with
 * a lenient `limit` (1-500, default 100), `offset`, newest first with the id
 * breaking ties. The body stays the bare array every client reads; whether more
 * follow is the `X-Has-More` header. `status` filters in SQL, before the page
 * is cut, so a page of `review` documents is never short because other verdicts
 * took its rows. PGlite with the kon's migration and `fetch` stubbed out.
 */

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { registerVlkrPolicy } from "../../kons/kon-vlkr/src/policy";
import { createVlkrRouter } from "../../kons/kon-vlkr/src/routes";

const MIGRATIONS = resolve(__dirname, "../../kons/kon-vlkr/migrations");

type Session = { id: string; role: string } | null;

let client: PGlite;
let app: Hono;
let session: Session = null;

const ADMIN = { id: "u-admin", role: "admin" };
const ANA = { id: "u-ana", role: "editor" };

const JOB_A = "1".repeat(32);
const JOB_B = "2".repeat(32);
const JOB_C = "3".repeat(32);
const JOB_D = "4".repeat(32);

beforeAll(async () => {
  client = await PGlite.create();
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
  await client?.close();
});

beforeEach(async () => {
  registerVlkrPolicy();
  session = null;
  // Nothing here may reach vlkr.
  vi.stubGlobal("fetch", async () => {
    throw new Error("no network in this test");
  });
  await client.exec("DELETE FROM vlkr_documents");
  // Three of Ana's jobs (two from one batch: the same instant) and one of somebody else.
  await client.exec(
    "INSERT INTO vlkr_documents (job_id, filename, status, created_by, created_at) VALUES " +
      `('${JOB_A}', 'a.pdf', 'ok', 'u-ana', '2030-01-01T10:00:00Z'), ` +
      `('${JOB_B}', 'b.pdf', 'review', 'u-ana', '2030-01-01T11:00:00Z'), ` +
      `('${JOB_C}', 'c.pdf', 'review', 'u-ana', '2030-01-01T11:00:00Z'), ` +
      `('${JOB_D}', 'd.pdf', 'ok', 'u-bea', '2030-01-01T12:00:00Z')`
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function list(route: string) {
  const res = await app.request(route);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test body
  return { status: res.status, hasMore: res.headers.get("x-has-more"), json: (await res.json()) as any };
}

const jobs = (rows: Array<{ jobId: string }>) => rows.map((r) => r.jobId);

describe("GET /documents pages", () => {
  it("without parameters: every document, newest first, as a bare array, X-Has-More: false", async () => {
    session = ADMIN;
    const all = await list("/documents");
    expect(all.status).toBe(200);
    expect(Array.isArray(all.json)).toBe(true);
    expect(all.json).toHaveLength(4);
    expect(jobs(all.json)[0]).toBe(JOB_D);
    expect(jobs(all.json)[3]).toBe(JOB_A);
    expect(all.hasMore).toBe("false");
  });

  it("limit=1 has more; limit=1&offset=1 is the second row; walking visits each once", async () => {
    session = ADMIN;
    const all = jobs((await list("/documents")).json);
    const first = await list("/documents?limit=1");
    expect(jobs(first.json)).toEqual([all[0]]);
    expect(first.hasMore).toBe("true");
    const second = await list("/documents?limit=1&offset=1");
    expect(jobs(second.json)).toEqual([all[1]]);

    const walked: string[] = [];
    for (let offset = 0; offset < 4; offset++) {
      const page = await list(`/documents?limit=1&offset=${offset}`);
      walked.push(...jobs(page.json));
      expect(page.hasMore).toBe(String(offset < 3));
    }
    expect(walked).toEqual(all);
  });

  it("status filters before the page is cut", async () => {
    session = ADMIN;
    const review = await list("/documents?status=review&limit=2");
    expect(jobs(review.json).sort()).toEqual([JOB_B, JOB_C]);
    expect(review.hasMore).toBe("false");
    const ok = await list("/documents?status=ok&limit=1");
    expect(jobs(ok.json)).toEqual([JOB_D]);
    expect(ok.hasMore).toBe("true");
  });

  it("an editor pages only their own documents", async () => {
    session = ANA;
    const all = await list("/documents");
    expect(all.json).toHaveLength(3);
    const last = await list("/documents?limit=2&offset=2");
    expect(last.json).toHaveLength(1);
    expect(last.hasMore).toBe("false");
    expect(jobs(last.json)).not.toContain(JOB_D);
  });

  it("a negative offset or an unknown status is refused; the lenient limit still clamps", async () => {
    session = ADMIN;
    expect((await list("/documents?offset=-1")).status).toBe(422);
    expect((await list("/documents?status=maybe")).status).toBe(422);
    expect((await list("/documents?limit=0")).json).toHaveLength(1);
  });
});
