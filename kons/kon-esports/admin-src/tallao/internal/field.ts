/**
 * tallao — Field context: how a control inside a Field gets its name from the label text alone.
 *
 * Field wraps its control in a <label>, and a wrapping <label> names the control with all of its
 * text, so Chrome added the text of a button inside the same Field ("Password Show password",
 * "Name Save"). Field gives its label text an id and hands it down through context; the kit's
 * controls render it as `aria-labelledby`, which wins over the wrapping label, from the server's
 * HTML on. Field itself sets it on any other control once the page hydrates.
 */
import { getContext, setContext } from "svelte";

const KEY = Symbol("tallao.field");

interface FieldContext {
  labelId: string;
  taken: boolean;
}

export const provideField = (labelId: string) => setContext<FieldContext>(KEY, { labelId, taken: false });

/**
 * The id of the enclosing Field's label text, for the control's `aria-labelledby`; `undefined`
 * outside a Field. Only the first control of a Field takes it (a Field names one control). Call it
 * during init; a control that has its own name (`aria-label`…) does not render it.
 */
export function useFieldLabel(): string | undefined {
  const ctx = getContext<FieldContext | undefined>(KEY);
  if (!ctx || ctx.taken) return undefined;
  ctx.taken = true;
  return ctx.labelId;
}
