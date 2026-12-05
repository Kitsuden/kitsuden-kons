/**
 * kon-dc events: /event create (a form; options for channel, role, repetition, attendee role),
 * the live sign-up card, capacity with a waitlist and promotion, the attendee role, reminders by DM
 * or in the channel, edits that move the schedules, repetition, cancel, list and the ICS file. Real
 * Postgres (PGlite) with row security, a fake Discord and a movable clock.
 */

import { generateKeyPairSync, sign } from "node:crypto";

import type { PGlite } from "@electric-sql/pglite";
import { AppError, inertCtx, operationsOf } from "@kitsuden/engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import type { DcEngine } from "../../kons/kon-dc/dc.engine";
import { buildIcs, formatStart, icsEscape, icsFold, nextOccurrence, parseStart } from "../../kons/kon-dc/dc.events";
import { TEXTS_EVENTS } from "../../kons/kon-dc/dc.i18n.events";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import type { DiscordRest, DiscordSettings, MessagePayload } from "../../kons/kon-dc/dc.rest";
import { createDcRouter, dcOperations } from "../../kons/kon-dc/dc.routes";

import { dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

// The migrated base takes a while on a busy machine.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 900_000 });

const GUILD = "171717171717171717";
const CHANNEL = "222222222222222222";
const EVENTS_CHANNEL = "232323232323232323";
const CREATOR_ROLE = "333333333333333333";
const PING_ROLE = "333333333333333334";
const ATTENDEE_ROLE = "333333333333333335";
const MEMBER = "444444444444444444";
const MOD = "777777777777777777";
const THIRD = "555555555555555555";
const MANAGE_EVENTS = String(1n << 33n);
const TZ = "America/Lima"; // UTC-5, no daylight saving

const keys = generateKeyPairSync("ed25519");
const settings: DiscordSettings & Record<string, unknown> = {
  applicationId: "999999999999999999",
  publicKey: Buffer.from(keys.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex"),
  botToken: "test-token",
  disabledModules: new Set(),
  apiBase: "http://discord.invalid",
};

const calls: Array<{ fn: string; args: unknown[] }> = [];
let messageSeq = 900000000000000000n;
const fakeRest = new Proxy({} as DiscordRest, {
  get(_t, fn: string) {
    return async (...args: unknown[]) => {
      calls.push({ fn, args });
      if (fn === "sendMessage") return { id: String(++messageSeq) };
      if (fn === "openDm") return `dm-${String(args[0])}`;
      if (fn === "syncGuildCommands" || fn === "listAutoModRules") return [];
      if (fn === "getMember") return { roles: [], nick: null };
      return undefined;
    };
  },
});

let client: PGlite;
let engine: DcEngine;
let clockOffsetMs = 0;
let request: ReturnType<typeof requestAs>;
let app: { request: (u: string, i?: RequestInit) => Response | Promise<Response> };

const now = () => Date.now() + clockOffsetMs;
const setClock = (t: number) => {
  clockOffsetMs = t - Date.now();
};

async function until<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function settle() {
  await engine.idle();
  await new Promise((r) => setTimeout(r, 30));
  await engine.idle();
}

function signed(body: unknown) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  return app.request("/interactions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature-ed25519": sign(null, Buffer.from(ts + raw), keys.privateKey).toString("hex"), "x-signature-timestamp": ts },
    body: raw,
  });
}

type Who = { id?: string; roles?: string[]; permissions?: string };
const memberOf = (who: Who = {}) => ({ user: { id: who.id ?? MEMBER, username: "ana", global_name: "Ana" }, roles: who.roles ?? [], permissions: who.permissions ?? "0" });
const creator: Who = { id: MOD, roles: [CREATOR_ROLE] };
const staff: Who = { id: "888888888888888881", permissions: MANAGE_EVENTS };

function command(sub: string, options: Record<string, string | number | boolean> = {}, who: Who = {}) {
  const opts = Object.entries(options).map(([name, value]) => ({ name, type: typeof value === "boolean" ? 5 : typeof value === "number" ? 4 : 3, value }));
  return { type: 2, id: "1", token: "interaction-token", guild_id: GUILD, channel_id: CHANNEL, member: memberOf(who), data: { name: "event", options: [{ name: sub, type: 1, options: opts }] } };
}

function modalSubmit(customId: string, fields: Record<string, string>, who: Who = {}) {
  return {
    type: 5,
    id: "3",
    token: "modal-token",
    guild_id: GUILD,
    channel_id: CHANNEL,
    member: memberOf(who),
    data: { custom_id: customId, components: Object.entries(fields).map(([custom_id, value]) => ({ type: 1, components: [{ type: 4, custom_id, value }] })) },
  };
}

function press(customId: string, who: Who = {}) {
  return { type: 3, id: "2", token: "component-token", guild_id: GUILD, channel_id: EVENTS_CHANNEL, message: { id: "800000000000000001" }, member: memberOf(who), data: { custom_id: customId, component_type: 2 } };
}

/** What the member reads: the direct answer, or the deferred edit. */
async function said(body: unknown): Promise<string> {
  calls.length = 0;
  const r = await (await signed(body)).json();
  if (r.type === 4 || r.type === 7) return r.data.content;
  const edit = await until(() => calls.find((c) => c.fn === "editOriginal" || c.fn === "followup"));
  const payload = edit.args[1];
  return typeof payload === "string" ? payload : (payload as { content: string }).content;
}

/** The modal a command opens (Discord's type 9), or fails. */
async function form(body: unknown) {
  const r = await (await signed(body)).json();
  expect(r.type, JSON.stringify(r)).toBe(9);
  return r.data as { custom_id: string; title: string; components: Array<{ components: Array<{ custom_id: string; value?: string }> }> };
}

type Card = { content?: string; embeds: Array<{ title: string; description: string; fields: Array<{ name: string; value: string }>; footer: { text: string } }>; components: Array<{ components: Array<{ custom_id: string; disabled: boolean }> }> };
const lastCardEdit = () => [...calls].reverse().find((c) => c.fn === "editMessage")?.args[2] as Card | undefined;
const fieldsOf = (c: Card) => Object.fromEntries(c.embeds[0].fields.map((f) => [f.name, f.value]));
const dmsTo = (userId: string) => calls.filter((c) => c.fn === "sendMessage" && c.args[0] === `dm-${userId}`).map((c) => String(c.args[1]));

async function tickAt(t: number) {
  setClock(t);
  calls.length = 0;
  await engine.tick();
  await settle();
}

async function enable(config: Record<string, unknown>) {
  const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/events`, { enabled: true, config });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
}

/** Creates an event through the form; gives its id and the card that was posted. */
async function create(options: Record<string, string | number | boolean>, fields: Record<string, string>, who: Who = creator) {
  const modal = await form(command("create", options, who));
  const answer = await said(modalSubmit(modal.custom_id, fields, who));
  const id = /Event `([a-f0-9]{8})` posted/.exec(answer)?.[1];
  expect(id, answer).toBeTruthy();
  const post = calls.find((c) => c.fn === "sendMessage" && c.args[0] === (options.channel ?? CHANNEL));
  return { id: id!, card: post?.args[1] as Card, answer };
}

beforeAll(async () => {
  client = await migratedBase("kon-dc", [
    "0000_initial.sql",
    "0001_rewards_and_schedules.sql",
    "0002_global_profiles.sql",
    "0003_item_catalog.sql",
    "0004_voice.sql",
    "0005_activity.sql",
    "0006_characters.sql",
    "0007_message_cache.sql",
    "0008_guild_locale.sql",
    "0009_guild_plans.sql",
    "0012_furniture.sql",
    "0013_watchtower.sql",
  ]);
  const db = await dropToAppRole(client);
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const ctx = createTestKonContext({ db: host.db as never, auth: auth as never });
  const mounted = host.mount(
    createDcRouter(ctx, {
      settings: () => settings,
      rest: () => fakeRest,
      directAnswerMs: 2000,
      panelDebounceMs: 20,
      scheduleTickMs: 0,
      renderPng: null,
      twitch: null,
      fetchText: async () => ({ status: 404, text: "", contentType: "text/plain" }),
      web: { kick: null, bridge: null, search: null, youtube: null },
      now: () => new Date(now()),
      onEngine: (e) => {
        engine = e;
      },
    })
  );
  mounted.onError((err) =>
    err instanceof AppError ? Response.json({ error: err.message, details: err.details }, { status: err.status }) : Response.json({ error: String(err) }, { status: 500 })
  );
  app = mounted;
  request = requestAs(mounted);
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Events" })).status).toBe(200);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerDcPolicy();
  calls.length = 0;
});

// ── Pure parts ──────────────────────────────────────────────────────────────────────────────────

describe("kon-dc events: times, repetition and the calendar file", () => {
  it("reads the form's start in the server's zone, and refuses what is not a date", () => {
    expect(parseStart("2026-12-24 20:00", TZ)?.at).toBe(Date.UTC(2026, 11, 25, 1, 0));
    expect(parseStart("2026-07-01T09:30", "Europe/Madrid")?.at).toBe(Date.UTC(2026, 6, 1, 7, 30));
    expect(parseStart("2026-02-30 10:00", "UTC")).toBeNull();
    expect(parseStart("24/12/2026 20:00", "UTC")).toBeNull();
    expect(parseStart("2026-12-24 24:00", "UTC")).toBeNull();
    expect(formatStart(Date.UTC(2026, 11, 25, 1, 0), TZ)).toBe("2026-12-24 20:00");
  });

  it("repeats at the same wall-clock time, and monthly keeps the day clamped to short months", () => {
    const jan31 = Date.UTC(2027, 0, 31, 10, 0);
    const feb = nextOccurrence(jan31, "monthly", "UTC", { h: 10, mi: 0 }, 31)!;
    expect(new Date(feb).toISOString()).toBe("2027-02-28T10:00:00.000Z");
    expect(new Date(nextOccurrence(feb, "monthly", "UTC", { h: 10, mi: 0 }, 31)!).toISOString()).toBe("2027-03-31T10:00:00.000Z");
    expect(new Date(nextOccurrence(Date.UTC(2027, 11, 15, 10), "monthly", "UTC", { h: 10, mi: 0 }, 15)!).toISOString()).toBe("2028-01-15T10:00:00.000Z");
    // New York moves its clocks on 2027-03-14: a weekly 20:00 stays at 20:00 there.
    const ny = parseStart("2027-03-10 20:00", "America/New_York")!.at;
    const next = nextOccurrence(ny, "weekly", "America/New_York", { h: 20, mi: 0 }, 10)!;
    expect(formatStart(next, "America/New_York")).toBe("2027-03-17 20:00");
    expect(next - ny).toBe(7 * 86_400_000 - 3_600_000);
    expect(formatStart(nextOccurrence(ny, "biweekly", "America/New_York", { h: 20, mi: 0 }, 10)!, "America/New_York")).toBe("2027-03-24 20:00");
    expect(nextOccurrence(ny, "none", "UTC", { h: 0, mi: 0 }, 1)).toBeNull();
  });

  it("writes an RFC 5545 VEVENT: escaped text, CRLF, folded lines, the repetition rule", () => {
    expect(icsEscape("a, b; c\\d\nnew\r\nline")).toBe("a\\, b\\; c\\\\d\\nnew\\nline");
    const long = `DESCRIPTION:${"ñ".repeat(100)}`;
    const folded = icsFold(long);
    for (const line of folded.split("\r\n")) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    expect(folded.split("\r\n ").join("")).toBe(long);

    const ics = buildIcs({
      uid: "abc@kon-dc.1",
      title: "Raid, night; v2",
      description: "Bring\npotions",
      start: Date.UTC(2027, 0, 31, 1, 0),
      minutes: 90,
      now: Date.UTC(2027, 0, 1),
      timeZone: TZ,
      recurrence: "monthly",
      anchorDay: 30,
      cancelled: false,
      url: null,
    });
    expect(ics.endsWith("\r\n")).toBe(true);
    expect(ics.split("\r\n").filter(Boolean).every((l) => new TextEncoder().encode(l).length <= 75)).toBe(true);
    expect(ics).toContain("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n");
    expect(ics).toContain("DTSTART;TZID=America/Lima:20270130T200000\r\n");
    expect(ics).toContain("DTEND;TZID=America/Lima:20270130T213000\r\n");
    expect(ics).toContain("RRULE:FREQ=MONTHLY;BYMONTHDAY=28,29,30;BYSETPOS=-1\r\n");
    expect(ics).toContain("SUMMARY:Raid\\, night\\; v2\r\n");
    expect(ics).toContain("DESCRIPTION:Bring\\npotions\r\n");
    const once = buildIcs({ uid: "x", title: "T", description: "", start: Date.UTC(2027, 0, 1, 12), minutes: 60, now: 0, timeZone: TZ, recurrence: "none", anchorDay: 1, cancelled: true, url: "https://discord.com/channels/1/2/3" });
    expect(once).toContain("DTSTART:20270101T120000Z\r\nDTEND:20270101T130000Z\r\n");
    expect(once).not.toContain("RRULE");
    expect(once).toContain("STATUS:CANCELLED");
  });

  it("every text has its placeholders in Spanish and Portuguese, and no key is defined twice", async () => {
    const holes = (t: string) => [...t.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort().join(",");
    for (const [en, es, pt] of TEXTS_EVENTS) {
      expect(holes(es), `es: ${en}`).toBe(holes(en));
      expect(holes(pt), `pt: ${en}`).toBe(holes(en));
    }
    const { TEXTS } = await import("../../kons/kon-dc/dc.i18n.texts");
    const seen = new Set<string>();
    for (const [en] of TEXTS) {
      expect(seen.has(en), `twice: ${en}`).toBe(false);
      seen.add(en);
    }
  });
});

// ── The module ──────────────────────────────────────────────────────────────────────────────────

describe("kon-dc events: sign-ups on a live card", () => {
  // Two days ahead, on the minute, in Lima.
  const startAt = Math.floor((Date.now() + 2 * 86_400_000) / 60_000) * 60_000;
  const startText = formatStart(startAt, TZ);
  const movedAt = startAt + 86_400_000;
  let eventId = "";
  let nextId = "";

  beforeAll(async () => {
    const bad = await request("staff", "PUT", `/guilds/${GUILD}/modules/events`, { enabled: true, config: { timeZone: "Mars/Olympus" } });
    expect(bad.status).toBe(422);
    await enable({ timeZone: TZ, creatorRoleIds: [CREATOR_ROLE], remindMinutesBefore: [60, 10] });
  });

  it("only creators open the form; the form checks what comes back", async () => {
    const refused = await (await signed(command("create", {}, { id: THIRD }))).json();
    expect(refused.type).toBe(4);
    expect(refused.data.content).toBe("Only members with Manage Events or an event creator role can create events.");

    const modal = await form(command("create", { channel: EVENTS_CHANNEL }, creator));
    expect(modal.custom_id).toMatch(/^dc:events:c-[a-f0-9]{8}$/);
    expect(modal.components.map((r) => r.components[0].custom_id)).toEqual(["title", "description", "start", "minutes", "capacity"]);
    expect(await said(modalSubmit(modal.custom_id, { title: "Raid", start: "tomorrow at 8", minutes: "60" }, creator))).toBe(
      "Write the start as YYYY-MM-DD HH:mm, like 2026-12-24 20:00."
    );
    expect(await said(modalSubmit(modal.custom_id, { title: "Raid", start: "2020-01-01 10:00", minutes: "60" }, creator))).toBe("The start must be in the future.");
    expect(await said(modalSubmit(modal.custom_id, { title: "Raid", start: startText, minutes: "0" }, creator))).toBe("The duration is a number of minutes from 1 to 43200.");
    expect(await said(modalSubmit(modal.custom_id, { title: "Raid", start: startText, minutes: "60" }, { id: THIRD }))).toBe(
      "Only members with Manage Events or an event creator role can create events."
    );
    // Another member's form, or a form opened before the last one, is refused.
    expect(await said(modalSubmit("dc:events:c-00000000", { title: "Raid", start: startText, minutes: "60" }, creator))).toBe("This form is old: run /event create again.");
  });

  it("posts the card with the start as Discord timestamps, the answers and three buttons", async () => {
    const made = await create(
      { channel: EVENTS_CHANNEL, role_to_ping: PING_ROLE, recurrence: "weekly", attendee_role: ATTENDEE_ROLE },
      { title: "Raid, night", description: "Bring potions", start: startText, minutes: "90", capacity: "1" }
    );
    eventId = made.id;
    expect(made.answer).toBe(`Event \`${eventId}\` posted in <#${EVENTS_CHANNEL}>; it starts <t:${startAt / 1000}:R>.`);
    const card = made.card;
    expect(card.content).toBe(`<@&${PING_ROLE}>`);
    expect(card.embeds[0].title).toBe("📅 Raid, night");
    expect(card.embeds[0].description).toContain(`Starts <t:${startAt / 1000}:F> (<t:${startAt / 1000}:R>)`);
    expect(card.embeds[0].description).toContain("Repeats weekly");
    expect(card.embeds[0].description).toContain(`<@&${ATTENDEE_ROLE}>`);
    expect(Object.keys(fieldsOf(card))).toEqual(["✅ Going (0/1)", "❔ Maybe (0)", "❌ Not going (0)", "⏳ Waitlist (0)"]);
    expect(card.components[0].components.map((b) => b.custom_id)).toEqual([`dc:events:g-${eventId}`, `dc:events:m-${eventId}`, `dc:events:n-${eventId}`]);
    // The form is used once.
    expect(await said(modalSubmit("dc:events:c-00000000", { title: "Again", start: startText, minutes: "60" }, creator))).toBe("This form is old: run /event create again.");
  });

  it("one answer per member; a full Going fills the waitlist; leaving Going promotes the first one waiting", async () => {
    expect(await said(press(`dc:events:g-${eventId}`, { id: MEMBER }))).toBe(`You are going! See you <t:${startAt / 1000}:R>.`);
    expect(calls.find((c) => c.fn === "addRole")?.args).toEqual([GUILD, MEMBER, ATTENDEE_ROLE]);
    expect(Object.keys(fieldsOf(lastCardEdit()!))[0]).toBe("✅ Going (1/1)");
    expect(await said(press(`dc:events:g-${eventId}`, { id: MEMBER }))).toBe("You are already going.");

    expect(await said(press(`dc:events:g-${eventId}`, { id: MOD }))).toBe("Going is full: you are #1 on the waitlist.");
    expect(calls.some((c) => c.fn === "addRole")).toBe(false);
    expect(await said(press(`dc:events:g-${eventId}`, { id: MOD }))).toBe("You are already on the waitlist (#1).");
    expect(await said(press(`dc:events:m-${eventId}`, { id: THIRD }))).toBe("Marked as maybe.");
    let f = fieldsOf(lastCardEdit()!);
    expect(f["⏳ Waitlist (1)"]).toBe(`<@${MOD}>`);
    expect(f["❔ Maybe (1)"]).toBe(`<@${THIRD}>`);
    // The same answer again changes nothing (and the card is not redrawn).
    expect(await said(press(`dc:events:m-${eventId}`, { id: THIRD }))).toBe("That is already your answer.");
    expect(lastCardEdit()).toBeUndefined();

    expect(await said(press(`dc:events:n-${eventId}`, { id: MEMBER }))).toBe("Marked as not going.");
    expect(calls.find((c) => c.fn === "removeRole")?.args).toEqual([GUILD, MEMBER, ATTENDEE_ROLE]);
    expect(calls.find((c) => c.fn === "addRole")?.args).toEqual([GUILD, MOD, ATTENDEE_ROLE]);
    expect(dmsTo(MOD)[0]).toBe(`A place opened up: you are now going to **Raid, night** (<t:${startAt / 1000}:F>).`);
    f = fieldsOf(lastCardEdit()!);
    expect(f["✅ Going (1/1)"]).toBe(`<@${MOD}>`);
    expect(f["❌ Not going (1)"]).toBe(`<@${MEMBER}>`);
    expect(f["⏳ Waitlist (0)"]).toBe("Nobody yet");
  });

  it("lists upcoming events and hands out a calendar file", async () => {
    const listed = await said(command("list", {}, { id: THIRD }));
    expect(listed).toContain("**Upcoming events (1)**");
    expect(listed).toContain(`\`${eventId}\` **Raid, night** <t:${startAt / 1000}:F> (<t:${startAt / 1000}:R>) · 1/1 going`);

    calls.length = 0;
    const r = await (await signed(command("ics", { id: eventId }, { id: THIRD }))).json();
    expect(r.type).toBe(5);
    expect(r.data.flags).toBe(64);
    const edit = await until(() => calls.find((c) => c.fn === "editOriginal"));
    const body = edit.args[1] as MessagePayload;
    expect(body.content).toContain("Add **Raid, night** to your calendar");
    const file = body.files![0];
    expect(file.name).toBe(`event-${eventId}.ics`);
    expect(file.contentType).toBe("text/calendar");
    const ics = new TextDecoder().decode(file.data);
    expect(ics).toContain(`DTSTART;TZID=${TZ}:${startText.replace(/[-:]/g, "").replace(" ", "T")}00\r\n`);
    expect(ics).toContain("RRULE:FREQ=WEEKLY\r\n");
    expect(ics).toContain("SUMMARY:Raid\\, night\r\n");
    expect(ics).toContain(`URL:https://discord.com/channels/${GUILD}/${EVENTS_CHANNEL}/`);
    expect(await said(command("ics", { id: "ffffffff" }))).toBe("No event with that id.");
  });

  it("an edit opens the form filled in, and a new start moves the reminders and the end", async () => {
    // Only the creator (or the staff) may edit: no form for others.
    expect(await said(command("edit", { id: eventId }, { id: THIRD }))).toBe("Only the event's creator and the staff (Manage Events) can change it.");
    const modal = await form(command("edit", { id: eventId }, creator));
    expect(modal.custom_id).toBe(`dc:events:e-${eventId}`);
    const values = Object.fromEntries(modal.components.map((r) => [r.components[0].custom_id, r.components[0].value]));
    expect(values).toEqual({ title: "Raid, night", description: "Bring potions", start: startText, minutes: "90", capacity: "1" });

    expect(await said(modalSubmit(modal.custom_id, { ...values, start: formatStart(movedAt, TZ) } as Record<string, string>, staff))).toBe(`Event \`${eventId}\` updated.`);
    expect(lastCardEdit()!.embeds[0].description).toContain(`<t:${movedAt / 1000}:F>`);

    // The old reminder time passes quietly; the new one DMs whoever is going.
    await tickAt(startAt - 60 * 60_000 + 30_000);
    expect(dmsTo(MOD)).toEqual([]);
    await tickAt(movedAt - 60 * 60_000 + 30_000);
    expect(dmsTo(MOD)).toEqual([`⏰ **Raid, night** starts <t:${movedAt / 1000}:R> (<t:${movedAt / 1000}:F>).`]);
    expect(dmsTo(MEMBER)).toEqual([]);
    await tickAt(movedAt - 10 * 60_000 + 30_000);
    expect(dmsTo(MOD)).toHaveLength(1);
  });

  it("at the end the role is taken, the card closes, and a repeating event posts the next card", async () => {
    await tickAt(movedAt + 90 * 60_000 + 30_000);
    expect(calls.filter((c) => c.fn === "removeRole").map((c) => c.args)).toEqual([[GUILD, MOD, ATTENDEE_ROLE]]);
    const closed = calls.find((c) => c.fn === "editMessage")!.args[2] as Card;
    expect(closed.embeds[0].title).toBe("🏁 Raid, night");
    expect(closed.embeds[0].description).toContain("This event has ended.");
    expect(closed.components[0].components.every((b) => b.disabled)).toBe(true);

    const posted = calls.find((c) => c.fn === "sendMessage" && c.args[0] === EVENTS_CHANNEL)!.args[1] as Card;
    const next = movedAt + 7 * 86_400_000;
    expect(posted.embeds[0].title).toBe("📅 Raid, night");
    expect(posted.embeds[0].description).toContain(`<t:${next / 1000}:F>`);
    expect(Object.keys(fieldsOf(posted))).toEqual(["✅ Going (0/1)", "❔ Maybe (0)", "❌ Not going (0)", "⏳ Waitlist (0)"]);
    nextId = /^dc:events:g-([a-f0-9]{8})$/.exec(posted.components[0].components[0].custom_id)![1];
    expect(nextId).not.toBe(eventId);
    expect(posted.embeds[0].footer.text).toBe(`Event id ${nextId} · series ${eventId}`);

    // The timer firing again does nothing.
    await tickAt(movedAt + 91 * 60_000);
    expect(calls.filter((c) => c.fn === "sendMessage")).toEqual([]);
    expect(await said(press(`dc:events:g-${eventId}`, { id: THIRD }))).toBe("This event is not open any more.");
    const listed = await said(command("list"));
    expect(listed).toContain(`\`${nextId}\``);
    expect(listed).not.toContain(`\`${eventId}\``);
  });

  it("cancel closes the card, tells Going by DM and stops the schedules", async () => {
    expect(await said(press(`dc:events:g-${nextId}`, { id: MEMBER }))).toContain("You are going!");
    expect(await said(command("cancel", { id: nextId }, { id: THIRD }))).toBe("Only the event's creator and the staff (Manage Events) can change it.");
    expect(await said(command("cancel", { id: nextId }, staff))).toBe(`Event \`${nextId}\` cancelled.`);
    const card = lastCardEdit()!;
    expect(card.embeds[0].title).toBe("🚫 Raid, night");
    expect(card.embeds[0].description).toContain("This event was cancelled.");
    expect(card.components[0].components.every((b) => b.disabled)).toBe(true);
    expect(card.content).toBe("");
    const next = movedAt + 7 * 86_400_000;
    expect(dmsTo(MEMBER)).toEqual([`**Raid, night** (<t:${next / 1000}:F>) was cancelled.`]);
    expect(calls.find((c) => c.fn === "removeRole")?.args).toEqual([GUILD, MEMBER, ATTENDEE_ROLE]);

    await tickAt(next - 60 * 60_000 + 30_000);
    expect(calls.filter((c) => c.fn === "sendMessage" || c.fn === "editMessage")).toEqual([]);
    await tickAt(next + 91 * 60_000);
    expect(calls.filter((c) => c.fn === "sendMessage" || c.fn === "editMessage")).toEqual([]);
    expect(await said(command("list"))).toBe("No upcoming events in this server.");
  });

  it("reminds in the channel when asked, showing the role and pinging who is going", async () => {
    const start = Math.floor((now() + 86_400_000) / 60_000) * 60_000;
    const made = await create({ role_to_ping: PING_ROLE, remind_in_channel: true }, { title: "Movie", start: formatStart(start, TZ), minutes: "120" }, staff);
    expect(Object.keys(fieldsOf(made.card))).toEqual(["✅ Going (0)", "❔ Maybe (0)", "❌ Not going (0)"]);
    expect(await said(press(`dc:events:g-${made.id}`, { id: MEMBER }))).toContain("You are going!");
    expect(await said(press(`dc:events:g-${made.id}`, { id: MOD }))).toContain("You are going!");

    await tickAt(start - 60 * 60_000 + 30_000);
    const sent = calls.filter((c) => c.fn === "sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0].args[0]).toBe(CHANNEL);
    expect(String(sent[0].args[1])).toBe(`<@&${PING_ROLE}> ⏰ **Movie** starts <t:${start / 1000}:R> (<t:${start / 1000}:F>).\n<@${MEMBER}> <@${MOD}>`);

    // Not repeating: it ends with no new card.
    await tickAt(start + 121 * 60_000);
    expect(calls.filter((c) => c.fn === "sendMessage")).toEqual([]);
    expect((calls.find((c) => c.fn === "editMessage")!.args[2] as Card).embeds[0].title).toBe("🏁 Movie");
  });

  it("answers in Spanish to a Spanish client", async () => {
    expect(await said({ ...command("list"), locale: "es-ES" })).toBe("No hay eventos próximos en este servidor.");
  });

  it("a calendar feed: a secret address, one VCALENDAR of the server's events, and regenerate replaces the key", async () => {
    const MANAGE_GUILD = String(1n << 5n);
    const feedCommand = (who: Who, regenerate?: boolean) => ({
      type: 2,
      id: "1",
      token: "interaction-token",
      guild_id: GUILD,
      channel_id: CHANNEL,
      member: memberOf(who),
      data: { name: "events-feed", options: regenerate === undefined ? [] : [{ name: "regenerate", type: 5, value: regenerate }] },
    });
    const feed = (key?: string) => app.request(`/guilds/${GUILD}/events.ics${key === undefined ? "" : `?key=${encodeURIComponent(key)}`}`);
    const keyIn = (text: string) => /\/api\/dc\/guilds\/\d+\/events\.ics\?key=([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? "";

    // No key made yet: nothing is served, with or without a guess.
    expect((await feed()).status).toBe(404);
    expect((await feed("a".repeat(43))).status).toBe(404);

    expect(await said(feedCommand(staff))).toBe("Only the staff (Manage Server) can do that.");
    const shown = await said(feedCommand({ permissions: MANAGE_GUILD }));
    expect(shown).toContain("This server's calendar feed:");
    expect(shown).toContain("From URL");
    const key = keyIn(shown);
    // 32 random bytes in base64url.
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(keyIn(await said(feedCommand({ permissions: MANAGE_GUILD })))).toBe(key);

    const start = Math.floor((now() + 2 * 86_400_000) / 60_000) * 60_000;
    await create({}, { title: "Feed party", start: formatStart(start, TZ), minutes: "90" }, staff);

    const res = await feed(key);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/calendar");
    expect(res.headers.get("cache-control")).toBe("private, max-age=300");
    const ics = await res.text();
    expect(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics).toContain("X-WR-CALNAME:Events of Events\r\n");
    expect(ics).toContain("REFRESH-INTERVAL;VALUE=DURATION:PT5M\r\n");
    expect(ics).toContain("SUMMARY:Feed party\r\n");
    const iso = new Date(start).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    expect(ics).toContain(`DTSTART:${iso}\r\n`);
    // The event that ended a moment ago is still there; a repeating series appears once.
    expect(ics).toContain("SUMMARY:Movie\r\n");
    const uids = ics.split("\r\n").filter((l) => l.startsWith("UID:"));
    expect(uids.length).toBeGreaterThanOrEqual(2);
    expect(new Set(uids).size).toBe(uids.length);
    expect(ics.split("BEGIN:VEVENT").length - 1).toBe(uids.length);

    // A wrong key, one character off, is refused like no key at all.
    const wrong = `${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`;
    expect((await feed(wrong)).status).toBe(404);
    expect((await feed("")).status).toBe(404);

    // Regenerate: the old address stops working, the new one serves.
    const again = await said(feedCommand({ permissions: MANAGE_GUILD }, true));
    expect(again).toContain("New calendar feed address. The old one no longer works");
    const fresh = keyIn(again);
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fresh).not.toBe(key);
    expect((await feed(key)).status).toBe(404);
    expect((await feed(fresh)).status).toBe(200);
  });
});

describe("operations from an inert context", () => {
  // The repository's guards list every kon's operations with `inertCtx()`, a proxy that answers every
  // property with itself: reading its site URL must not loop.
  it("builds kon-dc's operations without hanging", () => {
    const ops = operationsOf({ operations: (ctx) => dcOperations(ctx) }, inertCtx());
    expect(ops.some((o) => o.id === "events-feed")).toBe(true);
  });
});
