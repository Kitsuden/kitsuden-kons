/**
 * Keyboard for a kon's admin view: the shortcuts a view declares, and row navigation over every
 * table it draws (j/k to move, Enter to open, x to select), without touching tallao's DataTable.
 * A list that is not a table joins in by marking its items `data-hud-row` (and `data-id`, so a
 * view's own keys can act on the held item: `heldId(root)`).
 *
 * Moving to a row also moves the focus there (to what opens it, else the row), so a screen reader
 * reads it, like tallao's DataTable `keyboard` does. That mode is not used here: it expects one
 * table per page and looks for an open dialog in `document`, which cannot see into a kon's shadow
 * root, while a kon view often has several tables and its own dialogs.
 *
 * The view is a custom element inside the panel's page, so keys are read on `window` and a key
 * pressed while typing (an input, a select, a contenteditable, a dialog's field) never fires one.
 */
export interface Shortcut {
  /** The key as `KeyboardEvent.key`, lower case for letters: "r", "n", "/", "?". */
  key: string;
  /** What it does, shown in the shortcuts sheet: "Refresh", "New wiki". */
  label: string;
  run: () => void;
}

/** Shortcuts every view has, drawn in the sheet after the view's own. */
export const ROW_KEYS: readonly { keys: string[]; label: string }[] = [
  { keys: ["j", "↓"], label: "Next row" },
  { keys: ["k", "↑"], label: "Previous row" },
  { keys: ["Enter"], label: "Open the row" },
  { keys: ["x"], label: "Select the row" },
  { keys: ["Esc"], label: "Leave the rows" },
];

/** The event comes from a place where the key is text, not a command. */
export function isTyping(e: KeyboardEvent): boolean {
  const target = e.composedPath()[0];
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (target as HTMLInputElement).type;
    return !["checkbox", "radio", "button", "submit", "reset", "range", "color"].includes(type);
  }
  return !!target.closest("[role=combobox], [role=listbox], [role=menu], dialog[open]");
}

const ACTIVE = "data-hud-active";

/**
 * Moves the keyboard cursor over the body rows of the tables inside `root`. A row has the cursor
 * when it carries `data-hud-active` (the View's styles draw it). Returns whether it moved.
 */
export function moveRow(root: ParentNode, step: 1 | -1): boolean {
  const rows = [...root.querySelectorAll<HTMLElement>("table tbody tr, [data-hud-row]")].filter(
    (r) =>
      r.offsetParent !== null &&
      !r.querySelector("[aria-busy=true], .ta-skeleton") &&
      (!(r instanceof HTMLTableRowElement) || r.cells.length > 1)
  );
  if (!rows.length) return false;
  const current = rows.findIndex((r) => r.hasAttribute(ACTIVE));
  const next = current === -1 ? (step === 1 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, current + step));
  rows[current]?.removeAttribute(ACTIVE);
  const row = rows[next];
  row.setAttribute(ACTIVE, "");
  // The focus goes with it, so a screen reader reads the row: what opens it, else the row itself.
  const target = opener(row) ?? row;
  if (target === row && !row.hasAttribute("tabindex")) row.tabIndex = -1;
  target.focus({ preventScroll: true });
  row.scrollIntoView({ block: "nearest" });
  return true;
}

export function activeRow(root: ParentNode): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[${ACTIVE}]`);
}

export function clearRow(root: ParentNode) {
  activeRow(root)?.removeAttribute(ACTIVE);
}

/**
 * What opens a row: its first link; in a table, its first button that is not the row menu or a
 * checkbox; in a list item (`data-hud-row`), only a control marked `data-row-open`, because a list
 * item's buttons usually act (approve, hide) instead of opening.
 */
function opener(row: HTMLElement): HTMLElement | null {
  return (
    row.querySelector<HTMLElement>("a[href], [data-row-open]") ??
    (row instanceof HTMLTableRowElement
      ? row.querySelector<HTMLElement>("td:not(.ta-datatable-check) button:not([aria-haspopup])")
      : null)
  );
}

/** Enter on a row: what opens it (see `opener`). */
export function openRow(row: HTMLElement): boolean {
  const target = opener(row);
  if (!target) return false;
  target.click();
  return true;
}

/** The `data-id` of the held item, for a view's own keys (approve, hide…). */
export function heldId(root: ParentNode | null | undefined): string | null {
  return root ? (activeRow(root)?.dataset.id ?? null) : null;
}

/** x on a row: its selection checkbox. */
export function toggleRow(row: HTMLElement): boolean {
  const box = row.querySelector<HTMLInputElement>("input[type=checkbox]");
  if (!box) return false;
  box.click();
  return true;
}
