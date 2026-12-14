/**
 * kon-vlkr — Routes
 *
 * Allowlisted proxy to a vlkr server + local `vlkr_documents` mirror.
 *
 *   /api/vlkr/v1/*        → VLKR_URL/v1/* (read, jobs, events, corrections, schemas, models, pools,
 *                           training, analytics). Worker routes are NOT forwarded: workers talk to
 *                           vlkr directly, with their own tokens.
 *   /api/vlkr/studio/*    → VLKR_URL/studio/* (VLKR Studio's static files)
 *   /api/vlkr/documents   → the local mirror (who sent what, links to Kitsuden records)
 *   /api/vlkr/summary     → analytics, corrections and workers in one call (admin)
 *   /api/vlkr/health      → health of vlkr, public, says nothing about where it is
 *
 * VLKR Studio, served through the kon, is configured with
 *   window.__vlkr_studio_config = { apiUrl: '/api/vlkr' }
 * and works unchanged: vlkr's contract is forwarded 1:1 and the kon adds the server's key.
 *
 * The proxy buffers only small JSON answers it needs to keep the mirror in sync (a submission, a
 * job's detail, a correction). Everything else — uploads, the original documents, the SSE flow —
 * streams through without touching disk or memory.
 *
 * ── AUTHORIZATION (src/policy.ts) ────────────────────────────────────────────
 * The proxy adds the SERVER's vlkr key, so what is let through is what the user may do with it:
 *
 *   POST v1/read, POST v1/jobs   → `submit` (team). Who sent it is recorded.
 *   anything v1/jobs/<id>/…      → `view` (GET) or `edit` on THAT document (admin or its sender).
 *   POST v1/corrections          → `edit` on the document named in the body's `job_id`.
 *   GET v1/schemas, studio/*     → `submit` (team): recipes and the review UI.
 *   everything else              → `operate` (admin): every job, live events, correction stats and
 *                                  export, training, analytics, models, workers.
 */
import { asSystem, can, withSavepoint, operationsRouter, type AuthzUser, type AnyOperation } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "@kitsuden/kon-sdk/zod";

import { jobOptions, JOB_ID, verifySignature, VlkrError } from "./client";
import {
  badVlkrUrl,
  connectionOf,
  defaultCallbackUrl,
  forgetConnection,
  keyHeaders,
  loadSettings,
  newWebhookSecret,
  sealSecret,
  webhookSecrets,
  type VlkrConnection,
} from "./connection";
import { availableTargets, DEFAULT_MAPS, TARGET_FIELDS, TARGETS } from "./destinations";
import { KON_ID, ON_THE_DOCUMENT, OPERATORS_ONLY, registry, TEAM_ONLY } from "./operations";
// Importing it registers the policy (deny-by-default).
import { ownsOrOperates } from "./policy";
import { MAX_DESTINATIONS, vlkrDestinations, vlkrDocuments, vlkrSettings } from "./schema";
import { MAX_BYTES, submitDocument } from "./submit";
import { followJob, queueSync, syncJob } from "./sync";

const V1_ALLOWLIST = new Set([
  "read",
  "jobs",
  "events",
  "corrections",
  "schemas",
  "models",
  "pools",
  "training",
  "analytics",
]);

/**
 * Sub-route accepted for forwarding: clean segments, no `..`, no `%` escapes (a `%2f` would be
 * decoded by the upstream, not by us) and no backslashes.
 */
const SAFE_SUBPATH = /^[A-Za-z0-9_.~-]+(?:\/[A-Za-z0-9_.~-]+)*\/?$/;

export function safeSubpath(subpath: string): boolean {
  if (!SAFE_SUBPATH.test(subpath)) return false;
  return !subpath.split("/").some((seg) => seg === "." || seg === "..");
}

/** The only thing that can be changed on a document: strict allowlist. */
const DocumentChange = z
  .object({
    entityType: z
      .string()
      .regex(/^[A-Za-z0-9_.-]{1,64}$/, "Invalid entity type")
      .nullable()
      .optional(),
    entityId: z.string().min(1).max(64).nullable().optional(),
    reviewed: z.boolean().optional(),
  })
  .strict();

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "host", "content-length"]);

/**
 * Browser headers that do NOT travel to vlkr. The user's session is not vlkr's business, and the
 * `x-api-key` is set by the server: a client one must never sneak in if no key is configured.
 */
const DO_NOT_FORWARD = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
]);

function forwardHeaders(c: { req: { raw: Request } }, conn: VlkrConnection, extra: Record<string, string> = {}): Headers {
  const headers = new Headers();
  c.req.raw.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (!HOP_BY_HOP.has(k) && !DO_NOT_FORWARD.has(k)) headers.set(key, value);
  });
  for (const [k, v] of Object.entries({ ...keyHeaders(conn), ...extra })) headers.set(k, v);
  return headers;
}

/**
 * How long to wait for vlkr to RESPOND (headers). The request may hold a Postgres transaction that
 * the application role cuts at 60 s. Headers only: an SSE stream continues afterwards without limit.
 * `POST v1/read` waits up to VLKR_READ_WAIT_SECONDS (25 s by default) before answering 202.
 */
const HEADERS_WAIT_MS = 30_000;

/** Biggest correction body the kon reads to check whose document it is. */
const MAX_CORRECTION_BYTES = 256 * 1024;

async function proxyTo(target: string, c: Context, conn: VlkrConnection, body?: string, extraHeaders?: Record<string, string>): Promise<Response> {
  const method = c.req.method;
  const control = new AbortController();
  const init: RequestInit & { duplex?: "half" } = { method, headers: forwardHeaders(c, conn, extraHeaders), signal: control.signal };
  if (body !== undefined) {
    init.body = body;
  } else if (method !== "GET" && method !== "HEAD") {
    init.body = c.req.raw.body;
    init.duplex = "half"; // required by undici for streaming a request body
  }
  const timer = setTimeout(() => control.abort(), HEADERS_WAIT_MS);
  let upstream: Response;
  try {
    upstream = await fetch(target, init);
  } catch (err) {
    if (control.signal.aborted) {
      return new Response(JSON.stringify({ error: "vlkr did not respond in time", code: "KITSUDEN_E_TIMEOUT" }), {
        status: 504,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const respHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) respHeaders.set(key, value);
  });
  return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
}

async function fetchJson(url: string, conn: VlkrConnection, timeoutMs = 5000): Promise<unknown | null> {
  try {
    const r = await fetch(url, { headers: keyHeaders(conn), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

// ── Declared input and output (OpenAPI and MCP) ─────────────────────────────

const ParamJob = z.object({
  jobId: z.string().describe("vlkr job id (letters, digits, _ and -, up to 64)"),
});
const ListQuery = z
  .object({
    limit: z.string().optional().describe("1-500, default 100"),
    status: z.enum(["ok", "review", "unreadable"]).optional().describe("Only documents with this verdict"),
    offset: z.coerce
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("Documents to skip. The `X-Has-More` response header says whether more follow."),
  })
  .passthrough();
/** A row of `vlkr_documents`. */
const DocumentRecord = z.object({ id: z.string(), jobId: z.string() }).passthrough();

/** Biggest webhook body read (vlkr's is a few hundred bytes). */
const MAX_WEBHOOK_BYTES = 64 * 1024;

const SubmitBody = z
  .object({
    filename: z.string().min(1).max(200).describe("The file's name"),
    mime: z.string().regex(/^[a-z]+\/[A-Za-z0-9.+-]+$/, "a MIME type").max(100).describe("image/jpeg, application/pdf…"),
    contentBase64: z.string().min(4).max(Math.ceil((MAX_BYTES * 4) / 3) + 4).describe("The file, base64"),
    documentType: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).optional().describe("vlkr recipe: cedula, factura, comprobante…"),
    entityType: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).optional().describe("Type of a record to link"),
    entityId: z.string().min(1).max(64).optional().describe("Id of that record"),
  })
  .strict();

const DestinationBody = z
  .object({
    documentType: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).describe("vlkr recipe: cedula, factura, comprobante…"),
    target: z.enum(TARGETS).describe("link | crm-contact | conta-payment | conta-expense"),
    fieldMap: z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)).optional().describe("vlkr field → destination field"),
    options: z
      .object({
        entityType: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).optional(),
        projectExternalRef: z.string().min(1).max(128).optional(),
        category: z.string().min(1).max(64).optional(),
      })
      .strict()
      .optional(),
    onReview: z.enum(["wait", "skip"]).optional(),
    enabled: z.boolean().optional(),
    actingUserId: z.string().min(1).max(64).optional(),
  })
  .strict();

const ConnectionBody = z
  .object({
    url: z.string().max(500).nullable().optional().describe("vlkr's address (http://vlkr:8015); null = VLKR_URL or the default"),
    apiKey: z.string().trim().min(1).max(512).nullable().optional().describe("One of vlkr's VLKR_API_KEYS; write-only, stored sealed; null removes it"),
    webhookEnabled: z.boolean().optional().describe("vlkr calls the kon back when a job is done or corrected (optional: the kon follows its jobs anyway)"),
    callbackUrl: z.string().max(500).nullable().optional().describe("Public address of /api/vlkr/webhook; null = the site's API address"),
    inputRetentionDays: z.number().int().min(0).max(3650).optional().describe("Days vlkr keeps the original once read; 0 = vlkr's own setting"),
  })
  .strict();

/**
 * The usual router: the operations and, behind them, the legacy proxy. It is what `defineKonSdk`
 * mounts (operations + `legacyRoutes`); exported for the tests and for whoever mounts it by hand.
 */
export function createVlkrRouter(ctx: KonContext): Hono {
  const router = operationsRouter(KON_ID, vlkrOperations(ctx), ctx);
  router.route("/", proxyVlkr(ctx));
  return router;
}

const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v: unknown) => (typeof v === "boolean" ? v : null);

/** What the proxy and the operations share: the `vlkr_documents` mirror. */
function pieces(ctx: KonContext) {
  const { db, logger } = ctx;
  const dbInstance = db.instance;

  const userValue = (c: Context) => (c.get("user") ?? null) as AuthzUser | null;

  async function documentByJob(jobId: string) {
    const rows = await dbInstance.select().from(vlkrDocuments).where(eq(vlkrDocuments.jobId, jobId)).limit(1);
    return rows[0] ?? null;
  }

  /**
   * May this user `action` on the job's document? A job missing from the mirror is reached only by
   * an operator. 404 and not 403 so as not to confirm which jobs exist.
   */
  async function canOnJob(user: AuthzUser, action: "view" | "edit", jobId: string): Promise<boolean> {
    const doc = await documentByJob(jobId);
    const record = doc ?? { jobId, createdBy: null };
    return (await can(user, action, record, "vlkr")) && (await ownsOrOperates(user, record));
  }

  /**
   * Upsert of the mirror from a vlkr payload: a job summary (`GET v1/jobs/{id}`), a submission
   * answer (`{job_id, state}`) or a finished read (a result with `job_id`).
   */
  async function syncJobRow(payload: Record<string, unknown>, createdBy?: string, sourceKind: "user" | "agent" = "user") {
    const jobId = payload.job_id;
    if (!jobId || typeof jobId !== "string" || !JOB_ID.test(jobId)) return;
    // The result is the payload itself (POST v1/read) or `payload.result` (GET v1/jobs/{id}).
    const result = (payload.result && typeof payload.result === "object" ? payload.result : "route" in payload ? payload : null) as
      | Record<string, unknown>
      | null;
    const route = (result?.route ?? {}) as Record<string, unknown>;
    const cost = (result?.cost ?? {}) as Record<string, unknown>;
    const source = (result?.source ?? {}) as Record<string, unknown>;
    const state = str(payload.state) ?? (result ? "done" : "pending");
    const values = {
      jobId,
      filename: str(payload.filename) ?? str(source.filename),
      documentType: str(payload.document_type) ?? str(result?.document_type),
      state,
      status: str(payload.status) ?? str(result?.status),
      needsReview: bool(payload.needs_review) ?? bool(result?.needs_review),
      backend: str(payload.backend) ?? str(route.backend),
      tier: num(route.tier),
      confidence: num(result?.confidence),
      processingTimeMs: num(result?.timing_ms),
      leftServer: bool(cost.left_server),
      error: str(payload.error),
      createdBy: createdBy ?? null,
      sourceKind,
      updatedAt: new Date(),
    };
    // In a SAVEPOINT: a failure is logged and the request goes on (the job exists in vlkr), and
    // without it the request's transaction would be left aborted.
    try {
      await withSavepoint(() =>
        dbInstance
          .insert(vlkrDocuments)
          .values(values)
          .onConflictDoUpdate({
            target: vlkrDocuments.jobId,
            // `createdBy` is NOT touched on conflict: who sent the document decides who sees it.
            set: {
              filename: values.filename ?? undefined,
              documentType: values.documentType ?? undefined,
              state: values.state,
              status: values.status ?? undefined,
              needsReview: values.needsReview ?? undefined,
              backend: values.backend ?? undefined,
              tier: values.tier ?? undefined,
              confidence: values.confidence ?? undefined,
              processingTimeMs: values.processingTimeMs ?? undefined,
              leftServer: values.leftServer ?? undefined,
              error: values.error,
              updatedAt: values.updatedAt,
            },
          })
      );
    } catch (e) {
      logger.warn("vlkr_sync_row_failed", { jobId, error: String(e) });
    }
  }

  async function markReviewed(jobId: string) {
    try {
      await withSavepoint(() =>
        dbInstance.update(vlkrDocuments).set({ reviewed: true, updatedAt: new Date() }).where(eq(vlkrDocuments.jobId, jobId))
      );
    } catch (e) {
      logger.warn("vlkr_mark_reviewed_failed", { jobId, error: String(e) });
    }
  }

  return { dbInstance, user: userValue, documentByJob, canOnJob, syncJobRow, markReviewed };
}

// ═══════════════════════════════════════════════════════════════════════════
// PROXY TO VLKR — /v1/* and /studio/* (legacy routes: not operations)
// ═══════════════════════════════════════════════════════════════════════════

export function proxyVlkr(ctx: KonContext): Hono {
  const router = new Hono();
  const { auth, logger } = ctx;
  const requireAuth = auth.requireAuth;
  const { user: userValue, canOnJob, syncJobRow, markReviewed } = pieces(ctx);

  const studio = async (c: Context) => {
    const user = userValue(c);
    if (!user) return c.json({ error: "Authentication required" }, 401);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return c.json({ error: "Method not allowed" }, 405);
    const url = new URL(c.req.url);
    const idx = url.pathname.indexOf("/studio");
    const rest = url.pathname.slice(idx + "/studio".length).replace(/^\//, "");
    if (rest !== "" && !safeSubpath(rest)) return c.json({ error: "Route not allowed" }, 404);
    if (!(await can(user, "submit", {}, "vlkr"))) return c.json({ error: "Not authorized" }, 403);
    const conn = await connectionOf(ctx);
    const target = `${conn.base}/studio/${rest}`;
    try {
      return await proxyTo(target, c, conn);
    } catch (e) {
      logger.error("vlkr_unreachable", { target, error: String(e) });
      return c.json({ error: "vlkr unavailable" }, 502);
    }
  };
  router.get("/studio", requireAuth, studio);
  router.all("/studio/*", requireAuth, studio);

  router.all("/v1/*", requireAuth, async (c: Context) => {
    const user = userValue(c);
    if (!user) return c.json({ error: "Authentication required" }, 401);

    const url = new URL(c.req.url);
    const marker = "/v1/";
    const subpath = url.pathname.slice(url.pathname.indexOf(marker) + marker.length);
    const [head, second] = subpath.split("/");

    if (!head || !V1_ALLOWLIST.has(head) || !safeSubpath(subpath)) {
      return c.json({ error: "vlkr route not allowed" }, 404);
    }

    const method = c.req.method;
    const isSubmit = method === "POST" && (subpath === "read" || subpath === "jobs");
    const isOneJob = head === "jobs" && Boolean(second) && !isSubmit && JOB_ID.test(second);
    const isCorrection = method === "POST" && subpath === "corrections";
    const isTeamRead = (method === "GET" || method === "HEAD") && head === "schemas";

    // ── Authorization by route shape ──
    let correctionBody: string | undefined;
    let correctedJob: string | undefined;
    if (isSubmit || isTeamRead) {
      if (!(await can(user, "submit", {}, "vlkr"))) return c.json({ error: "Not authorized" }, 403);
    } else if (isOneJob) {
      const action = method === "GET" || method === "HEAD" ? "view" : "edit";
      if (!(await canOnJob(user, action, second))) return c.json({ error: "Not found" }, 404);
    } else if (isCorrection) {
      // The correction names its job in the body: read it (small), check, forward the same text.
      const length = Number(c.req.header("content-length") ?? "0");
      if (length > MAX_CORRECTION_BYTES) return c.json({ error: "Correction too large" }, 413);
      correctionBody = await c.req.text();
      if (correctionBody.length > MAX_CORRECTION_BYTES) return c.json({ error: "Correction too large" }, 413);
      let jobId: unknown;
      try {
        jobId = (JSON.parse(correctionBody) as { job_id?: unknown })?.job_id;
      } catch {
        return c.json({ error: "The body must be JSON with job_id" }, 400);
      }
      if (typeof jobId !== "string" || !JOB_ID.test(jobId)) return c.json({ error: "Not found" }, 404);
      if (!(await canOnJob(user, "edit", jobId))) return c.json({ error: "Not found" }, 404);
      correctedJob = jobId;
    } else if (!(await can(user, "operate", {}, "vlkr"))) {
      return c.json({ error: "Not authorized" }, 403);
    }

    // A submission carries the kon's job options (the webhook if on, the retention for the original)
    // and says where it came from, as query parameters: the multipart body streams through untouched.
    // The webhook secret goes as a header, never in the URL.
    const conn = await connectionOf(ctx);
    const search = new URLSearchParams(url.search);
    let extraHeaders: Record<string, string> | undefined;
    if (isSubmit) {
      search.delete("callback_url");
      search.delete("input_retention_days");
      const options = jobOptions(conn);
      for (const [k, v] of Object.entries(options.fields)) search.set(k, v);
      extraHeaders = options.headers;
      search.set("metadata", JSON.stringify({ source: user.role === "agent" ? "agent" : "user" }));
    }
    const query = search.toString();
    const target = `${conn.base}/v1/${subpath}${query ? `?${query}` : ""}`;
    try {
      const isJobDetail = method === "GET" && /^jobs\/[A-Za-z0-9_-]+$/.test(subpath);
      if (isSubmit || isJobDetail || isCorrection) {
        const upstream = await proxyTo(target, c, conn, correctionBody, extraHeaders);
        const contentType = upstream.headers.get("content-type") ?? "";
        if (upstream.ok && contentType.includes("application/json")) {
          const text = await upstream.text();
          try {
            const payload = JSON.parse(text) as Record<string, unknown>;
            if (isSubmit) {
              await syncJobRow(payload, user.id, user.role === "agent" ? "agent" : "user");
              // The kon follows its own jobs (no webhook needed); `/v1/read` may already be done.
              const id = typeof payload.job_id === "string" ? payload.job_id : null;
              if (id) await (payload.state === "pending" || payload.state === "running" ? followJob(id) : queueSync(id, "submitted"));
            } else if (isJobDetail) await syncJobRow(payload);
            else if (correctedJob) {
              await markReviewed(correctedJob);
              await queueSync(correctedJob, `corrected:${Date.now()}`);
            }
          } catch {
            /* non-JSON payload: forward as is */
          }
          return new Response(text, { status: upstream.status, headers: upstream.headers });
        }
        return upstream;
      }
      // Everything else (documents, SSE /events, exports): pure streaming.
      return await proxyTo(target, c, conn);
    } catch (e) {
      // The detail (internal host, network error) goes to the log, not to the client.
      logger.error("vlkr_unreachable", { target, error: String(e) });
      return c.json({ error: "vlkr unavailable" }, 502);
    }
  });

  return router;
}

// ═══════════════════════════════════════════════════════════════════════════
// OPERATIONS
// ═══════════════════════════════════════════════════════════════════════════

export function vlkrOperations(ctx: KonContext): AnyOperation[] {
  const router = registry();
  const { dbInstance, user: userValue, documentByJob } = pieces(ctx);
  const { logger } = ctx;

  router.get(
    "/documents",
    {
      id: "list-documents",
      summary: "List documents sent to vlkr",
      description:
        "The local mirror of vlkr jobs (job id, file name, document type, state, verdict ok/review/unreadable, backend and tier that read it, linked Kitsuden record, reviewed), newest first. Admin sees every document; an editor only the ones they sent. In pages of `limit` (1-500, default 100) from `offset`; the response is the array and the `X-Has-More` header says whether more follow. `status` filters by verdict. Admin or editor.",
      access: "session",
      permission: TEAM_ONLY,
      input: { query: ListQuery },
      output: { schema: z.array(DocumentRecord) },
    },
    async (c, input) => {
      const user = userValue(c)!;
      const asked = Number.parseInt(c.req.query("limit") ?? "100", 10);
      const limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 500) : 100;
      const { offset, status } = input.query as { offset: number; status?: "ok" | "review" | "unreadable" };
      const viewAll = await can(user, "operate", {}, "vlkr");
      const rows = await dbInstance
        .select()
        .from(vlkrDocuments)
        .where(
          and(
            viewAll ? undefined : eq(vlkrDocuments.createdBy, user.id ?? ""),
            status ? eq(vlkrDocuments.status, status) : undefined
          )
        )
        // The id breaks ties between jobs created in the same instant (a batch).
        .orderBy(desc(vlkrDocuments.createdAt), desc(vlkrDocuments.id))
        .limit(limit + 1)
        .offset(offset);
      // The body stays the bare array; whether more follow goes in a header.
      const hasMore = rows.length > limit;
      c.header("X-Has-More", String(hasMore));
      return c.json(hasMore ? rows.slice(0, limit) : rows);
    }
  );

  router.get(
    "/documents/:jobId",
    {
      id: "get-document",
      summary: "Read a vlkr document",
      description:
        "One row of the mirror by vlkr job id. Admin, or the editor or agent who sent it; anyone else gets 404 (the same as an unknown job, so it does not confirm which jobs exist). The full result (fields, text, words) is at /api/vlkr/v1/jobs/{jobId}.",
      access: "session",
      permission: ON_THE_DOCUMENT,
      input: { params: ParamJob },
      output: { schema: DocumentRecord },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, _input, h) => {
      const user = userValue(c);
      if (!user) return c.json({ error: "Authentication required" }, 401);
      const jobId = c.req.param("jobId") ?? "";
      if (!JOB_ID.test(jobId)) return c.json({ error: "not found" }, 404);
      const doc = await documentByJob(jobId);
      if (!doc || !(await h.can(doc, "view")) || !(await ownsOrOperates(user, doc))) {
        return c.json({ error: "not found" }, 404);
      }
      return c.json(doc);
    }
  );

  router.patch(
    "/documents/:jobId",
    {
      id: "update-document",
      summary: "Link a vlkr document or mark it reviewed",
      description:
        "Links a vlkr job to any Kitsuden record (`entityType` + `entityId`, null to unlink) and/or sets `reviewed`. Nothing else can change (unknown fields: 422 with every issue). Admin, or whoever sent it; anyone else gets 404. Returns the updated row.",
      access: "session",
      permission: ON_THE_DOCUMENT,
      // The handler validates AFTER looking at the document: whoever may not see it gets 404, not 422.
      input: { params: ParamJob, body: DocumentChange, validatesHandler: true },
      output: { schema: DocumentRecord },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, _input, h) => {
      const user = userValue(c);
      if (!user) return c.json({ error: "Authentication required" }, 401);
      const jobId = c.req.param("jobId") ?? "";
      if (!JOB_ID.test(jobId)) return c.json({ error: "not found" }, 404);
      const doc = await documentByJob(jobId);
      if (!doc || !(await h.can(doc, "edit")) || !(await ownsOrOperates(user, doc))) {
        return c.json({ error: "not found" }, 404);
      }
      const parsed = DocumentChange.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          {
            error: "Invalid data",
            issues: parsed.error.issues.map((i) => ({ field: i.path.join("."), problem: i.message })),
          },
          422
        );
      }
      const body = parsed.data;
      const set: Record<string, unknown> = { updatedAt: new Date() };
      if (body.entityType !== undefined) set.entityType = body.entityType;
      if (body.entityId !== undefined) set.entityId = body.entityId;
      if (body.reviewed !== undefined) set.reviewed = body.reviewed;
      const rows = await dbInstance.update(vlkrDocuments).set(set).where(eq(vlkrDocuments.jobId, jobId)).returning();
      return c.json(rows[0]);
    }
  );

  // ── Phase 1: webhook, sending from agents, applying ──────────────────────

  router.post(
    "/webhook",
    {
      id: "receive-vlkr-webhook",
      summary: "vlkr webhook",
      description:
        "Optional (the kon follows its own jobs without it). When the webhook is on in the connection settings, vlkr calls it when a job is done or corrected (`callback_url` of every job the kon sends). The `x-vlkr-signature` header must be the HMAC-SHA256 of the body with the secret the kon sent with the job (or VLKR_WEBHOOK_SECRET); the body only names the job: the kon reads the job from vlkr in a queued sync. Public (vlkr is not a user).",
      access: "public",
      output: { schema: z.object({ ok: z.boolean() }) },
      errors: ["KITSUDEN_E_BAD_REQUEST", "KITSUDEN_E_UNAUTHENTICATED", "KITSUDEN_E_PAYLOAD_TOO_LARGE"],
      mcp: { exclude: "called by vlkr" },
    },
    async (c) => {
      const length = Number(c.req.header("content-length") ?? "0");
      if (length > MAX_WEBHOOK_BYTES) return c.json({ error: "too large" }, 413);
      const raw = await c.req.text();
      if (raw.length > MAX_WEBHOOK_BYTES) return c.json({ error: "too large" }, 413);
      const signature = c.req.header("x-vlkr-signature");
      if (!(await webhookSecrets(ctx)).some((secret) => verifySignature(raw, signature, secret))) {
        return c.json({ error: "invalid signature" }, 401);
      }
      let body: { job_id?: unknown; event?: unknown };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        return c.json({ error: "invalid json" }, 400);
      }
      const jobId = body?.job_id;
      if (typeof jobId !== "string" || !JOB_ID.test(jobId)) return c.json({ error: "job_id missing" }, 400);
      const event = body.event === "corrected" ? "corrected" : "done";
      await queueSync(jobId, event);
      return c.json({ ok: true });
    }
  );

  router.post(
    "/documents",
    {
      id: "submit-document",
      upstream: "vlkr",
      summary: "Send a document to vlkr",
      description:
        "Sends one file (base64, up to 20 MB) to vlkr with a recipe (`documentType`: cedula, factura, comprobante…) and records it in the mirror as yours, optionally linked to a record. Answers the job id at once; the result arrives through vlkr's webhook (or the resync schedule) and is announced as vlkr:document.read. Admin or editor, or an agent with the kon's scope.",
      access: "session",
      permission: TEAM_ONLY,
      input: { body: SubmitBody },
      output: { schema: z.object({ jobId: z.string(), created: z.boolean() }) },
      errors: ["KITSUDEN_E_VALIDATION", "KITSUDEN_E_PAYLOAD_TOO_LARGE"],
    },
    async (c, input) => {
      const user = userValue(c)!;
      const body = input.body as z.infer<typeof SubmitBody>;
      const bytes = Buffer.from(body.contentBase64, "base64");
      if (!bytes.length) return c.json({ error: "Invalid data", issues: [{ field: "contentBase64", problem: "empty or not base64" }] }, 422);
      if (bytes.length > MAX_BYTES) return c.json({ error: "File too large" }, 413);
      try {
        const r = await submitDocument(ctx, {
          bytes,
          filename: body.filename,
          mime: body.mime,
          documentType: body.documentType ?? null,
          source: { kind: user.role === "agent" ? "agent" : "user" },
          createdBy: user.id ?? null,
          entity: body.entityType && body.entityId ? { type: body.entityType, id: body.entityId } : null,
        });
        return c.json(r, 201);
      } catch (e) {
        if (e instanceof VlkrError) {
          logger.warn("vlkr_submit_failed", { error: e.message });
          return c.json({ error: e.permanent ? "vlkr refused the document" : "vlkr unavailable" }, e.permanent ? 422 : 502);
        }
        throw e;
      }
    }
  );

  router.post(
    "/documents/:jobId/sync",
    {
      id: "sync-document",
      upstream: "vlkr",
      summary: "Bring a document up to date with vlkr",
      description:
        "Reads the job from vlkr now and does what the webhook would have done: updates the row, emits the events, applies the destinations and answers the koe contact (each once). With `reapply: true` (admin only) a document whose destinations failed or were skipped is applied again. Admin, or whoever sent it.",
      access: "session",
      permission: ON_THE_DOCUMENT,
      input: { params: ParamJob, body: z.object({ reapply: z.boolean().optional() }).strict(), validatesHandler: true },
      output: { schema: z.object({ found: z.boolean(), events: z.array(z.string()), applied: z.string().optional(), answered: z.boolean().optional() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c, _input, h) => {
      const user = userValue(c);
      if (!user) return c.json({ error: "Authentication required" }, 401);
      const jobId = c.req.param("jobId") ?? "";
      if (!JOB_ID.test(jobId)) return c.json({ error: "not found" }, 404);
      const doc = await documentByJob(jobId);
      if (!doc || !(await h.can(doc, "edit")) || !(await ownsOrOperates(user, doc))) return c.json({ error: "not found" }, 404);
      const parsed = z.object({ reapply: z.boolean().optional() }).strict().safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) return c.json({ error: "Invalid data", issues: parsed.error.issues.map((i) => ({ field: i.path.join("."), problem: i.message })) }, 422);
      if (parsed.data.reapply) {
        if (!(await can(user, "operate", {}, "vlkr"))) return c.json({ error: "Not authorized" }, 403);
        await dbInstance
          .update(vlkrDocuments)
          .set({ applyState: "none", applyError: null, updatedAt: new Date() })
          .where(and(eq(vlkrDocuments.jobId, jobId), inArray(vlkrDocuments.applyState, ["failed", "skipped"])));
      }
      try {
        return c.json(await syncJob(ctx, jobId));
      } catch (e) {
        if (e instanceof VlkrError) return c.json({ error: "vlkr unavailable" }, 502);
        throw e;
      }
    }
  );

  router.get(
    "/destinations",
    {
      id: "list-destinations",
      summary: "What happens to each document type once read (admin)",
      description:
        "The destinations per document type (link, crm-contact, conta-payment, conta-expense) with their field maps, plus the targets this installation offers (a target whose kon is not installed is not offered), what each target expects, and suggested maps for vlkr's built-in recipes. Admin only.",
      access: "session",
      permission: OPERATORS_ONLY,
      unpaginated: `One row per document type and target an admin set up, at most ${MAX_DESTINATIONS} (save-destination refuses a new one past that).`,
      output: { schema: z.object({ data: z.array(z.object({ id: z.string() }).passthrough()), targets: z.array(z.string()), fields: z.record(z.string(), z.string()), suggested: z.unknown() }) },
    },
    async (c) => {
      const rows = await dbInstance.select().from(vlkrDestinations).orderBy(vlkrDestinations.documentType, vlkrDestinations.target);
      return c.json({ data: rows, targets: await availableTargets(ctx), fields: TARGET_FIELDS, suggested: DEFAULT_MAPS });
    }
  );

  router.put(
    "/destinations",
    {
      id: "save-destination",
      summary: "Create or change a destination (admin)",
      description:
        "One destination per document type and target. `fieldMap` maps vlkr fields to the target's (empty: the suggested map for built-in recipes). `onReview`: `wait` (apply once a person corrected it) or `skip`. `actingUserId` is recorded as the author of what it writes. A target whose kon is not installed is refused. At most 200 destinations are kept: a new one past that is a 409. Admin only.",
      access: "session",
      permission: OPERATORS_ONLY,
      input: { body: DestinationBody },
      output: { schema: z.object({ id: z.string() }).passthrough() },
      errors: ["KITSUDEN_E_VALIDATION", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const user = userValue(c)!;
      const b = input.body as z.infer<typeof DestinationBody>;
      if (!(await availableTargets(ctx)).includes(b.target)) {
        return c.json({ error: "Invalid data", issues: [{ field: "target", problem: `${b.target} is not available: its kon is not installed` }] }, 422);
      }
      const values = {
        documentType: b.documentType.toLowerCase(),
        target: b.target,
        fieldMap: b.fieldMap ?? {},
        options: b.options ?? {},
        onReview: b.onReview ?? "wait",
        enabled: b.enabled ?? true,
        actingUserId: b.actingUserId ?? user.id ?? null,
        createdBy: user.id ?? null,
        updatedAt: new Date(),
      };
      const [existing] = await dbInstance
        .select({ id: vlkrDestinations.id })
        .from(vlkrDestinations)
        .where(and(eq(vlkrDestinations.documentType, values.documentType), eq(vlkrDestinations.target, values.target)));
      if (!existing) {
        const [{ n }] = await dbInstance.select({ n: sql<number>`count(*)::int` }).from(vlkrDestinations);
        if (Number(n) >= MAX_DESTINATIONS) {
          return c.json({ error: `At most ${MAX_DESTINATIONS} destinations are kept: remove one first`, code: "KITSUDEN_E_CONFLICT" }, 409);
        }
      }
      const [row] = await dbInstance
        .insert(vlkrDestinations)
        .values(values)
        .onConflictDoUpdate({
          target: [vlkrDestinations.documentType, vlkrDestinations.target],
          set: { fieldMap: values.fieldMap, options: values.options, onReview: values.onReview, enabled: values.enabled, actingUserId: values.actingUserId, updatedAt: values.updatedAt },
        })
        .returning();
      return c.json(row);
    }
  );

  router.delete(
    "/destinations/:id",
    {
      id: "delete-destination",
      summary: "Remove a destination (admin)",
      description: "Removes one destination. Documents already applied keep what was written. Admin only.",
      access: "session",
      permission: OPERATORS_ONLY,
      input: { params: z.object({ id: z.string().uuid().describe("destination id") }) },
      output: { schema: z.object({ deleted: z.boolean() }) },
    },
    async (c, input) => {
      const id = (input.params as { id: string }).id;
      const rows = await dbInstance.delete(vlkrDestinations).where(eq(vlkrDestinations.id, id)).returning({ id: vlkrDestinations.id });
      return c.json({ deleted: rows.length > 0 });
    }
  );

  // ── The connection to vlkr (admin): where it is, its key, the webhook, the retention ──────

  const connectionView = async () => {
    const row = await loadSettings(ctx);
    const conn = await connectionOf(ctx);
    return {
      url: conn.base,
      urlSource: conn.source.url,
      keySet: conn.apiKey !== null,
      keySource: conn.source.key,
      webhook: {
        enabled: Boolean(row?.webhookEnabled),
        source: conn.source.webhook,
        url: conn.callback?.url ?? row?.callbackUrl ?? defaultCallbackUrl(ctx),
        customUrl: row?.callbackUrl ?? null,
      },
      inputRetentionDays: conn.retentionDays,
      secretsKey: Boolean((ctx as unknown as { secrets?: unknown }).secrets),
      migrated: row !== null,
    };
  };
  const ConnectionView = z.object({
    url: z.string(),
    urlSource: z.enum(["settings", "env", "default"]),
    keySet: z.boolean(),
    keySource: z.enum(["settings", "env", "none"]),
    webhook: z.object({ enabled: z.boolean(), source: z.enum(["settings", "env", "off"]), url: z.string().nullable(), customUrl: z.string().nullable() }),
    inputRetentionDays: z.number(),
    secretsKey: z.boolean(),
    migrated: z.boolean(),
  });

  router.get(
    "/connection",
    {
      id: "get-connection",
      summary: "The connection to vlkr (admin)",
      description:
        "Where vlkr is, whether a key is set and where each value comes from (the panel, the environment or the default), whether the optional webhook is on and its address, and how many days vlkr keeps originals. Never the key or the webhook secret. Admin only.",
      access: "session",
      permission: OPERATORS_ONLY,
      output: { schema: ConnectionView },
    },
    async (c) => c.json(await connectionView())
  );

  router.put(
    "/connection",
    {
      id: "save-connection",
      summary: "Set the connection to vlkr (admin)",
      description:
        "Changes only what is given. `apiKey` is write-only and stored sealed with the installation's secrets key (null removes it; the environment's VLKR_API_KEY then applies). Changing `url` while a key is stored needs the key again, so a stored key never travels to a new address unasked. `webhookEnabled: true` makes the kon generate its own webhook secret and send it with each job: nothing to copy into vlkr, but vlkr must allow the callback's host (VLKR_WEBHOOK_ALLOWED_HOSTS). `inputRetentionDays` (0-3650; 0 = vlkr's own setting) is sent with each job. Admin only.",
      access: "session",
      permission: OPERATORS_ONLY,
      input: { body: ConnectionBody },
      output: { schema: ConnectionView },
      errors: ["KITSUDEN_E_VALIDATION", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const user = userValue(c);
      const b = input.body as z.infer<typeof ConnectionBody>;
      const row = await loadSettings(ctx);
      if (!row) return c.json({ error: "kon-vlkr has no settings row: run its migrations", code: "KITSUDEN_E_CONFLICT" }, 409);
      const issues: Array<{ field: string; problem: string }> = [];
      const patch: Partial<typeof vlkrSettings.$inferInsert> = { updatedAt: new Date(), updatedBy: user?.id ?? null };

      if (b.url !== undefined) {
        const url = b.url?.trim() ? b.url.trim().replace(/\/+$/, "") : null;
        const bad = url ? badVlkrUrl(url) : null;
        if (bad) issues.push({ field: "url", problem: bad });
        else {
          if (row.apiSecret && b.apiKey === undefined && url !== (row.url ?? null)) {
            issues.push({ field: "apiKey", problem: "changing vlkr's address needs its key again" });
          }
          patch.url = url;
        }
      }
      if (b.callbackUrl !== undefined) {
        const url = b.callbackUrl?.trim() || null;
        const bad = url ? badVlkrUrl(url) : null;
        if (bad) issues.push({ field: "callbackUrl", problem: bad });
        else patch.callbackUrl = url;
      }
      if (issues.length) return c.json({ error: "Invalid data", code: "KITSUDEN_E_VALIDATION", issues }, 422);

      if (b.apiKey !== undefined) patch.apiSecret = b.apiKey ? sealSecret(ctx, b.apiKey) : null;
      if (b.webhookEnabled !== undefined) {
        patch.webhookEnabled = b.webhookEnabled;
        if (b.webhookEnabled && !row.webhookSecret) patch.webhookSecret = sealSecret(ctx, newWebhookSecret());
      }
      if (b.inputRetentionDays !== undefined) patch.inputRetentionDays = b.inputRetentionDays;

      await asSystem(() => dbInstance.update(vlkrSettings).set(patch).where(eq(vlkrSettings.id, 1)));
      forgetConnection();
      logger.info("vlkr_connection_saved", { by: user?.id ?? null, fields: Object.keys(b) });
      return c.json(await connectionView());
    }
  );

  router.post(
    "/connection/check",
    {
      id: "check-connection",
      upstream: "vlkr",
      summary: "Try the connection to vlkr (admin)",
      description:
        "Calls vlkr now: whether it answers its health check, and whether it accepts the key (a one-item job list). Says which part failed, never the key. Admin only.",
      access: "session",
      permission: OPERATORS_ONLY,
      output: { schema: z.object({ reachable: z.boolean(), status: z.string().nullable(), keyAccepted: z.boolean().nullable(), problem: z.string().nullable() }) },
    },
    async (c) => {
      const conn = await connectionOf(ctx);
      let status: string | null = null;
      try {
        const r = await fetch(`${conn.base}/health`, { signal: AbortSignal.timeout(5000) });
        status = r.ok ? (((await r.json()) as { status?: unknown })?.status as string | undefined) ?? "ok" : `HTTP ${r.status}`;
      } catch {
        return c.json({ reachable: false, status: null, keyAccepted: null, problem: `vlkr does not answer at ${conn.base}` });
      }
      let keyAccepted: boolean | null = null;
      try {
        const r = await fetch(`${conn.base}/v1/jobs?limit=1`, { headers: keyHeaders(conn), signal: AbortSignal.timeout(5000) });
        keyAccepted = r.status === 401 || r.status === 403 ? false : r.ok ? true : null;
      } catch {
        keyAccepted = null;
      }
      const problem = keyAccepted === false ? (conn.apiKey ? "vlkr refuses the key" : "vlkr asks for a key") : null;
      return c.json({ reachable: true, status, keyAccepted, problem });
    }
  );

  router.get(
    "/summary",
    {
      id: "get-summary",
      upstream: "vlkr",
      summary: "vlkr operations summary (admin)",
      description:
        "One snapshot for an admin dashboard: analytics of the last `days` (by verdict, tier, backend and document type, review and escalation rates), correction stats (and whether there are enough to train) and the connected workers. A part whose call fails is null. Admin only. Calls the vlkr server.",
      access: "session",
      permission: OPERATORS_ONLY,
      input: { query: z.object({ days: z.string().optional() }).passthrough() },
      output: {
        schema: z.object({ analytics: z.unknown(), corrections: z.unknown(), pools: z.unknown() }),
      },
    },
    async (c) => {
      const days = Math.min(Math.max(Number.parseInt(c.req.query("days") ?? "7", 10) || 7, 1), 365);
      const conn = await connectionOf(ctx);
      const [analytics, corrections, pools] = await Promise.all([
        fetchJson(`${conn.base}/v1/analytics/summary?days=${days}`, conn),
        fetchJson(`${conn.base}/v1/corrections/stats`, conn),
        fetchJson(`${conn.base}/v1/pools`, conn),
      ]);
      return c.json({ analytics, corrections, pools });
    }
  );

  router.get(
    "/health",
    {
      id: "get-health",
      upstream: "vlkr",
      summary: "Health of the vlkr bridge",
      description:
        "For probes: ok when the vlkr server answers its health check with status ok, degraded otherwise. Says nothing about where vlkr is. Public. Calls the vlkr server.",
      access: "public",
      output: { schema: z.object({ kon: z.literal("kon-vlkr"), status: z.string() }) },
    },
    async (c) => {
      let ok = false;
      try {
        // The probe does not hand the server's key to anything: /health needs none.
        const r = await fetch(`${(await connectionOf(ctx)).base}/health`, { signal: AbortSignal.timeout(5000) });
        const body = (await r.json()) as Record<string, unknown>;
        ok = r.ok && body?.status === "ok";
      } catch {
        ok = false;
      }
      return c.json({ kon: "kon-vlkr", status: ok ? "ok" : "degraded" });
    }
  );

  return router.ops;
}
