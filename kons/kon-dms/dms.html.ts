/**
 * Reading a document's HTML in one pass
 * ============================================================================
 *
 * A document may hold two million characters that one person writes and everybody opens. These
 * walk it with `indexOf` and searches that never go back, so an HTML built to stall a regular
 * expression (thousands of `<h1>` that never close) does not stop the server on each read.
 */

/** HTML without its tags: plain text, not safe HTML. A `<` that never closes stays as text. */
export function withoutTags(html: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const lt = html.indexOf("<", at);
    const gt = lt < 0 ? -1 : html.indexOf(">", lt + 1);
    if (gt < 0) return out + html.slice(at);
    out += html.slice(at, lt);
    at = gt + 1;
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

/** The HTML with each heading replaced by what `fn` makes of it. */
export function replaceHeadings(html: string, fn: (heading: HtmlHeading) => string): string {
  let out = "";
  let at = 0;
  for (const heading of htmlHeadings(html)) {
    out += html.slice(at, heading.start) + fn(heading);
    at = heading.end;
  }
  return out + html.slice(at);
}
