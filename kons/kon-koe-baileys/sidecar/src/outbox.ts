/**
 * Events to the API, signed and in order
 * ============================================================================
 *
 * Each batch is POSTed to `<API>/api/koe-baileys/events` with
 *   x-koe-baileys-timestamp   seconds since the epoch
 *   x-koe-baileys-signature   sha256=<hex HMAC-SHA256 of "<timestamp>.<body>" with the shared token>
 * and an `id` koe uses to store it once. A batch that fails is retried with backoff and keeps its id, so a
 * retry that did arrive the first time is a duplicate koe drops. Batches of one session go in order; the
 * outbox holds at most MAX_PENDING per session in memory (a sidecar restart loses what was not delivered:
 * WhatsApp delivers it again on the next connection only if it was never acknowledged).
 */

import { createHmac, randomUUID } from "node:crypto";

import type { SidecarEvent } from "./types.js";

export interface OutboxOptions {
  url: string;
  token: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  retryMs?: (attempt: number) => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

const MAX_PENDING = 1000;
const MAX_ATTEMPTS = 12;

export function sign(body: string, timestamp: string, token: string): string {
  return `sha256=${createHmac("sha256", token).update(`${timestamp}.${body}`).digest("hex")}`;
}

export class Outbox {
  private readonly chains = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, number>();
  private readonly fetcher: (url: string, init: RequestInit) => Promise<Response>;
  private readonly retryMs: (n: number) => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: OutboxOptions) {
    this.fetcher = opts.fetch ?? ((u, i) => fetch(u, i));
    this.retryMs = opts.retryMs ?? ((n) => Math.min(60_000, 1000 * 2 ** n));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = opts.log ?? ((m) => console.log(m));
  }

  push(session: string, events: SidecarEvent[]): Promise<void> {
    if (!events.length) return Promise.resolve();
    const count = this.pending.get(session) ?? 0;
    if (count >= MAX_PENDING) {
      this.log(`outbox ${session}: ${count} batches waiting, dropping one`);
      return Promise.resolve();
    }
    this.pending.set(session, count + 1);
    const body = JSON.stringify({ session, id: randomUUID(), events });
    const run = () => this.deliver(session, body).finally(() => this.pending.set(session, (this.pending.get(session) ?? 1) - 1));
    const next = (this.chains.get(session) ?? Promise.resolve()).then(run, run);
    this.chains.set(session, next);
    return next;
  }

  private async deliver(session: string, body: string) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const ts = String(Math.floor(Date.now() / 1000));
      try {
        const res = await this.fetcher(`${this.opts.url}/api/koe-baileys/events`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-koe-baileys-timestamp": ts, "x-koe-baileys-signature": sign(body, ts, this.opts.token) },
          body,
          signal: AbortSignal.timeout(15_000),
        });
        if (res.ok) return;
        // 4xx other than 429 will not get better by retrying (a wrong token, a malformed batch).
        if (res.status !== 429 && res.status < 500) {
          this.log(`outbox ${session}: the API refused a batch (${res.status})`);
          return;
        }
      } catch (err) {
        this.log(`outbox ${session}: ${err instanceof Error ? err.message : String(err)}`);
      }
      await this.sleep(this.retryMs(attempt));
    }
    this.log(`outbox ${session}: gave up on a batch after ${MAX_ATTEMPTS} attempts`);
  }

  /** Resolves when everything queued so far was delivered or given up. */
  async drain() {
    await Promise.all([...this.chains.values()]);
  }
}
