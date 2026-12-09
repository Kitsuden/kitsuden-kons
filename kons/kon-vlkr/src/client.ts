/**
 * kon-vlkr — talking to the vlkr server from the kon's own code (not the proxy)
 *
 * Every call takes the connection (src/connection.ts): where vlkr is, its key, the optional webhook
 * and the retention for originals. Nothing here reads the environment.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { keyHeaders, type VlkrConnection } from "./connection";

/** vlkr job ids (32-char hex). Nothing that forms another route. */
export const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** vlkr's `metadata`: a flat object of short values, echoed back unread. */
export type Metadata = Record<string, string | number | boolean | null>;

export class VlkrError extends Error {
  constructor(
    message: string,
    readonly status: number | null
  ) {
    super(message);
    this.name = "VlkrError";
  }
  /** A 4xx other than 408/429: sending it again will not help. */
  get permanent(): boolean {
    return this.status !== null && this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

export interface SubmitInput {
  bytes: Buffer | Uint8Array;
  filename: string;
  mime: string;
  documentType?: string | null;
  metadata?: Metadata;
  /** vlkr answers the same job for the same key: a retried submission does not read twice. */
  idempotencyKey?: string;
}

/** What every job the kon sends carries: the webhook (if on) and the retention for the original. */
export function jobOptions(conn: VlkrConnection): { fields: Record<string, string>; headers: Record<string, string> } {
  const fields: Record<string, string> = {};
  const headers: Record<string, string> = {};
  if (conn.callback) {
    fields.callback_url = conn.callback.url;
    // A header, never the URL or the form: it must not end up in a log.
    headers["x-vlkr-callback-secret"] = conn.callback.secret;
  }
  if (conn.retentionDays > 0) fields.input_retention_days = String(conn.retentionDays);
  return { fields, headers };
}

/** `POST /v1/jobs` (queued: answers at once). */
export async function submitToVlkr(conn: VlkrConnection, input: SubmitInput): Promise<{ job_id: string; state: string }> {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(input.bytes)], { type: input.mime || "application/octet-stream" }), input.filename || "document");
  if (input.documentType) form.set("document_type", input.documentType);
  const options = jobOptions(conn);
  for (const [k, v] of Object.entries(options.fields)) form.set(k, v);
  if (input.metadata && Object.keys(input.metadata).length) form.set("metadata", JSON.stringify(input.metadata));
  const headers: Record<string, string> = { ...keyHeaders(conn), ...options.headers };
  if (input.idempotencyKey) headers["idempotency-key"] = input.idempotencyKey;
  let r: Response;
  try {
    r = await fetch(`${conn.base}/v1/jobs`, { method: "POST", body: form, headers, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new VlkrError(`vlkr unreachable: ${String(e)}`, null);
  }
  const text = await r.text();
  if (!r.ok) throw new VlkrError(`vlkr answered ${r.status}: ${text.slice(0, 300)}`, r.status);
  const body = JSON.parse(text) as { job_id?: unknown; state?: unknown };
  if (typeof body.job_id !== "string" || !JOB_ID.test(body.job_id)) throw new VlkrError("vlkr answered without a job id", r.status);
  return { job_id: body.job_id, state: typeof body.state === "string" ? body.state : "pending" };
}

/** `GET /v1/jobs/{id}`: the job, its result, its review and `fields_final`. Null when vlkr does not know it. */
export async function fetchJob(conn: VlkrConnection, jobId: string): Promise<Record<string, unknown> | null> {
  if (!JOB_ID.test(jobId)) return null;
  let r: Response;
  try {
    r = await fetch(`${conn.base}/v1/jobs/${jobId}`, { headers: keyHeaders(conn), signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new VlkrError(`vlkr unreachable: ${String(e)}`, null);
  }
  if (r.status === 404) return null;
  if (!r.ok) throw new VlkrError(`vlkr answered ${r.status}`, r.status);
  return (await r.json()) as Record<string, unknown>;
}

/** `x-vlkr-signature: sha256=<hex hmac of the raw body>`, compared in constant time. */
export function verifySignature(raw: string, header: string | undefined | null, secret: string | undefined | null): boolean {
  if (!secret || !header) return false;
  const given = header.trim();
  if (!given.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(raw, "utf8").digest("hex")}`;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Signs a body as vlkr does (for tests and for whoever simulates vlkr). */
export function signBody(raw: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(raw, "utf8").digest("hex")}`;
}
