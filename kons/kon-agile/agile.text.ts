/**
 * HTML without its tags: the plain text kept next to a description or a comment, for searches
 * and notices. It is text, not safe HTML. One pass with `indexOf`: 100,000 `<` cost a regular
 * expression more than ten seconds, and the API has one thread.
 */
export function withoutTags(html: string | null | undefined): string {
  const text = html ?? "";
  let out = "";
  let at = 0;
  for (;;) {
    const lt = text.indexOf("<", at);
    const gt = lt < 0 ? -1 : text.indexOf(">", lt + 1);
    if (gt < 0) return out + text.slice(at);
    out += text.slice(at, lt);
    at = gt + 1;
  }
}
