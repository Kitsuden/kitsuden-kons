/**
 * kon-wordpress — a WordPress body as Kitsuden blocks
 * ============================================================================
 *
 * A post's body is its blocks (migration 0012): text in `richtext` blocks with Markdown, cards
 * as typed blocks. A WordPress body is HTML, with Gutenberg's `<!-- wp:name {attrs} -->` comments
 * around each block, or plain "classic editor" HTML with blank lines for paragraphs and
 * shortcodes.
 *
 * What becomes what:
 *   · paragraphs, headings, lists, quotes, code, images, links and emphasis → Markdown, in one
 *     `richtext` block per run of text;
 *   · a separator → `divider`; a gallery → `image-gallery`; a YouTube or Vimeo embed → `embed`;
 *   · anything Markdown cannot say (tables, columns, styled boxes, buttons, custom blocks, a
 *     `style` attribute) → a `richtext` block with `format: "html"`, kept as it was. The sites
 *     draw it through their HTML sanitizer, like the posts moved by 0012.
 *
 * Images keep their WordPress address: nothing is downloaded here (the import report lists them).
 */

import { randomUUID } from "node:crypto";

export interface ImportedBlock {
  id: string;
  type: string;
  order: number;
  data: Record<string, unknown>;
}

export interface ConvertedBody {
  blocks: ImportedBlock[];
  /** Every image address the body uses. */
  images: string[];
  /** What did not come across as it was (kept as HTML, shortcodes left as text). */
  notes: string[];
  /** The body's text, for the excerpt and the reading time. */
  text: string;
}

type Unit =
  | { kind: "md"; text: string }
  | { kind: "html"; html: string }
  | { kind: "block"; type: string; data: Record<string, unknown> };

// ── HTML entities ────────────────────────────────────────────────────────────

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—",
  ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", copy: "©",
  reg: "®", trade: "™", iexcl: "¡", iquest: "¿", deg: "°", middot: "·", bull: "•", euro: "€",
  times: "×", aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ",
  Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú", Ntilde: "Ñ", uuml: "ü",
  Uuml: "Ü", ccedil: "ç", Ccedil: "Ç", agrave: "à", egrave: "è", ograve: "ò", ecirc: "ê",
  ocirc: "ô", atilde: "ã", otilde: "õ",
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[name] ?? whole;
  });
}

// ── Scanning someone else's text ─────────────────────────────────────────────
// An export is text from another site. These walk it with indexOf, in one pass:
// a body built to stall a regular expression (many `<`, many `[caption`) costs no more.

const asciiLower = (s: string) => s.replace(/[A-Z]+/g, (c) => c.toLowerCase());

/**
 * Each `open head openEnd inner close` span, ASCII case ignored: where it starts and ends, its
 * head (`<category domain="…">` → ` domain="…"`) and its inner text. With `wholeName`, `open`
 * must be followed by `openEnd` or a space: `<wp:post_date` is not `<wp:post_date_gmt`.
 */
export function* spans(
  text: string,
  open: string,
  openEnd: string,
  close: string,
  wholeName = false
): Generator<{ start: number; end: number; head: string; inner: string }> {
  const lower = asciiLower(text);
  const [o, oe, c] = [asciiLower(open), asciiLower(openEnd), asciiLower(close)];
  // The next openEnd and close found so far: a skipped candidate does not search the same gap again.
  let nextOe = -1;
  let nextClose = -1;
  let at = 0;
  for (;;) {
    const start = lower.indexOf(o, at);
    if (start < 0) return;
    const after = start + o.length;
    if (wholeName && !(lower.startsWith(oe, after) || /\s/.test(lower[after] ?? ""))) {
      at = start + 1;
      continue;
    }
    let innerStart = after;
    if (oe) {
      if (nextOe < after) nextOe = lower.indexOf(oe, after);
      if (nextOe < 0) return;
      innerStart = nextOe + oe.length;
    }
    if (nextClose < innerStart) nextClose = lower.indexOf(c, innerStart);
    if (nextClose < 0) return;
    at = nextClose + c.length;
    yield { start, end: at, head: oe ? text.slice(after, nextOe) : "", inner: text.slice(innerStart, nextClose) };
  }
}

/** The text with each span replaced by what `fn` makes of its inner text. */
export function replaceSpans(
  text: string,
  open: string,
  openEnd: string,
  close: string,
  fn: (inner: string) => string
): string {
  let out = "";
  let last = 0;
  for (const s of spans(text, open, openEnd, close)) {
    out += text.slice(last, s.start) + fn(s.inner);
    last = s.end;
  }
  return out + text.slice(last);
}

const firstSpan = (text: string, open: string, openEnd: string, close: string): string | undefined =>
  spans(text, open, openEnd, close).next().value?.inner;

/**
 * HTML with its tags taken out. `spaced` says which tags separate words (`p`, `li`…) and
 * become a space; the others (`b`, `a`) leave nothing. Entities stay as they are.
 */
export function stripHtmlTags(html: string, spaced: ReadonlySet<string> | "all"): string {
  let out = "";
  let at = 0;
  for (;;) {
    const lt = html.indexOf("<", at);
    if (lt < 0) break;
    const gt = html.indexOf(">", lt + 1);
    if (gt < 0) break;
    const name = /^\/?([a-z][a-z0-9]*)/i.exec(html.slice(lt + 1, gt))?.[1]?.toLowerCase() ?? "";
    out += html.slice(at, lt) + (spaced === "all" || spaced.has(name) ? " " : "");
    at = gt + 1;
  }
  return out + html.slice(at);
}

// ── A small HTML tree ────────────────────────────────────────────────────────

interface El {
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
}
type Node = El | string;

const VOID = new Set(["br", "img", "hr", "input", "source", "wbr", "meta", "link", "area", "col", "embed", "track"]);
/** An open one of these closes when the same tag (or its parent) opens again. */
const AUTO_CLOSE: Record<string, string[]> = { p: ["p", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "figure", "table", "div"], li: ["li"] };

function attrsOf(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    out[m[1]!.toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

interface Tag {
  index: number;
  length: number;
  /** A comment: skipped. */
  comment?: true;
  /** `</name>`. */
  closes?: string;
  /** `<name attrs>` or `<name attrs/>`. */
  opens?: string;
  attrs?: string;
  selfClosing?: boolean;
}

/** The comments and tags of some HTML, in order, in one pass. */
function* htmlTags(html: string): Generator<Tag> {
  const closeTag = /\/([a-zA-Z][a-zA-Z0-9-]*)\s*>/y;
  const openName = /[a-zA-Z][a-zA-Z0-9-]*/y;
  let commentsEnd = true;
  let at = 0;
  for (;;) {
    const lt = html.indexOf("<", at);
    if (lt < 0) return;
    at = lt + 1;
    if (commentsEnd && html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end >= 0) {
        at = end + 3;
        yield { index: lt, length: at - lt, comment: true };
        continue;
      }
      commentsEnd = false; // none ends after this one either
    }
    closeTag.lastIndex = lt + 1;
    const close = closeTag.exec(html);
    if (close) {
      at = lt + 1 + close[0].length;
      yield { index: lt, length: at - lt, closes: close[1]! };
      continue;
    }
    openName.lastIndex = lt + 1;
    const name = openName.exec(html);
    if (!name) continue;
    const nameEnd = lt + 1 + name[0].length;
    const gt = html.indexOf(">", nameEnd);
    if (gt < 0) return; // no tag can end after this point
    const rest = html.slice(nameEnd, gt);
    if (rest && !/^[\s/]/.test(rest)) continue;
    const trimmed = rest.trimEnd();
    const selfClosing = trimmed.endsWith("/");
    if (rest.startsWith("/") && trimmed !== "/") continue;
    at = gt + 1;
    yield { index: lt, length: at - lt, opens: name[0], attrs: selfClosing ? trimmed.slice(0, -1) : trimmed, selfClosing };
  }
}

/** How deep the tree goes. Real posts stay far below; more is a broken or hostile body. */
const MAX_DEPTH = 200;

export function parseHtml(html: string): El {
  const root: El = { tag: "#root", attrs: {}, children: [] };
  const stack: El[] = [root];
  const top = () => stack[stack.length - 1]!;
  let last = 0;
  for (const m of htmlTags(html)) {
    if (m.index > last) top().children.push(html.slice(last, m.index));
    last = m.index + m.length;
    if (m.comment) continue;
    if (m.closes) {
      const tag = m.closes.toLowerCase();
      const at = stack.map((e) => e.tag).lastIndexOf(tag);
      if (at > 0) stack.length = at;
      continue;
    }
    const tag = m.opens!.toLowerCase();
    const closes = Object.entries(AUTO_CLOSE).find(([open, by]) => top().tag === open && by.includes(tag));
    if (closes) stack.pop();
    const el: El = { tag, attrs: attrsOf(m.attrs ?? ""), children: [] };
    top().children.push(el);
    // Past MAX_DEPTH an element takes no children: what it would hold goes to its parent,
    // so a body of thousands of unclosed tags cannot overflow the stack of the walks below.
    if (!VOID.has(tag) && !m.selfClosing && stack.length < MAX_DEPTH) stack.push(el);
  }
  if (last < html.length) top().children.push(html.slice(last));
  return root;
}

// ── HTML → Markdown ──────────────────────────────────────────────────────────

/** Elements Markdown cannot say: the fragment stays HTML. */
const NOT_MARKDOWN = new Set([
  "table", "iframe", "video", "audio", "script", "style", "form", "input", "button", "select",
  "textarea", "svg", "object", "embed", "details", "summary", "canvas", "dl", "sup", "sub", "u",
  "mark", "small", "abbr", "cite", "kbd", "address",
]);

class NotMarkdown extends Error {}

/** A link or image that would run code instead of going somewhere: dropped, its text kept. */
const SCRIPT_URL = /^\s*(?:javascript|vbscript|data):/i;

const escapeMd = (text: string) => text.replace(/([\\`*_[\]])/g, "\\$1");

function inline(nodes: Node[], images: string[]): string {
  return nodes.map((n) => inlineNode(n, images)).join("");
}

function inlineNode(n: Node, images: string[]): string {
  if (typeof n === "string") return escapeMd(decodeHtmlEntities(n).replace(/\s+/g, " "));
  if (NOT_MARKDOWN.has(n.tag) || n.attrs.style) throw new NotMarkdown();
  const inner = () => inline(n.children, images);
  switch (n.tag) {
    case "strong":
    case "b": {
      const t = inner();
      return t.trim() ? `**${t.trim()}**` : t;
    }
    case "em":
    case "i": {
      const t = inner();
      return t.trim() ? `*${t.trim()}*` : t;
    }
    case "del":
    case "s":
    case "strike": {
      const t = inner();
      return t.trim() ? `~~${t.trim()}~~` : t;
    }
    case "code": {
      // Markdown has no escapes inside a code span: the fence is one backtick longer than
      // the longest run inside it, with a space when the code starts or ends with one.
      const code = decodeHtmlEntities(textOf(n));
      const longest = (code.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
      const fence = "`".repeat(longest + 1);
      const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
      return `${fence}${pad}${code}${pad}${fence}`;
    }
    case "br":
      return "  \n";
    case "a": {
      const t = inner().trim();
      const href = (n.attrs.href ?? "").trim();
      if (!href || SCRIPT_URL.test(href)) return t;
      return `[${t || href}](${href.replace(/\s/g, "%20").replace(/\)/g, "%29")})`;
    }
    case "img": {
      const src = (n.attrs.src ?? "").trim();
      if (!src || SCRIPT_URL.test(src)) return "";
      images.push(src);
      return `![${escapeMd(n.attrs.alt ?? "")}](${src.replace(/\s/g, "%20").replace(/\)/g, "%29")})`;
    }
    case "span":
    case "font":
    case "time":
    case "q":
    case "bdi":
    case "label":
      return inner();
    default:
      // A block element inside a line (a <p> in a <li>, a <div>): its text, on the same line.
      if (BLOCK.has(n.tag)) return inner();
      throw new NotMarkdown();
  }
}

const BLOCK = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "hr", "figure", "figcaption", "section", "article", "header", "footer", "aside", "main", "center"]);

function textOf(n: Node): string {
  return typeof n === "string" ? n : n.children.map(textOf).join("");
}

/** Escapes what would turn a line of text into a heading, a list or a quote. */
const guardLine = (line: string) =>
  /^\d+[.)]\s/.test(line) ? line.replace(/^(\d+)([.)])/, "$1\\$2") : /^(#{1,6}\s|>|[-+]\s)/.test(line) ? `\\${line}` : line;

function blocks(nodes: Node[], images: string[], depth = 0): string[] {
  const out: string[] = [];
  let line: Node[] = [];
  const flush = () => {
    const text = inline(line, images).trim();
    if (text) out.push(guardLine(text));
    line = [];
  };
  for (const n of nodes) {
    if (typeof n === "string" || !BLOCK.has(n.tag)) {
      line.push(n);
      continue;
    }
    flush();
    if (n.attrs.style) throw new NotMarkdown();
    switch (n.tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const text = inline(n.children, images).trim();
        if (text) out.push(`${"#".repeat(Number(n.tag[1]))} ${text}`);
        break;
      }
      case "ul":
      case "ol": {
        let i = 0;
        const items: string[] = [];
        for (const li of n.children) {
          if (typeof li === "string") {
            if (li.trim()) throw new NotMarkdown();
            continue;
          }
          if (li.tag !== "li") throw new NotMarkdown();
          i++;
          const marker = n.tag === "ol" ? `${i}. ` : "- ";
          const parts = blocks(li.children, images, depth + 1);
          const pad = " ".repeat(marker.length);
          items.push(marker + parts.join("\n").split("\n").join(`\n${pad}`));
        }
        if (items.length) out.push(items.join("\n"));
        break;
      }
      case "blockquote": {
        const inner = blocks(n.children, images, depth + 1).join("\n\n");
        if (inner.trim()) out.push(inner.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n"));
        break;
      }
      case "pre": {
        const code = n.children.length === 1 && typeof n.children[0] !== "string" && n.children[0]!.tag === "code" ? (n.children[0] as El) : n;
        const lang = /(?:^|\s)(?:language|lang)-([\w+-]+)/.exec(code.attrs.class ?? "")?.[1] ?? "";
        const text = decodeHtmlEntities(textOf(code)).replace(/\n$/, "");
        const fence = text.includes("```") ? "~~~~" : "```";
        out.push(`${fence}${lang}\n${text}\n${fence}`);
        break;
      }
      case "hr":
        out.push("---");
        break;
      case "figcaption": {
        const text = inline(n.children, images).trim();
        if (text) out.push(`*${text}*`);
        break;
      }
      default:
        // p, div, figure, section…: their content, as paragraphs.
        out.push(...blocks(n.children, images, depth + 1));
    }
  }
  flush();
  return out;
}

/** Markdown for a fragment, or null when Markdown cannot say it. */
export function htmlToMarkdown(html: string, images: string[] = []): string | null {
  const found: string[] = [];
  try {
    const md = blocks(parseHtml(html).children, found).join("\n\n").trim();
    images.push(...found);
    return md;
  } catch (e) {
    if (e instanceof NotMarkdown) return null;
    throw e;
  }
}

// ── Classic editor ───────────────────────────────────────────────────────────

const BLOCK_START = /^\s*<(?:p|div|h[1-6]|ul|ol|li|blockquote|pre|table|figure|hr|iframe|section|dl|form|address|!--)/i;

/** WordPress's `wpautop`, simplified: a blank line separates paragraphs, a newline is a <br>. */
function autop(html: string): string {
  return html
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((chunk) => {
      const t = chunk.trim();
      if (!t) return "";
      if (BLOCK_START.test(t)) return t;
      return `<p>${t.replace(/\n/g, "<br>")}</p>`;
    })
    .join("\n");
}

/** The `<img …>` of a `[caption]`, with the `<a …>…</a>` around it when there is one. */
function captionImage(inner: string): string | null {
  const lower = asciiLower(inner);
  let i = lower.indexOf("<img");
  while (i >= 0 && !/[\s/>]/.test(lower[i + 4] ?? "")) i = lower.indexOf("<img", i + 1);
  if (i < 0) return null;
  const gt = inner.indexOf(">", i);
  if (gt < 0) return null;
  let start = i;
  let k = i;
  while (k > 0 && /\s/.test(inner[k - 1]!)) k--;
  if (inner[k - 1] === ">") {
    const lt = inner.lastIndexOf("<", k - 1);
    if (lt >= 0 && /^<a[\s>]/.test(lower.slice(lt, lt + 3)) && inner.indexOf(">", lt) === k - 1) start = lt;
  }
  let end = gt + 1;
  if (start < i) {
    let j = end;
    while (j < inner.length && /\s/.test(inner[j]!)) j++;
    if (lower.startsWith("</a>", j)) end = j + 4;
  }
  return inner.slice(start, end);
}

/** The names of the `[name …]` shortcodes in some text, lowercase, once each, in one pass. */
function shortcodeNames(text: string): Set<string> {
  const names = new Set<string>();
  const name = /[a-z][a-z0-9_-]*/iy;
  let close = -1;
  for (let lt = text.indexOf("["); lt >= 0; lt = text.indexOf("[", lt + 1)) {
    if (close < lt) close = text.indexOf("]", lt);
    if (close < 0) break;
    name.lastIndex = lt + 1;
    const m = name.exec(text);
    if (!m) continue;
    const after = text[lt + 1 + m[0].length];
    if (after === "]" || (after !== undefined && /\s/.test(after))) names.add(m[0].toLowerCase());
  }
  return names;
}

/** `[caption]<img …> Text[/caption]` → a figure; a bare video link on its own line → an embed. */
function classicShortcodes(html: string, notes: string[]): string {
  let out = replaceSpans(html, "[caption", "]", "[/caption]", (inner) => {
    const img = captionImage(inner);
    const caption = img ? inner.replace(img, "").trim() : inner.trim();
    return `<figure>${img ?? ""}${caption ? `<figcaption>${caption}</figcaption>` : ""}</figure>`;
  });
  out = replaceSpans(out, "[embed]", "", "[/embed]", (url) => `\n\n${url.trim()}\n\n`);
  for (const code of shortcodeNames(out)) notes.push(`shortcode [${code}] left as text`);
  return out;
}

// ── Gutenberg ────────────────────────────────────────────────────────────────

interface Segment {
  name: string;
  attrs: Record<string, unknown>;
  html: string;
}

/** The top-level blocks of a Gutenberg body; the text between them is a `classic` segment. */
interface BlockComment {
  index: number;
  length: number;
  closing: boolean;
  rawName: string;
  json?: string;
  selfClosing: boolean;
}

/** Each `<!-- wp:name {json} -->`, `<!-- /wp:name -->` and `<!-- wp:name /-->` of a body, in one pass. */
function* blockComments(body: string): Generator<BlockComment> {
  let at = 0;
  for (;;) {
    const start = body.indexOf("<!--", at);
    if (start < 0) return;
    const end = body.indexOf("-->", start + 4);
    if (end < 0) return;
    at = end + 3;
    const inner = body.slice(start + 4, end);
    if (!/^\s/.test(inner) || !/\s\/?$/.test(inner)) continue;
    let t = inner.trim();
    const selfClosing = t.endsWith("/");
    if (selfClosing) t = t.slice(0, -1).trimEnd();
    const closing = t.startsWith("/");
    if (closing) t = t.slice(1);
    const name = /^wp:([a-z0-9-]+(?:\/[a-z0-9-]+)?)/.exec(t);
    if (!name) continue;
    const rest = t.slice(name[0].length);
    if (rest && !/^\s/.test(rest)) continue;
    const json = rest.trim();
    if (json && !(json.startsWith("{") && json.endsWith("}"))) continue;
    yield { index: start, length: at - start, closing, rawName: name[1]!, json: json || undefined, selfClosing };
  }
}

function gutenbergSegments(body: string): Segment[] {
  const out: Segment[] = [];
  let depth = 0;
  let open: { name: string; attrs: Record<string, unknown>; start: number } | null = null;
  let last = 0;
  for (const m of blockComments(body)) {
    const { closing, rawName, json, selfClosing } = m;
    const name = rawName.includes("/") ? rawName : `core/${rawName}`;
    if (depth === 0 && !closing) {
      const between = body.slice(last, m.index);
      if (between.trim()) out.push({ name: "classic", attrs: {}, html: between });
      let attrs: Record<string, unknown> = {};
      try {
        attrs = json ? (JSON.parse(json) as Record<string, unknown>) : {};
      } catch {
        attrs = {};
      }
      if (selfClosing) {
        out.push({ name, attrs, html: "" });
        last = m.index + m.length;
      } else {
        open = { name, attrs, start: m.index + m.length };
        depth = 1;
      }
      continue;
    }
    if (selfClosing) continue;
    if (closing) {
      depth--;
      if (depth === 0 && open) {
        out.push({ name: open.name, attrs: open.attrs, html: body.slice(open.start, m.index) });
        open = null;
        last = m.index + m.length;
      }
    } else {
      depth++;
    }
  }
  const tail = body.slice(open ? open.start : last);
  if (tail.trim()) out.push({ name: open ? open.name : "classic", attrs: open?.attrs ?? {}, html: tail });
  return out;
}

const VIDEO_HOST = /^(?:https?:)?\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com|vimeo\.com)\//i;

function asMarkdownOrHtml(html: string, images: string[], notes: string[], what: string): Unit[] {
  const md = htmlToMarkdown(html, images);
  if (md !== null) return md ? [{ kind: "md", text: md }] : [];
  notes.push(`${what} kept as HTML`);
  for (const tag of htmlTags(html)) {
    if (tag.opens?.toLowerCase() !== "img") continue;
    const attrs = attrsOf(tag.attrs ?? "");
    // `data-src`: where lazy-loading plugins keep the real image.
    for (const src of [attrs.src, attrs["data-src"]]) if (src?.trim()) images.push(src.trim());
  }
  return [{ kind: "html", html: html.trim() }];
}

/** Lines that are only a video address become embeds (WordPress turns them into players). */
function classicUnits(html: string, images: string[], notes: string[]): Unit[] {
  const units: Unit[] = [];
  const chunks = autop(classicShortcodes(html, notes)).split(/\n(?=<p>|<)/);
  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length) units.push(...asMarkdownOrHtml(buffer.join("\n"), images, notes, "part of the body"));
    buffer = [];
  };
  for (const chunk of chunks) {
    const bare = /^<p>\s*((?:https?:)?\/\/\S+)\s*<\/p>$/.exec(chunk.trim())?.[1];
    if (bare && VIDEO_HOST.test(bare)) {
      flush();
      units.push({ kind: "block", type: "embed", data: { url: decodeHtmlEntities(bare) } });
      continue;
    }
    buffer.push(chunk);
  }
  flush();
  return units;
}

function segmentUnits(s: Segment, images: string[], notes: string[]): Unit[] {
  switch (s.name) {
    case "classic":
    case "core/freeform":
      return classicUnits(s.html, images, notes);
    case "core/paragraph":
    case "core/heading":
    case "core/list":
    case "core/quote":
    case "core/code":
    case "core/preformatted":
    case "core/image":
    case "core/pullquote":
    case "core/verse":
      return asMarkdownOrHtml(s.html, images, notes, `block ${s.name}`);
    case "core/separator":
    case "core/spacer":
      return [{ kind: "block", type: "divider", data: { style: s.name === "core/spacer" ? "space" : "line" } }];
    case "core/more":
    case "core/nextpage":
      return [];
    case "core/gallery": {
      const tree = parseHtml(s.html);
      const found: { url: string; alt: string; caption?: string }[] = [];
      const walk = (n: Node, caption?: string) => {
        if (typeof n === "string") return;
        if (n.tag === "figure") {
          const cap = n.children.find((c): c is El => typeof c !== "string" && c.tag === "figcaption");
          const text = cap ? decodeHtmlEntities(textOf(cap)).trim() : undefined;
          n.children.forEach((c) => walk(c, text || caption));
          return;
        }
        if (n.tag === "img" && n.attrs.src) {
          images.push(n.attrs.src);
          found.push({ url: n.attrs.src, alt: n.attrs.alt ?? "", ...(caption ? { caption } : {}) });
          return;
        }
        n.children.forEach((c) => walk(c, caption));
      };
      walk(tree);
      if (!found.length) return [];
      const columns = Number(s.attrs.columns);
      return [{ kind: "block", type: "image-gallery", data: { images: found, columns: columns > 0 ? columns : 3, layout: "grid" } }];
    }
    case "core/embed":
    case "core-embed/youtube":
    case "core-embed/vimeo": {
      const url = String(s.attrs.url ?? /https?:\/\/[^\s<"]+/.exec(s.html)?.[0] ?? "");
      if (!url) return [];
      if (VIDEO_HOST.test(url)) {
        const figcaption = firstSpan(s.html, "<figcaption", ">", "</figcaption>");
        const caption = figcaption === undefined ? "" : decodeHtmlEntities(stripHtmlTags(figcaption, new Set())).trim();
        return [{ kind: "block", type: "embed", data: { url, ...(caption ? { caption } : {}) } }];
      }
      // Another service (X, Instagram, Spotify…): the sites do not embed it; a link keeps it.
      notes.push(`embed from ${safeHost(url)} kept as a link`);
      return [{ kind: "md", text: `[${url}](${url})` }];
    }
    case "core/html":
      notes.push("custom HTML block kept as HTML");
      return s.html.trim() ? [{ kind: "html", html: s.html.trim() }] : [];
    case "core/shortcode":
      notes.push(`shortcode ${s.html.trim().slice(0, 40)} left as text`);
      return [{ kind: "md", text: escapeMd(s.html.trim()) }];
    default:
      // Columns, groups, tables, covers, buttons, a plugin's own block: as WordPress drew it.
      if (!s.html.trim()) {
        notes.push(`block ${s.name} has nothing saved in the body (it is drawn by a WordPress plugin) and was left out`);
        return [];
      }
      return asMarkdownOrHtml(s.html, images, notes, `block ${s.name}`);
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "another site";
  }
}

/** A WordPress body (`content:encoded`) as Kitsuden blocks. */
export function wordpressToBlocks(body: string): ConvertedBody {
  const images: string[] = [];
  const notes: string[] = [];
  const segments = /<!--\s+wp:/.test(body) ? gutenbergSegments(body) : [{ name: "classic", attrs: {}, html: body }];
  const units = segments.flatMap((s) => segmentUnits(s, images, notes));

  // Runs of the same kind of text become one block.
  const blocksOut: ImportedBlock[] = [];
  const texts: string[] = [];
  for (const u of units) {
    const prev = blocksOut[blocksOut.length - 1];
    if (u.kind === "md") {
      texts.push(u.text);
      if (prev?.type === "richtext" && prev.data.format === "markdown") prev.data.content += `\n\n${u.text}`;
      else blocksOut.push(block("richtext", { content: u.text, format: "markdown" }, blocksOut.length));
    } else if (u.kind === "html") {
      texts.push(stripHtmlTags(u.html, "all"));
      if (prev?.type === "richtext" && prev.data.format === "html") prev.data.content += `\n${u.html}`;
      else blocksOut.push(block("richtext", { content: u.html, format: "html" }, blocksOut.length));
    } else {
      blocksOut.push(block(u.type, u.data, blocksOut.length));
    }
  }
  const text = decodeHtmlEntities(texts.join(" ").replace(/[#*_>`~[\]()!\\-]+/g, " ")).replace(/\s+/g, " ").trim();
  return { blocks: blocksOut, images: [...new Set(images)], notes: [...new Set(notes)], text };
}

function block(type: string, data: Record<string, unknown>, order: number): ImportedBlock {
  return { id: randomUUID(), type, order, data };
}
