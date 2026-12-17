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

export function parseHtml(html: string): El {
  const root: El = { tag: "#root", attrs: {}, children: [] };
  const stack: El[] = [root];
  const top = () => stack[stack.length - 1]!;
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^>]*?)?)\s*(\/?)>/g;
  let last = 0;
  for (const m of html.matchAll(re)) {
    if (m.index! > last) top().children.push(html.slice(last, m.index));
    last = m.index! + m[0].length;
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const tag = m[1].toLowerCase();
      const at = stack.map((e) => e.tag).lastIndexOf(tag);
      if (at > 0) stack.length = at;
      continue;
    }
    const tag = m[2]!.toLowerCase();
    const closes = Object.entries(AUTO_CLOSE).find(([open, by]) => top().tag === open && by.includes(tag));
    if (closes) stack.pop();
    const el: El = { tag, attrs: attrsOf(m[3] ?? ""), children: [] };
    top().children.push(el);
    if (!VOID.has(tag) && m[4] !== "/") stack.push(el);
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
    case "code":
      return "`" + decodeHtmlEntities(textOf(n)).replace(/`/g, "\\`") + "`";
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

/** `[caption]<img …> Text[/caption]` → a figure; a bare video link on its own line → an embed. */
function classicShortcodes(html: string, notes: string[]): string {
  let out = html.replace(/\[caption[^\]]*\]([\s\S]*?)\[\/caption\]/gi, (_, inner: string) => {
    const img = /(<a\b[^>]*>\s*)?<img\b[^>]*>(\s*<\/a>)?/i.exec(inner);
    const caption = img ? inner.replace(img[0], "").trim() : inner.trim();
    return `<figure>${img ? img[0] : ""}${caption ? `<figcaption>${caption}</figcaption>` : ""}</figure>`;
  });
  out = out.replace(/\[embed\]([\s\S]*?)\[\/embed\]/gi, (_, url: string) => `\n\n${url.trim()}\n\n`);
  const left = new Set([...out.matchAll(/\[([a-z][a-z0-9_-]*)(?:\s[^\]]*)?\]/gi)].map((m) => m[1]!.toLowerCase()));
  for (const code of left) notes.push(`shortcode [${code}] left as text`);
  return out;
}

// ── Gutenberg ────────────────────────────────────────────────────────────────

interface Segment {
  name: string;
  attrs: Record<string, unknown>;
  html: string;
}

/** The top-level blocks of a Gutenberg body; the text between them is a `classic` segment. */
function gutenbergSegments(body: string): Segment[] {
  const re = /<!--\s+(\/)?wp:([a-z0-9-]+(?:\/[a-z0-9-]+)?)(\s+(\{[\s\S]*?\}))?\s+(\/)?-->/g;
  const out: Segment[] = [];
  let depth = 0;
  let open: { name: string; attrs: Record<string, unknown>; start: number } | null = null;
  let last = 0;
  for (const m of body.matchAll(re)) {
    const [whole, closing, rawName, , json, selfClosing] = m;
    const name = rawName!.includes("/") ? rawName! : `core/${rawName}`;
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
        last = m.index! + whole.length;
      } else {
        open = { name, attrs, start: m.index! + whole.length };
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
        last = m.index! + whole.length;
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
  for (const m of html.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) images.push(decodeHtmlEntities(m[1]!));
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
        const caption = /<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i.exec(s.html)?.[1];
        return [{ kind: "block", type: "embed", data: { url, ...(caption ? { caption: decodeHtmlEntities(caption.replace(/<[^>]+>/g, "")).trim() } : {}) } }];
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
      texts.push(u.html.replace(/<[^>]+>/g, " "));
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
