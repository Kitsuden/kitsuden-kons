/**
 * One confirmation dialog for the whole view (the panel's own `confirmDialog`, for a kon).
 *
 * `confirmDialog()` returns a promise: `if (!(await confirmDialog({ … }))) return;`. The dialog is
 * tallao's ConfirmDialog, drawn once by ConfirmHost inside View, so it lives in the view's shadow
 * root with the rest of it (role, focus trap, Escape and focus back on the trigger come from it).
 */
export interface ConfirmOptions {
  title: string;
  /** What will happen, in a sentence. */
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** `danger` (the default) for anything that deletes or throws work away. */
  variant?: "primary" | "danger";
}

interface Pending extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

const state = $state<{ current: Pending | null }>({ current: null });

/** The request on screen, for ConfirmHost. */
export function pendingConfirm(): Pending | null {
  return state.current;
}

/** Asks; resolves `true` on confirm and `false` on Cancel, Escape, the X or a click outside. */
export function confirmDialog(options: ConfirmOptions | string): Promise<boolean> {
  const opts = typeof options === "string" ? { title: options } : options;
  // A second question while one is open: the first counts as cancelled.
  state.current?.resolve(false);
  return new Promise<boolean>((resolve) => {
    state.current = { ...opts, resolve };
  });
}

/** Called by ConfirmHost with the answer. */
export function settleConfirm(ok: boolean): void {
  const current = state.current;
  if (!current) return;
  state.current = null;
  current.resolve(ok);
}
