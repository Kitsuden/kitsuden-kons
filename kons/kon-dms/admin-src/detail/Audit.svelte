<!-- What happened to the document: views, changes, uploads, reviews. The kon shows it to its owner, authors and admins. -->
<script lang="ts">
  import { EmptyState } from "$lib/components";
  import { untrack } from "svelte";

  import type { Api } from "../api";
  import { formatDateTime } from "../format";
  import type { AuditEntry, DocDetail, List } from "../types";
  import Loadable from "../ui/Loadable.svelte";
  import { createLoad } from "../ui/load.svelte";

  const { api, doc }: { api: Api; doc: DocDetail } = $props();

  let entries = $state<AuditEntry[]>([]);

  const data = createLoad(async () => {
    entries = (await api.get<List<AuditEntry>>("audit-log", { documentId: doc.id, limit: 100 })).docs ?? [];
  });

  $effect(() => {
    untrack(data.load);
  });

  const details = (d: unknown) =>
    d && typeof d === "object" && Object.keys(d as object).length ? JSON.stringify(d, null, 2) : "";
</script>

<div class="audit">
  <h3>Audit log</h3>
  <Loadable load={data} lines={4} errorTitle="Could not load the audit log">
    {#if entries.length === 0}
      <EmptyState size="sm" level={null} title="No audit entries" />
    {:else}
      <ul class="list">
        {#each entries as entry (entry.id)}
          <li data-hud-row data-id={entry.id}>
            <div class="head">
              <span class="what">{entry.action}{entry.resourceType ? ` · ${entry.resourceType}` : ""}</span>
              <span class="when">{formatDateTime(entry.createdAt)}</span>
            </div>
            <p class="by">By {entry.userName || entry.userId || "the system"}</p>
            {#if details(entry.details)}<pre>{details(entry.details)}</pre>{/if}
          </li>
        {/each}
      </ul>
    {/if}
  </Loadable>
</div>

<style>
  .audit,
  .list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  h3 {
    margin: 0;
  }

  .list {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  li {
    padding: 0.625rem 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
  }

  .head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0 0.75rem;
  }

  .what {
    font-size: var(--kon-text-sm);
    font-weight: 500;
  }

  .when,
  .by {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }

  .by {
    margin: 0.125rem 0 0;
  }

  pre {
    margin: 0.5rem 0 0;
    max-height: 10rem;
    overflow: auto;
    font-family: var(--ta-font-mono);
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
</style>
