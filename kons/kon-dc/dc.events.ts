/**
 * kon-dc — events: sign-ups with a live card (like Apollo)
 * ============================================================================
 *
 *   /event create   a form (title, description, start, minutes, capacity); the command's options
 *                   choose the channel, a role to mention, a repetition, a role for Going members
 *                   and reminders in the channel instead of by DM
 *   the card        a live embed: the start as Discord timestamps, Going (n/capacity), Maybe, Not
 *                   going and the waitlist, and ✅ ❔ ❌ buttons; one answer per member
 *   capacity        a full Going sends a ✅ to the waitlist; whoever leaves Going frees a place for
 *                   the first one waiting, who is moved and told by DM
 *   attendee role   given on Going, taken on leaving Going, taken from everyone when it ends
 *   reminders       `remindMinutesBefore` (default [60]): a DM to each Going member, or one message
 *                   in the card's channel mentioning the role and the Going members
 *   repetition      when an occurrence ends a new card is posted for the next one, answers cleared,
 *                   same series id; monthly keeps the day of the month (clamped to short months)
 *   /event list | edit | cancel | ics
 *   calendar feed   `/events-feed` (Manage Server) shows GET /api/dc/guilds/<id>/events.ics?key=…, one
 *                   VCALENDAR of the upcoming and recent events that Google Calendar subscribes to
 *                   ("From URL"); the key is 256 random bits in kv, compared in constant time, and
 *                   `regenerate` replaces it
 *
 * State is this module's own: one JSON record per event (`ev:<id>`), an index of at most 25 events
 * per server (ended and cancelled ones are pruned first), the answers in `rt.lists` (`ev-<id>-g`,
 * `-m`, `-n`, `-w`) and one-off schedules with stable keys (`rem-<id>-<minutes>`, `end-<id>`), so an
 * edited start moves them instead of adding more.
 *
 * Times: the form's start is wall-clock time in the module's `timeZone` (IANA). The engine's own
 * zoned-time helpers are private to dc.engine.ts, so the same two Intl-based functions live here:
 * `wallClock` reads an instant's parts in a zone, `instantOf` finds the instant of a wall-clock time
 * (daylight saving included) by measuring the zone's offset twice.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { z } from "@kitsuden/kon-sdk/zod";

import { Snowflake } from "./dc.contract";
import { langOf, translate, type Lang } from "./dc.i18n";
import {
  clip,
  customId,
  defineDcModule,
  hasPermissions,
  messageOf,
  permissionBits,
  registerDcModule,
  type DcModule,
  type ModalPayload,
  type ModuleRuntime,
  type Reply,
} from "./dc.modules";
import type { MessagePayload } from "./dc.rest";

// ── Times in a zone ─────────────────────────────────────────────────────────────────────────────

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock parts of an instant in a time zone. */
export function wallClock(t: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(t));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour") % 24, mi: get("minute"), s: get("second") };
}

/** The instant of a wall-clock time in a time zone. */
export function instantOf(y: number, m: number, d: number, h: number, mi: number, timeZone: string): number {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const offsetAt = (t: number) => {
    const z = wallClock(t, timeZone);
    return Date.UTC(z.y, z.m - 1, z.d, z.h, z.mi, z.s) - Math.floor(t / 1000) * 1000;
  };
  const first = guess - offsetAt(guess);
  return guess - offsetAt(first);
}

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** "YYYY-MM-DD HH:mm" (a T also works) in a zone → its instant and parts; null when it is not a date. */
export function parseStart(value: string, timeZone: string): { at: number; y: number; m: number; d: number; h: number; mi: number } | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (y < 2000 || y > 2200 || mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo) || h > 23 || mi > 59) return null;
  return { at: instantOf(y, mo, d, h, mi, timeZone), y, m: mo, d, h, mi };
}

/** An instant as the form shows it: "YYYY-MM-DD HH:mm" in a zone. */
export function formatStart(t: number, timeZone: string): string {
  const z = wallClock(t, timeZone);
  return `${z.y}-${pad(z.m)}-${pad(z.d)} ${pad(z.h)}:${pad(z.mi)}`;
}

export const RECURRENCES = ["none", "daily", "weekly", "biweekly", "monthly"] as const;
export type Recurrence = (typeof RECURRENCES)[number];

/**
 * The next occurrence's start: the same wall-clock time `days` later, or next month on the anchor
 * day (31 → 28/29/30 in short months, and back to 31 after). Null when it does not repeat.
 */
export function nextOccurrence(start: number, recurrence: Recurrence, timeZone: string, wall: { h: number; mi: number }, anchorDay: number): number | null {
  if (recurrence === "none") return null;
  const z = wallClock(start, timeZone);
  if (recurrence === "monthly") {
    const y = z.m === 12 ? z.y + 1 : z.y;
    const m = z.m === 12 ? 1 : z.m + 1;
    return instantOf(y, m, Math.min(anchorDay, daysIn(y, m)), wall.h, wall.mi, timeZone);
  }
  const days = recurrence === "daily" ? 1 : recurrence === "weekly" ? 7 : 14;
  const day = new Date(Date.UTC(z.y, z.m - 1, z.d + days));
  return instantOf(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), wall.h, wall.mi, timeZone);
}

// ── ICS (RFC 5545) ──────────────────────────────────────────────────────────────────────────────

/** TEXT as RFC 5545 §3.3.11 wants it: \ ; , escaped, line breaks as \n, other controls dropped. */
export function icsEscape(text: string): string {
  let out = "";
  for (const c of text.replace(/\r\n?/g, "\n")) {
    if (c === "\\" || c === ";" || c === ",") out += `\\${c}`;
    else if (c === "\n") out += "\\n";
    else if (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) continue;
    else out += c;
  }
  return out;
}

/** Folds a content line at 75 octets (§3.1), never inside a UTF-8 character. */
export function icsFold(line: string): string {
  const enc = new TextEncoder();
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    // A continuation line starts with one space, which counts.
    const limit = out.length ? 74 : 75;
    if (bytes + n > limit) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const icsUtc = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
};
const icsLocal = (t: number, tz: string) => {
  const z = wallClock(t, tz);
  return `${z.y}${pad(z.m)}${pad(z.d)}T${pad(z.h)}${pad(z.mi)}00`;
};

export interface IcsInput {
  uid: string;
  title: string;
  description: string;
  start: number;
  minutes: number;
  now: number;
  timeZone: string;
  recurrence: Recurrence;
  anchorDay: number;
  cancelled: boolean;
  url: string | null;
}

/**
 * One VEVENT in a VCALENDAR. A one-off event is written in UTC. A repeating one in a zone other than
 * UTC is written in that zone's wall-clock time (TZID with the IANA name, which Google Calendar and
 * Outlook read), so its repetitions keep their hour across daylight saving.
 */
export function buildIcs(e: IcsInput): string {
  return buildCalendar([e]);
}

/**
 * Several events in one VCALENDAR (the subscribable feed). `name` becomes the calendar's name in
 * Google Calendar and Apple Calendar; `refreshMinutes` asks clients to poll that often.
 */
export function buildCalendar(events: IcsInput[], extra: { name?: string; refreshMinutes?: number } = {}): string {
  const refresh = extra.refreshMinutes ? `PT${Math.max(1, Math.round(extra.refreshMinutes))}M` : null;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Kitsuden//kon-dc events//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    ...(extra.name ? [`X-WR-CALNAME:${icsEscape(extra.name)}`] : []),
    ...(refresh ? [`REFRESH-INTERVAL;VALUE=DURATION:${refresh}`, `X-PUBLISHED-TTL:${refresh}`] : []),
    ...events.flatMap(veventLines),
    "END:VCALENDAR",
  ];
  return `${lines.map(icsFold).join("\r\n")}\r\n`;
}

function veventLines(e: IcsInput): string[] {
  const zoned = e.recurrence !== "none" && e.timeZone !== "UTC";
  const end = e.start + e.minutes * 60_000;
  const rrule =
    e.recurrence === "none"
      ? null
      : e.recurrence === "daily"
        ? "FREQ=DAILY"
        : e.recurrence === "weekly"
          ? "FREQ=WEEKLY"
          : e.recurrence === "biweekly"
            ? "FREQ=WEEKLY;INTERVAL=2"
            : e.anchorDay > 28
              ? // The anchor day, or the month's last day when the month is shorter.
                `FREQ=MONTHLY;BYMONTHDAY=${Array.from({ length: e.anchorDay - 27 }, (_, i) => 28 + i).join(",")};BYSETPOS=-1`
              : "FREQ=MONTHLY";
  return [
    "BEGIN:VEVENT",
    `UID:${icsEscape(e.uid)}`,
    `DTSTAMP:${icsUtc(e.now)}`,
    zoned ? `DTSTART;TZID=${e.timeZone}:${icsLocal(e.start, e.timeZone)}` : `DTSTART:${icsUtc(e.start)}`,
    zoned ? `DTEND;TZID=${e.timeZone}:${icsLocal(end, e.timeZone)}` : `DTEND:${icsUtc(end)}`,
    ...(rrule ? [`RRULE:${rrule}`] : []),
    `SUMMARY:${icsEscape(e.title)}`,
    ...(e.description ? [`DESCRIPTION:${icsEscape(e.description)}`] : []),
    ...(e.url ? [`URL:${e.url}`] : []),
    `STATUS:${e.cancelled ? "CANCELLED" : "CONFIRMED"}`,
    "END:VEVENT",
  ];
}

// ── Settings and state ──────────────────────────────────────────────────────────────────────────

const EventsConfig = z
  .object({
    timeZone: z
      .string()
      .min(1)
      .max(64)
      .refine(validTimeZone, { message: "An IANA time zone, like America/Lima or Europe/Madrid" })
      .default("UTC")
      .meta({ title: "Time zone", description: "The form's start is read in it (IANA, e.g. America/Lima)" }),
    creatorRoleIds: z
      .array(Snowflake)
      .max(10)
      .default([])
      .meta({ title: "Creator role ids", description: "Who may create events besides members with Manage Events" }),
    remindMinutesBefore: z
      .array(z.number().int().min(1).max(10_080))
      .max(5)
      .refine((l) => new Set(l).size === l.length, { message: "The same reminder twice" })
      .default([60])
      .meta({ title: "Reminders (minutes before)", description: "Each Going member gets a DM this long before the start; empty = no reminders" }),
    remindInChannel: z
      .boolean()
      .default(false)
      .meta({ title: "Remind in the channel", description: "Default for new events: one message in the card's channel (mentioning the role) instead of DMs" }),
    color: z.number().int().min(0).max(0xffffff).default(0x5865f2).meta({ title: "Card colour", description: "As a number (0x5865F2 = 5793266)" }),
  })
  .strict();
type EventsConfig = z.output<typeof EventsConfig>;

interface EventRec {
  id: string;
  series: string;
  title: string;
  description: string;
  start: number;
  minutes: number;
  capacity: number;
  channelId: string;
  messageId: string | null;
  pingRoleId: string | null;
  attendeeRoleId: string | null;
  remindInChannel: boolean;
  recurrence: Recurrence;
  timeZone: string;
  /** The wall-clock time repetitions keep. */
  wall: { h: number; mi: number };
  /** The day of the month a monthly event keeps. */
  anchorDay: number;
  creatorId: string;
  status: "scheduled" | "ended" | "cancelled";
  /** The reminders scheduled for it (minutes before), so an edit or a cancel can move them. */
  reminders: number[];
}

/** What `/event create`'s options chose, kept while the member fills the form. */
interface Draft {
  nonce: string;
  channelId: string;
  pingRoleId: string | null;
  attendeeRoleId: string | null;
  recurrence: Recurrence;
  remindInChannel: boolean;
}

/** Events (upcoming and recently ended) per server. */
export const MAX_EVENTS = 25;
/** An ended or cancelled event leaves the index this long after its end. */
const KEEP_ENDED_MS = 7 * 86_400_000;
const MAX_CAPACITY = 1000;
const MAX_MINUTES = 43_200;
/** Names a card lists per answer. */
const SHOWN = 15;
/** DMs one reminder or one cancellation sends at most (Discord rate-limits DMs). */
const MAX_DMS = 200;

const MODULE = "events";
const evKey = (id: string) => `ev:${id}`;
const list = (id: string, which: "g" | "m" | "n" | "w") => `ev-${id}-${which}`;
const remKey = (id: string, minutes: number) => `rem-${id}-${minutes}`;
const endKey = (id: string) => `end-${id}`;
const newId = () => randomUUID().replace(/-/g, "").slice(0, 8);
const ID = /^[a-f0-9]{8}$/;
const idOf = (v: unknown) => {
  const s = String(v ?? "").trim().toLowerCase();
  return ID.test(s) ? s : null;
};
const snowflake = (v: unknown) => (typeof v === "string" && /^\d{15,20}$/.test(v) ? v : null);
const unix = (t: number) => Math.floor(t / 1000);

const ME = (text: string): Reply => ({ content: clip(text), ephemeral: true });

function parseEvent(raw: unknown): EventRec | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as EventRec;
  } catch {
    return null;
  }
}
const loadEvent = async (rt: Pick<ModuleRuntime, "kv">, id: string) => parseEvent(await rt.kv.get(evKey(id)));
const saveEvent = (rt: ModuleRuntime, ev: EventRec) => rt.kv.set(evKey(ev.id), JSON.stringify(ev));

async function readIndex(rt: Pick<ModuleRuntime, "kv">): Promise<{ raw: unknown; ids: string[] }> {
  const raw = await rt.kv.get("index");
  try {
    const ids = typeof raw === "string" ? (JSON.parse(raw) as unknown) : [];
    return { raw, ids: Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string" && ID.test(x)) : [] };
  } catch {
    return { raw, ids: [] };
  }
}

/** Changes the index with a compare-and-set, so two creations at once both land. */
async function changeIndex(rt: ModuleRuntime, change: (ids: string[]) => string[]) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { raw, ids } = await readIndex(rt);
    const next = JSON.stringify(change(ids).slice(-MAX_EVENTS * 2));
    if (!rt.kv.swap) return rt.kv.set("index", next);
    if (await rt.kv.swap("index", raw, next)) return;
  }
}

async function forget(rt: ModuleRuntime, ev: EventRec) {
  for (const m of ev.reminders) await rt.schedule.cancel(remKey(ev.id, m));
  await rt.schedule.cancel(endKey(ev.id));
  for (const w of ["g", "m", "n", "w"] as const) await rt.lists.clear(list(ev.id, w));
  await rt.kv.set(evKey(ev.id), "");
}

/**
 * Drops ended and cancelled events a week after their end, and more of them (oldest first) while
 * the index has no room for one more. Gives the events left.
 */
async function prune(rt: ModuleRuntime): Promise<EventRec[]> {
  const { ids } = await readIndex(rt);
  const now = rt.now().getTime();
  const all: EventRec[] = [];
  const gone = new Set<string>();
  for (const id of ids) {
    const ev = await loadEvent(rt, id);
    if (!ev) gone.add(id);
    else all.push(ev);
  }
  const done = all.filter((e) => e.status !== "scheduled").sort((a, b) => a.start - b.start);
  let left = all.length;
  for (const ev of done) {
    const old = ev.start + ev.minutes * 60_000 + KEEP_ENDED_MS < now;
    if (old || left >= MAX_EVENTS) {
      await forget(rt, ev);
      gone.add(ev.id);
      left--;
    }
  }
  if (gone.size) await changeIndex(rt, (cur) => cur.filter((id) => !gone.has(id)));
  return all.filter((e) => !gone.has(e.id));
}

/** An event as a calendar entry: one UID per occurrence, or per series when it repeats (RRULE). */
function icsInputOf(ev: EventRec, guildId: string, now: number): IcsInput {
  return {
    uid: `${ev.recurrence === "none" ? ev.id : ev.series}@kon-dc.${guildId}`,
    title: ev.title,
    description: ev.description,
    start: ev.start,
    minutes: ev.minutes,
    now,
    timeZone: ev.timeZone,
    recurrence: ev.recurrence,
    anchorDay: ev.anchorDay,
    cancelled: ev.status === "cancelled",
    url: ev.messageId ? `https://discord.com/channels/${guildId}/${ev.channelId}/${ev.messageId}` : null,
  };
}

// ── The calendar feed (GET /api/dc/guilds/:guildId/events.ics?key=…) ──

/** Where the server's feed key lives in this module's kv. */
const FEED_KEY = "feed-key";
/** Minutes calendar apps are asked to wait between two reads (and the route's Cache-Control). */
export const FEED_REFRESH_MINUTES = 5;

/** A new feed key: 32 random bytes (256 bits), base64url. */
export const newFeedKey = () => randomBytes(32).toString("base64url");

/** Compares a key someone sent with the stored one in constant time (both hashed to the same length first). */
export function feedKeyMatches(stored: unknown, given: string | null | undefined): boolean {
  if (typeof stored !== "string" || stored.length < 32 || !given) return false;
  const a = createHash("sha256").update(stored).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

/** The installation's public address (the core's site URL), set when the routes are built. */
let feedSiteUrl = "";
export function setEventsFeedSiteUrl(url: unknown) {
  // Only a real string: an inert context answers every property with itself, and `endsWith` on that
  // is truthy forever.
  let end = typeof url === "string" ? url.trim() : "";
  while (end.endsWith("/")) end = end.slice(0, -1);
  feedSiteUrl = /^https?:\/\//.test(end) ? end : "";
}
const feedPath = (guildId: string, key: string) => `/api/dc/guilds/${guildId}/events.ics?key=${key}`;

/**
 * The server's events as one VCALENDAR, or null when `key` is not the server's feed key (no key set
 * yet counts as wrong). Upcoming events and the ones ended or cancelled in the last week; a repeating
 * series once (its next occurrence carries the RRULE). Reads only: it never prunes.
 */
export async function eventsFeed(rt: ModuleRuntime, guildName: string, key: string | null | undefined): Promise<string | null> {
  if (!feedKeyMatches(await rt.kv.get(FEED_KEY), key)) return null;
  const now = rt.now().getTime();
  const byUid = new Map<string, EventRec>();
  for (const id of (await readIndex(rt)).ids) {
    const ev = await loadEvent(rt, id);
    if (!ev) continue;
    if (ev.status !== "scheduled" && ev.start + ev.minutes * 60_000 + KEEP_ENDED_MS < now) continue;
    const uid = ev.recurrence === "none" ? ev.id : ev.series;
    const had = byUid.get(uid);
    // The scheduled occurrence of a series wins over an ended one; otherwise the later one.
    if (!had || (ev.status === "scheduled" && had.status !== "scheduled") || (ev.status === had.status && ev.start > had.start)) byUid.set(uid, ev);
  }
  const events = [...byUid.values()].sort((a, b) => a.start - b.start).map((ev) => icsInputOf(ev, rt.guildId, now));
  return buildCalendar(events, { name: guildName ? rt.t("Events of {server}", { server: guildName }) : rt.t("Discord events"), refreshMinutes: FEED_REFRESH_MINUTES });
}

/** `/events-feed`: shows the feed's address (making its key the first time), or replaces the key. */
async function feedCommand(regenerate: boolean, rt: ModuleRuntime): Promise<Reply> {
  if (!hasPermissions(rt.memberPermissions, ["manage_guild"])) return ME(rt.t("Only the staff (Manage Server) can do that."));
  const stored = await rt.kv.get(FEED_KEY);
  let key = typeof stored === "string" && stored.length >= 32 ? stored : null;
  if (!key || regenerate) {
    const next = newFeedKey();
    // A compare-and-set: two first calls at once end with one key, and both show it.
    if (rt.kv.swap && !(await rt.kv.swap(FEED_KEY, stored, next))) key = String(await rt.kv.get(FEED_KEY));
    else {
      if (!rt.kv.swap) await rt.kv.set(FEED_KEY, next);
      key = next;
    }
    if (regenerate) rt.emit("dc:events:feed-key-replaced", { guildId: rt.guildId, by: rt.user?.id ?? null });
  }
  const path = feedPath(rt.guildId, key);
  const where = feedSiteUrl
    ? `<${feedSiteUrl}${path}>`
    : `\`${path}\`\n${rt.t("Put this installation's public address (the one that serves /api/dc) in front of it.")}`;
  const lines = [
    regenerate ? rt.t("New calendar feed address. The old one no longer works: calendars that used it must subscribe again.") : rt.t("This server's calendar feed:"),
    where,
    rt.t("In Google Calendar: Other calendars → + → From URL, and paste it. Calendar apps refresh it every few hours."),
    rt.t("Anyone with this address can read the server's events: share it only with members, and run /events-feed regenerate:True if it leaks."),
  ];
  return ME(lines.join("\n"));
}

const canCreate = (config: EventsConfig, roles: string[], permissions: string | null) =>
  hasPermissions(permissions, ["manage_events"]) || config.creatorRoleIds.some((r) => roles.includes(r));
const canManage = (config: EventsConfig, ev: EventRec, userId: string | undefined, roles: string[], permissions: string | null) =>
  canCreate(config, roles, permissions) || (!!userId && ev.creatorId === userId);

// ── The card ────────────────────────────────────────────────────────────────────────────────────

async function names(rt: ModuleRuntime, name: string): Promise<{ n: number; text: string }> {
  const n = await rt.lists.count(name);
  if (!n) return { n, text: rt.t("Nobody yet") };
  const shown = (await rt.lists.members(name, SHOWN)).map((u) => `<@${u}>`).join(", ");
  return { n, text: clip(n > SHOWN ? `${shown} ${rt.t("and {n} more", { n: n - SHOWN })}` : shown, 1024) };
}

function repeats(rt: ModuleRuntime, r: Recurrence): string | null {
  if (r === "daily") return rt.t("Repeats daily");
  if (r === "weekly") return rt.t("Repeats weekly");
  if (r === "biweekly") return rt.t("Repeats every two weeks");
  if (r === "monthly") return rt.t("Repeats monthly");
  return null;
}

async function card(ev: EventRec, config: EventsConfig, rt: ModuleRuntime): Promise<MessagePayload> {
  const [going, maybe, no, wait] = await Promise.all([names(rt, list(ev.id, "g")), names(rt, list(ev.id, "m")), names(rt, list(ev.id, "n")), names(rt, list(ev.id, "w"))]);
  const open = ev.status === "scheduled";
  const lines = [
    ev.description ? clip(ev.description, 1500) : null,
    ev.status === "cancelled" ? `**${rt.t("This event was cancelled.")}**` : ev.status === "ended" ? `**${rt.t("This event has ended.")}**` : null,
    rt.t("Starts <t:{at}:F> (<t:{at}:R>)", { at: unix(ev.start) }),
    rt.t("Lasts {minutes} min", { minutes: ev.minutes }),
    repeats(rt, ev.recurrence),
    ev.attendeeRoleId ? rt.t("Going members get <@&{role}>", { role: ev.attendeeRoleId }) : null,
  ].filter((l): l is string => !!l);
  const fields = [
    { name: ev.capacity ? rt.t("✅ Going ({n}/{cap})", { n: going.n, cap: ev.capacity }) : rt.t("✅ Going ({n})", { n: going.n }), value: going.text, inline: true },
    { name: rt.t("❔ Maybe ({n})", { n: maybe.n }), value: maybe.text, inline: true },
    { name: rt.t("❌ Not going ({n})", { n: no.n }), value: no.text, inline: true },
    ...(ev.capacity ? [{ name: rt.t("⏳ Waitlist ({n})", { n: wait.n }), value: wait.text, inline: false }] : []),
  ];
  const button = (which: "g" | "m" | "n", label: string, emoji: string, style: number) => ({
    type: 2,
    style: open ? style : 2,
    label: clip(label, 80),
    emoji: { name: emoji },
    custom_id: customId(MODULE, `${which}-${ev.id}`),
    disabled: !open,
  });
  const prefix = ev.status === "cancelled" ? "🚫" : ev.status === "ended" ? "🏁" : "📅";
  return {
    // The role is shown, not pinged: bot messages ping users only (dc.rest.ts).
    content: ev.pingRoleId && open ? `<@&${ev.pingRoleId}>` : "",
    embeds: [
      {
        title: clip(`${prefix} ${ev.title}`, 256),
        description: clip(lines.join("\n"), 4000),
        color: open ? config.color : 0x99aab5,
        fields,
        footer: { text: clip(rt.t("Event id {id} · series {series}", { id: ev.id, series: ev.series }), 2048) },
        timestamp: new Date(ev.start).toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [button("g", rt.t("Going"), "✅", 3), button("m", rt.t("Maybe"), "❔", 1), button("n", rt.t("Not going"), "❌", 2)],
      },
    ],
  };
}

async function refresh(ev: EventRec, config: EventsConfig, rt: ModuleRuntime) {
  if (!ev.messageId) return;
  try {
    await rt.rest.editMessage(ev.channelId, ev.messageId, await card(ev, config, rt));
  } catch (err) {
    rt.problems.report({ area: "panels", source: `event:${ev.id}`, error: err, message: "Events: the card could not be updated" });
  }
}

// ── Roles, DMs, reminders ───────────────────────────────────────────────────────────────────────

async function role(rt: ModuleRuntime, ev: EventRec, userId: string, give: boolean) {
  if (!ev.attendeeRoleId) return;
  try {
    if (give) await rt.rest.addRole(rt.guildId, userId, ev.attendeeRoleId);
    else await rt.rest.removeRole(rt.guildId, userId, ev.attendeeRoleId);
  } catch (err) {
    rt.problems.report({
      area: "permissions",
      source: `role:${ev.attendeeRoleId}`,
      error: err,
      message: "Events: Discord refused the attendee role",
      hint: "The bot needs Manage Roles, and its role must be above the attendee role.",
    });
  }
}

/** A DM; closed DMs are normal and only logged. */
async function dm(rt: ModuleRuntime, userId: string, text: string): Promise<boolean> {
  try {
    await rt.rest.sendMessage(await rt.rest.openDm(userId), clip(text));
    return true;
  } catch (err) {
    rt.logger.info("Events: DM not delivered", { message: messageOf(err) });
    return false;
  }
}

/**
 * Fills free places from the waitlist, first come first served. Leaving the waitlist is the claim:
 * two members leaving Going at once cannot both move the same one.
 */
async function promote(ev: EventRec, rt: ModuleRuntime): Promise<string[]> {
  const moved: string[] = [];
  if (!ev.capacity) return moved;
  for (let round = 0; round < MAX_CAPACITY; round++) {
    if ((await rt.lists.count(list(ev.id, "g"))) >= ev.capacity) break;
    let claimed: string | null = null;
    for (const candidate of await rt.lists.members(list(ev.id, "w"), 5)) {
      if (await rt.lists.leave(list(ev.id, "w"), candidate)) {
        claimed = candidate;
        break;
      }
    }
    if (!claimed) break;
    await rt.lists.join(list(ev.id, "g"), claimed);
    moved.push(claimed);
    await role(rt, ev, claimed, true);
    await dm(rt, claimed, rt.t("A place opened up: you are now going to **{title}** (<t:{at}:F>).", { title: clip(ev.title, 200), at: unix(ev.start) }));
  }
  return moved;
}

/** Puts the reminders and the end on the schedule, moving the ones already there. */
async function scheduleEvent(ev: EventRec, config: EventsConfig, rt: ModuleRuntime) {
  for (const m of ev.reminders) await rt.schedule.cancel(remKey(ev.id, m));
  ev.reminders = [];
  const now = rt.now().getTime();
  for (const m of config.remindMinutesBefore) {
    const at = ev.start - m * 60_000;
    if (at <= now) continue;
    await rt.schedule.at(new Date(at), { id: ev.id, minutes: m }, remKey(ev.id, m));
    ev.reminders.push(m);
  }
  await rt.schedule.at(new Date(ev.start + ev.minutes * 60_000), { id: ev.id }, endKey(ev.id));
}

async function remind(ev: EventRec, rt: ModuleRuntime) {
  const text = rt.t("⏰ **{title}** starts <t:{at}:R> (<t:{at}:F>).", { title: clip(ev.title, 200), at: unix(ev.start) });
  const going = await rt.lists.members(list(ev.id, "g"), MAX_DMS);
  if (ev.remindInChannel) {
    // Bot messages may only ping users (dc.rest.ts): the role is shown, the Going members are pinged.
    const who = going.map((u) => `<@${u}>`).join(" ");
    const content = clip([ev.pingRoleId ? `<@&${ev.pingRoleId}> ${text}` : text, who].filter(Boolean).join("\n"));
    try {
      await rt.rest.sendMessage(ev.channelId, content);
      rt.problems.clear("schedule", `event:${ev.id}`);
    } catch (err) {
      rt.problems.report({ area: "schedule", source: `event:${ev.id}`, error: err, message: "Events: the reminder could not be posted" });
    }
    return;
  }
  for (const u of going) await dm(rt, u, text);
}

// ── Lifecycle ───────────────────────────────────────────────────────────────────────────────────

async function postNew(ev: EventRec, config: EventsConfig, rt: ModuleRuntime): Promise<boolean> {
  try {
    const sent = await rt.rest.sendMessage(ev.channelId, await card(ev, config, rt));
    ev.messageId = sent.id;
  } catch (err) {
    rt.problems.report({ area: "schedule", source: `event:${ev.series}`, error: err, message: "Events: the card could not be posted" });
    return false;
  }
  await scheduleEvent(ev, config, rt);
  await saveEvent(rt, ev);
  await changeIndex(rt, (ids) => [...ids.filter((x) => x !== ev.id), ev.id]);
  return true;
}

/** The end: roles taken, the card closed, and the next card when it repeats. Claimed once. */
async function finish(id: string, config: EventsConfig, rt: ModuleRuntime) {
  const ev = await claimEnd(rt, id);
  if (!ev) return;
  for (const m of ev.reminders) await rt.schedule.cancel(remKey(ev.id, m));
  if (ev.attendeeRoleId) for (const u of await rt.lists.members(list(id, "g"), 10_000)) await role(rt, ev, u, false);
  await refresh(ev, config, rt);
  if (ev.recurrence === "none") return;

  // The next occurrence still to come (ones missed while the bot was down are skipped).
  const now = rt.now().getTime();
  let start: number | null = nextOccurrence(ev.start, ev.recurrence, ev.timeZone, ev.wall, ev.anchorDay);
  for (let i = 0; i < 1000 && start !== null && start + ev.minutes * 60_000 <= now; i++) start = nextOccurrence(start, ev.recurrence, ev.timeZone, ev.wall, ev.anchorDay);
  if (start === null || start + ev.minutes * 60_000 <= now) return;
  await prune(rt);
  const next: EventRec = { ...ev, id: newId(), start, messageId: null, status: "scheduled", reminders: [] };
  await postNew(next, config, rt);
}

/**
 * Marks an event ended with a compare-and-set on its record: the end timer firing on two replicas
 * ends it (and posts the next card) once. Gives the record as it was, or null when not ours.
 */
async function claimEnd(rt: ModuleRuntime, id: string): Promise<EventRec | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await rt.kv.get(evKey(id));
    const ev = parseEvent(raw);
    if (!ev || ev.status !== "scheduled") return null;
    const next = JSON.stringify({ ...ev, status: "ended", reminders: [] } satisfies EventRec);
    if (!rt.kv.swap) {
      await rt.kv.set(evKey(id), next);
      return { ...ev, status: "ended" };
    }
    // An edit landing in between changes the record: read it again.
    if (await rt.kv.swap(evKey(id), raw, next)) return { ...ev, status: "ended" };
  }
  return null;
}

async function cancel(ev: EventRec, config: EventsConfig, rt: ModuleRuntime) {
  ev.status = "cancelled";
  for (const m of ev.reminders) await rt.schedule.cancel(remKey(ev.id, m));
  await rt.schedule.cancel(endKey(ev.id));
  ev.reminders = [];
  await saveEvent(rt, ev);
  await refresh(ev, config, rt);
  const going = await rt.lists.members(list(ev.id, "g"), MAX_DMS);
  const text = rt.t("**{title}** (<t:{at}:F>) was cancelled.", { title: clip(ev.title, 200), at: unix(ev.start) });
  for (const u of going) {
    await role(rt, ev, u, false);
    await dm(rt, u, text);
  }
}

// ── The form ────────────────────────────────────────────────────────────────────────────────────

type FormValues = Partial<Record<"title" | "description" | "start" | "minutes" | "capacity", string>>;

function eventModal(id: string, lang: Lang, timeZone: string, values: FormValues = {}): ModalPayload {
  const t = (text: string) => clip(translate(lang, text), 45);
  const input = (custom_id: keyof FormValues, label: string, style: 1 | 2, required: boolean, max: number, placeholder?: string) => ({
    type: 1,
    components: [
      {
        type: 4,
        custom_id,
        label: t(label),
        style,
        required,
        max_length: max,
        ...(placeholder ? { placeholder: clip(placeholder, 100) } : {}),
        ...(values[custom_id] ? { value: values[custom_id] } : {}),
      },
    ],
  });
  return {
    custom_id: customId(MODULE, id),
    title: t(id.startsWith("e-") ? "Edit event" : "New event"),
    components: [
      input("title", "Title", 1, true, 100),
      input("description", "Description", 2, false, 1000),
      input("start", "Start (YYYY-MM-DD HH:mm)", 1, true, 16, `2026-12-24 20:00 · ${timeZone}`),
      input("minutes", "Duration in minutes", 1, true, 5, "60"),
      input("capacity", "Capacity (0 = no limit)", 1, false, 4, "0"),
    ],
  };
}

interface Form {
  title: string;
  description: string;
  start: NonNullable<ReturnType<typeof parseStart>>;
  minutes: number;
  capacity: number;
}

/** The form's fields, or what is wrong with them (an English key for `rt.t`). */
function readForm(fields: Record<string, string>, timeZone: string): Form | { problem: string } {
  const title = (fields.title ?? "").trim().slice(0, 100);
  if (!title) return { problem: "An event needs a title." };
  const start = parseStart(fields.start ?? "", timeZone);
  if (!start) return { problem: "Write the start as YYYY-MM-DD HH:mm, like 2026-12-24 20:00." };
  const minutesText = (fields.minutes ?? "").trim() || "60";
  const capacityText = (fields.capacity ?? "").trim() || "0";
  const minutes = /^\d{1,5}$/.test(minutesText) ? Number(minutesText) : NaN;
  if (!(minutes >= 1 && minutes <= MAX_MINUTES)) return { problem: "The duration is a number of minutes from 1 to 43200." };
  const capacity = /^\d{1,4}$/.test(capacityText) ? Number(capacityText) : NaN;
  if (!(capacity >= 0 && capacity <= MAX_CAPACITY)) return { problem: "The capacity is a number from 0 (no limit) to 1000." };
  return { title, description: (fields.description ?? "").trim().slice(0, 1000), start, minutes, capacity };
}

const idOption = { name: "id", description: "The event's id (on its card)", type: 3, required: true, max_length: 8, autocomplete: true };

// ── The module ──────────────────────────────────────────────────────────────────────────────────

export const eventsModule = defineDcModule({
  id: MODULE,
  name: "Events",
  description:
    "/event create: a sign-up card with Going, Maybe and Not going, a capacity with a waitlist, an attendee role, reminders, repeating events, a calendar file and a calendar feed to subscribe to (/events-feed).",
  config: EventsConfig,
  intents: 0,
  events: [],
  commands: () => [
    {
      name: "event",
      description: "Events with sign-ups",
      type: 1,
      options: [
        {
          name: "create",
          description: "Create an event (opens a form)",
          type: 1,
          options: [
            { name: "channel", description: "Where to post the card (this channel if empty)", type: 7, channel_types: [0, 5] },
            { name: "role_to_ping", description: "A role to mention on the card and in reminders", type: 8 },
            {
              name: "recurrence",
              description: "Does it repeat?",
              type: 3,
              choices: [
                { name: "Does not repeat", value: "none" },
                { name: "Daily", value: "daily" },
                { name: "Weekly", value: "weekly" },
                { name: "Every two weeks", value: "biweekly" },
                { name: "Monthly", value: "monthly" },
              ],
            },
            { name: "attendee_role", description: "A role Going members get until it ends", type: 8 },
            { name: "remind_in_channel", description: "Remind in the channel instead of by DM", type: 5 },
          ],
        },
        { name: "list", description: "Upcoming events in this server", type: 1 },
        { name: "edit", description: "Change an event (opens the form)", type: 1, options: [idOption] },
        { name: "cancel", description: "Cancel an event", type: 1, options: [idOption] },
        { name: "ics", description: "A calendar file for an event", type: 1, options: [idOption] },
      ],
    },
    {
      name: "events-feed",
      description: "Staff: the address of this server's calendar feed (Google Calendar: From URL)",
      type: 1,
      default_member_permissions: permissionBits(["manage_guild"]),
      options: [{ name: "regenerate", description: "Replace the address: the old one stops working", type: 5 }],
    },
  ],

  plan(target, config, where, full) {
    const lang = langOf(where.locale);
    if (target.kind !== "command" || target.name !== "event") return { reply: true, ephemeral: true };
    if (target.subcommand === "create") {
      if (!canCreate(config, where.memberRoles, where.memberPermissions)) {
        return { deny: translate(lang, "Only members with Manage Events or an event creator role can create events.") };
      }
      const channelId = snowflake(target.options.channel) ?? where.channelId;
      if (!channelId) return { deny: translate(lang, "Run it in a channel.") };
      const user = where.user;
      if (!full || !user) return { reply: true, ephemeral: true };
      const draft: Draft = {
        nonce: newId(),
        channelId,
        pingRoleId: snowflake(target.options.role_to_ping),
        attendeeRoleId: snowflake(target.options.attendee_role),
        recurrence: RECURRENCES.find((r) => r === target.options.recurrence) ?? "none",
        remindInChannel: typeof target.options.remind_in_channel === "boolean" ? target.options.remind_in_channel : config.remindInChannel,
      };
      // The options do not fit in the form's 32-character id: they wait in a draft, one per member.
      return {
        reply: true,
        ephemeral: true,
        modalAsync: async () => {
          await full().kv.set(`draft:${user.id}`, JSON.stringify(draft));
          return eventModal(`c-${draft.nonce}`, lang, config.timeZone);
        },
      };
    }
    if (target.subcommand === "edit" && full) {
      const id = idOf(target.options.id);
      if (!id) return { reply: true, ephemeral: true };
      return {
        reply: true,
        ephemeral: true,
        modalAsync: async () => {
          const ev = await loadEvent(full(), id);
          // No form when it is not there or not theirs: the command then says why.
          if (!ev || ev.status !== "scheduled" || !canManage(config, ev, where.user?.id, where.memberRoles, where.memberPermissions)) return null;
          return eventModal(`e-${id}`, lang, ev.timeZone, {
            title: ev.title,
            description: ev.description,
            start: formatStart(ev.start, ev.timeZone),
            minutes: String(ev.minutes),
            capacity: String(ev.capacity),
          });
        },
      };
    }
    return { reply: true, ephemeral: true };
  },

  async onAutocomplete(request, _config, rt) {
    const typed = request.focused.trim().toLowerCase();
    const out: Array<{ name: string; value: string }> = [];
    for (const id of (await readIndex(rt)).ids) {
      const ev = await loadEvent(rt, id);
      if (!ev || ev.status !== "scheduled") continue;
      if (typed && !id.startsWith(typed) && !ev.title.toLowerCase().includes(typed)) continue;
      out.push({ name: clip(`${ev.title} · ${formatStart(ev.start, ev.timeZone)} (${id})`, 100), value: id });
    }
    return out.slice(0, 25);
  },

  async onCommand(invocation, config, rt) {
    if (invocation.name === "events-feed" && rt.user) return feedCommand(invocation.options.regenerate === true, rt);
    if (invocation.name !== "event" || !rt.user) return null;
    const sub = invocation.subcommand;
    // Reached only when the form did not open.
    if (sub === "create") return ME(rt.t("I could not open the form. Try again."));
    if (sub === "list") {
      const upcoming = (await prune(rt)).filter((e) => e.status === "scheduled").sort((a, b) => a.start - b.start);
      if (!upcoming.length) return ME(rt.t("No upcoming events in this server."));
      const lines: string[] = [];
      for (const ev of upcoming) {
        const going = await rt.lists.count(list(ev.id, "g"));
        lines.push(
          rt.t("`{id}` **{title}** <t:{at}:F> (<t:{at}:R>) · {going} going", {
            id: ev.id,
            title: clip(ev.title, 100),
            at: unix(ev.start),
            going: ev.capacity ? `${going}/${ev.capacity}` : going,
          })
        );
      }
      return ME(`**${rt.t("Upcoming events ({n})", { n: upcoming.length })}**\n${lines.join("\n")}`);
    }
    const id = idOf(invocation.options.id);
    const ev = id ? await loadEvent(rt, id) : null;
    if (!ev) return ME(rt.t("No event with that id."));
    if (sub === "ics") {
      const ics = buildIcs(icsInputOf(ev, rt.guildId, rt.now().getTime()));
      return {
        content: clip(rt.t("Add **{title}** to your calendar: open the file, or import it in Google Calendar or Outlook.", { title: clip(ev.title, 200) })),
        ephemeral: true,
        files: [{ name: `event-${ev.id}.ics`, data: new TextEncoder().encode(ics), contentType: "text/calendar" }],
      };
    }
    if (sub === "edit" || sub === "cancel") {
      if (!canManage(config, ev, rt.user.id, rt.memberRoles, rt.memberPermissions)) return ME(rt.t("Only the event's creator and the staff (Manage Events) can change it."));
      if (ev.status !== "scheduled") return ME(rt.t("No upcoming event with that id."));
      if (sub === "edit") return ME(rt.t("I could not open the form. Try again."));
      await cancel(ev, config, rt);
      return ME(rt.t("Event `{id}` cancelled.", { id: ev.id }));
    }
    return null;
  },

  async onModal(submit, config, rt) {
    if (!rt.user) return null;
    const m = /^(c|e)-([a-f0-9]{8})$/.exec(submit.id);
    if (!m) return null;
    const now = rt.now().getTime();

    if (m[1] === "e") {
      const ev = await loadEvent(rt, m[2]);
      if (!ev || ev.status !== "scheduled") return ME(rt.t("No upcoming event with that id."));
      if (!canManage(config, ev, rt.user.id, rt.memberRoles, rt.memberPermissions)) return ME(rt.t("Only the event's creator and the staff (Manage Events) can change it."));
      const form = readForm(submit.fields, ev.timeZone);
      if ("problem" in form) return ME(rt.t(form.problem));
      const moved = form.start.at !== ev.start;
      if (moved && form.start.at <= now) return ME(rt.t("The start must be in the future."));
      const longer = form.minutes !== ev.minutes;
      Object.assign(ev, { title: form.title, description: form.description, minutes: form.minutes, capacity: form.capacity });
      if (moved) Object.assign(ev, { start: form.start.at, wall: { h: form.start.h, mi: form.start.mi }, anchorDay: form.start.d });
      if (moved || longer) await scheduleEvent(ev, config, rt);
      await saveEvent(rt, ev);
      // A larger capacity lets the first ones waiting in.
      await promote(ev, rt);
      await refresh(ev, config, rt);
      return ME(rt.t("Event `{id}` updated.", { id: ev.id }));
    }

    if (!canCreate(config, rt.memberRoles, rt.memberPermissions)) return ME(rt.t("Only members with Manage Events or an event creator role can create events."));
    let draft: Draft | null = null;
    try {
      const raw = await rt.kv.get(`draft:${rt.user.id}`);
      draft = typeof raw === "string" && raw ? (JSON.parse(raw) as Draft) : null;
    } catch {
      draft = null;
    }
    if (!draft || draft.nonce !== m[2]) return ME(rt.t("This form is old: run /event create again."));
    const form = readForm(submit.fields, config.timeZone);
    if ("problem" in form) return ME(rt.t(form.problem));
    if (form.start.at <= now) return ME(rt.t("The start must be in the future."));
    const live = (await prune(rt)).filter((e) => e.status === "scheduled").length;
    if (live >= MAX_EVENTS) return ME(rt.t("This server has {n} upcoming events, the most it can have.", { n: live }));
    await rt.kv.set(`draft:${rt.user.id}`, "");
    const id = newId();
    const ev: EventRec = {
      id,
      series: id,
      title: form.title,
      description: form.description,
      start: form.start.at,
      minutes: form.minutes,
      capacity: form.capacity,
      channelId: draft.channelId,
      messageId: null,
      pingRoleId: draft.pingRoleId,
      attendeeRoleId: draft.attendeeRoleId,
      remindInChannel: draft.remindInChannel,
      recurrence: draft.recurrence,
      timeZone: config.timeZone,
      wall: { h: form.start.h, mi: form.start.mi },
      anchorDay: form.start.d,
      creatorId: rt.user.id,
      status: "scheduled",
      reminders: [],
    };
    if (!(await postNew(ev, config, rt))) return ME(rt.t("I could not post in <#{channel}>: I need to see it and send messages there.", { channel: ev.channelId }));
    return ME(rt.t("Event `{id}` posted in <#{channel}>; it starts <t:{at}:R>.", { id, channel: ev.channelId, at: unix(ev.start) }));
  },

  async onComponent(use, config, rt) {
    const m = /^(g|m|n)-([a-f0-9]{8})$/.exec(use.id);
    if (!m || !rt.user) return null;
    const ev = await loadEvent(rt, m[2]);
    if (!ev || ev.status !== "scheduled") return ME(rt.t("This event is not open any more."));
    const me = rt.user.id;
    const G = list(ev.id, "g");
    const W = list(ev.id, "w");
    const answer = m[1] as "g" | "m" | "n";
    const place = async () => Math.max(1, (await rt.lists.members(W, MAX_CAPACITY * 10)).indexOf(me) + 1);
    let reply: string;

    if (answer === "g") {
      if (await rt.lists.has(G, me)) return ME(rt.t("You are already going."));
      if (await rt.lists.has(W, me)) return ME(rt.t("You are already on the waitlist (#{n}).", { n: await place() }));
      await rt.lists.leave(list(ev.id, "m"), me);
      await rt.lists.leave(list(ev.id, "n"), me);
      await rt.lists.join(G, me);
      // Join first, then count: two presses for the last place cannot both keep it.
      if (ev.capacity && (await rt.lists.count(G)) > ev.capacity) {
        await rt.lists.leave(G, me);
        await rt.lists.join(W, me);
        // A place freed in between goes to the first one waiting (maybe this member).
        const moved = await promote(ev, rt);
        reply = moved.includes(me)
          ? rt.t("You are going! See you <t:{at}:R>.", { at: unix(ev.start) })
          : rt.t("Going is full: you are #{n} on the waitlist.", { n: await place() });
      } else {
        await role(rt, ev, me, true);
        reply = rt.t("You are going! See you <t:{at}:R>.", { at: unix(ev.start) });
      }
    } else {
      const target = list(ev.id, answer);
      if (await rt.lists.has(target, me)) return ME(rt.t("That is already your answer."));
      const wasGoing = await rt.lists.leave(G, me);
      await rt.lists.leave(W, me);
      await rt.lists.leave(list(ev.id, answer === "m" ? "n" : "m"), me);
      await rt.lists.join(target, me);
      if (wasGoing) {
        await role(rt, ev, me, false);
        await promote(ev, rt);
      }
      reply = answer === "m" ? rt.t("Marked as maybe.") : rt.t("Marked as not going.");
    }
    await refresh(ev, config, rt);
    return ME(reply);
  },

  async onSchedule(key, payload, config, rt) {
    const id = idOf(payload.id);
    if (!id) return;
    if (key.startsWith("end-")) return finish(id, config, rt);
    if (!key.startsWith("rem-")) return;
    const ev = await loadEvent(rt, id);
    // A reminder for an event that ended, was cancelled or already started is not sent.
    if (!ev || ev.status !== "scheduled" || rt.now().getTime() >= ev.start) return;
    await remind(ev, rt);
  },
});

registerDcModule(eventsModule as DcModule);
