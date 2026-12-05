<!--
  The view's single confirmation dialog (see ./confirm.svelte.ts). View draws it once.
-->
<script lang="ts">
  import { ConfirmDialog } from "$lib/components";

  import { pendingConfirm, settleConfirm, type ConfirmOptions } from "./confirm.svelte";
  import { CANCEL, CLOSE } from "./labels";

  const pending = $derived(pendingConfirm());
  // The last request stays drawn while the dialog closes, so its text does not blank out.
  let shown = $state<ConfirmOptions | null>(null);
  let open = $state(false);

  $effect(() => {
    if (pending) {
      shown = pending;
      open = true;
    } else {
      open = false;
    }
  });
</script>

{#if shown}
  <ConfirmDialog
    bind:open
    title={shown.title}
    description={shown.description}
    confirmLabel={shown.confirmLabel ?? "Confirm"}
    cancelLabel={shown.cancelLabel ?? CANCEL}
    closeLabel={CLOSE}
    variant={shown.variant ?? "danger"}
    onConfirm={() => settleConfirm(true)}
    onCancel={() => settleConfirm(false)}
  />
{/if}
