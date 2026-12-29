/**
 * Text out of HTML, in one pass
 * ============================================================================
 *
 * The HTML comes from whoever writes or imports a post. These walk it with `indexOf` and
 * searches that never go back: a text built to stall a regular expression (thousands of `<`
 * with no `>`) costs no more than any other of its size.
 */

/** HTML with each `<…>` replaced by `gap`. A `<` that never closes stays as text. */
export function withoutTags(html: string, gap = ""): string {
  let out = "";
  let at = 0;
  for (;;) {
    const lt = html.indexOf("<", at);
    const gt = lt < 0 ? -1 : html.indexOf(">", lt + 1);
    if (gt < 0) return out + html.slice(at);
    out += html.slice(at, lt) + gap;
    at = gt + 1;
  }
}

/** Elements whose content is code, not text, and how each one ends for a browser. */
const RAW_END: Record<string, RegExp> = {
  script: /<\/script(?=[\s/>])/gi,
  style: /<\/style(?=[\s/>])/gi,
};

/**
 * Plain text that is safe to place in a page: no tag is left, not even an unfinished one.
 *
 * It reads `<` like a browser does: it opens a tag only before a letter, `/`, `!` or `?`, so
 * "a < b" is text. A tag that never closes is dropped with what follows, because the page
 * around it would close it (`<img src=x onerror=…` next to the page's own `>`).
 */
export function plainTextOf(html: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const lt = html.indexOf("<", at);
    if (lt < 0) return out + html.slice(at);
    out += html.slice(at, lt);
    if (!/[a-z/!?]/i.test(html[lt + 1] ?? "")) {
      out += "<";
      at = lt + 1;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt < 0) return out;
    out += " ";
    at = gt + 1;
    const raw = /^(script|style)(?=[\s/>])/i.exec(html.slice(lt + 1, lt + 8))?.[1];
    if (raw) {
      const end = RAW_END[raw.toLowerCase()]!;
      end.lastIndex = at;
      const close = end.exec(html);
      if (!close) return out;
      at = close.index;
    }
  }
}

export interface HtmlHeading {
  start: number;
  end: number;
  level: number;
  /** What is between the tags, still HTML. */
  inner: string;
}

/** Where `pattern` matches at or after a position that only moves forward. */
function forward(html: string, pattern: RegExp): (from: number) => number {
  let found = -1;
  let exhausted = false;
  return (from) => {
    if (found >= from) return found;
    if (exhausted) return -1;
    pattern.lastIndex = from;
    const m = pattern.exec(html);
    exhausted = !m;
    found = m ? m.index : -1;
    return found;
  };
}

/** Each `<hN …>…</hN>` written on one line, in order. */
export function* htmlHeadings(html: string): Generator<HtmlHeading> {
  const tagEnd = forward(html, />/g);
  const lineBreak = forward(html, /[\n\r\u2028\u2029]/g);
  const closes = [1, 2, 3, 4, 5, 6].map((n) => forward(html, new RegExp(`</h${n}>`, "gi")));
  let at = 0;
  for (const open of html.matchAll(/<h([1-6])/gi)) {
    if (open.index < at) continue;
    const gt = tagEnd(open.index + open[0].length);
    if (gt < 0) return;
    const level = Number(open[1]);
    const close = closes[level - 1]!(gt + 1);
    if (close < 0) continue;
    const newLine = lineBreak(gt + 1);
    if (newLine >= 0 && newLine < close) continue;
    at = close + "</hN>".length;
    yield { start: open.index, end: at, level, inner: html.slice(gt + 1, close) };
  }
}
