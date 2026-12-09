/**
 * kon-dc — safe regular expressions for what a server's staff writes
 * ============================================================================
 *
 * Autoresponder triggers, blueprint `message` triggers and auto-delete rules may hold a pattern
 * someone typed. JavaScript's own `RegExp` backtracks: `(a+)+$` on a long message would freeze the
 * process. These patterns go through re2js instead, a port of RE2 whose matching is linear in the
 * text, always: no lookarounds, no backreferences, nothing that can backtrack.
 *
 * - A pattern is at most MAX_PATTERN characters, and its compiled program at most MAX_PROGRAM
 *   instructions (`a{1000}` is short but costs a thousand steps per character).
 * - The only option is case-insensitive matching (on by default, like every other trigger kind);
 *   RE2's inline flags (`(?-i)`, `(?s)`) still work inside the pattern.
 * - The text is clipped to MAX_INPUT characters before it is searched.
 * - Compiled patterns are kept in a small LRU, each with a small DFA memory budget.
 * - A bad pattern is a validation error in the settings (`SafePattern`), never an exception at run
 *   time: `safeTest` answers false for a pattern that does not compile.
 */

import { RE2JS } from "re2js";

import { z } from "@kitsuden/kon-sdk/zod";

/** Longest pattern accepted. */
export const MAX_PATTERN = 200;
/** Longest text searched: the rest of a message is left out. */
export const MAX_INPUT = 4000;
/** Most instructions a compiled pattern may have: the work per character grows with it. */
export const MAX_PROGRAM = 200;
/** Compiled patterns kept. */
const CACHE_SIZE = 128;
/** Memory budget of each pattern's lazy DFA (re2js's default is 8 MiB). */
const DFA_BUDGET = 256 * 1024;

export interface PatternOptions {
  /** Ignore case (default true). */
  ignoreCase?: boolean;
}

type Compiled = { ok: true; re: RE2JS } | { ok: false; error: string };

const cache = new Map<string, Compiled>();

/** Lowers the DFA's memory budget through re2js's own fields; a version without them is left as it is. */
function limitDfa(re: RE2JS) {
  try {
    const dfa = (re.re2() as unknown as { dfa?: Record<string, unknown> }).dfa;
    if (!dfa) return;
    for (const field of ["maxMem", "stateBudget", "memBudget"]) {
      if (typeof dfa[field] === "number") dfa[field] = Math.min(dfa[field] as number, DFA_BUDGET);
    }
  } catch {
    /* the budget stays re2js's default */
  }
}

function programSize(re: RE2JS): number {
  const inst = (re.re2() as unknown as { prog?: { inst?: unknown[] } }).prog?.inst;
  return Array.isArray(inst) ? inst.length : 0;
}

/** re2js's message without its prefix: "missing closing ]: `[`". */
function reason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/^error parsing regexp: /, "").slice(0, 200);
}

function compile(pattern: string, ignoreCase: boolean): Compiled {
  if (pattern.length === 0) return { ok: false, error: "The pattern is empty" };
  if (pattern.length > MAX_PATTERN) return { ok: false, error: `The pattern is longer than ${MAX_PATTERN} characters` };
  try {
    const re = RE2JS.compile(pattern, ignoreCase ? RE2JS.CASE_INSENSITIVE : 0);
    if (programSize(re) > MAX_PROGRAM) return { ok: false, error: `The pattern is too large once compiled (over ${MAX_PROGRAM} steps): use fewer or smaller repeats` };
    limitDfa(re);
    return { ok: true, re };
  } catch (err) {
    return { ok: false, error: `Not a valid RE2 pattern (${reason(err)}). RE2 has no lookarounds or backreferences` };
  }
}

function compiled(pattern: string, opts: PatternOptions = {}): Compiled {
  const ignoreCase = opts.ignoreCase ?? true;
  const key = `${ignoreCase ? "i" : "-"}:${pattern}`;
  const hit = cache.get(key);
  if (hit) {
    // Most recently used goes last.
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const c = compile(pattern, ignoreCase);
  cache.set(key, c);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return c;
}

/** Why a pattern is refused, in English for the settings' validation; null when it is fine. */
export function patternError(pattern: string, opts: PatternOptions = {}): string | null {
  const c = compiled(pattern, opts);
  return c.ok ? null : c.error;
}

/** Whether the pattern is found anywhere in the text (clipped). Never throws: a bad pattern is false. */
export function safeTest(pattern: string, text: string, opts: PatternOptions = {}): boolean {
  const c = compiled(pattern, opts);
  if (!c.ok) return false;
  try {
    return c.re.test(text.length > MAX_INPUT ? text.slice(0, MAX_INPUT) : text);
  } catch {
    return false;
  }
}

/** How many compiled patterns are kept now (for tests). */
export const cachedPatterns = () => cache.size;

/** A pattern in a module's settings or a blueprint: checked when it is saved, with the reason. */
export const SafePattern = z
  .string()
  .min(1)
  .max(MAX_PATTERN)
  .superRefine((pattern, ctx) => {
    const error = patternError(pattern);
    if (error) ctx.addIssue({ code: "custom", message: error });
  });
