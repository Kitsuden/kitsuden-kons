/**
 * What the admin hands each conta view: `context` ({ apiBase, theme, locale… }) and `params`.
 *
 * A form view edits one record when the host names it in `params` (`{ id }`, or the view's own
 * key: `journalId`, `templateId`, `disbursementId`); with none it starts a new one. Some hosts
 * nest `params` inside `context`, so both are read.
 */
export interface ViewContext {
  apiBase?: string;
  theme?: "light" | "dark";
  locale?: string;
  params?: unknown;
}

/** The kon's REST base: kon.json mounts kon-conta at `/api/conta`. */
export const contaBase = (context: ViewContext | undefined) => `${context?.apiBase || "/api"}/conta`;

/** The id of the record to edit, or null for a new one. */
export function recordId(params: unknown, context: ViewContext | undefined, key: string): string | null {
  for (const source of [params, context?.params]) {
    if (!source || typeof source !== "object") continue;
    const bag = source as Record<string, unknown>;
    for (const name of [key, "id", "recordId"]) {
      const value = bag[name];
      if (typeof value === "string" && value.trim() && value !== "new") return value.trim();
    }
  }
  return null;
}

/** Money as the panel writes it: two decimals and the reader's separators. */
export function moneyFormat(locale: string | undefined): (value: unknown) => string {
  let format: Intl.NumberFormat;
  try {
    format = new Intl.NumberFormat(locale || "en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  } catch {
    format = new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  return (value: unknown) => format.format(Number(value) || 0);
}

/** A comparable copy of a form's state, for the unsaved-changes guard. */
export const snapshot = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
