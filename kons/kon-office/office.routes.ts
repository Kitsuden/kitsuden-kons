/**
 * Office — operations (kon SDK, Kitsuden's docs/kons/README.md)
 * ============================================================================
 *
 *   GET    /api/office/desks            where every agent sits      (the team)
 *   PUT    /api/office/desks/:agentId   seat and look of one agent  (the team)
 *   DELETE /api/office/desks/:agentId   back to the defaults        (the team)
 *
 * That is all the office stores. What an agent is doing, what waits for approval and how its
 * last runs went come from the core, read by the admin view with the viewer's own session
 * (`agents:activity` on /api/realtime, /api/v1/agents, /api/v1/traces, /api/approvals/proposals).
 *
 * People only arrange the floor: no MCP tool (an agent has nothing to do here).
 *
 * Rules for handlers (they run inside the request's RLS transaction): queries IN SERIES, and a
 * statement that may fail goes inside `withSavepoint` (here none can: the seat swap frees the
 * seat before taking it).
 */

import { AppError, defineOperation, operationsRouter, type AnyOperation } from "@kitsuden/kon-sdk";
import { z } from "@kitsuden/kon-sdk/zod";
import type { KonContext } from "@kitsuden/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Hono } from "hono";

import { registerOfficePolicy } from "./office.policy";
import * as schema from "./office.schema";
import { LOOKS, MAX_DESKS, MAX_SEAT, officeDesks } from "./office.schema";

registerOfficePolicy();

export type OfficeDb = PgDatabase<PgQueryResultHKT, typeof schema>;

/** The kon's id: part of the fine scope of each operation (`kon:office:<op>`). */
export const KON_ID = "kon-office";

const RESOURCE = "office-desk";

const PEOPLE_ONLY = {
  exclude: "Arranging the office floor is for people in the panel; agents have nothing to do here",
} as const;

// ── Schemas: those of the route and the OpenAPI ───────────────────────────────

const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

const AgentParam = z.object({
  agentId: z.string().describe("The agent's id (agent_identities.id; anything else is a 404)"),
});

/** Strict: a field that is not here is a 422 with `didYouMean`. */
const Place = z
  .object({
    seat: z
      .number()
      .int()
      .min(0)
      .max(MAX_SEAT)
      .nullable()
      .optional()
      .describe(`Desk 0-${MAX_SEAT}, row by row; null: the next free one. A taken desk is swapped`),
    look: z.enum(LOOKS).nullable().optional().describe("How the agent is drawn; null: from its id"),
  })
  .strict();

const Desk = z.object({
  agentId: z.string(),
  seat: z.number().int().nullable(),
  look: z.enum(LOOKS).nullable(),
  updatedAt: z.string().datetime({ offset: true }),
});

/** A desk as the API answers it (no `updatedBy`: who moved a desk is not the floor's business). */
function shown(row: schema.OfficeDesk) {
  return {
    agentId: row.agentId,
    seat: row.seat,
    look: row.look,
    updatedAt: row.updatedAt,
  };
}

/** The kon's operations, with their injected context. */
export function officeOperations(ctx: KonContext): AnyOperation[] {
  const db = ctx.db.instance as OfficeDb;

  async function deskOf(agentId: string) {
    const [row] = await db.select().from(officeDesks).where(eq(officeDesks.agentId, agentId)).limit(1);
    return row ?? null;
  }

  async function holderOf(seat: number) {
    const [row] = await db.select().from(officeDesks).where(eq(officeDesks.seat, seat)).limit(1);
    return row ?? null;
  }

  return [
    defineOperation({
      id: "list-desks",
      method: "GET",
      route: "/desks",
      summary: "Where every agent sits",
      description:
        "Every desk that was arranged: the agent, its seat (null: the next free one) and its look. Agents without a row sit at the next free desk, drawn from their id. Admin and editor only.",
      access: "session",
      permission: { policy: { resource: RESOURCE, action: "view" } },
      mcp: PEOPLE_ONLY,
      unpaginated: `One row per agent the team arranged, at most ${MAX_DESKS} (place-desk refuses a new one past that): the floor reads them whole.`,
      output: { schema: z.object({ docs: z.array(Desk) }) },
      handle: async () => {
        const rows = await db.select().from(officeDesks).orderBy(asc(officeDesks.seat), asc(officeDesks.agentId));
        return { docs: rows.map(shown) };
      },
    }),

    defineOperation({
      id: "place-desk",
      method: "PUT",
      route: "/desks/:agentId",
      summary: "Seat an agent and choose its look",
      description:
        "Sets the agent's desk and look. A desk another agent holds is swapped: that agent takes this one's old desk (or the next free one). Fields left out keep their value. At most 500 desks are kept: a new one past that is a 409. Admin and editor only.",
      access: "session",
      permission: { policy: { resource: RESOURCE, action: "update" } },
      mcp: PEOPLE_ONLY,
      input: { params: AgentParam, body: Place },
      output: { schema: Desk },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      handle: async ({ params, body }, { user }) => {
        if (!AGENT_ID.test(params.agentId)) throw AppError.notFound("Agent not found");
        const mine = await deskOf(params.agentId);
        if (!mine) {
          const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(officeDesks);
          if (Number(n) >= MAX_DESKS) throw AppError.conflict(`At most ${MAX_DESKS} desks are kept: reset one first`);
        }
        const seat = body.seat === undefined ? (mine?.seat ?? null) : body.seat;
        const look = body.look === undefined ? (mine?.look ?? null) : body.look;
        const now = new Date();
        const by = user?.id ?? null;

        // A swap, in an order the unique index allows: free the target, take it, give the old one.
        const holder = seat !== null ? await holderOf(seat) : null;
        const swapping = holder && holder.agentId !== params.agentId ? holder : null;
        if (swapping) {
          await db
            .update(officeDesks)
            .set({ seat: null, updatedAt: now, updatedBy: by })
            .where(eq(officeDesks.agentId, swapping.agentId));
        }

        const [row] = await db
          .insert(officeDesks)
          .values({ agentId: params.agentId, seat, look, updatedBy: by, updatedAt: now })
          .onConflictDoUpdate({
            target: officeDesks.agentId,
            set: { seat, look, updatedBy: by, updatedAt: now },
          })
          .returning();

        if (swapping && mine?.seat !== null && mine?.seat !== undefined && mine.seat !== seat) {
          await db
            .update(officeDesks)
            .set({ seat: mine.seat, updatedAt: now, updatedBy: by })
            .where(eq(officeDesks.agentId, swapping.agentId));
        }
        return shown(row!);
      },
    }),

    defineOperation({
      id: "reset-desk",
      method: "DELETE",
      route: "/desks/:agentId",
      summary: "Back to the next free desk and the default look",
      description:
        "Forgets the agent's desk and look: it sits at the next free desk, drawn from its id. Nothing about the agent itself changes. Answers 204 whether or not it had a desk. Admin and editor only.",
      access: "session",
      permission: { policy: { resource: RESOURCE, action: "delete" } },
      mcp: PEOPLE_ONLY,
      input: { params: AgentParam },
      output: { status: 204 },
      handle: async ({ params }) => {
        if (!AGENT_ID.test(params.agentId)) return;
        await db.delete(officeDesks).where(eq(officeDesks.agentId, params.agentId));
      },
    }),
  ];
}

/** The REST router, generated from the operations. */
export function createOfficeRouter(ctx: KonContext): Hono {
  return operationsRouter(KON_ID, officeOperations(ctx), ctx);
}
