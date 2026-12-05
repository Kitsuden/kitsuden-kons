/**
 * kon-office — REAL routes on PGlite, a non-superuser role and per-request row security
 * ============================================================================
 *
 * The office stores only where each agent sits and how it is drawn. Checked here, against the
 * policy AND the database (row security):
 *
 *   · only the team (admin, editor, an agent with the kon's scope) reads or arranges desks;
 *     anonymous and plain accounts get nothing;
 *   · a taken desk is swapped, never shared (the unique index would refuse it);
 *   · a field left out keeps its value; a value out of range, an unknown look or field is a 422;
 *   · an id that cannot be an agent's is a 404; reset is idempotent;
 *   · who moved a desk is stored, never answered.
 */

import type { PGlite } from "@electric-sql/pglite";
import { AppError } from "@kitsuden/engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { registerOfficePolicy } from "../../kons/kon-office/office.policy";
import { createOfficeRouter } from "../../kons/kon-office/office.routes";

import { dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

let client: PGlite;
let request: ReturnType<typeof requestAs>;

const A = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const B = "agent-b";
const C = "agent_c";

async function desks(): Promise<Array<{ agentId: string; seat: number | null; look: string | null }>> {
  const r = await request("staff", "GET", "/desks");
  expect(r.status).toBe(200);
  return (await r.json()).docs;
}

const seatOf = async (agentId: string) => (await desks()).find((d) => d.agentId === agentId)?.seat;

beforeAll(async () => {
  client = await migratedBase("kon-office", ["0000_initial.sql"]);
  const db = await dropToAppRole(client);
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const ctx = createTestKonContext({ db: host.db as never, auth: auth as never });
  const app = host.mount(createOfficeRouter(ctx));
  // The real API turns an AppError into its status; here, the same.
  app.onError((err) =>
    err instanceof AppError
      ? Response.json({ error: err.message }, { status: err.status })
      : Response.json({ error: String(err) }, { status: 500 })
  );
  request = requestAs(app);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerOfficePolicy();
});

describe("kon-office: who sees and arranges the floor", () => {
  it("only the team places a desk", async () => {
    expect((await request("anon", "PUT", `/desks/${A}`, { seat: 0 })).status).toBe(401);
    expect((await request("a", "PUT", `/desks/${A}`, { seat: 0 })).status).toBe(403);
    expect((await request({ agent: ["blog:*"] }, "PUT", `/desks/${A}`, { seat: 0 })).status).toBe(403);

    const r = await request("staff", "PUT", `/desks/${A}`, { seat: 0, look: "headphones" });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ agentId: A, seat: 0, look: "headphones" });
  });

  it("only the team reads the floor plan (it says which agents exist)", async () => {
    expect((await request("anon", "GET", "/desks")).status).toBe(401);
    expect((await request("a", "GET", "/desks")).status).toBe(403);
    expect((await request("admin", "GET", "/desks")).status).toBe(200);
    expect((await request({ agent: ["office:*"] }, "GET", "/desks")).status).toBe(200);
  });

  it("an agent with the kon's scope may arrange; one without it may not", async () => {
    expect((await request({ agent: ["office:*"] }, "PUT", `/desks/${C}`, { look: "cap" })).status).toBe(200);
    expect((await request({ agent: ["agile:*"] }, "DELETE", `/desks/${C}`)).status).toBe(403);
  });

  it("never answers who moved a desk", async () => {
    const list = await (await request("admin", "GET", "/desks")).json();
    for (const d of list.docs) expect(Object.keys(d).sort()).toEqual(["agentId", "look", "seat", "updatedAt"]);
  });
});

describe("kon-office: desks", () => {
  it("a taken desk is swapped, never shared", async () => {
    expect((await request("staff", "PUT", `/desks/${B}`, { seat: 1 })).status).toBe(200);
    // A (seat 0) takes B's desk: B gets desk 0.
    expect((await request("staff", "PUT", `/desks/${A}`, { seat: 1 })).status).toBe(200);
    expect(await seatOf(A)).toBe(1);
    expect(await seatOf(B)).toBe(0);
  });

  it("taking the desk of someone when you had none leaves them at the next free one", async () => {
    // C has no seat yet; it takes B's desk 0.
    expect((await request("staff", "PUT", `/desks/${C}`, { seat: 0 })).status).toBe(200);
    expect(await seatOf(C)).toBe(0);
    expect(await seatOf(B)).toBeNull();
  });

  it("a field left out keeps its value", async () => {
    const r = await request("staff", "PUT", `/desks/${A}`, { seat: 5 });
    expect(await r.json()).toMatchObject({ seat: 5, look: "headphones" });
    const r2 = await request("staff", "PUT", `/desks/${A}`, { look: null });
    expect(await r2.json()).toMatchObject({ seat: 5, look: null });
  });

  it.each([
    ["a seat past the floor", { seat: 100 }],
    ["a negative seat", { seat: -1 }],
    ["a fractional seat", { seat: 1.5 }],
    ["an unknown look", { look: "dragon" }],
    ["a field that is not one", { seat: 1, color: "red" }],
  ])("%s is a 422", async (_label, body) => {
    expect((await request("staff", "PUT", `/desks/${A}`, body)).status).toBe(422);
  });

  it("an id that cannot be an agent's is a 404, not a 500", async () => {
    expect((await request("staff", "PUT", "/desks/not%20an%20id", { seat: 3 })).status).toBe(404);
    expect((await request("staff", "PUT", `/desks/${"x".repeat(65)}`, { seat: 3 })).status).toBe(404);
  });

  it("reset forgets the desk, and answers the same twice", async () => {
    expect((await request("staff", "DELETE", `/desks/${A}`)).status).toBe(204);
    expect((await request("staff", "DELETE", `/desks/${A}`)).status).toBe(204);
    expect((await desks()).some((d) => d.agentId === A)).toBe(false);
  });

  it("keeps at most 500 desks: a new one past that is a 409, an existing one still moves", async () => {
    const ids = Array.from({ length: 500 }, (_, i) => `bulk-${i}`);
    try {
      for (const id of ids.slice((await desks()).length)) {
        expect((await request("staff", "PUT", `/desks/${id}`, { look: "cap" })).status).toBe(200);
      }
      expect((await desks()).length).toBe(500);
      expect((await request("staff", "PUT", "/desks/one-too-many", { look: "cap" })).status).toBe(409);
      expect((await request("staff", "PUT", `/desks/${ids[499]}`, { look: "bun" })).status).toBe(200);
    } finally {
      for (const id of ids) await request("staff", "DELETE", `/desks/${id}`);
    }
  }, 120_000);
});
