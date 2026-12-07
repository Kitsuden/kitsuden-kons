<!-- The folder tree: each folder with its description, how many documents it holds and its colour. -->
<script lang="ts">
  import { Badge, Button } from "$lib/components";

  import { flatten, folderIcon, plural } from "../format";
  import type { Folder } from "../types";
  import Loadable from "../ui/Loadable.svelte";
  import type { Load } from "../ui/load.svelte";
  import Panel from "../ui/Panel.svelte";

  const { load, folders, onNew }: { load: Load; folders: Folder[]; onNew: () => void } = $props();

  const all = $derived(flatten(folders));
</script>

<Panel title="Folder tree" description="Folders group documents; a folder's roles also decide who reads what is in it.">
  {#snippet status()}
    {#if load.ready}<Badge>{plural(all.length, "folder")}</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    <Button onclick={onNew}>New folder</Button>
  {/snippet}
  <Loadable
    {load}
    empty={all.length === 0}
    emptyTitle="No folders yet"
    emptyDescription="Documents can live outside any folder; a folder groups them."
    actionLabel="New folder"
    onAction={onNew}
    errorTitle="Could not load the folders"
  >
    <ul class="folders">
      {#each all as { folder, depth } (folder.id)}
        <li class="folder" data-hud-row data-id={folder.id} style:margin-left={`${depth * 1.5}rem`}>
          {#if folderIcon(folder.icon)}<span class="icon" aria-hidden="true">{folderIcon(folder.icon)}</span>{/if}
          <div class="text">
            <h3>{folder.name}</h3>
            <p>{folder.description || "No description"} · {plural(folder.documentCount ?? 0, "document")}</p>
          </div>
          <span class="dot" aria-hidden="true" style:background-color={folder.color || "#6366f1"}></span>
        </li>
      {/each}
    </ul>
  </Loadable>
</Panel>

<style>
  .folders {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .folder {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.625rem 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
    min-width: 0;
  }

  .icon {
    font-size: var(--kon-text-lg);
  }

  .text {
    flex: 1 1 auto;
    min-width: 0;
  }

  h3 {
    margin: 0;
  }

  p {
    margin: 0.125rem 0 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
    overflow-wrap: anywhere;
  }

  .dot {
    flex: 0 0 auto;
    width: 0.875rem;
    height: 0.875rem;
    border-radius: 999px;
  }
</style>
