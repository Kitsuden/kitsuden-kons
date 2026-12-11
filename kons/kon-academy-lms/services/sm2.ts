/**
 * Spaced review with SM-2
 * ============================================================================
 *
 * The algorithm of SuperMemo 2 (Wozniak, 1990), the one most review apps still start from. After
 * each review the learner grades how well they remembered (0 to 5) and the card comes back later
 * the better it was remembered:
 *
 *   quality < 3      start again: the card comes back tomorrow
 *   1st good review  in 1 day
 *   2nd good review  in 6 days
 *   then             the last interval times the ease factor
 *
 * The ease factor starts at 2.5, moves with each grade and never drops below 1.3.
 */

export interface Sm2State {
  easeFactor: number;
  intervalDays: number;
  repetitions: number;
}

export interface Sm2Result extends Sm2State {
  dueAt: Date;
}

export const SM2_START: Sm2State = { easeFactor: 2.5, intervalDays: 0, repetitions: 0 };

const DAY_MS = 86_400_000;

/** The next state of a card after a review graded `quality` (an integer, 0 to 5). */
export function sm2(state: Sm2State, quality: number, now: Date = new Date()): Sm2Result {
  if (!Number.isInteger(quality) || quality < 0 || quality > 5) {
    throw new RangeError("quality must be an integer from 0 to 5");
  }
  const ease = Math.max(
    1.3,
    state.easeFactor + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02))
  );
  let repetitions: number;
  let intervalDays: number;
  if (quality < 3) {
    repetitions = 0;
    intervalDays = 1;
  } else {
    repetitions = state.repetitions + 1;
    intervalDays =
      repetitions === 1 ? 1 : repetitions === 2 ? 6 : Math.round(state.intervalDays * ease);
  }
  // A card is never pushed more than ten years away (an old card with a high ease would overflow).
  intervalDays = Math.min(intervalDays, 3650);
  return {
    easeFactor: Math.round(ease * 1000) / 1000,
    intervalDays,
    repetitions,
    dueAt: new Date(now.getTime() + intervalDays * DAY_MS),
  };
}

/** `YYYY-MM-DD` of an instant, in UTC: the day a review counts for. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * The current and longest streak from the days with reviews (`YYYY-MM-DD`, any order). The
 * current streak is alive while the last review day is today or yesterday: missing today does not
 * break it until the day is over.
 */
export function streakOf(days: string[], now: Date = new Date()): {
  current: number;
  longest: number;
  reviewedToday: boolean;
} {
  const sorted = [...new Set(days)].sort();
  if (sorted.length === 0) return { current: 0, longest: 0, reviewedToday: false };
  const toNum = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / DAY_MS);
  let longest = 1;
  let run = 1;
  for (let i = 1; i < sorted.length; i++) {
    run = toNum(sorted[i]) - toNum(sorted[i - 1]) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
  }
  const today = toNum(utcDay(now));
  const last = toNum(sorted[sorted.length - 1]);
  const current = today - last <= 1 ? run : 0;
  return { current, longest, reviewedToday: last === today };
}
