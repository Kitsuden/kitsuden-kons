/**
 * The JSON fields of the template form. A field that does not parse is refused with the parser's
 * message: it never turns into an empty value, which would have saved a template with no rules.
 */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseJson<T>(source: string, accept: (value: unknown) => boolean): Parsed<T> {
  let value: unknown;
  try {
    value = JSON.parse(source.trim() === "" ? "null" : source);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!accept(value)) return { ok: false, error: "It has the wrong shape." };
  return { ok: true, value: value as T };
}
