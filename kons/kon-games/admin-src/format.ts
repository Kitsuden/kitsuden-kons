/** Small helpers the sections share: slugs, badge colours and dates. */

/** "Indie Gems" → "indie-gems": what the kon derives when no slug is sent. */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * A slug that follows its name while nobody has written one by hand: the new slug, or the one
 * that was there when it no longer matches the old name's.
 */
export function followSlug(slug: string, oldName: string, newName: string): string {
  return slug === "" || slug === slugify(oldName) ? slugify(newName) : slug;
}

export type BadgeVariant = "success" | "warning" | "accent-2" | "default";

export function statusVariant(status: string): BadgeVariant {
  return status === "published" ? "success" : status === "draft" ? "warning" : status === "archived" ? "accent-2" : "default";
}

export function metacriticVariant(score?: number | null): BadgeVariant {
  return score == null ? "default" : score >= 75 ? "success" : score >= 50 ? "warning" : "accent-2";
}

export function formatDate(value?: string | null, locale?: string): string {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(locale);
}

/** "1 game", "3 games". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
