/**
 * kon-koe: channels from other kons (registerKoeChannel, koe.extensions.ts)
 * ============================================================================
 *
 * What kon-koe-baileys, or any kon that adds a channel, relies on: the kind is checked when registered; a
 * channel of it connects without Meta credentials; a body handed to `receiveChannelEvents` becomes a
 * conversation through koe's own inbound job, and the adapter cannot speak for another kind; a phone
 * identity joins the WhatsApp Cloud API contact; replies go out through the adapter at the kind's pace;
 * the kind's window holds automated authors back; templates and writing first stay refused; adapter
 * errors retry or break the channel; a kind whose kon is gone fails its messages instead of crashing;
 * check-channel and disconnecting reach the kon.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  KoeChannelError,
  receiveChannelEvents,
  registerKoeChannel,
  reportChannelState,
  type ChannelAdapter,
  type KoeChannelDefinition,
  type NormalizedEvent,
  type OutboundMessage,
} from "../../kons/kon-koe";
import { checkWindow } from "../../kons/kon-koe/koe.window";

import { APP_SECRET, koeBench, waBody, waText } from "./helpers/koe-bench";
import { ACTORS } from "./helpers/safe-kons-bench";

const KIND = "fake-web";
const HOUR = 3_600_000;

/** A body this test's sidecar would send: one message from a phone. */
const body = (from: string, id: string, text: string, channel = "fake-1", kind = KIND) => ({
  events: [{ kind, channel, from, id, text, at: new Date().toISOString() }],
});

function fakeAdapter(sent: OutboundMessage[], behaviour: { fail?: () => Error | null } = {}): ChannelAdapter {
  return {
    kind: KIND,
    capabilities: { kinds: ["text", "image", "document"], maxBytes: {}, templates: false, interactive: false, readReceipts: false, typing: false },
    parse(raw: unknown): NormalizedEvent[] {
      const events = (raw as { events?: Array<Record<string, string>> })?.events ?? [];
      return events.map((e) => ({
        type: "message",
        channelKind: e.kind!,
        channelExternalId: e.channel!,
        contactExternalId: e.from!,
        externalMessageId: e.id!,
        timestamp: new Date(e.at!),
        kind: "text",
        body: e.text,
      }));
    },
    async send(_auth, message) {
      const err = behaviour.fail?.();
      if (err) throw err;
      sent.push(message);
      return { externalId: `fake-out-${sent.length}` };
    },
  };
}

describe("registerKoeChannel", () => {
  const adapter = fakeAdapter([]);
  const base = { kind: KIND, label: "Fake", kon: "kon-fake", adapter, window: null, identity: "phone" } satisfies KoeChannelDefinition;

  it("refuses koe's own kinds, bad names, a mismatched adapter and a missing identity rule", () => {
    expect(() => registerKoeChannel({ ...base, kind: "whatsapp", adapter: { ...adapter, kind: "whatsapp" } })).toThrow(/koe's own/);
    expect(() => registerKoeChannel({ ...base, kind: "Bad Kind" })).toThrow(/must match/);
    expect(() => registerKoeChannel({ ...base, adapter: { ...adapter, kind: "other" } })).toThrow(/must have kind/);
    expect(() => registerKoeChannel({ ...base, identity: "email" as never })).toThrow(/identity/);
  });
});

describe("a channel from another kon", () => {
  let k: Awaited<ReturnType<typeof koeBench>>;
  const sent: OutboundMessage[] = [];
  let failWith: Error | null = null;
  const disconnected: string[] = [];
  let off: () => void;
  let channelId: string;
  const json = async (res: Response): Promise<any> => res.json();

  beforeAll(async () => {
    k = await koeBench();
    off = registerKoeChannel({
      kind: KIND,
      label: "Fake web",
      kon: "kon-fake",
      adapter: fakeAdapter(sent, { fail: () => failWith }),
      window: { serviceMs: 24 * HOUR, humanAgentMs: 14 * 24 * HOUR, templatesOutside: false },
      identity: "phone",
      maxRatePerSecond: 50,
      check: async (_ctx, channel) => (channel.externalId === "fake-1" ? { ok: true, info: { paired: true } } : { ok: false, error: "not paired" }),
      onDisconnect: async (_ctx, channel) => void disconnected.push(channel.externalId),
    });
    await k.request("admin", "PUT", `/members/${ACTORS.a.id}`, { role: "agent", displayName: "Ana" });
  });

  afterAll(async () => {
    off?.();
    await k?.close();
  });

  it("is listed with what it allows", async () => {
    const kinds = (await json(await k.request("a", "GET", "/channel-kinds"))).data as Array<Record<string, unknown>>;
    expect(kinds.map((x) => x.kind)).toEqual(["whatsapp", "messenger", "instagram", "webchat", KIND]);
    expect(kinds.find((x) => x.kind === KIND)).toMatchObject({ label: "Fake web", builtin: false, kon: "kon-fake", campaigns: false, templates: false, startConversation: false });
  });

  it("connects without Meta credentials; an unknown kind does not", async () => {
    const res = await k.request("admin", "POST", "/channels", { kind: KIND, name: "Fake line", externalId: "fake-1" });
    expect(res.status).toBe(201);
    const channel = (await json(res)).data;
    channelId = channel.id;
    expect(channel).toMatchObject({ kind: KIND, externalId: "fake-1", hasAccessToken: false });
    expect((await k.request("admin", "POST", "/channels", { kind: "nobody-provides", name: "X" })).status).toBe(422);
    // Without an id, one is made up.
    const generated = (await json(await k.request("admin", "POST", "/channels", { kind: KIND, name: "Second" }))).data;
    expect(generated.externalId).toMatch(/^fake-web-/);
  });

  it("the database checks only the kind's shape", async () => {
    await expect(k.rows("INSERT INTO koe_channels (id, kind, name, external_id) VALUES ('bad', 'Bad Kind', 'x', 'y')")).rejects.toThrow(/koe_channels_kind_shape/);
  });

  it("a body becomes a conversation through koe's inbound job, once", async () => {
    expect(await receiveChannelEvents(k.ctx, KIND, "m1", body("50760001111", "fw.1", "hola"))).toBe(true);
    expect(await receiveChannelEvents(k.ctx, KIND, "m1", body("50760001111", "fw.1", "hola"))).toBe(false);
    await k.drain();
    const rows = await k.rows<any>("SELECT m.body, c.state, ch.kind FROM koe_messages m JOIN koe_conversations c ON c.id = m.conversation_id JOIN koe_channels ch ON ch.id = c.channel_id");
    expect(rows).toEqual([{ body: "hola", state: expect.any(String), kind: KIND }]);
  });

  it("its adapter cannot speak for another kind", async () => {
    await receiveChannelEvents(k.ctx, KIND, "m-spoof", body("50760002222", "fw.spoof", "spoofed", "PN-meta", "whatsapp"));
    await k.drain();
    expect(await k.rows("SELECT 1 FROM koe_messages WHERE body = 'spoofed'")).toEqual([]);
  });

  it("a phone identity joins the WhatsApp Cloud API contact", async () => {
    await k.request("admin", "POST", "/channels", { kind: "whatsapp", name: "WA", externalId: "PN1", accountId: "w1", accessToken: "EAAG-token-xyz", appSecret: APP_SECRET });
    await k.webhook(waBody("PN1", { messages: [waText("50760001111", "wamid.j1", "desde la API")] }));
    await k.drain();
    const contacts = await k.rows<any>("SELECT count(DISTINCT contact_id)::int AS n FROM koe_identities WHERE external_id = '50760001111'");
    expect(contacts[0].n).toBe(1);
  });

  it("a person's reply goes out through the adapter; a template does not", async () => {
    const [conv] = await k.rows<any>("SELECT c.id FROM koe_conversations c JOIN koe_channels ch ON ch.id = c.channel_id WHERE ch.kind = $1", [KIND]);
    expect((await k.request("a", "POST", `/conversations/${conv.id}/messages`, { body: "¿en qué te ayudo?" })).status).toBe(201);
    await k.drain();
    expect(sent.at(-1)).toMatchObject({ to: "50760001111", kind: "text", body: "¿en qué te ayudo?" });
    expect((await k.rows<any>("SELECT status, external_id FROM koe_messages WHERE body = '¿en qué te ayudo?'"))[0]).toEqual({ status: "sent", external_id: `fake-out-${sent.length}` });
    const template = await k.request("a", "POST", `/conversations/${conv.id}/messages`, { kind: "template", templateId: "nope", values: {} });
    expect(template.status).toBeGreaterThanOrEqual(400);
  });

  it("its window holds automated authors back and lets a person answer longer", () => {
    const old = new Date(Date.now() - 30 * HOUR);
    expect(checkWindow(KIND, "free", "rule", old)).toMatchObject({ ok: false, code: "TAG_NOT_ALLOWED" });
    expect(checkWindow(KIND, "free", "bot", old)).toMatchObject({ ok: false });
    expect(checkWindow(KIND, "free", "agent", old)).toMatchObject({ ok: true });
    expect(checkWindow(KIND, "free", "agent", new Date(Date.now() - 15 * 24 * HOUR))).toMatchObject({ ok: false, code: "WINDOW_CLOSED" });
    expect(checkWindow(KIND, "template", "agent", new Date())).toMatchObject({ ok: false, code: "TEMPLATE_NOT_SUPPORTED" });
  });

  it("the business cannot write first on it (that takes a WhatsApp template)", async () => {
    const [contact] = await k.rows<any>("SELECT id FROM koe_contacts LIMIT 1");
    const [second] = await k.rows<any>("SELECT id FROM koe_channels WHERE kind = $1 AND external_id <> 'fake-1'", [KIND]);
    const res = await k.request("a", "POST", `/contacts/${contact.id}/start`, { channelId: second.id, templateId: "t1", values: {} });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await json(res))).toMatch(/must write first/);
  });

  it("a retryable adapter error is retried; a lost session breaks the channel", async () => {
    const [conv] = await k.rows<any>("SELECT c.id FROM koe_conversations c JOIN koe_channels ch ON ch.id = c.channel_id WHERE ch.kind = $1", [KIND]);
    failWith = new KoeChannelError("reconnecting", "reconnecting", true);
    await k.request("a", "POST", `/conversations/${conv.id}/messages`, { body: "retry me" });
    // The bench runs every job once (maxAttempts 1): a retryable error on the last attempt fails the message.
    await k.drain();
    expect((await k.rows<any>("SELECT status, error_code FROM koe_messages WHERE body = 'retry me'"))[0]).toEqual({ status: "failed", error_code: "reconnecting" });

    failWith = new KoeChannelError("Logged out from the phone", "logged_out", false, true);
    await k.request("a", "POST", `/conversations/${conv.id}/messages`, { body: "after logout" });
    await k.drain();
    expect((await k.rows<any>("SELECT status, error_code FROM koe_messages WHERE body = 'after logout'"))[0]).toEqual({ status: "failed", error_code: "logged_out" });
    expect((await k.rows<any>("SELECT status, status_detail FROM koe_channels WHERE id = $1", [channelId]))[0]).toMatchObject({ status: "error", status_detail: expect.stringMatching(/Logged out/) });
    expect(k.events.map((e) => e.name)).toContain("koe:channel.broken");
    failWith = null;
  });

  it("check-channel asks the kon", async () => {
    const res = (await json(await k.request("admin", "POST", `/channels/${channelId}/check`, {}))).data;
    expect(res).toEqual({ ok: true, info: { paired: true } });
    expect((await k.rows<any>("SELECT status FROM koe_channels WHERE id = $1", [channelId]))[0].status).toBe("active");
  });

  it("its kon reports the channel's state", async () => {
    expect(await reportChannelState(k.ctx, KIND, "fake-1", { status: "active", display: "+507 6000-1111" })).toBe(true);
    expect((await k.rows<any>("SELECT status, display FROM koe_channels WHERE id = $1", [channelId]))[0]).toEqual({ status: "active", display: "+507 6000-1111" });
    const before = k.events.filter((e) => e.name === "koe:channel.broken").length;
    await reportChannelState(k.ctx, KIND, "fake-1", { status: "error", detail: "Logged out from the phone" });
    await reportChannelState(k.ctx, KIND, "fake-1", { status: "error", detail: "Logged out from the phone" });
    expect(k.events.filter((e) => e.name === "koe:channel.broken").length).toBe(before + 1);
    expect(await reportChannelState(k.ctx, KIND, "nobody", { status: "active" })).toBe(false);
    await k.request("admin", "PATCH", `/channels/${channelId}`, { status: "disabled" });
    await reportChannelState(k.ctx, KIND, "fake-1", { status: "active" });
    expect((await k.rows<any>("SELECT status FROM koe_channels WHERE id = $1", [channelId]))[0].status).toBe("disabled");
    await k.request("admin", "PATCH", `/channels/${channelId}`, { status: "active" });
  });

  it("without its kon, messages fail with the reason and sending is refused", async () => {
    const [conv] = await k.rows<any>("SELECT c.id FROM koe_conversations c JOIN koe_channels ch ON ch.id = c.channel_id WHERE ch.kind = $1", [KIND]);
    await k.request("a", "POST", `/conversations/${conv.id}/messages`, { body: "queued before removal" });
    off();
    try {
      await k.drain();
      expect((await k.rows<any>("SELECT status, error_message FROM koe_messages WHERE body = 'queued before removal'"))[0]).toMatchObject({
        status: "failed",
        error_message: expect.stringMatching(/not available/),
      });
      const refused = await k.request("a", "POST", `/conversations/${conv.id}/messages`, { body: "now" });
      expect(refused.status).toBe(409);
      expect(JSON.stringify(await json(refused))).toMatch(/UNSUPPORTED/);
      expect((await json(await k.request("admin", "POST", `/channels/${channelId}/check`, {}))).data).toMatchObject({ ok: false });
    } finally {
      off = registerKoeChannel({
        kind: KIND,
        label: "Fake web",
        kon: "kon-fake",
        adapter: fakeAdapter(sent),
        window: null,
        identity: "phone",
        onDisconnect: async (_ctx, channel) => void disconnected.push(channel.externalId),
      });
    }
  });

  it("disconnecting tells the kon", async () => {
    expect((await k.request("admin", "DELETE", `/channels/${channelId}`)).status).toBe(200);
    expect(disconnected).toEqual([]); // a queued job, not a call inside the request
    expect(await k.drain()).toContainEqual({ queue: "koe-disconnect", name: "disconnect" });
    expect(disconnected).toEqual(["fake-1"]);
  });
});
