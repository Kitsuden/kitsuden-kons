/**
 * tallao — the trigger a person is typing: the text before the caret ends with a trigger
 * character ("#", "@", "{") and a short query after it. PromptInput's mentions and
 * TemplateTextarea's variables both open their list from this.
 */

export interface TriggerMatch {
  /** Which trigger (its index in the list given). */
  index: number;
  /** Where the trigger starts in the text. */
  start: number;
  /** What follows the trigger up to the caret. */
  query: string;
}

export interface TriggerOptions {
  /** The trigger must start a word (follow a space or the start of the text). Default true. */
  wordStart?: boolean;
  /** A query that matches this is no longer one (default: any whitespace). Not global. */
  stop?: RegExp;
  /** A longer query closes the list (default 50). */
  maxLength?: number;
}

/** The last trigger in `before` (the text up to the caret) and the query after it, or null. */
export function findTrigger(
  before: string,
  triggers: string[],
  { wordStart = true, stop = /\s/, maxLength = 50 }: TriggerOptions = {}
): TriggerMatch | null {
  let start = -1;
  let index = -1;
  triggers.forEach((t, i) => {
    const at = before.lastIndexOf(t);
    if (at > start) {
      start = at;
      index = i;
    }
  });
  if (index < 0) return null;
  const query = before.slice(start + triggers[index].length);
  if (wordStart && start > 0 && !/\s/.test(before[start - 1])) return null;
  if (stop.test(query) || query.length > maxLength) return null;
  return { index, start, query };
}
