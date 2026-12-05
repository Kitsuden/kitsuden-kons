/**
 * Asks before a form dialog closes over changes nobody saved: pass `canClose` to tallao's Dialog
 * or Sheet. Escape, the X and a click outside ask; Save and Cancel close without asking (they say
 * what they do).
 *
 *   const guard = unsaved(() => form, { open: () => open });
 *   <Dialog bind:open canClose={guard.canClose}>
 *
 * With `open`, what the form holds when the dialog opens is what it is compared with (fill the
 * form before opening it). With `base`, it is compared with that instead (a settings form built
 * from the record it edits). Call it while the component is created: it sets up an effect.
 */
import { untrack } from "svelte";

import { confirmDialog } from "./confirm.svelte";

const key = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
};

export function unsaved(snapshot: () => unknown, options: { open?: () => boolean; base?: () => unknown } = {}) {
  let opened: string | null = null;
  const { open, base } = options;
  if (open) {
    $effect.pre(() => {
      if (!open()) opened = null;
      else if (opened === null) opened = untrack(() => key(snapshot()));
    });
  }

  const changed = (): boolean => {
    const now = key(snapshot());
    if (base) return now !== key(base());
    return opened !== null && now !== opened;
  };

  return {
    get changed() {
      return changed();
    },
    canClose: async (): Promise<boolean> =>
      !changed() ||
      confirmDialog({
        title: "Discard the changes?",
        description: "What you changed in this form is not saved.",
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
        variant: "danger",
      }),
  };
}
