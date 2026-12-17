/**
 * The sidecar without WhatsApp: a fake client stands in for Baileys, a fake API receives the events.
 * Run with `npm test` (compiles, then node --test).
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { createHandler, outboundOf } from "../src/app.js";
import { DiskMedia } from "../src/media.js";
import { Outbox, sign } from "../src/outbox.js";
import { Sessions } from "../src/sessions.js";
import type { ClientHandlers, Connect, Outbound, SidecarEvent } from "../src/types.js";

const TOKEN = "t".repeat(40);

interface Fake {
  handlers: ClientHandlers;
  sent: Outbound[];
  typing: Array<[string, boolean]>;
  loggedOut: boolean;
  fail?: Error;
}

let dir: string;
let server: Server;
let base: string;
const fakes = new Map<string, Fake>();
const emitted: Array<[string, SidecarEvent[]]> = [];
let sessions: Sessions;
let media: DiskMedia;

const connect: Connect = async (session, _dir, handlers) => {
  const fake: Fake = { handlers, sent: [], typing: [], loggedOut: false };
  fakes.set(session, fake);
  return {
    async send(o) {
      if (fake.fail) throw fake.fail;
      fake.sent.push(o);
      return `OUT${fake.sent.length}`;
    },
    async read() {},
    async typing(to, on) {
      fake.typing.push([to, on]);
    },
    async pairingCode() {
      return "ABCD1234";
    },
    async logout() {
      fake.loggedOut = true;
    },
    close() {},
  };
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "koe-baileys-"));
  media = new DiskMedia(dir);
  sessions = new Sessions({
    dataDir: dir,
    connect,
    media,
    emit: (s, e) => void emitted.push([s, e]),
    qrImage: async (qr) => `data:image/png;base64,${Buffer.from(qr).toString("base64")}`,
    minGapMs: 0,
    typingMs: [0, 0],
    sleep: async () => {},
    reconnectMs: () => 5,
  });
  server = createServer(createHandler({ token: TOKEN, sessions, media }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  sessions.close();
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

const call = (method: string, path: string, body?: unknown, token = TOKEN) =>
  fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }) as Promise<
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tests read loose JSON
    Omit<Response, "json"> & { json(): Promise<any> }
  >;

const tick = () => new Promise((r) => setTimeout(r, 20));

test("every route but the liveness probe needs the token", async () => {
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  assert.equal((await call("GET", "/health", undefined, "x".repeat(40))).status, 401);
  const health = await (await call("GET", "/health")).json();
  assert.equal(health.ok, true);
});

test("a session id is validated", async () => {
  assert.equal((await call("GET", "/sessions/..%2Fetc")).status, 400);
  assert.equal((await call("GET", "/sessions/UPPER")).status, 400);
  assert.equal((await call("GET", "/sessions/..%2F..%2Fsessions%2Fx/media/" + "0".repeat(32))).status, 400);
});

test("pairing: QR, then open, then a connection event for the API", async () => {
  const id = "whatsapp-web-a1";
  const started = await (await call("POST", `/sessions/${id}/start`, {})).json();
  assert.equal(started.status, "connecting");
  fakes.get(id)!.handlers.onQr("2@abc");
  await tick();
  const qr = await (await call("GET", `/sessions/${id}`)).json();
  assert.equal(qr.status, "qr");
  assert.match(qr.qr, /^data:image\/png;base64,/);

  fakes.get(id)!.handlers.onOpen({ phone: "50760001111", name: "Shop" });
  const open = await (await call("GET", `/sessions/${id}`)).json();
  assert.deepEqual([open.status, open.phone, open.qr], ["open", "50760001111", null]);
  const conn = emitted.find(([s, e]) => s === id && e[0]?.type === "connection");
  assert.ok(conn);
  assert.equal((conn[1][0] as { status: string }).status, "open");

  const code = await (await call("POST", `/sessions/${id}/pairing-code`, { phone: "+507 6000-1111" })).json();
  assert.equal(code.code, "ABCD1234");
});

test("sending: validated, typing first for text, one id back", async () => {
  const id = "whatsapp-web-a1";
  const bad = await call("POST", `/sessions/${id}/messages`, { to: "50760002222", kind: "template" });
  assert.equal(bad.status, 422);
  assert.equal((await bad.json()).code, "unsupported");
  assert.equal((await call("POST", `/sessions/${id}/messages`, { to: "not-a-phone", kind: "text", body: "x" })).status, 400);
  assert.equal((await call("POST", `/sessions/${id}/messages`, { to: "50760002222", kind: "image", media: { url: "file:///etc/passwd" } })).status, 400);

  const ok = await (await call("POST", `/sessions/${id}/messages`, { to: "50760002222", kind: "text", body: "hola" })).json();
  assert.match(ok.id, /^OUT\d+$/);
  const fake = fakes.get(id)!;
  assert.deepEqual(fake.typing.slice(0, 2), [["50760002222", true], ["50760002222", false]]);
  assert.equal(fake.sent.at(-1)!.body, "hola");
});

test("sends of one number never overlap", async () => {
  const id = "whatsapp-web-a1";
  const order: string[] = [];
  const fake = fakes.get(id)!;
  const orig = fake.sent.push.bind(fake.sent);
  fake.sent.push = (...items: Outbound[]) => {
    order.push(items[0]!.body ?? "");
    return orig(...items);
  };
  await Promise.all(["1", "2", "3"].map((b) => sessions.send(id, { to: "50760002222", kind: "text", body: b })));
  assert.deepEqual(order, ["1", "2", "3"]);
});

test("a session not open answers 409 (koe retries); an unpaired one 410 logged_out (koe breaks the channel)", async () => {
  const r = await call("POST", `/sessions/whatsapp-web-never/messages`, { to: "50760002222", kind: "text", body: "x" });
  assert.equal(r.status, 410);
  assert.equal((await r.json()).code, "logged_out");

  const id = "whatsapp-web-b2";
  await call("POST", `/sessions/${id}/start`, {});
  const r2 = await call("POST", `/sessions/${id}/messages`, { to: "50760002222", kind: "text", body: "x" });
  assert.equal(r2.status, 409);
});

test("a drop reconnects by itself; a logout from the phone deletes the keys and tells the API", async () => {
  const id = "whatsapp-web-c3";
  await call("POST", `/sessions/${id}/start`, {});
  const first = fakes.get(id)!;
  first.handlers.onOpen({ phone: "50760003333", name: null });
  first.handlers.onClose({ loggedOut: false, fatal: false, detail: "restart required" });
  assert.equal((await (await call("GET", `/sessions/${id}`)).json()).status, "closed");
  await tick();
  assert.notEqual(fakes.get(id), first, "a new client was connected");

  fakes.get(id)!.handlers.onClose({ loggedOut: true, fatal: false, detail: "logged out" });
  await tick();
  assert.equal((await (await call("GET", `/sessions/${id}`)).json()).status, "logged_out");
  await assert.rejects(stat(join(dir, "sessions", id)));
  const last = emitted.filter(([s]) => s === id).at(-1)!;
  assert.equal((last[1][0] as { status: string }).status, "logged_out");
});

test("a fatal close (banned) stops and is reported as fatal", async () => {
  const id = "whatsapp-web-d4";
  await call("POST", `/sessions/${id}/start`, {});
  const fake = fakes.get(id)!;
  fake.handlers.onClose({ loggedOut: false, fatal: true, detail: "WhatsApp refused this number (403)" });
  await tick();
  assert.equal(fakes.get(id), fake, "no reconnect");
  const last = emitted.filter(([s]) => s === id).at(-1)!;
  assert.equal((last[1][0] as { fatal?: boolean }).fatal, true);
});

test("logout unlinks on WhatsApp and forgets the session", async () => {
  const id = "whatsapp-web-a1";
  const fake = fakes.get(id)!;
  assert.equal((await call("POST", `/sessions/${id}/logout`, {})).status, 200);
  assert.equal(fake.loggedOut, true);
  assert.equal((await (await call("GET", `/sessions/${id}`)).json()).status, "new");
});

test("received files are served by ref, and only by a well-formed one", async () => {
  const ref = await media.put("whatsapp-web-e5", Buffer.from("img"), "image/jpeg");
  const r = await call("GET", `/sessions/whatsapp-web-e5/media/${ref}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/jpeg");
  assert.equal(Buffer.from(await r.arrayBuffer()).toString(), "img");
  assert.equal((await call("GET", `/sessions/whatsapp-web-e5/media/..%2F..%2Fcreds.json`)).status, 400);
  assert.equal((await call("GET", `/sessions/whatsapp-web-e5/media/${"0".repeat(32)}`)).status, 404);
});

test("outboundOf keeps only what WhatsApp Web can send", () => {
  assert.equal(outboundOf({ to: "123456@lid", kind: "text", body: "x" }).to, "123456@lid");
  assert.throws(() => outboundOf({ to: "5076000", kind: "interactive" }), /cannot send/);
});

test("the outbox signs each batch, keeps the order per session, and retries a 5xx with the same id", async () => {
  const seen: Array<{ body: string; ts: string; sig: string }> = [];
  let failFirst = true;
  const outbox = new Outbox({
    url: "http://api",
    token: TOKEN,
    sleep: async () => {},
    log: () => {},
    fetch: async (_url, init) => {
      const h = init.headers as Record<string, string>;
      seen.push({ body: String(init.body), ts: h["x-koe-baileys-timestamp"]!, sig: h["x-koe-baileys-signature"]! });
      if (failFirst) {
        failFirst = false;
        return new Response("", { status: 503 });
      }
      return new Response("{}", { status: 200 });
    },
  });
  void outbox.push("s1", [{ type: "status", id: "A", status: "sent", timestamp: 1 }]);
  void outbox.push("s1", [{ type: "status", id: "B", status: "sent", timestamp: 2 }]);
  await outbox.drain();
  assert.equal(seen.length, 3);
  const ids = seen.map((s) => JSON.parse(s.body).id);
  assert.equal(ids[0], ids[1], "the retry keeps its id");
  assert.deepEqual(seen.map((s) => JSON.parse(s.body).events[0].id), ["A", "A", "B"]);
  for (const s of seen) {
    assert.equal(s.sig, sign(s.body, s.ts, TOKEN));
    assert.equal(s.sig, `sha256=${createHmac("sha256", TOKEN).update(`${s.ts}.${s.body}`).digest("hex")}`);
  }
});

test("the outbox does not retry a 4xx", async () => {
  let calls = 0;
  const outbox = new Outbox({ url: "http://api", token: TOKEN, sleep: async () => {}, log: () => {}, fetch: async () => (calls++, new Response("", { status: 401 })) });
  await outbox.push("s1", [{ type: "status", id: "A", status: "sent", timestamp: 1 }]);
  assert.equal(calls, 1);
});
