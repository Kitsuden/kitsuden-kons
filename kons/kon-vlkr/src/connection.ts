/**
 * kon-vlkr — the connection to vlkr: where it is, its key, the optional webhook, the retention
 * ============================================================================
 *
 * Set from the admin panel (operations `get-connection`, `save-connection`, `check-connection`),
 * stored in `vlkr_settings` (one row). The key and the webhook secret are SEALED with the host's
 * secrets key (`ctx.secrets`): the database, a backup and the explorer never show them, and every
 * opening is audited. Nothing is required: each value falls back to the environment, then to a default.
 *
 *   where      settings.url  → VLKR_URL  → http://vlkr:8015
 *   key        settings.api_secret (sealed)  → VLKR_API_KEY  → none
 *   webhook    off by default: the kon follows its own jobs (src/sync.ts, `followJob`). On, vlkr
 *              calls `callback_url` (settings.callback_url, else the site's API address +
 *              /api/vlkr/webhook) and signs with a secret THIS kon generated and sends with each job
 *              (header x-vlkr-callback-secret): nothing to copy into vlkr. Older setups:
 *              VLKR_CALLBACK_URL + VLKR_WEBHOOK_SECRET still work.
 *   retention  days vlkr keeps the original once a job is done, sent with each job
 *              (`input_retention_days`): settings, else the grimoire's konConfig, else 30. 0 = do
 *              not send (vlkr's own VLKR_INPUT_RETENTION_DAYS applies).
 *
 * Resolved values are kept a minute per process: opening a sealed value is audited, and the proxy
 * calls vlkr on every Studio request. Saving forgets them at once.
 */
import { randomBytes } from "node:crypto";

import { AppError, asSystem } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { eq } from "drizzle-orm";

import { KON_ID } from "./operations";
import { vlkrSettings, type SealedValue, type VlkrSettings } from "./schema";

const DEFAULT_URL = "http://vlkr:8015";
export const DEFAULT_RETENTION_DAYS = 30;
const CACHE_MS = 60_000;

export interface VlkrConnection {
  /** vlkr's address, no trailing slash. */
  base: string;
  apiKey: string | null;
  /** Where vlkr calls back, and the secret it signs with; null = the kon follows its jobs itself. */
  callback: { url: string; secret: string } | null;
  /** Days vlkr keeps the original once done; 0 = not sent. */
  retentionDays: number;
  /** Where each value came from (for the admin screen; never the value). */
  source: { url: "settings" | "env" | "default"; key: "settings" | "env" | "none"; webhook: "settings" | "env" | "off" };
}

interface SecretsBattery {
  seal(konId: string, plaintext: string): SealedValue;
  open(konId: string, sealed: SealedValue, access: { purpose: string; subject?: string }): Promise<string>;
}

const secretsOf = (ctx: KonContext): SecretsBattery | null => (ctx as unknown as { secrets?: SecretsBattery }).secrets ?? null;

/** Seals a value for `vlkr_settings`. Without the host's secrets key there is nowhere safe to keep it. */
export function sealSecret(ctx: KonContext, plaintext: string): SealedValue {
  const secrets = secretsOf(ctx);
  if (!secrets) throw AppError.conflict("This Kitsuden has no secrets key (KITSUDEN_SECRETS_KEY): the key cannot be stored. Set VLKR_API_KEY instead.");
  return secrets.seal(KON_ID, plaintext);
}

async function openSecret(ctx: KonContext, sealed: SealedValue | null, purpose: string): Promise<string | null> {
  if (!sealed) return null;
  const secrets = secretsOf(ctx);
  if (!secrets) {
    ctx.logger.warn("vlkr: a sealed value is stored but this Kitsuden has no secrets key to open it", { purpose });
    return null;
  }
  try {
    return await secrets.open(KON_ID, sealed, { purpose, subject: "vlkr_settings:1" });
  } catch (e) {
    ctx.logger.error("vlkr: a sealed value could not be opened", { purpose, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle instance of the host
type Db = any;

/** The settings row, or null when the table is not there yet (not migrated, a test without it). */
export async function loadSettings(ctx: KonContext): Promise<VlkrSettings | null> {
  try {
    const db = ctx.db.instance as Db;
    const [row] = (await asSystem(() => db.select().from(vlkrSettings).where(eq(vlkrSettings.id, 1)).limit(1))) as VlkrSettings[];
    return row ?? null;
  } catch {
    return null;
  }
}

/** The address without its trailing slashes. A loop, not `/\/+$/`: that regex is quadratic on a long run of `/`. */
export function trimSlash(u: string): string {
  let end = u.length;
  while (end > 0 && u.charCodeAt(end - 1) === 47) end--;
  return u.slice(0, end);
}
const env = (name: string) => process.env[name]?.trim() || null;

/** The site's API address + the webhook route (the origin kon-newsletter and kon-broadcast also use). */
export function defaultCallbackUrl(ctx: KonContext): string | null {
  const site = (ctx.config as { siteUrl?: string } | undefined)?.siteUrl?.trim();
  return site ? `${trimSlash(site)}/api/vlkr/webhook` : null;
}

function retentionFrom(ctx: KonContext, row: VlkrSettings | null): number {
  if (row) return row.inputRetentionDays;
  const fromGrimoire = (ctx as unknown as { konConfig?: Record<string, Record<string, unknown>> }).konConfig?.[KON_ID]?.inputRetentionDays;
  if (typeof fromGrimoire === "number" && Number.isInteger(fromGrimoire) && fromGrimoire >= 0 && fromGrimoire <= 3650) return fromGrimoire;
  return DEFAULT_RETENTION_DAYS;
}

const cache = new WeakMap<object, { value: VlkrConnection; until: number }>();
let generation = 0;
const generationOf = new WeakMap<object, number>();

/** Forgets the resolved connection (after saving the settings). */
export function forgetConnection(): void {
  generation++;
}

async function resolve(ctx: KonContext): Promise<VlkrConnection> {
  const row = await loadSettings(ctx);
  const settingsKey = row?.apiSecret ? await openSecret(ctx, row.apiSecret, "call-vlkr") : null;
  const envKey = env("VLKR_API_KEY");

  let callback: VlkrConnection["callback"] = null;
  let webhook: VlkrConnection["source"]["webhook"] = "off";
  if (row?.webhookEnabled) {
    const url = row.callbackUrl?.trim() || defaultCallbackUrl(ctx);
    const secret = await openSecret(ctx, row.webhookSecret, "sign-vlkr-webhook");
    if (url && secret) {
      callback = { url, secret };
      webhook = "settings";
    }
  } else if (env("VLKR_CALLBACK_URL") && env("VLKR_WEBHOOK_SECRET")) {
    callback = { url: env("VLKR_CALLBACK_URL")!, secret: env("VLKR_WEBHOOK_SECRET")! };
    webhook = "env";
  }

  return {
    base: trimSlash(row?.url?.trim() || env("VLKR_URL") || DEFAULT_URL),
    apiKey: settingsKey ?? envKey,
    callback,
    retentionDays: retentionFrom(ctx, row),
    source: {
      url: row?.url?.trim() ? "settings" : env("VLKR_URL") ? "env" : "default",
      key: settingsKey ? "settings" : envKey ? "env" : "none",
      webhook,
    },
  };
}

/** The connection to use now (kept a minute; `forgetConnection()` after a change). */
export async function connectionOf(ctx: KonContext): Promise<VlkrConnection> {
  const holder = ctx as unknown as object;
  const hit = cache.get(holder);
  if (hit && hit.until > Date.now() && generationOf.get(holder) === generation) return hit.value;
  const value = await resolve(ctx);
  cache.set(holder, { value, until: Date.now() + CACHE_MS });
  generationOf.set(holder, generation);
  return value;
}

/** The secrets a webhook may be signed with: this kon's own and, for older setups, VLKR_WEBHOOK_SECRET. */
export async function webhookSecrets(ctx: KonContext): Promise<string[]> {
  const conn = await connectionOf(ctx);
  const out = new Set<string>();
  if (conn.callback) out.add(conn.callback.secret);
  const legacy = env("VLKR_WEBHOOK_SECRET");
  if (legacy) out.add(legacy);
  return [...out];
}

/** A new webhook secret: 32 random bytes. */
export function newWebhookSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** An address vlkr may be at: http(s), no credentials, no query or fragment. Null = fine. */
export function badVlkrUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "not a URL";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "must be http or https";
  if (u.username || u.password) return "must not carry credentials";
  if (u.search || u.hash) return "no query or fragment";
  return null;
}

/** Headers with vlkr's key, when there is one. */
export function keyHeaders(conn: VlkrConnection): Record<string, string> {
  return conn.apiKey ? { "x-api-key": conn.apiKey } : {};
}
