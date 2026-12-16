/**
 * A blog post as a row of the posts list: the fields the list shows, with the three it
 * works out (the author's name, the reading time, whether readers can see it).
 */

/** Minutes to read `content` at 200 words a minute; null when there is nothing to read. */
export function readingMinutes(content: unknown): number | null {
  if (typeof content !== "string" || !content.trim()) return null;
  return Math.max(1, Math.ceil(content.trim().split(/\s+/).length / 200));
}

/**
 * `live`: published and its date has come. `scheduled`: published (or scheduled) for a
 * date still ahead. `hidden`: a draft or an archived post, which readers do not see.
 */
export function postVisibility(status: unknown, publishedAt: unknown, now: Date): "live" | "scheduled" | "hidden" {
  const date = typeof publishedAt === "string" || publishedAt instanceof Date ? new Date(publishedAt) : null;
  const valid = date !== null && !Number.isNaN(date.getTime());
  if (status === "scheduled") return "scheduled";
  if (status !== "published") return "hidden";
  return valid && date > now ? "scheduled" : "live";
}

export interface PostRow {
  id: string;
  title: string;
  slug: string;
  status: string;
  locale: string;
  author: string | null;
  readingMinutes: number | null;
  publishedAt: string | null;
  visibility: "live" | "scheduled" | "hidden";
  updatedAt: string | null;
  [key: string]: unknown;
}

export function postRow(post: Record<string, unknown>, now: Date): PostRow {
  const author = post.author as { name?: string; email?: string } | null | undefined;
  return {
    id: String(post.id ?? ""),
    title: String(post.title ?? ""),
    slug: String(post.slug ?? ""),
    status: String(post.status ?? "draft"),
    locale: String(post.locale || "es").toUpperCase(),
    author: author?.name || author?.email || null,
    readingMinutes: readingMinutes(post.content),
    publishedAt: (post.publishedAt as string | null | undefined) ?? null,
    visibility: postVisibility(post.status, post.publishedAt, now),
    updatedAt: (post.updatedAt as string | null | undefined) ?? null,
  };
}

/** The statuses a post can have, in the order the filter offers them. */
export const STATUSES = ["draft", "scheduled", "published", "archived"] as const;

/** How the list says whether readers can see a post. */
export const VISIBILITY_LABEL: Record<PostRow["visibility"], string> = {
  live: "Live",
  scheduled: "Scheduled",
  hidden: "Not visible",
};

/** CSV text (RFC 4180) from a header and rows; objects are written as JSON (the core's lists' export). */
export function toCsv(header: string[], rows: unknown[][]): string {
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    // A leading =, +, - or @ would run as a formula when the file is opened in a spreadsheet.
    const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [header, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
}
