<!--
  The state of the LOCAL draft (this browser), not of the post: "Draft saved" next to "Save Post"
  must not read as "the post is safe". It opens the version history: the last five drafts, each
  with Restore (the editor applies what is restored), and Delete all.
-->
<script lang="ts">
  import { Button, Popover } from "$lib/components";

  import { autosaveStore } from "./autosave.svelte";
  import { confirmDialog } from "./ui/confirm.svelte";

  let open = $state(false);

  const label = $derived(
    autosaveStore.status === "saving" ? "Saving draft…" : autosaveStore.status === "unsaved" ? "Unsaved draft" : "Draft saved"
  );

  function restore(i: number) {
    autosaveStore.restoreVersion(i);
    open = false;
  }

  async function deleteAll() {
    if (await confirmDialog({ title: "Delete all autosaved versions for this entry?", confirmLabel: "Delete all" })) {
      autosaveStore.deleteAllVersions();
    }
  }
</script>

<Popover bind:open placement="bottom-end" ariaLabel="Version History">
  {#snippet trigger(props)}
    <Button {...props} variant="ghost" size="sm">
      <span class="state" data-status={autosaveStore.status}>{label}</span>
    </Button>
  {/snippet}
  <div class="history">
    <div class="head">
      <h3>Version History</h3>
      {#if autosaveStore.versions.length > 0}
        <Button variant="danger-ghost" size="sm" onclick={deleteAll}>Delete all</Button>
      {/if}
    </div>
    {#if autosaveStore.versions.length === 0}
      <p class="none">No autosaved versions yet.</p>
    {:else}
      <ul>
        {#each autosaveStore.versions as version, i (version.timestamp)}
          <li>
            <span>
              <span class="name">Version {autosaveStore.versions.length - i}</span>
              <span class="when">{new Date(version.timestamp).toLocaleString()}</span>
            </span>
            <Button variant="soft" size="sm" onclick={() => restore(i)}>Restore</Button>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</Popover>

<style>
  .state[data-status="unsaved"] {
    color: rgb(var(--ta-warning, var(--ta-accent)));
  }
  .history {
    width: 17rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  h3 {
    margin: 0;
  }
  .none {
    margin: 0;
    padding: 1rem 0;
    text-align: center;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    max-height: 16rem;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.5rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-md, 0.5rem);
  }
  li > span {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .name {
    font-size: var(--kon-text-sm);
    font-weight: 500;
  }
  .when {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
</style>
