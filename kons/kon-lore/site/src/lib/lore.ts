/**
 * Structured lore, from kon-lore (`/api/lore`): typed entities, their relations and a timeline
 * on the world's own calendar. Every read is public, and this site reads as a visitor: what the
 * team keeps to itself (kon-lore's `visibility: "team"` and drafts) never reaches it. A `null`
 * means kon-lore is not on (or the world, entity or page does not exist); an API that cannot
 * answer throws, as everywhere else.
 */
import type { Graph } from "./lore-graph";

/**
 * What these reads need from the site's API client: `null` for a 404, a throw when the API
 * cannot answer. The starter's `KitsudenClient` is one.
 */
export interface KitsudenClient {
  json<T>(path: string): Promise<T | null>;
}

export interface EntityRef {
  id: string;
  slug: string;
  name: string;
  type: string;
}

export interface Era {
  slug: string;
  name: string;
  abbreviation: string | null;
  startYear: number;
  endYear: number | null;
}

export interface LoreWorld {
  id: string;
  slug: string;
  name: string;
  description: string;
  calendar?: { months: { name: string; days: number }[]; weekdays: string[]; eras: Era[] };
}

export interface LoreEntity extends EntityRef {
  summary: string;
  fields: Record<string, unknown>;
  /** The kon-wiki page it points at; `missing` when that page was deleted. */
  wikiPage: { id: string; wiki?: string; slug?: string; title?: string; missing?: boolean } | null;
  /** The kon-maps marker it points at; `missing` when that marker was deleted. */
  mapMarker: { id: string; map?: string; title?: string; missing?: boolean } | null;
}

export interface Relation {
  id: string;
  type: string;
  direction: "out" | "in";
  /** Already read from this entity: "parent of" for an incoming "child of". */
  label: string;
  entity: EntityRef;
  note: string;
}

export interface LoreDate {
  year: number;
  month: number | null;
  day: number | null;
  era: { slug: string; name: string; abbreviation: string | null } | null;
  eraYear: number;
  monthName: string | null;
  /** "4 Frostfall, 287 AT", or "year -40" outside every era. */
  label: string;
}

export interface LoreEvent {
  id: string;
  title: string;
  summary: string;
  start: LoreDate;
  end: LoreDate | null;
  entity: EntityRef | null;
  entities: (EntityRef & { role: string })[];
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const isLoreSlug = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 80 && SLUG.test(v);

/** The worlds, or `null` when kon-lore is not on. */
export async function listWorlds(api: KitsudenClient): Promise<LoreWorld[] | null> {
  const data = await api.json<{ docs?: LoreWorld[] }>("/api/lore/worlds");
  return Array.isArray(data?.docs) ? data.docs : null;
}

/**
 * The slug of the wiki this site shows at /world (the first one that is not a game's), when
 * kon-wiki is on: the lore world to show is the one with the same slug.
 */
export async function siteWiki(api: KitsudenClient): Promise<string | undefined> {
  const data = await api.json<{ docs?: { slug: string; game?: string | null }[] }>(
    "/api/wiki/wikis"
  );
  const wikis = Array.isArray(data?.docs) ? data.docs : [];
  return (wikis.find((w) => !w.game) ?? wikis[0])?.slug;
}

/** The lore world to show: the one that shares the wiki's slug, else the first. */
export async function pickWorld(api: KitsudenClient, wikiSlug?: string): Promise<LoreWorld | null> {
  const worlds = await listWorlds(api);
  return worlds?.find((w) => w.slug === wikiSlug) ?? worlds?.[0] ?? null;
}

export async function getWorld(api: KitsudenClient, world: string): Promise<LoreWorld | null> {
  if (!isLoreSlug(world)) return null;
  const data = await api.json<{ data?: LoreWorld }>(`/api/lore/worlds/${world}`);
  return data?.data ?? null;
}

/** The entities by name; `q` keeps those whose name, summary or aliases have those words. */
export async function listEntities(
  api: KitsudenClient,
  world: string,
  q?: string
): Promise<LoreEntity[]> {
  if (!isLoreSlug(world)) return [];
  const query = new URLSearchParams({ limit: "200" });
  if (q) query.set("q", q.slice(0, 100));
  const data = await api.json<{ docs?: LoreEntity[] }>(
    `/api/lore/worlds/${world}/entities?${query}`
  );
  return Array.isArray(data?.docs) ? data.docs : [];
}

/** The entities within two relations of one, for the drawing on its page. */
export async function getGraph(
  api: KitsudenClient,
  world: string,
  slug: string
): Promise<Graph | null> {
  if (!isLoreSlug(world) || !isLoreSlug(slug)) return null;
  const data = await api.json<Partial<Graph>>(
    `/api/lore/worlds/${world}/entities/${slug}/graph?depth=2`
  );
  return data?.root && Array.isArray(data.nodes) && Array.isArray(data.edges)
    ? { root: data.root, nodes: data.nodes, edges: data.edges, truncated: data.truncated === true }
    : null;
}

const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** kon-wiki's slug rule, for `[[Page]]`: "Baldur's Gate" is `baldurs-gate`. */
const pageSlug = (title: string): string =>
  title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]|&#39;/g, "")
    .replace(/&[a-z]+;/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 120);

/** A link a visitor can follow safely: this site, http(s) or a place on the page. */
const SAFE_HREF = /^(?:https?:\/\/[^\s"'<>\\]+|\/(?![/\\])[^\s"'<>\\]*|#[^\s"'<>\\]*)$/i;

/**
 * The HTML of a summary. kon-lore stores what an editor or an agent wrote as it is, so it is
 * never put on a page as HTML. Everything is escaped first; then a small part of Markdown is
 * turned into tags this function writes itself: `**bold**`, `*italic*`, `` `code` ``,
 * `[text](link)` when the link is one a visitor can follow safely (else only its text), and
 * `[[Page]]` or `[[Page|words]]` as a link to that page of the world's wiki. A blank line starts
 * a paragraph. No tag or attribute ever comes from the text.
 */
export function summaryHtml(summary: string): string {
  const inline = (text: string): string =>
    text
      .replace(/\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g, (whole, page: string, label?: string) => {
        const slug = pageSlug(page.trim());
        return slug ? `<a href="/world/${slug}">${(label ?? page).trim()}</a>` : whole;
      })
      .replace(/\[([^[\]]+)\]\(([^()\s]*(?:\([^()\s]*\))?[^()\s]*)\)/g, (_, label: string, href: string) =>
        SAFE_HREF.test(href) ? `<a href="${href}">${label}</a>` : label
      )
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, "$1<em>$2</em>");
  return escapeHtml(summary.trim())
    .split(/\n{2,}/)
    .filter((block) => block.trim())
    .map((block) => `<p>${inline(block.trim()).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

/**
 * A summary as one line of plain text, for a page's description: no Markdown marks, `[[Page]]`
 * as its words, and no `<` or `>` at all, so nothing in a `<meta>` looks like a tag.
 */
export const summaryLine = (summary: string): string =>
  summary
    .replace(
      /\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g,
      (_, page: string, label?: string) => label ?? page
    )
    .replace(/[<>*_`#]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

export async function getEntity(
  api: KitsudenClient,
  world: string,
  slug: string
): Promise<{ data: LoreEntity; relations: Relation[] } | null> {
  if (!isLoreSlug(world) || !isLoreSlug(slug)) return null;
  const data = await api.json<{ data?: LoreEntity; relations?: Relation[] }>(
    `/api/lore/worlds/${world}/entities/${slug}`
  );
  return data?.data
    ? { data: data.data, relations: Array.isArray(data.relations) ? data.relations : [] }
    : null;
}

/** Events in calendar order; `entity` keeps those that name it or are told by it. */
export async function listTimeline(
  api: KitsudenClient,
  world: string,
  entity?: string
): Promise<LoreEvent[]> {
  if (!isLoreSlug(world) || (entity !== undefined && !isLoreSlug(entity))) return [];
  const query = new URLSearchParams({ limit: "500" });
  if (entity) query.set("entity", entity);
  const data = await api.json<{ docs?: LoreEvent[] }>(
    `/api/lore/worlds/${world}/timeline?${query}`
  );
  return Array.isArray(data?.docs) ? data.docs : [];
}

export const TYPE_LABELS: Record<string, string> = {
  character: "Characters",
  place: "Places",
  faction: "Factions",
  item: "Items",
  event: "Events",
};

const words = (key: string) => key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** An entity's fields as label and text rows, its `custom` fields after the typed ones. */
export function fieldRows(fields: Record<string, unknown>): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const add = (key: string, value: unknown) => {
    const text = Array.isArray(value)
      ? value.map(String).join(", ")
      : value === null || value === undefined
        ? ""
        : String(value);
    if (text) rows.push({ label: words(key), value: text });
  };
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (key === "custom") continue;
    add(key, typeof value === "number" ? value.toLocaleString("en") : value);
  }
  const custom = fields?.custom;
  if (custom && typeof custom === "object")
    for (const [key, value] of Object.entries(custom)) add(key, value);
  return rows;
}

/** "4 Frostfall, 287 AT" or "4 Frostfall, 287 AT – 12 Deepwinter, 287 AT". */
export const when = (e: LoreEvent): string =>
  e.end ? `${e.start.label} – ${e.end.label}` : e.start.label;
