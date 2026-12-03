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
import { can, withSavepoint, operationsRouter, type AuthzUser, type AnyOperation } from "@kitsuden/engine";
import type { KonContext } from "@kitsuden/shared";
import { and, desc, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "@kitsuden/engine/zod";

import { KON_ID, ON_THE_DOCUMENT, OPERATORS_ONLY, registry, TEAM_ONLY } from "./operations";
// Importing it registers the policy (deny-by-default).
import { ownsOrOperates } from "./policy";
import { vlkrDocuments } from "./schema";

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

/** vlkr job ids (32-char hex). Nothing that forms another route. */
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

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

/** Read on every request (compatible with Secrets hot-inject). */
export function vlkrBase(): string {
  return (process.env.VLKR_URL ?? "http://vlkr:8015").replace(/\/+$/, "");
}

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

function forwardHeaders(c: { req: { raw: Request } }): Headers {
  const headers = new Headers();
  c.req.raw.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (!HOP_BY_HOP.has(k) && !DO_NOT_FORWARD.has(k)) headers.set(key, value);
  });
  const apiKey = process.env.VLKR_API_KEY;
  if (apiKey) headers.set("x-api-key", apiKey);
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

async function proxyTo(target: string, c: Context, body?: string): Promise<Response> {
  const method = c.req.method;
  const control = new AbortController();
  const init: RequestInit & { duplex?: "half" } = { method, headers: forwardHeaders(c), signal: control.signal };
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

async function fetchJson(url: string, timeoutMs = 5000): Promise<unknown | null> {
  try {
    const headers: Record<string, string> = {};
    if (process.env.VLKR_API_KEY) headers["x-api-key"] = process.env.VLKR_API_KEY;
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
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
  async function syncJobRow(payload: Record<string, unknown>, createdBy?: string) {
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
    const target = `${vlkrBase()}/studio/${rest}`;
    try {
      return await proxyTo(target, c);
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

    const target = `${vlkrBase()}/v1/${subpath}${url.search}`;
    try {
      const isJobDetail = method === "GET" && /^jobs\/[A-Za-z0-9_-]+$/.test(subpath);
      if (isSubmit || isJobDetail || isCorrection) {
        const upstream = await proxyTo(target, c, correctionBody);
        const contentType = upstream.headers.get("content-type") ?? "";
        if (upstream.ok && contentType.includes("application/json")) {
          const text = await upstream.text();
          try {
            const payload = JSON.parse(text) as Record<string, unknown>;
            if (isSubmit) await syncJobRow(payload, user.id);
            else if (isJobDetail) await syncJobRow(payload);
            else if (correctedJob) await markReviewed(correctedJob);
          } catch {
            /* non-JSON payload: forward as is */
          }
          return new Response(text, { status: upstream.status, headers: upstream.headers });
        }
        return upstream;
      }
      // Everything else (documents, SSE /events, exports): pure streaming.
      return await proxyTo(target, c);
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

  router.get(
    "/summary",
    {
      id: "get-summary",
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
      const base = vlkrBase();
      const [analytics, corrections, pools] = await Promise.all([
        fetchJson(`${base}/v1/analytics/summary?days=${days}`),
        fetchJson(`${base}/v1/corrections/stats`),
        fetchJson(`${base}/v1/pools`),
      ]);
      return c.json({ analytics, corrections, pools });
    }
  );

  router.get(
    "/health",
    {
      id: "get-health",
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
        const r = await fetch(`${vlkrBase()}/health`, { signal: AbortSignal.timeout(5000) });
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
