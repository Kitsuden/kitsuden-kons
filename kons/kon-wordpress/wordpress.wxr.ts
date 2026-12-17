/**
 * kon-wordpress — reading a WordPress export (WXR)
 * ============================================================================
 *
 * WordPress → Tools → Export → "All content" writes an RSS 2.0 file with the `wp:` namespace
 * (WordPress eXtended RSS). This reads it without an XML library: the kon has no dependencies of
 * its own, and WXR is machine-written with a fixed shape, so a reader for that shape is enough.
 *
 * CDATA sections are taken out first (and put back when a value is read), so a post whose body
 * contains `</item>` or `<wp:post_name>` cannot break the reading.
 */

import { replaceSpans } from "./wordpress.blocks";

export class WxrError extends Error {}

export interface WxrAuthor {
  login: string;
  displayName: string;
}

export interface WxrTerm {
  slug: string;
  name: string;
  /** The parent category's slug (categories only). */
  parent: string | null;
}

export interface WxrItem {
  id: string;
  title: string;
  /** The post's public address on the WordPress site. */
  link: string;
  /** `wp:post_name`, still URL-encoded as WordPress stores it. */
  slug: string;
  /** post, page, attachment, nav_menu_item… */
  type: string;
  /** publish, future, draft, pending, private, trash, auto-draft, inherit */
  status: string;
  /** UTC, as an ISO string; null when WordPress left it empty (drafts). */
  dateGmt: string | null;
  creator: string;
  content: string;
  excerpt: string;
  password: string;
  commentStatus: string;
  parentId: string;
  categories: WxrTerm[];
  tags: WxrTerm[];
  meta: Record<string, string>;
  /** Approved comments. */
  comments: number;
  /** For an attachment: the file's address. */
  attachmentUrl: string | null;
}

export interface WxrDocument {
  title: string;
  link: string;
  language: string;
  version: string;
  authors: WxrAuthor[];
  categories: WxrTerm[];
  tags: WxrTerm[];
  items: WxrItem[];
}

/** The most items a file may have: an import runs inside one request. */
export const WXR_MAX_ITEMS = 20_000;

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return XML_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const escapeTag = (tag: string) => tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function parseWxr(xml: string): WxrDocument {
  if (typeof xml !== "string" || !/<rss[\s>]/.test(xml) || !/xmlns:wp=|<wp:wxr_version>/.test(xml)) {
    throw new WxrError("This is not a WordPress export (WXR): export it from WordPress → Tools → Export.");
  }

  // CDATA out: each section becomes a marker that no tag pattern can match.
  const cdata: string[] = [];
  // indexOf, not a pattern: an export full of unclosed `<![CDATA[` costs one pass.
  const masked = replaceSpans(xml, "<![CDATA[", "", "]]>", (inner) => {
    cdata.push(inner);
    return `\u0000${cdata.length - 1}\u0000`;
  });
  const value = (raw: string): string =>
    raw
      .split(/\u0000(\d+)\u0000/)
      .map((part, i) => (i % 2 === 1 ? (cdata[Number(part)] ?? "") : decodeXmlEntities(part)))
      .join("")
      .trim();

  const all = (block: string, tag: string): string[] => {
    const re = new RegExp(`<${escapeTag(tag)}(?:\\s[^>]*)?>([\\s\\S]*?)</${escapeTag(tag)}>`, "g");
    return [...block.matchAll(re)].map((m) => m[1]!);
  };
  const first = (block: string, tag: string): string => {
    const found = all(block, tag)[0];
    return found === undefined ? "" : value(found);
  };

  const channelStart = masked.indexOf("<channel");
  if (channelStart < 0) throw new WxrError("The export has no <channel>.");
  const firstItem = masked.indexOf("<item>", channelStart);
  const head = masked.slice(channelStart, firstItem < 0 ? undefined : firstItem);

  const authors = all(head, "wp:author").map((a) => ({
    login: first(a, "wp:author_login"),
    displayName: first(a, "wp:author_display_name") || first(a, "wp:author_login"),
  }));
  const categories = all(head, "wp:category").map((c) => ({
    slug: decodeSlug(first(c, "wp:category_nicename")),
    name: first(c, "wp:cat_name"),
    parent: decodeSlug(first(c, "wp:category_parent")) || null,
  }));
  const tags = all(head, "wp:tag").map((t) => ({
    slug: decodeSlug(first(t, "wp:tag_slug")),
    name: first(t, "wp:tag_name"),
    parent: null,
  }));

  const itemBlocks = all(masked, "item");
  if (itemBlocks.length > WXR_MAX_ITEMS) {
    throw new WxrError(`The export has ${itemBlocks.length} items; at most ${WXR_MAX_ITEMS} are read at once. Export by date range.`);
  }

  const items: WxrItem[] = itemBlocks.map((block) => {
    const terms = [...block.matchAll(/<category\s([^>]*)>([\s\S]*?)<\/category>/g)].map((m) => {
      const domain = /domain="([^"]*)"/.exec(m[1]!)?.[1] ?? "";
      const nicename = /nicename="([^"]*)"/.exec(m[1]!)?.[1] ?? "";
      const name = value(m[2]!);
      return { domain, term: { slug: decodeSlug(decodeXmlEntities(nicename)), name, parent: null } };
    });
    const meta: Record<string, string> = {};
    for (const m of all(block, "wp:postmeta")) {
      const key = first(m, "wp:meta_key");
      if (key) meta[key] = first(m, "wp:meta_value");
    }
    const comments = all(block, "wp:comment").filter((c) => first(c, "wp:comment_approved") === "1").length;
    return {
      id: first(block, "wp:post_id"),
      title: first(block, "title"),
      link: first(block, "link"),
      slug: first(block, "wp:post_name"),
      type: first(block, "wp:post_type"),
      status: first(block, "wp:status"),
      dateGmt: wpDate(first(block, "wp:post_date_gmt")),
      creator: first(block, "dc:creator"),
      content: first(block, "content:encoded"),
      excerpt: first(block, "excerpt:encoded"),
      password: first(block, "wp:post_password"),
      commentStatus: first(block, "wp:comment_status"),
      parentId: first(block, "wp:post_parent"),
      categories: terms.filter((t) => t.domain === "category").map((t) => t.term),
      tags: terms.filter((t) => t.domain === "post_tag").map((t) => t.term),
      meta,
      comments,
      attachmentUrl: first(block, "wp:attachment_url") || null,
    };
  });

  return {
    title: first(head, "title"),
    link: first(head, "link"),
    language: first(head, "language"),
    version: first(head, "wp:wxr_version"),
    authors,
    categories,
    tags,
    items,
  };
}

/** `2024-05-01 10:00:00` (UTC) → ISO; WordPress writes `0000-00-00 00:00:00` for "no date". */
function wpDate(raw: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(raw);
  if (!m || m[1] === "0000") return null;
  const date = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** WordPress stores non-ASCII slugs percent-encoded (`espa%c3%b1a`). */
function decodeSlug(slug: string): string {
  try {
    return decodeURIComponent(slug);
  } catch {
    return slug;
  }
}
