/**
 * Sessions: one paired number each, with its state, its pace and its outbox to the API
 * ============================================================================
 *
 *   state     new → qr → connecting → open; logged_out when the phone unlinks; closed when it dropped and is
 *             reconnecting (or fatal, when it will not come back)
 *   pace      at most one message every MIN_GAP_MS per number, plus 1-3 s of "typing…" before a text: a
 *             second line of defence behind koe's own pace, because bursts are what get numbers banned
 *   restart   on boot every session folder with keys reconnects by itself
 *   events    queued per session and posted to the API in order (outbox.ts)
 */

import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import type { Connect, MediaStore, Outbound, SessionStatus, SidecarEvent, WaClient } from "./types.js";
import { HttpError } from "./types.js";

export interface SessionView {
  status: SessionStatus;
  qr: string | null;
  phone: string | null;
  name: string | null;
  detail: string | null;
}

export interface SessionsOptions {
  dataDir: string;
  connect: Connect;
  media: MediaStore;
  emit: (session: string, events: SidecarEvent[]) => void;
  /** Turns a QR string into a data URL the admin shows. */
  qrImage: (qr: string) => Promise<string>;
  minGapMs?: number;
  typingMs?: [number, number];
  reconnectMs?: (attempt: number) => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Session extends SessionView {
  id: string;
  client: WaClient | null;
  attempt: number;
  stopped: boolean;
  /** Sends run one after another; this is the tail of the chain. */
  chain: Promise<unknown>;
  lastSentAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export const SESSION_RE = /^[a-z0-9][a-z0-9-]{1,99}$/;

export class Sessions {
  private readonly all = new Map<string, Session>();
  private readonly minGap: number;
  private readonly typingMs: [number, number];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly backoff: (attempt: number) => number;

  constructor(private readonly opts: SessionsOptions) {
    this.minGap = opts.minGapMs ?? 2000;
    this.typingMs = opts.typingMs ?? [1000, 3000];
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.backoff = opts.reconnectMs ?? ((n) => Math.min(60_000, 2000 * 2 ** Math.min(n, 5)));
  }

  private dir(id: string) {
    return join(this.opts.dataDir, "sessions", id);
  }

  private check(id: string) {
    if (!SESSION_RE.test(id)) throw new HttpError(400, "invalid session id");
  }

  get size(): number {
    return [...this.all.values()].filter((s) => s.status === "open").length;
  }

  view(id: string): SessionView {
    this.check(id);
    const s = this.all.get(id);
    if (!s) return { status: "new", qr: null, phone: null, name: null, detail: null };
    return { status: s.status, qr: s.qr, phone: s.phone, name: s.name, detail: s.detail };
  }

  private emit(s: Session, detail?: { fatal?: boolean; detail?: string }) {
    this.opts.emit(s.id, [{ type: "connection", status: s.status, phone: s.phone, name: s.name, ...detail }]);
  }

  /** Starts (or restarts) a session; a session already open or connecting is left alone. */
  async start(id: string): Promise<SessionView> {
    this.check(id);
    let s = this.all.get(id);
    if (s && s.client && (s.status === "open" || s.status === "connecting" || s.status === "qr")) return this.view(id);
    if (!s) {
      s = { id, status: "new", qr: null, phone: null, name: null, detail: null, client: null, attempt: 0, stopped: false, chain: Promise.resolve(), lastSentAt: 0, timer: null };
      this.all.set(id, s);
    }
    s.stopped = false;
    await this.open(s);
    return this.view(id);
  }

  private async open(s: Session) {
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    s.status = "connecting";
    s.qr = null;
    await mkdir(this.dir(s.id), { recursive: true });
    s.client = await this.opts.connect(s.id, this.dir(s.id), {
      onQr: (qr) => {
        void this.opts.qrImage(qr).then((url) => {
          if (s.stopped) return;
          s.status = "qr";
          s.qr = url;
        });
      },
      onOpen: (me) => {
        s.status = "open";
        s.qr = null;
        s.detail = null;
        s.attempt = 0;
        s.phone = me.phone;
        s.name = me.name;
        this.emit(s);
      },
      onClose: (reason) => {
        s.client = null;
        s.qr = null;
        if (s.stopped) return;
        if (reason.loggedOut) {
          s.status = "logged_out";
          s.detail = reason.detail;
          this.emit(s, { detail: reason.detail });
          void rm(this.dir(s.id), { recursive: true, force: true });
          return;
        }
        s.status = "closed";
        s.detail = reason.detail;
        if (reason.fatal) {
          this.emit(s, { fatal: true, detail: reason.detail });
          return;
        }
        // Reconnect with the same keys; WhatsApp asks for it after pairing (515) and after network drops.
        s.timer = setTimeout(() => void this.open(s).catch((err) => (s.detail = String(err))), this.backoff(s.attempt++));
      },
      onEvents: (events) => this.opts.emit(s.id, events),
    }, this.opts.media);
  }

  private client(id: string): WaClient {
    this.check(id);
    const s = this.all.get(id);
    if (!s || s.status === "logged_out") throw new HttpError(410, "This number is not paired: pair it again", "logged_out");
    if (!s.client || s.status !== "open") throw new HttpError(409, `The session is ${s.status}: try again in a moment`, "not_open");
    return s.client;
  }

  async pairingCode(id: string, phone: string): Promise<string> {
    this.check(id);
    if (!/^\d{6,20}$/.test(phone)) throw new HttpError(400, "the phone must be digits with the country code");
    const s = this.all.get(id);
    if (!s?.client) await this.start(id);
    const c = this.all.get(id)?.client;
    if (!c) throw new HttpError(409, "The session could not start", "not_open");
    return c.pairingCode(phone);
  }

  /** One message out, paced: the queue of each number is a chain, so two calls never overlap. */
  send(id: string, message: Outbound): Promise<string> {
    this.check(id);
    const s = this.all.get(id);
    const run = async () => {
      const client = this.client(id);
      const wait = s ? s.lastSentAt + this.minGap - Date.now() : 0;
      if (wait > 0) await this.sleep(wait);
      if (message.kind === "text" && message.body) {
        await client.typing(message.to, true).catch(() => undefined);
        const [lo, hi] = this.typingMs;
        await this.sleep(Math.min(hi, lo + message.body.length * 30 + Math.random() * (hi - lo)));
      }
      try {
        return await this.client(id).send(message);
      } finally {
        if (s) s.lastSentAt = Date.now();
        void client.typing(message.to, false).catch(() => undefined);
      }
    };
    if (!s) return run();
    const next = s.chain.then(run, run);
    s.chain = next.catch(() => undefined);
    return next;
  }

  async read(id: string, to: string, ids: string[]) {
    await this.client(id).read(to, ids);
  }

  async typing(id: string, to: string) {
    await this.client(id).typing(to, true);
  }

  /** Unlinks the device on WhatsApp and deletes its keys. A session that was never open just forgets them. */
  async logout(id: string) {
    this.check(id);
    const s = this.all.get(id);
    if (s) {
      s.stopped = true;
      if (s.timer) clearTimeout(s.timer);
      try {
        if (s.client) await s.client.logout();
      } catch {
        /* already gone */
      }
      s.client?.close();
      this.all.delete(id);
    }
    await rm(this.dir(id), { recursive: true, force: true });
  }

  /** Reconnects every session that has keys on disk. */
  async restore(): Promise<string[]> {
    const root = join(this.opts.dataDir, "sessions");
    let names: string[] = [];
    try {
      names = await readdir(root);
    } catch {
      return [];
    }
    const started: string[] = [];
    for (const name of names) {
      if (!SESSION_RE.test(name)) continue;
      try {
        await stat(join(root, name, "creds.json"));
      } catch {
        continue;
      }
      await this.start(name).catch(() => undefined);
      started.push(name);
    }
    return started;
  }

  close() {
    for (const s of this.all.values()) {
      s.stopped = true;
      if (s.timer) clearTimeout(s.timer);
      s.client?.close();
    }
  }
}
