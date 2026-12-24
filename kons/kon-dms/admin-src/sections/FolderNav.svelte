<!-- The folders beside the documents: choosing one filters the list. Folders with children fold. -->
<script lang="ts">
  import { Button, Icon } from "tallao";

  import { folderIcon } from "../format";
  import type { Folder } from "../types";
  import Loadable from "../ui/Loadable.svelte";
  import type { Load } from "../ui/load.svelte";
  import Panel from "../ui/Panel.svelte";

  let {
    load,
    folders,
    selected = $bindable(null),
  }: { load: Load; folders: Folder[]; selected?: Folder | null } = $props();

  let expanded = $state<string[]>([]);

  function toggle(f: Folder) {
    expanded = expanded.includes(f.id) ? expanded.filter((id) => id !== f.id) : [...expanded, f.id];
  }
</script>

<Panel title="Folders">
  <Loadable {load} lines={3} errorTitle="Could not load the folders">
    <nav aria-label="Folders" class="tree">
      <button type="button" class="item" aria-current={selected === null ? "true" : undefined} onclick={() => (selected = null)}>
        <span class="name">All documents</span>
      </button>
      {@render branch(folders, 0)}
    </nav>
  </Loadable>
</Panel>

{#snippet branch(list: Folder[], depth: number)}
  {#each list as f (f.id)}
    {const children = $derived(f.children ?? [])}
    {const open = $derived(expanded.includes(f.id))}
    <div class="row" style:padding-left={`${depth * 0.75}rem`}>
      {#if children.length}
        <Button
          variant="ghost"
          size="icon"
          ariaLabel={open ? `Collapse ${f.name}` : `Expand ${f.name}`}
          aria-expanded={open}
          onclick={() => toggle(f)}
        >
          <Icon name={open ? "chevron-down" : "chevron-right"} />
        </Button>
      {:else}
        <span class="spacer" aria-hidden="true"></span>
      {/if}
      <button
        type="button"
        class="item"
        aria-current={selected?.id === f.id ? "true" : undefined}
        onclick={() => (selected = f)}
      >
        {#if folderIcon(f.icon)}<span aria-hidden="true">{folderIcon(f.icon)}</span>{/if}
        <span class="name">{f.name}</span>
        <span class="count">{f.documentCount ?? 0}</span>
      </button>
    </div>
    {#if open && children.length}{@render branch(children, depth + 1)}{/if}
  {/each}
{/snippet}

<style>
  .tree {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    min-width: 0;
  }

  .spacer {
    flex: 0 0 2rem;
  }

  .item {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 2.25rem;
    padding: 0.25rem 0.5rem;
    border: 0;
    border-radius: var(--ta-radius-sm);
    background: transparent;
    color: rgb(var(--ta-text));
    font: inherit;
    font-size: var(--kon-text-sm);
    text-align: left;
    cursor: pointer;
  }

  .item:hover {
    background: rgb(var(--ta-text) / 0.06);
  }

  .item[aria-current="true"] {
    background: rgb(var(--ta-accent) / 0.12);
    box-shadow: inset 2px 0 0 rgb(var(--ta-accent));
  }

  .name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .count {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
</style>
