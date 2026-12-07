<!-- The documents whose published content links to this one ([[CODE]] or [[slug]]); each opens here. -->
<script lang="ts">
  import { EmptyState } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import type { Backlink, DocDetail, List } from "../types";
  import Loadable from "../ui/Loadable.svelte";
  import { createLoad } from "../ui/load.svelte";

  const { api, doc, onOpen }: { api: Api; doc: DocDetail; onOpen: (id: string) => void } = $props();

  let links = $state<Backlink[]>([]);

  const data = createLoad(async () => {
    links = (await api.get<List<Backlink>>(`documents/${seg(doc.id)}/backlinks`)).docs ?? [];
  });

  $effect(() => {
    untrack(data.load);
  });
</script>

<div class="backlinks">
  <h3>Backlinks</h3>
  <p class="lead">Documents that link to this document.</p>
  <Loadable load={data} lines={3} errorTitle="Could not load the backlinks">
    {#if links.length === 0}
      <EmptyState size="sm" level={null} title="No backlinks found" />
    {:else}
      <ul class="list">
        {#each links as l (l.id)}
          <li data-hud-row data-id={l.id}>
            <button type="button" data-row-open onclick={() => onOpen(l.id)}>
              <span class="title">{l.title}</span>
              <code>{l.code}</code>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </Loadable>
</div>

<style>
  .backlinks,
  .list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  h3,
  .lead {
    margin: 0;
  }

  .lead {
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .list {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  button {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    padding: 0.625rem 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
    background: none;
    color: rgb(var(--ta-text));
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  button:hover {
    background: rgb(var(--ta-text) / 0.04);
  }

  .title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  code {
    color: rgb(var(--ta-text-dim));
  }
</style>
