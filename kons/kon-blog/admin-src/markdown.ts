/**
 * Markdown for the editor's preview, as a TREE the view draws with Svelte elements, never as HTML.
 *
 * The core's preview ran the text through `marked` and painted the HTML with `{@html}` after
 * DOMPurify. This view is a custom element with no bundled dependencies, and a post's text is
 * written by people: so the text is parsed here into blocks and inline pieces, and each piece is
 * drawn as an element with its text as TEXT. Nothing can become markup, a script or an event
 * handler, whatever is written, and there is no sanitizer to keep up to date.
 *
 * It covers what posts are written with (CommonMark's common ground plus GFM's tables, task lists
 * and strikethrough): headings, paragraphs, emphasis, strong, code spans and fenced code, links,
 * images, block quotes, bullet / numbered / to-do lists, rules and tables. Raw HTML in the text is
 * shown as the text it is. Like the core's, it is an approximate preview: the site renders the
 * post with its own engine and styles.
 *
 * Links and images only keep http(s), mailto and relative addresses: `javascript:`, `data:` and
 * other schemes are dropped (the text stays, without the link).
 */

export type Inline =
  | { t: "text"; v: string }
  | { t: "strong"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "del"; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "link"; href: string; c: Inline[] }
  | { t: "img"; src: string; alt: string }
  | { t: "br" };

export interface ListItem {
  /** A to-do item: checked or not; null for a plain item. */
  task: boolean | null;
  c: Block[];
}

export type Block =
  | { t: "h"; level: 1 | 2 | 3 | 4 | 5 | 6; c: Inline[] }
  | { t: "p"; c: Inline[] }
  | { t: "pre"; lang: string; v: string }
  | { t: "quote"; c: Block[] }
  | { t: "ul"; items: ListItem[] }
  | { t: "ol"; start: number; items: ListItem[] }
  | { t: "hr" }
  | { t: "table"; align: Array<"left" | "center" | "right" | null>; head: Inline[][]; rows: Inline[][][] };

/** A link or image address the preview may use, or null. */
export function safeUrl(raw: string): string | null {
  const url = raw.trim().replace(/^<|>$/g, "");
  if (!url) return null;
  // Control characters and whitespace inside a scheme are how `java\tscript:` slips through.
  const squashed = url.replace(/[\u0000- \u007f]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(squashed);
  if (!scheme) return url; // relative: /path, ./x, #anchor, page
  return ["http", "https", "mailto"].includes(scheme[1].toLowerCase()) ? url : null;
}

// ── Inline ───────────────────────────────────────────────────────────────────

const ESCAPABLE = /[\\`*_{}[\]()#+\-.!|~<>"']/;

/** The `(url "title")` part after `]` at `i`; returns the url and where it ends. */
function destination(s: string, i: number): { url: string; end: number } | null {
  if (s[i] !== "(") return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "\\") {
      j++;
      continue;
    }
    if (s[j] === "(") depth++;
    else if (s[j] === ")" && --depth === 0) {
      const inside = s.slice(i + 1, j).trim();
      const url = inside.replace(/\s+("[^"]*"|'[^']*')$/, "").trim();
      return { url, end: j + 1 };
    }
  }
  return null;
}

/** The `]` closing the `[` at `i`, skipping nested brackets and code. */
function closingBracket(s: string, i: number): number {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const ch = s[j];
    if (ch === "\\") {
      j++;
    } else if (ch === "`") {
      const end = s.indexOf("`", j + 1);
      if (end > j) j = end;
    } else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) return j;
  }
  return -1;
}

function plain(nodes: Inline[]): string {
  return nodes
    .map((n) => (n.t === "text" || n.t === "code" ? n.v : n.t === "img" ? n.alt : n.t === "br" ? " " : "c" in n ? plain(n.c) : ""))
    .join("");
}

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ t: "text", v: text });
    text = "";
  };

  let i = 0;
  while (i < s.length) {
    const ch = s[i];

    if (ch === "\\" && i + 1 < s.length && ESCAPABLE.test(s[i + 1])) {
      text += s[i + 1];
      i += 2;
      continue;
    }
    if (ch === "\\" && s[i + 1] === "\n") {
      flush();
      out.push({ t: "br" });
      i += 2;
      continue;
    }
    if (ch === "\n") {
      // Two spaces before a line break are a hard break; otherwise the line joins with a space.
      if (text.endsWith("  ")) {
        text = text.replace(/ +$/, "");
        flush();
        out.push({ t: "br" });
      } else {
        text = text.replace(/ +$/, "") + " ";
      }
      i++;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (s[i + run] === "`") run++;
      const fence = "`".repeat(run);
      const end = s.indexOf(fence, i + run);
      if (end > -1) {
        flush();
        let code = s.slice(i + run, end).replace(/\n/g, " ");
        if (/^ .* $/.test(code)) code = code.slice(1, -1);
        out.push({ t: "code", v: code });
        i = end + run;
        continue;
      }
      text += fence;
      i += run;
      continue;
    }
    if (ch === "!" && s[i + 1] === "[") {
      const close = closingBracket(s, i + 1);
      const dest = close > -1 ? destination(s, close + 1) : null;
      if (dest) {
        flush();
        const alt = plain(parseInline(s.slice(i + 2, close)));
        const src = safeUrl(dest.url);
        if (src) out.push({ t: "img", src, alt });
        else out.push({ t: "text", v: alt });
        i = dest.end;
        continue;
      }
    }
    if (ch === "[") {
      const close = closingBracket(s, i);
      const dest = close > -1 ? destination(s, close + 1) : null;
      if (dest) {
        flush();
        const label = parseInline(s.slice(i + 1, close));
        const href = safeUrl(dest.url);
        if (href) out.push({ t: "link", href, c: label });
        else out.push(...label);
        i = dest.end;
        continue;
      }
    }
    if (ch === "<") {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(s.slice(i));
      if (auto) {
        flush();
        out.push({ t: "link", href: auto[1], c: [{ t: "text", v: auto[1].replace(/^mailto:/i, "") }] });
        i += auto[0].length;
        continue;
      }
    }
    if (ch === "~" && s[i + 1] === "~") {
      const end = s.indexOf("~~", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ t: "del", c: parseInline(s.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if (ch === "*" || ch === "_") {
      const double = s[i + 1] === ch;
      const marker = double ? ch + ch : ch;
      const after = s[i + marker.length];
      // An opening marker is followed by text, not by a space ("2 * 3" stays text); "_" inside a
      // word (snake_case) does not open either.
      const wordBefore = i > 0 && /[A-Za-z0-9]/.test(s[i - 1]);
      if (after && !/\s/.test(after) && !(ch === "_" && wordBefore)) {
        let end = i + marker.length;
        let found = -1;
        while ((end = s.indexOf(marker, end)) > -1) {
          const before = s[end - 1];
          const next = s[end + marker.length];
          const okBefore = before && !/\s/.test(before);
          const okAfter = ch !== "_" || !next || !/[A-Za-z0-9]/.test(next);
          // A single "*" must not close on the first half of a "**".
          const notDouble = double || s[end + 1] !== ch || s[end - 1] === ch;
          if (okBefore && okAfter && notDouble && end > i + marker.length) {
            found = end;
            break;
          }
          end += marker.length;
        }
        if (found > -1) {
          flush();
          const inner = parseInline(s.slice(i + marker.length, found));
          out.push(double ? { t: "strong", c: inner } : { t: "em", c: inner });
          i = found + marker.length;
          continue;
        }
      }
    }
    text += ch;
    i++;
  }
  flush();
  return out;
}

// ── Blocks ───────────────────────────────────────────────────────────────────

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}> ?/;
const LIST = /^( {0,3})([-*+]|\d{1,9}[.)])(\s+|$)/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const isBlank = (line: string) => line.trim() === "";

function cells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith("|")) r = r.slice(1);
  if (r.endsWith("|") && !r.endsWith("\\|")) r = r.slice(0, -1);
  const out: string[] = [];
  let cell = "";
  for (let i = 0; i < r.length; i++) {
    if (r[i] === "\\" && r[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (r[i] === "|") {
      out.push(cell.trim());
      cell = "";
    } else cell += r[i];
  }
  out.push(cell.trim());
  return out;
}

function startsBlock(line: string, next: string | undefined): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    LIST.test(line) ||
    (line.includes("|") && next !== undefined && TABLE_RULE.test(next) && next.includes("-"))
  );
}

export function parseBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      i++; // the closing fence (or the end)
      blocks.push({ t: "pre", lang: fence[2] ?? "", v: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ t: "h", level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6, c: parseInline(heading[2] ?? "") });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ t: "hr" });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && !isBlank(lines[i]) && (QUOTE.test(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) {
        inner.push(lines[i].replace(QUOTE, ""));
        i++;
      }
      blocks.push({ t: "quote", c: parseBlocks(inner) });
      continue;
    }

    const list = LIST.exec(line);
    if (list) {
      const ordered = /\d/.test(list[2]);
      const indent = list[1].length;
      const items: ListItem[] = [];
      let current: string[] | null = null;
      const close = () => {
        if (!current) return;
        let task: boolean | null = null;
        const box = /^\[([ xX])\]\s+/.exec(current[0] ?? "");
        if (box) {
          task = box[1] !== " ";
          current[0] = current[0].slice(box[0].length);
        }
        items.push({ task, c: parseBlocks(current) });
        current = null;
      };
      while (i < lines.length) {
        const l = lines[i];
        const m = LIST.exec(l);
        if (m && m[1].length === indent && /\d/.test(m[2]) === ordered) {
          close();
          current = [l.slice(m[0].length)];
          i++;
          continue;
        }
        if (isBlank(l)) {
          // A blank line ends the list unless the next line is indented under the item.
          const next = lines[i + 1];
          if (next !== undefined && /^\s{2,}\S/.test(next) && current) {
            current.push("");
            i++;
            continue;
          }
          break;
        }
        const indented = /^\s{2,}/.test(l);
        if (current && (indented || !startsBlock(l, lines[i + 1]))) {
          current.push(indented ? l.replace(new RegExp(`^ {1,${Math.max(2, indent + 4)}}`), "") : l);
          i++;
          continue;
        }
        break;
      }
      close();
      const start = ordered ? Number.parseInt(list[2], 10) : 1;
      blocks.push(ordered ? { t: "ol", start, items } : { t: "ul", items });
      continue;
    }

    const next = lines[i + 1];
    if (line.includes("|") && next !== undefined && TABLE_RULE.test(next) && next.includes("-")) {
      const head = cells(line);
      const align = cells(next).map((c) => {
        const left = c.startsWith(":");
        const right = c.endsWith(":");
        return left && right ? "center" : right ? "right" : left ? "left" : null;
      });
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|")) {
        const row = cells(lines[i]);
        rows.push(head.map((_, k) => parseInline(row[k] ?? "")));
        i++;
      }
      blocks.push({ t: "table", align, head: head.map((h) => parseInline(h)), rows });
      continue;
    }

    // A paragraph: lines until a blank one or another block.
    const para: string[] = [line];
    i++;
    while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines[i], lines[i + 1])) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ t: "p", c: parseInline(para.map((l) => l.replace(/^\s+/, "")).join("\n")) });
  }
  return blocks;
}

export function parseMarkdown(source: string): Block[] {
  return parseBlocks(source.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"));
}
