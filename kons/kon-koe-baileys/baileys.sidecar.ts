/**
 * The sidecar: where the WhatsApp Web sessions live
 * ============================================================================
 *
 * Baileys keeps a WebSocket open to WhatsApp per paired number and its keys on disk. That does not belong
 * in the API process (it restarts, it scales to several replicas, and a crash in an unofficial client must
 * not take the inbox down), so it runs in `sidecar/` and this module is its client.
 *
 *   API → sidecar   `Authorization: Bearer KOE_BAILEYS_TOKEN`
 *     POST /sessions/:session/start          begin pairing (QR) or reconnect with the stored keys
 *     POST /sessions/:session/pairing-code   { phone } → an 8-character code to type on the phone instead
 *     GET  /sessions/:session                { status, qr (data URL), phone, name, detail }
 *     POST /sessions/:session/logout         unpair and delete the keys
 *     POST /sessions/:session/messages       one outbound message → { id }
 *     POST /sessions/:session/read           { to, ids }
 *     POST /sessions/:session/typing         { to }
 *     GET  /sessions/:session/media/:ref     the bytes of a file a contact sent
 *
 *   sidecar → API   POST /api/koe-baileys/events, signed: `x-koe-baileys-signature: sha256=<hex>` is the
 *                   HMAC-SHA256 of `<timestamp>.<raw body>` with the same token, and
 *                   `x-koe-baileys-timestamp` must be within five minutes.
 *
 * Settings: `KOE_BAILEYS_URL` (the sidecar's base URL) and `KOE_BAILEYS_TOKEN` (at least 32 characters).
 * Without them the channel is registered but every call says how to set it up.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { KoeChannelError } from "@kitsuden/kon-koe";

export interface SidecarConfig {
  url: string;
  token: string;
}

let override: SidecarConfig | null | undefined;

/** Tests set the sidecar without touching the environment; `undefined` goes back to the environment. */
export function setSidecarConfig(config: SidecarConfig | null | undefined): void {
  override = config;
}

export function sidecarConfig(): SidecarConfig | null {
  if (override !== undefined) return override;
  const url = process.env.KOE_BAILEYS_URL?.trim();
  const token = process.env.KOE_BAILEYS_TOKEN?.trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ""), token };
}

export const NOT_CONFIGURED = "The WhatsApp (QR) sidecar is not configured: set KOE_BAILEYS_URL and KOE_BAILEYS_TOKEN in the API";

/** Tests replace the network. */
type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetch = (input, init) => fetch(input, init);
export function setSidecarFetch(fn: Fetch | null): void {
  fetcher = fn ?? ((input, init) => fetch(input, init));
}

export type SessionStatus = "new" | "qr" | "connecting" | "open" | "logged_out" | "closed";

export interface SessionState {
  status: SessionStatus;
  /** A data URL of the QR to scan, while `status` is `qr`. */
  qr?: string | null;
  /** The paired number, digits only. */
  phone?: string | null;
  /** The WhatsApp profile name of the paired number. */
  name?: string | null;
  detail?: string | null;
}

const TIMEOUT_MS = 20_000;

/**
 * One call to the sidecar. Its answers become KoeChannelErrors that tell koe's delivery what to do:
 * 409 (session not open: reconnecting) and 5xx retry, 401/410 (logged out) break the channel, other 4xx fail
 * the message.
 */
export async function sidecar<T = Record<string, unknown>>(method: string, path: string, body?: unknown, raw = false): Promise<T> {
  const config = sidecarConfig();
  if (!config) throw new KoeChannelError(NOT_CONFIGURED, "not_configured", false, false);
  let res: Response;
  try {
    res = await fetcher(`${config.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${config.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new KoeChannelError(`The WhatsApp (QR) sidecar did not answer: ${err instanceof Error ? err.message : String(err)}`, "sidecar_unreachable", true, false);
  }
  if (res.ok) return (raw ? Buffer.from(await res.arrayBuffer()) : await res.json()) as T;
  let message = `sidecar answered ${res.status}`;
  let code = `sidecar_${res.status}`;
  try {
    const e = (await res.json()) as { error?: string; code?: string };
    if (e.error) message = e.error;
    if (e.code) code = e.code;
  } catch {
    /* not JSON */
  }
  if (res.status === 401 && code === "sidecar_401") throw new KoeChannelError("The API's KOE_BAILEYS_TOKEN does not match the sidecar's", "sidecar_token", false, false);
  if (res.status === 410 || code === "logged_out") throw new KoeChannelError(message, "logged_out", false, true);
  if (res.status === 409 || res.status >= 500 || res.status === 429) throw new KoeChannelError(message, code, true, false);
  throw new KoeChannelError(message, code, false, false);
}

export const sessionPath = (session: string) => `/sessions/${encodeURIComponent(session)}`;

// ── Signed events from the sidecar ──────────────────────────────────────────

export const SIGNATURE_HEADER = "x-koe-baileys-signature";
export const TIMESTAMP_HEADER = "x-koe-baileys-timestamp";
const SKEW_MS = 5 * 60_000;

export function signEvents(raw: string, timestamp: string, token: string): string {
  return `sha256=${createHmac("sha256", token).update(`${timestamp}.${raw}`).digest("hex")}`;
}

/** Whether a body came from our sidecar, recently. Constant-time; a missing header or config is false. */
export function verifyEvents(raw: string, signature: string | undefined, timestamp: string | undefined, now = Date.now()): boolean {
  const config = sidecarConfig();
  if (!config || !signature || !timestamp || !/^\d{10,16}$/.test(timestamp)) return false;
  const at = Number(timestamp.length > 11 ? timestamp : `${timestamp}000`);
  if (Math.abs(now - at) > SKEW_MS) return false;
  const expected = Buffer.from(signEvents(raw, timestamp, config.token));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
