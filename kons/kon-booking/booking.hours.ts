/**
 * kon-booking — a room's opening days and hours
 * ============================================================================
 *
 * A room stores `availableDays` (0 = Sunday … 6 = Saturday) and `availableFrom` /
 * `availableUntil` (`HH:MM[:SS]`). The slot list always read them; creating a booking did not, so
 * a booking at 03:00 on a Sunday went through for a room open Monday to Friday, 08:00 to 18:00.
 *
 * Everything is in UTC, like the slot list and every date the API returns. What restricts nothing:
 *   · an empty `availableDays` (or null): every day is open;
 *   · null hours: the whole day is open. Only with no hours set may a booking span several days;
 *     with hours set, a booking fits inside one day's hours.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface OpeningHours {
  availableDays: number[] | null;
  availableFrom: string | null;
  availableUntil: string | null;
}

/** Minutes after midnight of `HH:MM` or `HH:MM:SS`. */
export function minutesOf(hour: string): number {
  const [h, m] = hour.split(":");
  return Number(h) * 60 + Number(m);
}

/** Midnight UTC of the day `at` falls on. */
function dayOf(at: Date): number {
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
}

/** Whether the room opens on `weekday` (0 = Sunday), a UTC day. */
export function opensOn(room: Pick<OpeningHours, "availableDays">, weekday: number): boolean {
  const days = room.availableDays ?? [];
  return days.length === 0 || days.includes(weekday);
}

/**
 * Why `[start, end)` falls outside the room's opening days and hours, or null when it fits.
 */
export function outsideOpeningHours(room: OpeningHours, start: Date, end: Date): string | null {
  const lastInstant = new Date(end.getTime() - 1);

  for (let day = dayOf(start); day <= dayOf(lastInstant); day += DAY_MS) {
    const weekday = new Date(day).getUTCDay();
    if (!opensOn(room, weekday)) return `The room is closed on ${DAY_NAMES[weekday]} (UTC)`;
  }

  if (!room.availableFrom && !room.availableUntil) return null;

  const from = room.availableFrom ? minutesOf(room.availableFrom) : 0;
  const until = room.availableUntil ? minutesOf(room.availableUntil) : 24 * 60;
  const dayStart = dayOf(start);
  const startMinute = (start.getTime() - dayStart) / 60_000;
  const endMinute = (end.getTime() - dayStart) / 60_000;
  if (dayOf(lastInstant) !== dayStart || startMinute < from || endMinute > until) {
    const open = room.availableFrom?.slice(0, 5) ?? "00:00";
    const close = room.availableUntil?.slice(0, 5) ?? "24:00";
    return `The room is open from ${open} to ${close} (UTC), within one day`;
  }
  return null;
}
