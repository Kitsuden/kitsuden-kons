/**
 * kon-booking: a booking fits the room's opening days and hours
 * ============================================================================
 *
 * The slot list read `availableDays`, `availableFrom` and `availableUntil`; creating a booking did
 * not, so a room open Monday to Friday, 08:00 to 18:00 took a booking at 03:00 on a Sunday. All in
 * UTC, like the slot list. Dates are fixed: 2030-01-06 is a Sunday, 2030-01-07 a Monday.
 */
import { describe, expect, it } from "vitest";

import { opensOn, outsideOpeningHours } from "../../kons/kon-booking/booking.hours";

const weekdays = {
  availableDays: [1, 2, 3, 4, 5],
  availableFrom: "08:00:00",
  availableUntil: "18:00:00",
};
const at = (iso: string) => new Date(iso);

describe("outsideOpeningHours", () => {
  it("a booking inside a weekday's hours fits", () => {
    expect(
      outsideOpeningHours(weekdays, at("2030-01-07T08:00:00Z"), at("2030-01-07T18:00:00Z"))
    ).toBeNull();
  });

  it("a closed day is refused, by name", () => {
    expect(
      outsideOpeningHours(weekdays, at("2030-01-06T10:00:00Z"), at("2030-01-06T11:00:00Z"))
    ).toMatch(/closed on Sunday/);
  });

  it("before opening or after closing is refused", () => {
    expect(
      outsideOpeningHours(weekdays, at("2030-01-07T07:30:00Z"), at("2030-01-07T09:00:00Z"))
    ).toMatch(/08:00 to 18:00/);
    expect(
      outsideOpeningHours(weekdays, at("2030-01-07T17:00:00Z"), at("2030-01-07T18:30:00Z"))
    ).toMatch(/08:00 to 18:00/);
  });

  it("with hours set, a booking does not span two days", () => {
    const open = { ...weekdays, availableDays: [0, 1, 2, 3, 4, 5, 6] };
    expect(
      outsideOpeningHours(open, at("2030-01-07T17:00:00Z"), at("2030-01-08T09:00:00Z"))
    ).not.toBeNull();
  });

  it("no hours and no days restrict nothing, multi-day included", () => {
    const free = { availableDays: [], availableFrom: null, availableUntil: null };
    expect(
      outsideOpeningHours(free, at("2030-01-06T03:00:00Z"), at("2030-01-09T03:00:00Z"))
    ).toBeNull();
  });

  it("without hours, every day touched must be open; ending at midnight does not touch the next", () => {
    const days = { availableDays: [1, 2], availableFrom: null, availableUntil: null };
    expect(
      outsideOpeningHours(days, at("2030-01-07T00:00:00Z"), at("2030-01-09T00:00:00Z"))
    ).toBeNull();
    expect(
      outsideOpeningHours(days, at("2030-01-07T00:00:00Z"), at("2030-01-09T00:00:01Z"))
    ).toMatch(/Wednesday/);
  });

  it("opensOn: an empty or missing list opens every day", () => {
    expect(opensOn({ availableDays: [] }, 0)).toBe(true);
    expect(opensOn({ availableDays: null }, 6)).toBe(true);
    expect(opensOn({ availableDays: [1] }, 0)).toBe(false);
  });
});
