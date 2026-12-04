/**
 * kon-booking — the slots of `GET /rooms/:id/slots` belong to the REQUESTED DAY
 * ============================================================================
 *
 * Phase D (2026-10-25), tested over HTTP against a server in America/Bogota
 * (UTC-5): `?date=2026-10-25` returned the slots of the 24th. `new Date("YYYY-MM-DD")`
 * is midnight UTC and then `setHours` was used (the server's LOCAL time): west
 * of UTC the day went back one, and the bookings of the requested day
 * did not mark their slots as taken. Now the day and the room's hours
 * (`availableFrom`/`availableUntil`; the whole day when unset) are UTC, like
 * all the dates the API returns, whatever the server's zone.
 *
 * The slot list follows create-reservation's own rule (`booking.hours.ts`): a listed slot is one
 * the room would take, and a slot over a blackout period shows as unavailable.
 */

import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { createBookingRouter } from "../../kons/kon-booking/booking.routes";
import { registerBookingPolicy } from "../../kons/kon-booking/booking.policy";

import { testAuth, databaseWithRls, asAppRole, requestAs } from "./helpers/kon-with-users";

const TZ_BEFORE = process.env.TZ;
let client: PGlite;
let request: ReturnType<typeof requestAs>;
let roomId: string;

beforeAll(async () => {
  // A zone west of UTC: it is where the day shifted.
  process.env.TZ = "America/Bogota";
  client = await databaseWithRls("kon-booking", [
    "0000_initial.sql",
    "0001_rename_tables.sql",
    "0002_booking_security.sql",
    "0003_system_without_user.sql",
    "0004_effective_admin.sql",
    "0005_effective_staff.sql",
    "0006_english_names.sql",
    "0007_english_rls.sql",
  ]);
  const db = await asAppRole(client);
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const ctx = createTestKonContext({ db: host.db as never, auth: auth as never });
  request = requestAs(host.mount(createBookingRouter(ctx)));
});

afterAll(async () => {
  process.env.TZ = TZ_BEFORE;
  await client?.close();
});

beforeEach(() => {
  registerBookingPolicy();
});

function tomorrow(): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

describe("GET /rooms/:id/slots on a server with a UTC-5 zone", () => {
  it("the slots fall on the requested day, from 08:00 to 18:00 UTC", async () => {
    // Open every day: "tomorrow" is whatever weekday the run lands on.
    const res = await request("admin", "POST", "/rooms", {
      name: "Sala Zona",
      capacity: 4,
      availableDays: [0, 1, 2, 3, 4, 5, 6],
      availableFrom: "08:00",
      availableUntil: "18:00",
    });
    expect(res.status).toBe(201);
    roomId = (await res.json()).id;

    const day = tomorrow();
    const r = await request("anon", "GET", `/rooms/${roomId}/slots?date=${day}`);
    expect(r.status).toBe(200);
    const { slots } = await r.json();
    expect(slots.length).toBeGreaterThan(0);
    expect(slots[0].start).toBe(`${day}T08:00:00.000Z`);
    expect(slots.at(-1).end).toBe(`${day}T18:00:00.000Z`);
    for (const s of slots) expect(s.start.slice(0, 10)).toBe(day);
  });

  it("a booking on that day marks its slot as taken", async () => {
    const day = tomorrow();
    const reservation = await request("a", "POST", "/bookings", {
      roomId: roomId,
      title: "Reunión",
      startTime: `${day}T10:00:00.000Z`,
      endTime: `${day}T11:00:00.000Z`,
    });
    expect(reservation.status).toBe(201);

    const { slots } = await (await request("anon", "GET", `/rooms/${roomId}/slots?date=${day}`)).json();
    const ten = slots.find((s: any) => s.start === `${day}T10:00:00.000Z`);
    const eight = slots.find((s: any) => s.start === `${day}T08:00:00.000Z`);
    expect(ten?.available).toBe(false);
    expect(eight?.available).toBe(true);
  });
});

describe("opening days and hours (UTC)", () => {
  /** The next date, after today, that falls on `weekday` (0 = Sunday). */
  function next(weekday: number): string {
    const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
    while (d.getUTCDay() !== weekday) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }

  it("a weekday room has no slots on Sunday and refuses a Sunday booking (422)", async () => {
    const res = await request("admin", "POST", "/rooms", {
      name: "Sala Semana",
      capacity: 4,
      availableDays: [1, 2, 3, 4, 5],
      availableFrom: "08:00",
      availableUntil: "18:00",
    });
    expect(res.status).toBe(201);
    const id = (await res.json()).id;

    const sunday = next(0);
    const { slots } = await (
      await request("anon", "GET", `/rooms/${id}/slots?date=${sunday}`)
    ).json();
    expect(slots).toEqual([]);

    const onSunday = await request("a", "POST", "/bookings", {
      roomId: id,
      title: "Domingo",
      startTime: `${sunday}T10:00:00.000Z`,
      endTime: `${sunday}T11:00:00.000Z`,
    });
    expect(onSunday.status).toBe(422);

    const monday = next(1);
    const early = await request("a", "POST", "/bookings", {
      roomId: id,
      title: "Temprano",
      startTime: `${monday}T06:00:00.000Z`,
      endTime: `${monday}T07:00:00.000Z`,
    });
    expect(early.status).toBe(422);

    const inHours = await request("a", "POST", "/bookings", {
      roomId: id,
      title: "En horario",
      startTime: `${monday}T09:00:00.000Z`,
      endTime: `${monday}T10:00:00.000Z`,
    });
    expect(inHours.status).toBe(201);
  });
});

describe("the slot list matches what a booking takes", () => {
  const everyDay = [0, 1, 2, 3, 4, 5, 6];

  it("a room with no hours lists the whole UTC day, and takes a booking at 03:00", async () => {
    const res = await request("admin", "POST", "/rooms", {
      name: "Sala Siempre",
      capacity: 4,
      availableDays: everyDay,
    });
    expect(res.status).toBe(201);
    const id = (await res.json()).id;

    const day = tomorrow();
    const { slots } = await (await request("anon", "GET", `/rooms/${id}/slots?date=${day}`)).json();
    expect(slots).toHaveLength(48);
    expect(slots[0].start).toBe(`${day}T00:00:00.000Z`);
    expect(slots.at(-1).start).toBe(`${day}T23:30:00.000Z`);
    for (const s of slots) expect(s.start.slice(0, 10)).toBe(day);

    const night = await request("a", "POST", "/bookings", {
      roomId: id,
      title: "Madrugada",
      startTime: `${day}T03:00:00.000Z`,
      endTime: `${day}T04:00:00.000Z`,
    });
    expect(night.status).toBe(201);
  });

  it("opening at 08:30 starts the list at 08:30, not 08:00", async () => {
    const res = await request("admin", "POST", "/rooms", {
      name: "Sala Media",
      capacity: 4,
      availableDays: everyDay,
      availableFrom: "08:30",
      availableUntil: "10:00",
    });
    const id = (await res.json()).id;

    const day = tomorrow();
    const { slots } = await (await request("anon", "GET", `/rooms/${id}/slots?date=${day}`)).json();
    expect(slots.map((s: any) => s.start)).toEqual([
      `${day}T08:30:00.000Z`,
      `${day}T09:00:00.000Z`,
    ]);
  });

  it("a slot inside a blackout period is unavailable, and booking it is refused (409)", async () => {
    const res = await request("admin", "POST", "/rooms", {
      name: "Sala Bloqueada",
      capacity: 4,
      availableDays: everyDay,
      availableFrom: "08:00",
      availableUntil: "18:00",
    });
    const id = (await res.json()).id;

    const day = tomorrow();
    const blackout = await request("admin", "POST", `/rooms/${id}/blackout`, {
      startDate: `${day}T12:00:00.000Z`,
      endDate: `${day}T14:00:00.000Z`,
      reason: "Mantenimiento",
    });
    expect(blackout.status).toBe(201);

    const { slots } = await (await request("anon", "GET", `/rooms/${id}/slots?date=${day}`)).json();
    const at = (hhmm: string) => slots.find((s: any) => s.start === `${day}T${hhmm}:00.000Z`);
    expect(at("11:00")?.available).toBe(true);
    expect(at("11:30")?.available).toBe(false); // 11:30-12:30 reaches into the blackout
    expect(at("12:00")?.available).toBe(false);
    expect(at("13:30")?.available).toBe(false);
    expect(at("14:00")?.available).toBe(true);

    const blocked = await request("a", "POST", "/bookings", {
      roomId: id,
      title: "Bloqueada",
      startTime: `${day}T12:00:00.000Z`,
      endTime: `${day}T13:00:00.000Z`,
    });
    expect(blocked.status).toBe(409);
  });
});
