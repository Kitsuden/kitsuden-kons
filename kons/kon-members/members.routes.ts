import { repo, operationsRouter, type AnyOperation } from "@kitsuden/kon-sdk";
import type { KonContext, OperationUser } from "@kitsuden/shared";
import type { Hono } from "hono";
import { z } from "@kitsuden/kon-sdk/zod";

import { canAccess, viewerLevel, type ContentGate } from "./members.access.js";
import "./members.policy.js"; // registers the "member" and "member-tier" policies
import { memberTiers, members, type Member } from "./members.schema.js";
import {
  compAccess,
  loadGrants,
  loadTiers,
  memberForAccount,
  revokeAccess,
  updateReader,
  type AccountLike,
} from "./members.service.js";
import { KON_ID, registry, onMembers } from "./operations.js";

/** Announced when a reader turns the newsletter on or off: kon-newsletter follows it. */
export const MEMBER_EVENTS = {
  newsletterSubscribed: "members:newsletter.subscribed",
  newsletterUnsubscribed: "members:newsletter.unsubscribed",
} as const;

// ── FormRequests ─────────────────────────────────────────────────────────────

const UpdateReader = z
  .object({
    name: z.string().trim().min(1).max(200).nullable().optional(),
    newsletterSubscribed: z.boolean().optional(),
  })
  .strict();

const CreateTier = z.object({
  slug: z
    .string()
    .min(1)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  description: z.string().optional(),
  level: z.number().int().min(0).max(100),
  monthlyPriceCents: z.number().int().min(0).optional(),
  yearlyPriceCents: z.number().int().min(0).optional(),
  currency: z.string().length(3).optional(),
  benefits: z.array(z.string()).optional(),
  visible: z.boolean().optional(),
});

const GateCheck = z.object({
  visibility: z.enum(["public", "members", "paid"]),
  minTierLevel: z.number().int().min(0).optional(),
});

const CompAccess = z.object({
  memberId: z.string().min(1),
  tierId: z.string().min(1),
  endsAt: z.string().datetime().optional(),
});

/**
 * `POST /admin/access/revoke` read the JSON raw (`.catch(() => ({}))`) and
 * answers its own 400 if a field is missing: both are optional here.
 */
const RevokeAccess = z
  .object({
    memberId: z.string().optional(),
    tierId: z.string().optional(),
  })
  .passthrough()
  .optional();

// ── Outputs (OpenAPI and MCP) ────────────────────────────────────────────────

/** A database row: it carries `id`, and the rest as is. */
const Row = z.object({ id: z.string() }).passthrough();
const Obj = z.record(z.string(), z.unknown());
const Done = z.object({ ok: z.literal(true) });
/** The PORTAL member (`publicMember`): without internal notes. */
const PublicMember = z
  .object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
    status: z.string(),
    newsletterSubscribed: z.boolean(),
    createdAt: z.unknown(),
  })
  .passthrough();

const ParamId = z.object({ id: z.string().describe("Member id") });

// ── Router ───────────────────────────────────────────────────────────────────

export function createMembersRouter(ctx: KonContext): Hono {
  return operationsRouter(KON_ID, membersOperations(ctx), ctx);
}

export function membersOperations(ctx: KonContext): AnyOperation[] {
  const app = registry();
  const db = ctx.db.instance;

  /**
   * The reader is the Kitsuden account of the request (2.0.0): the core signs them in, and
   * this kon only finds, links or creates their member (`memberForAccount`). The member
   * tables show nothing to an account through RLS (0002_personal_data_rls.sql), so this runs
   * as the SYSTEM, limited to the row of that account.
   */
  const asSystem = ctx.db.asSystem ?? (<T>(fn: () => Promise<T>) => fn());
  const readerOf = (user: OperationUser | null) =>
    asSystem(() => memberForAccount(db, user as AccountLike | null));

  // ═══════════════════════════════════════════════════════════════════════════
  // Reader portal — public
  // ═══════════════════════════════════════════════════════════════════════════

  /** Plans offered. Public: the pricing page needs it. */
  app.get(
    "/tiers",
    {
      id: "list-plans",
      summary: "List membership tiers",
      description:
        "The active, visible membership tiers (plans) ordered by level, with prices and benefits. Public: the pricing page needs it.",
      access: "public",
      unpaginated: "The membership tiers of the pricing page: a few plans, shown together.",
      output: { schema: z.object({ data: z.array(Row) }) },
    },
    async (c) => {
      // `member_tiers` has no RLS: plans are public.
      const rows = await repo(memberTiers, { db })
        .filter({ active: true, visible: true })
        .orderBy("level")
        .all();
      return c.json({ data: rows });
    }
  );

  /** State of the current reader: who they are and what level they have. */
  app.get(
    "/me",
    {
      id: "get-reader",
      summary: "Read the current reader",
      description:
        "The reader signed in to this Kitsuden (or `data: null` without a session): public profile, access level and the highest tier that level reaches. The first call of an account with a verified address links it to its member, or creates one. `data: null` too for an agent or an account whose address is not verified. Public.",
      access: "public",
      output: {
        schema: z
          .object({
            data: PublicMember.nullable(),
            level: z.number().optional(),
            tier: Row.nullable().optional(),
          })
          .passthrough(),
      },
      mcp: { exclude: "The reader of a browser session; an agent is not a reader" },
    },
    async (c, _input, h) => {
      const member = await readerOf(h.user);
      if (!member) return c.json({ data: null });

      // In series: one connection, one query at a time (SDK rule).
      const [grants, tiers] = await asSystem(
        async () => [await loadGrants(db, member.id), await loadTiers(db)] as const
      );
      const level = viewerLevel({ memberId: member.id, grants }, tiers, new Date());

      return c.json({
        data: publicMember(member),
        level,
        tier: tiers.filter((t: { level: number }) => t.level <= level).at(-1) ?? null,
      });
    }
  );

  /** The reader changes their own name and whether they get the newsletter. */
  app.patch(
    "/me",
    {
      id: "update-reader",
      summary: "Update the current reader",
      description:
        "The signed-in reader changes their `name` and whether they get the newsletter (`newsletterSubscribed`). Turning the newsletter on or off is announced (`members:newsletter.subscribed` / `.unsubscribed`) and kon-newsletter follows it. 404 for an account that is not a reader (an agent, an address not verified).",
      access: "session",
      input: { body: UpdateReader },
      output: { schema: z.object({ data: PublicMember }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      mcp: { exclude: "The reader's own profile, from their browser session" },
    },
    async (c, { body: bodyValue }, h) => {
      const member = await readerOf(h.user);
      if (!member) return c.json({ error: "Not a reader" }, 404);
      const change = bodyValue as z.infer<typeof UpdateReader>;
      const { member: updated, newsletterChanged } = await asSystem(() => updateReader(db, member.id, change));
      if (newsletterChanged) {
        ctx.events?.emit?.(
          updated.newsletterSubscribed ? MEMBER_EVENTS.newsletterSubscribed : MEMBER_EVENTS.newsletterUnsubscribed,
          { memberId: updated.id, userId: updated.authUserId, email: updated.email, name: updated.name }
        );
      }
      return c.json({ data: publicMember(updated) });
    }
  );

  /**
   * Can the current reader see content with these requirements?
   *
   * Called by any kon (blog, academy, downloads) to decide. The decision lives
   * in `members.access.ts`, pure and tested.
   */
  app.post(
    "/gate",
    {
      id: "check-access",
      summary: "Check whether the current reader may see a content",
      description:
        "Given a content's requirements (`visibility`: public | members | paid, and an optional `minTierLevel`), answers whether the signed-in reader may see it, with the reason when not. Changes nothing. Public.",
      access: "public",
      readOnly: true,
      input: { body: GateCheck },
      output: { schema: z.object({ data: Obj }) },
    },
    async (c, { body: bodyValue }, h) => {
      const gate = bodyValue as ContentGate;
      const member = await readerOf(h.user);

      const tiers = await loadTiers(db);
      const viewer = member
        ? { memberId: member.id, grants: await asSystem(() => loadGrants(db, member.id)) }
        : null;

      return c.json({ data: canAccess(gate, viewer, tiers) });
    }
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // Backoffice — requires a CMS session
  // ═══════════════════════════════════════════════════════════════════════════

  app.get(
    "/admin/members",
    {
      id: "list-members",
      summary: "List members (backoffice)",
      description:
        "All members, newest first, 50 per page (`page`). It is the business e-mail base: site staff (admin/editor) or an agent with members:* / member:view.",
      access: "session",
      permission: onMembers("view"),
      input: {
        query: z
          .object({ page: z.string().optional().describe("Page number (1 by default)") })
          .passthrough(),
      },
      output: { schema: Obj },
    },
    async (c, _input, h) => {
      if (!(await h.can({ id: "*" }))) {
        return c.json({ error: "Forbidden" }, 403);
      }
      const page = Number(c.req.query("page")) || 1;
      return c.json(await repo(members, { db }).orderBy("-createdAt").paginate(page, 50));
    }
  );

  app.get(
    "/admin/members/:id",
    {
      id: "get-member",
      summary: "Read a member (backoffice)",
      description:
        "The full member record (internal notes included) and its access grants. Site staff, or the CMS account linked to that member; anyone else gets 404.",
      access: "session",
      permission: onMembers("view"),
      input: { params: ParamId },
      output: { schema: z.object({ data: Row, grants: z.array(Obj) }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, _input, h) => {
      const member = await repo(members, { db }).find(c.req.param("id"));
      if (!member || !(await h.can(member))) {
        return c.json({ error: "Not found" }, 404);
      }
      return c.json({ data: member, grants: await loadGrants(db, member.id) });
    }
  );

  app.post(
    "/admin/tiers",
    {
      id: "create-plan",
      summary: "Create a membership tier",
      description:
        "Creates a tier (slug, name, level 0-100, prices in cents, benefits). Pricing configuration: site admin, or an agent with members:* / member-tier:create. 409 if the slug exists.",
      access: "session",
      permission: { policy: { resource: "member-tier", action: "create", inHandler: true } },
      input: { body: CreateTier },
      output: { status: 201, schema: z.object({ data: Row }) },
      errors: ["KITSUDEN_E_CONFLICT"],
    },
    async (c, { body: bodyValue }, h) => {
      // The policy is checked after validating the body, as before the SDK.
      if (!(await h.can({}))) {
        return c.json({ error: "Forbidden" }, 403);
      }
      const tier = await repo(memberTiers, { db }).create(bodyValue);
      return c.json({ data: tier }, 201);
    }
  );

  /** Gifts access. It is recorded as `comp`, never as a fake payment. */
  app.post(
    "/admin/access/comp",
    {
      id: "gift-access",
      summary: "Grant complimentary access to a member",
      description:
        "Gives a member access to a tier as `comp` (never as a fake payment), optionally until `endsAt`, and marks the member as comped. Site staff, or an agent with members:* / member:update. 409 if the member or the tier does not exist.",
      access: "session",
      permission: onMembers("update"),
      input: { body: CompAccess },
      output: { schema: Done },
      errors: ["KITSUDEN_E_CONFLICT"],
    },
    async (c, { body: bodyValue }, h) => {
      // The policy is checked after validating the body, as before the SDK.
      if (!(await h.can({ id: "*" }))) {
        return c.json({ error: "Forbidden" }, 403);
      }
      const { memberId, tierId, endsAt } = bodyValue as z.infer<typeof CompAccess>;
      await compAccess(db, { memberId, tierId, endsAt: endsAt ? new Date(endsAt) : null });
      return c.json({ ok: true });
    }
  );

  app.post(
    "/admin/access/revoke",
    {
      id: "revoke-access",
      summary: "Revoke a member's access to a tier",
      description:
        "Revokes every live grant of the member for that tier (the rows stay, with `revokedAt`, as history). Both `memberId` and `tierId` are required (400 otherwise). Site staff, or an agent with members:* / member:update.",
      access: "session",
      // The policy BEFORE reading the body, as before the SDK (403 before 400).
      permission: { policy: { resource: "member", action: "update" } },
      sensitive: true,
      idempotent: true,
      input: { body: RevokeAccess },
      output: { schema: Done },
    },
    async (c, { body: bodyValue }) => {
      const body = (bodyValue ?? {}) as { memberId?: string; tierId?: string };
      if (!body.memberId || !body.tierId) {
        return c.json({ error: "memberId and tierId are required" }, 400);
      }
      await revokeAccess(db, body.memberId, body.tierId);
      return c.json({ ok: true });
    }
  );

  return app.ops;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Projection of a member for the PORTAL.
 *
 * Leaves out `note` (internal team notes about that person), `source` and
 * `labels`: they are management data, and returning them in `/me` would put
 * them one `curl` away from their own subject.
 */
function publicMember(member: Member) {
  return {
    id: member.id,
    email: member.email,
    name: member.name,
    status: member.status,
    newsletterSubscribed: member.newsletterSubscribed,
    createdAt: member.createdAt,
  };
}
