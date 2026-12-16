/**
 * kon-koe-baileys: WhatsApp paired by QR as a koe channel
 * ============================================================================
 *
 * koe's real routes and inbound job on PGlite, the kon's router on the same host, and a fake sidecar in
 * place of the network. What it pins: the `whatsapp-web` kind is registered with koe's limits (no
 * campaigns, templates or writing first; a 24 h window for automated authors; half a message a second);
 * the events route takes only bodies signed with the shared token, recently; messages from the sidecar
 * become koe conversations, and a phone number joins the same person's WhatsApp Cloud API contact while a
 * LID does not; statuses update the message; the connection state reaches the channel; a reply goes out
 * through the sidecar; the sidecar's answers retry or break the channel; the pairing routes are admins'
 * and only for an existing whatsapp-web channel; disconnecting in koe logs the session out.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  activateBaileys,
  adapter,
  createKonKoeBaileys,
  deactivateBaileys,
  parse,
  setSidecarConfig,
  setSidecarFetch,
  signEvents,
  verifyEvents,
} from "../../kons/kon-koe-baileys";
import { checkWindow } from "../../kons/kon-koe/koe.window";

import { koeBench, waBody, waText } from "./helpers/koe-bench";
import { ACTORS } from "./helpers/safe-kons-bench";

const TOKEN = "s".repeat(40);
const KIND = "whatsapp-web";
const HOUR = 3_600_000;

describe("parse", () => {
  it("keeps the session's messages and statuses, and drops what is not a sender it can trust", () => {
    const events = parse({
      session: "whatsapp-web-x",
      events: [
        { type: "message", id: "A", from: "50760001111", timestamp: 1765700000, kind: "text", body: "hola", name: "Ana" },
        { type: "message", id: "B", from: "123456789@lid", timestamp: 1765700000, kind: "image", media: { ref: "r1", kind: "image", mime: "image/jpeg" } },
        { type: "message", id: "C", from: "120363@g.us", kind: "text", body: "a group" },
        { type: "message", from: "50760001111", kind: "text" },
        { type: "message", id: "D", from: "50760001111", kind: "poll" },
        { type: "status", id: "OUT1", status: "read", timestamp: 1765700001 },
        { type: "status", id: "OUT2", status: "weird" },
        { type: "connection", status: "open" },
      ],
    });
    expect(events.map((e) => e.externalMessageId)).toEqual(["A", "B", "D", "OUT1"]);
    expect(events.every((e) => e.channelKind === KIND && e.channelExternalId === "whatsapp-web-x")).toBe(true);
    const [a, b, d] = events as Array<Record<string, any>>;
    expect(a).toMatchObject({ contactExternalId: "50760001111", profile: { name: "Ana", phone: "50760001111" }, body: "hola" });
    expect(b).toMatchObject({ contactExternalId: "123456789@lid", kind: "image", media: { ref: "r1" } });
    expect(b!.profile.phone).toBeUndefined();
    expect(d!.kind).toBe("unsupported");
    expect(parse({ events: [] })).toEqual([]);
    expect(parse(null)).toEqual([]);
  });
});

describe("signatures", () => {
  beforeAll(() => setSidecarConfig({ url: "http://sidecar.test", token: TOKEN }));
  afterAll(() => setSidecarConfig(undefined));

  it("takes a fresh signature over the exact body, and nothing else", () => {
    const raw = '{"session":"s","events":[]}';
    const now = Date.now();
    const ts = String(Math.floor(now / 1000));
    const sig = signEvents(raw, ts, TOKEN);
    expect(verifyEvents(raw, sig, ts, now)).toBe(true);
    expect(verifyEvents(raw + " ", sig, ts, now)).toBe(false);
    expect(verifyEvents(raw, signEvents(raw, ts, "x".repeat(40)), ts, now)).toBe(false);
    expect(verifyEvents(raw, sig, ts, now + 6 * 60_000)).toBe(false);
    expect(verifyEvents(raw, undefined, ts, now)).toBe(false);
    setSidecarConfig(null);
    expect(verifyEvents(raw, sig, ts, now)).toBe(false);
    setSidecarConfig({ url: "http://sidecar.test", token: TOKEN });
  });
});

describe("the whatsapp-web channel", () => {
  let k: Awaited<ReturnType<typeof koeBench>>;
  let b: ReturnType<Awaited<ReturnType<typeof koeBench>>["mount"]>;
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let answer: (method: string, path: string) => { status: number; body: unknown } = () => ({ status: 200, body: {} });
  let session: string;
  let channelId: string;
  const json = async (res: Response): Promise<any> => res.json();

  /** POSTs a batch as the sidecar would. */
  function events(body: unknown, opts: { token?: string; ts?: number } = {}) {
    const raw = JSON.stringify(body);
    const ts = String(Math.floor((opts.ts ?? Date.now()) / 1000));
    return b("anon", "POST", "/events", raw, {
      "content-type": "application/json",
      "x-koe-baileys-timestamp": ts,
      "x-koe-baileys-signature": signEvents(raw, ts, opts.token ?? TOKEN),
    });
  }

  beforeAll(async () => {
    k = await koeBench();
    setSidecarConfig({ url: "http://sidecar.test", token: TOKEN });
    setSidecarFetch(async (input, init) => {
      const url = new URL(String(input));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method: String(init?.method ?? "GET"), path: url.pathname, body });
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
      const r = answer(String(init?.method ?? "GET"), url.pathname);
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    });
    b = k.mount(createKonKoeBaileys(k.ctx));
    await k.request("admin", "PUT", `/members/${ACTORS.a.id}`, { role: "agent", displayName: "Ana" });
  });

  afterAll(async () => {
    deactivateBaileys();
    setSidecarFetch(null);
    setSidecarConfig(undefined);
    await k?.close();
  });

  it("is a koe channel kind with koe's limits for an unofficial client", async () => {
    const kinds = (await json(await k.request("admin", "GET", "/channel-kinds"))).data as Array<Record<string, any>>;
    expect(kinds.find((x) => x.kind === KIND)).toMatchObject({
      label: "WhatsApp (QR)",
      builtin: false,
      kon: "kon-koe-baileys",
      campaigns: false,
      templates: false,
      startConversation: false,
      maxRatePerSecond: 0.5,
      window: { serviceMs: 24 * HOUR, templatesOutside: false },
    });
  });

  it("connects in koe with no credentials and a generated session id", async () => {
    const res = await k.request("admin", "POST", "/channels", { kind: KIND, name: "Sales QR" });
    expect(res.status).toBe(201);
    const channel = (await json(res)).data;
    channelId = channel.id;
    session = channel.externalId;
    expect(session).toMatch(/^whatsapp-web-[a-z0-9]+$/);
  });

  it("pairing routes are admins', and only for an existing whatsapp-web channel", async () => {
    answer = (_m, path) => (path.endsWith("/start") ? { status: 200, body: { status: "qr", qr: "data:image/png;base64,AAA" } } : { status: 200, body: { status: "qr", qr: "data:image/png;base64,AAA" } });
    expect((await b("a", "POST", `/sessions/${session}/start`, {})).status).toBe(403);
    expect((await b("anon", "GET", `/sessions/${session}`)).status).toBe(401);
    expect((await b("admin", "POST", `/sessions/whatsapp-web-nobody/start`, {})).status).toBe(404);
    expect((await b("admin", "GET", `/sessions/Bad..Id`)).status).toBe(422);
    const started = await b("admin", "POST", `/sessions/${session}/start`, {});
    expect(started.status).toBe(200);
    expect((await json(started)).data.status).toBe("qr");
    expect(calls.at(-1)).toMatchObject({ method: "POST", path: `/sessions/${session}/start` });
    const code = await b("admin", "POST", `/sessions/${session}/pairing-code`, { phone: "+507 6000-1111" });
    expect(code.status).toBe(200);
    expect(calls.at(-1)!.body).toEqual({ phone: "50760001111" });
  });

  it("status says whether the sidecar is set up and answers", async () => {
    answer = () => ({ status: 200, body: { ok: true, sessions: 1, version: "0.1.0" } });
    expect((await json(await b("admin", "GET", "/status"))).data).toMatchObject({ configured: true, reachable: true, sessions: 1 });
    answer = () => ({ status: 401, body: { error: "unauthorized" } });
    expect((await json(await b("admin", "GET", "/status"))).data).toMatchObject({ configured: true, reachable: false, error: expect.stringMatching(/does not match/) });
  });

  it("the events route takes only fresh bodies signed with the token", async () => {
    const body = { session, id: "batch-0", events: [] };
    expect((await events(body, { token: "x".repeat(40) })).status).toBe(401);
    expect((await events(body, { ts: Date.now() - 10 * 60_000 })).status).toBe(401);
    expect((await b("anon", "POST", "/events", JSON.stringify(body), { "content-type": "application/json" })).status).toBe(401);
    expect((await events({ session: "../x", events: [] })).status).toBe(400);
    expect((await events(body)).status).toBe(200);
  });

  it("the connection state reaches the channel", async () => {
    await events({ session, id: "c1", events: [{ type: "connection", status: "open", phone: "50760009999" }] });
    let [row] = await k.rows<any>("SELECT status, display FROM koe_channels WHERE id = $1", [channelId]);
    expect(row).toMatchObject({ status: "active", display: "+50760009999" });
    await events({ session, id: "c2", events: [{ type: "connection", status: "logged_out" }] });
    [row] = await k.rows<any>("SELECT status, status_detail FROM koe_channels WHERE id = $1", [channelId]);
    expect(row.status).toBe("error");
    expect(row.status_detail).toMatch(/pair it again/);
    // A drop that reconnects by itself is not an error.
    await events({ session, id: "c3", events: [{ type: "connection", status: "open", phone: "50760009999" }] });
    await events({ session, id: "c4", events: [{ type: "connection", status: "closed" }] });
    [row] = await k.rows<any>("SELECT status FROM koe_channels WHERE id = $1", [channelId]);
    expect(row.status).toBe("active");
  });

  it("a message becomes a conversation once, joined to the same person's Cloud API contact", async () => {
    // The same person already wrote through the WhatsApp Cloud API.
    await k.request("admin", "POST", "/channels", { kind: "whatsapp", name: "Cloud", externalId: "PN1", accessToken: "tok", appSecret: "test-app-secret-0123456789" });
    await k.webhook(waBody("PN1", { messages: [waText("50760001111", "wamid.cloud1", "hi from cloud")], contacts: [{ wa_id: "50760001111", profile: { name: "Ana" } }] }));
    await k.drain();

    const batch = { session, id: "m1", events: [{ type: "message", id: "3EB0A", from: "50760001111", timestamp: Math.floor(Date.now() / 1000), kind: "text", body: "hola por QR", name: "Ana" }] };
    expect((await events(batch)).status).toBe(200);
    expect((await events(batch)).status).toBe(200);
    await k.drain();
    const msgs = await k.rows<any>("SELECT m.body, c.kind FROM koe_messages m JOIN koe_conversations v ON v.id = m.conversation_id JOIN koe_channels c ON c.id = v.channel_id WHERE m.external_id = '3EB0A'");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].kind).toBe(KIND);
    const contacts = await k.rows<any>("SELECT DISTINCT v.contact_id FROM koe_conversations v JOIN koe_messages m ON m.conversation_id = v.id WHERE m.external_id IN ('3EB0A', 'wamid.cloud1')");
    expect(contacts).toHaveLength(1);
  });

  it("a hidden number (LID) gets its own contact and never joins another", async () => {
    await events({ session, id: "m2", events: [{ type: "message", id: "3EB0B", from: "50760001111@lid", timestamp: Math.floor(Date.now() / 1000), kind: "text", body: "who am I" }] });
    await k.drain();
    const rows = await k.rows<any>(
      "SELECT DISTINCT v.contact_id FROM koe_conversations v JOIN koe_messages m ON m.conversation_id = v.id WHERE m.external_id IN ('3EB0A', '3EB0B')"
    );
    expect(rows).toHaveLength(2);
  });

  it("a reply goes out through the sidecar, and its delivery status comes back", async () => {
    const [conv] = await k.rows<any>("SELECT v.id FROM koe_conversations v JOIN koe_messages m ON m.conversation_id = v.id WHERE m.external_id = '3EB0A'");
    answer = (_m, path) => (path.endsWith("/messages") ? { status: 200, body: { id: "OUTWA1" } } : { status: 200, body: {} });
    const res = await k.request("a", "POST", `/conversations/${conv.id}/messages`, { body: "Hola Ana" });
    expect(res.status, JSON.stringify(await res.clone().json())).toBeLessThan(300);
    await k.drain();
    const out = calls.filter((c) => c.path === `/sessions/${session}/messages`).at(-1)!;
    expect(out.body).toMatchObject({ to: "50760001111", kind: "text", body: "Hola Ana" });
    expect((await k.rows<any>("SELECT status FROM koe_messages WHERE external_id = 'OUTWA1'"))[0].status).toBe("sent");

    await events({ session, id: "s1", events: [{ type: "status", id: "OUTWA1", status: "read", timestamp: Math.floor(Date.now() / 1000) }] });
    await k.drain();
    expect((await k.rows<any>("SELECT status FROM koe_messages WHERE external_id = 'OUTWA1'"))[0].status).toBe("read");
  });

  it("templates and writing first stay refused; bots wait for the contact after 24 hours", async () => {
    const [conv] = await k.rows<any>("SELECT v.id, v.contact_id FROM koe_conversations v JOIN koe_messages m ON m.conversation_id = v.id WHERE m.external_id = '3EB0A'");
    const start = await k.request("admin", "POST", `/contacts/${conv.contact_id}/start`, { channelId, templateId: "t1", values: {} });
    expect(start.status).toBe(422);
    const late = new Date(Date.now() - 30 * HOUR);
    expect(checkWindow(KIND, "free", "bot", late)).toMatchObject({ ok: false, code: "TAG_NOT_ALLOWED" });
    expect(checkWindow(KIND, "free", "rule", late)).toMatchObject({ ok: false });
    expect(checkWindow(KIND, "free", "agent", late)).toMatchObject({ ok: true });
    expect(checkWindow(KIND, "free", "agent", new Date(Date.now() - 8 * 24 * HOUR))).toMatchObject({ ok: false, code: "WINDOW_CLOSED" });
    expect(checkWindow(KIND, "template", "agent", new Date())).toMatchObject({ ok: false, code: "TEMPLATE_NOT_SUPPORTED" });
  });

  it("the sidecar's answers: 409 retries, 410 breaks the channel", async () => {
    const [conv] = await k.rows<any>("SELECT v.id FROM koe_conversations v JOIN koe_messages m ON m.conversation_id = v.id WHERE m.external_id = '3EB0A'");
    answer = (_m, path) => (path.endsWith("/messages") ? { status: 409, body: { error: "The session is connecting", code: "not_open" } } : { status: 200, body: {} });
    expect((await k.request("a", "POST", `/conversations/${conv.id}/messages`, { body: "retry me" })).status).toBeLessThan(300);
    // The adapter marks it retryable; the bench runs each job once, so the last attempt fails the message.
    await expect(adapter.send({ externalId: session } as never, { to: "50760001111", kind: "text", body: "x" } as never)).rejects.toMatchObject({ koeChannelError: true, retryable: true, authBroken: false });
    await k.drain();
    expect((await k.rows<any>("SELECT status, error_code FROM koe_messages WHERE body = 'retry me'"))[0]).toEqual({ status: "failed", error_code: "not_open" });
    expect((await k.rows<any>("SELECT status FROM koe_channels WHERE id = $1", [channelId]))[0].status).toBe("active");

    answer = (_m, path) => (path.endsWith("/messages") ? { status: 410, body: { error: "This number is not paired", code: "logged_out" } } : { status: 200, body: {} });
    expect((await k.request("a", "POST", `/conversations/${conv.id}/messages`, { body: "break it" })).status).toBeLessThan(300);
    await k.drain().catch(() => undefined);
    expect((await k.rows<any>("SELECT status FROM koe_messages WHERE body = 'break it'"))[0].status).toBe("failed");
    expect((await k.rows<any>("SELECT status FROM koe_channels WHERE id = $1", [channelId]))[0].status).toBe("error");
  });

  it("check-channel asks the sidecar", async () => {
    answer = () => ({ status: 200, body: { status: "open", phone: "50760009999", name: "Shop" } });
    const ok = await json(await k.request("admin", "POST", `/channels/${channelId}/check`, {}));
    expect(ok.data).toMatchObject({ ok: true });
    answer = () => ({ status: 200, body: { status: "qr" } });
    const no = await json(await k.request("admin", "POST", `/channels/${channelId}/check`, {}));
    expect(no.data).toMatchObject({ ok: false, error: expect.stringMatching(/scanned/) });
  });

  it("unlinking from the admin logs the session out and leaves the channel in error", async () => {
    answer = () => ({ status: 200, body: { ok: true } });
    expect((await b("admin", "POST", `/sessions/${session}/logout`, {})).status).toBe(200);
    expect(calls.at(-1)).toMatchObject({ method: "POST", path: `/sessions/${session}/logout` });
    expect((await k.rows<any>("SELECT status FROM koe_channels WHERE id = $1", [channelId]))[0].status).toBe("error");
  });

  it("disconnecting the channel in koe logs the session out", async () => {
    const before = calls.length;
    expect((await k.request("admin", "DELETE", `/channels/${channelId}`)).status).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.slice(before).some((c) => c.path === `/sessions/${session}/logout`)).toBe(true);
  });

  it("without the kon loaded, the kind is gone from koe's list", async () => {
    deactivateBaileys();
    const kinds = (await json(await k.request("admin", "GET", "/channel-kinds"))).data as Array<{ kind: string }>;
    expect(kinds.map((x) => x.kind)).not.toContain(KIND);
    activateBaileys();
  });
});
