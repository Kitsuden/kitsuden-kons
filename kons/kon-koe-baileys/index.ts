/**
 * @kitsuden/kon-koe-baileys
 * ============================================================================
 *
 * WhatsApp paired by QR for koe: the `whatsapp-web` channel. A number is linked the way WhatsApp Web is
 * (scan a QR, or type a pairing code), through Baileys, an UNOFFICIAL client, running in a sidecar
 * (`sidecar/`). It is for self-hosted installations that want to try koe with their own number in a
 * minute; the official way, with no ban risk, is koe's WhatsApp Cloud API channel.
 *
 *   channel   registered with koe (`registerKoeChannel`, koe's public extension API): baileys.adapter.ts
 *   sidecar   baileys.sidecar.ts is its client; `sidecar/` is the service (Node + Baileys)
 *   in        the sidecar POSTs signed events to /events: messages and statuses go to koe's inbound job
 *             (`receiveChannelEvents`), the connection state to the channel (`reportChannelState`)
 *   pairing   /sessions/:session/start, /pairing-code, /logout, and GET for the QR; the admin view
 *
 * What it does NOT do, by design (each one is how numbers get banned): campaigns, templates, writing first
 * to a contact, interactive buttons, and automated messages more than 24 hours after the contact's last
 * message. koe enforces all of it from the channel's definition below; the sidecar paces what goes out.
 */

import { asSystem, AppError, defineKonSdk, definePolicy, isEffectiveAdmin, type AuthzUser } from "@kitsuden/kon-sdk";
import { koeChannels, receiveChannelEvents, registerKoeChannel, reportChannelState, type KoeChannelDefinition } from "@kitsuden/kon-koe";
import type { KonContext, KonDefinition } from "@kitsuden/shared";
import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "@kitsuden/kon-sdk/zod";

import { adapter, KIND } from "./baileys.adapter";
import { NOT_CONFIGURED, sessionPath, sidecar, sidecarConfig, SIGNATURE_HEADER, TIMESTAMP_HEADER, verifyEvents, type SessionState } from "./baileys.sidecar";
import { Output, ParamSession, registry, type OperationsModule } from "./operations";
import manifest from "./kon.json" with { type: "json" };

export { adapter, parse, toSidecar, KIND } from "./baileys.adapter";
export { setSidecarConfig, setSidecarFetch, signEvents, verifyEvents, type SessionState } from "./baileys.sidecar";

export const KON_ID = "kon-koe-baileys";
const HOUR = 3_600_000;

// ── Authorization ───────────────────────────────────────────────────────────

/** Pairing a number is a koe admin's job: a Kitsuden admin, or an agent key that opens this kon or koe. */
export function registerBaileysPolicy(): void {
  definePolicy("koe-baileys", {
    configure: (u: AuthzUser | null) => isEffectiveAdmin(u, "koe-baileys") || isEffectiveAdmin(u, "koe"),
  });
}
registerBaileysPolicy();
const CONFIGURE = { policy: { resource: "koe-baileys", action: "configure" } } as const;

// ── The channel ─────────────────────────────────────────────────────────────

export const channel: KoeChannelDefinition = {
  kind: KIND,
  label: "WhatsApp (QR)",
  kon: KON_ID,
  adapter,
  // Bots, rules and sequences only within 24 h of the contact's last message; a person up to 7 days.
  window: { serviceMs: 24 * HOUR, humanAgentMs: 7 * 24 * HOUR, templatesOutside: false },
  // The sender is a phone number: the same person on the Cloud API is the same contact.
  identity: "phone",
  // One message every two seconds per number at most; the sidecar adds typing and jitter on top.
  maxRatePerSecond: 0.5,
  async check(_ctx, ch) {
    if (!sidecarConfig()) return { ok: false, error: NOT_CONFIGURED };
    const state = await sidecar<SessionState>("GET", sessionPath(ch.externalId));
    return state.status === "open" ? { ok: true, info: { phone: state.phone ?? null, name: state.name ?? null } } : { ok: false, error: describe(state) };
  },
  async onDisconnect(_ctx, ch) {
    if (sidecarConfig()) await sidecar("POST", `${sessionPath(ch.externalId)}/logout`, {});
  },
};

let unregister: (() => void) | null = null;

/** Registers `whatsapp-web` with koe. Idempotent; called when the router is built and at startup. */
export function activateBaileys(): void {
  unregister?.();
  unregister = registerKoeChannel(channel);
}

export function deactivateBaileys(): void {
  unregister?.();
  unregister = null;
}

function describe(state: SessionState): string {
  switch (state.status) {
    case "qr":
      return "Waiting for the QR to be scanned";
    case "connecting":
      return "Connecting to WhatsApp";
    case "logged_out":
      return "Logged out from the phone: pair it again";
    case "new":
      return "Not paired yet";
    default:
      return state.detail ?? "Not connected";
  }
}

const display = (phone: string | null | undefined) => (phone ? `+${phone.replace(/[^\d]/g, "")}` : null);

// ── Operations ──────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the host's Drizzle instance
const dbOf = (ctx: KonContext): any => ctx.db.instance;

/** The koe channel this session is, or 404: a session id is never taken on its own word. */
async function channelOf(ctx: KonContext, session: string) {
  const [row] = (await asSystem(() =>
    dbOf(ctx).select({ id: koeChannels.id, name: koeChannels.name, status: koeChannels.status }).from(koeChannels).where(and(eq(koeChannels.kind, KIND), eq(koeChannels.externalId, session))).limit(1)
  )) as Array<{ id: string; name: string; status: string }>;
  if (!row) throw AppError.notFound("No WhatsApp (QR) channel with that id in koe: connect it in koe first");
  return row;
}

const sessionOperations: OperationsModule = (app, ctx) => {
  app.get(
    "/status",
    {
      id: "baileys-status",
      upstream: "baileys",
      summary: "Is the sidecar set up?",
      description: "Whether KOE_BAILEYS_URL and KOE_BAILEYS_TOKEN are set and the sidecar answers with that token. Admins only.",
      access: "session",
      permission: CONFIGURE,
      output: { schema: Output },
    },
    async (c) => {
      if (!sidecarConfig()) return c.json({ data: { configured: false, reachable: false, error: NOT_CONFIGURED } });
      try {
        const health = await sidecar<{ sessions?: number; version?: string }>("GET", "/health");
        return c.json({ data: { configured: true, reachable: true, sessions: health.sessions ?? null, version: health.version ?? null } });
      } catch (err) {
        return c.json({ data: { configured: true, reachable: false, error: err instanceof Error ? err.message : String(err) } });
      }
    }
  );

  app.get(
    "/sessions/:session",
    {
      id: "baileys-session",
      upstream: "baileys",
      summary: "A number's pairing state",
      description: "new, qr (with the QR to scan as a data URL), connecting, open (with the number), logged_out or closed. Admins only.",
      access: "session",
      permission: CONFIGURE,
      input: { params: ParamSession },
      output: { schema: Output },
    },
    async (c, input) => {
      await channelOf(ctx, input.params.session);
      return c.json({ data: await sidecar<SessionState>("GET", sessionPath(input.params.session)) });
    }
  );

  app.post(
    "/sessions/:session/start",
    {
      id: "baileys-start-session",
      upstream: "baileys",
      summary: "Pair a number, or reconnect it",
      description:
        "Starts the WhatsApp Web session of a koe whatsapp-web channel: with stored keys it reconnects, without them a QR appears in baileys-session. Admins only.",
      access: "session",
      permission: CONFIGURE,
      sensitive: true,
      input: { params: ParamSession },
      output: { schema: Output },
    },
    async (c, input) => {
      await channelOf(ctx, input.params.session);
      return c.json({ data: await sidecar<SessionState>("POST", `${sessionPath(input.params.session)}/start`, {}) });
    }
  );

  app.post(
    "/sessions/:session/pairing-code",
    {
      id: "baileys-pairing-code",
      upstream: "baileys",
      summary: "Pair a number with a code instead of a QR",
      description: "For a phone that cannot scan: WhatsApp → Linked devices → Link with phone number, then type the code. Admins only.",
      access: "session",
      permission: CONFIGURE,
      sensitive: true,
      input: { params: ParamSession, body: z.object({ phone: z.string().regex(/^\+?[\d\s-]{6,25}$/).describe("The number to link, with country code") }) },
      output: { schema: Output },
    },
    async (c, input) => {
      await channelOf(ctx, input.params.session);
      const phone = String(input.body.phone).replace(/[^\d]/g, "");
      return c.json({ data: await sidecar<{ code: string }>("POST", `${sessionPath(input.params.session)}/pairing-code`, { phone }) });
    }
  );

  app.post(
    "/sessions/:session/logout",
    {
      id: "baileys-logout",
      upstream: "baileys",
      summary: "Unlink a number",
      description: "Logs the session out of WhatsApp and deletes its keys. The koe channel stays, in error, until it is paired again or disconnected. Admins only.",
      access: "session",
      permission: CONFIGURE,
      sensitive: true,
      input: { params: ParamSession },
      output: { schema: Output },
    },
    async (c, input) => {
      await channelOf(ctx, input.params.session);
      await sidecar("POST", `${sessionPath(input.params.session)}/logout`, {});
      await reportChannelState(ctx, KIND, input.params.session, { status: "error", detail: "Unlinked from the admin: pair it again" });
      return c.json({ data: { ok: true } });
    }
  );

  // ── From the sidecar ────────────────────────────────────────────────────

  app.post(
    "/events",
    {
      id: "baileys-events",
      summary: "Events from the sidecar",
      description:
        "Messages, delivery statuses and connection changes of the paired numbers, signed with KOE_BAILEYS_TOKEN. Messages and statuses go to koe's inbound queue; the connection state to the koe channel.",
      access: "public",
      output: { schema: Output },
      // 400 for a body that is not JSON, 401 for a bad or stale signature, 413 past 1 MB.
      errors: ["KITSUDEN_E_BAD_REQUEST", "KITSUDEN_E_UNAUTHENTICATED", "KITSUDEN_E_PAYLOAD_TOO_LARGE"],
      mcp: { exclude: "called by the sidecar" },
    },
    async (c) => {
      const raw = await c.req.text();
      if (raw.length > 1_000_000) return c.json({ error: "too large" }, 413);
      if (!verifyEvents(raw, c.req.header(SIGNATURE_HEADER), c.req.header(TIMESTAMP_HEADER))) return c.json({ error: "invalid signature" }, 401);
      let body: { session?: unknown; id?: unknown; events?: unknown };
      try {
        body = JSON.parse(raw);
      } catch {
        return c.json({ error: "invalid json" }, 400);
      }
      const session = typeof body.session === "string" ? body.session : "";
      if (!ParamSession.safeParse({ session }).success || !Array.isArray(body.events)) return c.json({ error: "invalid body" }, 400);
      const events = body.events as Array<Record<string, unknown>>;

      // The connection: straight to the channel (it is not a message, and the admin view waits for it).
      for (const e of events.filter((x) => x?.type === "connection")) {
        if (e.status === "open") await reportChannelState(ctx, KIND, session, { status: "active", display: display(typeof e.phone === "string" ? e.phone : null) });
        else if (e.status === "logged_out") await reportChannelState(ctx, KIND, session, { status: "error", detail: "Logged out from the phone: pair it again from the WhatsApp (QR) screen" });
        else if (e.status === "closed" && e.fatal === true) await reportChannelState(ctx, KIND, session, { status: "error", detail: typeof e.detail === "string" ? e.detail : "WhatsApp closed the session" });
      }
      // Messages and statuses: koe's inbound job, stored once per delivery.
      const rest = events.filter((x) => x?.type === "message" || x?.type === "status");
      if (rest.length) {
        const key = typeof body.id === "string" && body.id ? body.id : createHash("sha256").update(raw).digest("hex");
        await receiveChannelEvents(ctx, KIND, `${session}:${key}`, { session, events: rest });
      }
      return c.json({ ok: true });
    }
  );
};

export function baileysOperations(ctx: KonContext) {
  activateBaileys();
  const app = registry();
  sessionOperations(app, ctx);
  return app.ops;
}

export const kon: KonDefinition = defineKonSdk({
  id: KON_ID,
  name: "WhatsApp (QR) for koe",
  version: manifest.version,
  description: manifest.description,
  icon: "MessageCircle",
  mountPath: manifest.mount.path,
  operations: (ctx: KonContext) => baileysOperations(ctx),
  tables: [],

  // The sidecar posts in bursts when a phone reconnects with a backlog.
  rateLimits: [{ path: "/events", limit: 1200, window: 60 }],

  admin: {
    category: "tools",
    views: [{ id: "koe-baileys", type: "element", title: "WhatsApp (QR)", element: "koe-baileys-admin", src: "admin/koe-baileys-admin.js" }],
  },

  dependencies: { kons: ["kon-koe"], core: ["auth"] },

  hooks: {
    onStartup: async (ctx) => {
      activateBaileys();
      if (sidecarConfig()) ctx.logger.info("✅ koe WhatsApp (QR) channel ready");
      else ctx.logger.warn(`⚠️ ${NOT_CONFIGURED}`);
    },
    onDisable: async () => deactivateBaileys(),
  },
});

export default kon;

/** The router the manifest names (`mount.router`). */
export function createKonKoeBaileys(ctx: KonContext) {
  return kon.createRouter(ctx);
}
