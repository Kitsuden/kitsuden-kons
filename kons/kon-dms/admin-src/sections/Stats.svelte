<!-- The counts of the documents the caller can read, and how they split by type. -->
<script lang="ts">
  import { Stat } from "$lib/components";

  import { typeLabel } from "../format";
  import type { Stats } from "../types";
  import Loadable from "../ui/Loadable.svelte";
  import type { Load } from "../ui/load.svelte";
  import Panel from "../ui/Panel.svelte";

  const { stats, load }: { stats: Stats | null; load: Load } = $props();

  const total = $derived(stats?.documents?.total ?? 0);
  const reviews = $derived(stats?.upcomingReviews ?? []);
  const byType = $derived([...(stats?.byType ?? [])].sort((a, b) => b.count - a.count));
</script>

<Panel title="Statistics" description="Over the documents you can read.">
  <Loadable {load} errorTitle="Could not load the statistics">
    <div class="tiles" role="group" aria-label="Totals">
      <Stat label="Total documents" value={total} />
      <Stat label="Published" value={stats?.documents?.published ?? 0} variant="success" />
      <Stat label="Drafts" value={stats?.documents?.draft ?? 0} />
      <Stat label="Archived" value={stats?.documents?.archived ?? 0} />
      <Stat label="Reviews due in 30 days" value={reviews.length} variant={reviews.length ? "warning" : "default"} />
      <Stat label="Waiting for your review" value={stats?.pendingApprovals ?? 0} />
    </div>

    {#if byType.length}
      <h3 class="sub">By type</h3>
      <ul class="bars">
        {#each byType as row (row.type)}
          <li>
            <span class="label">{typeLabel(row.type)}</span>
            <span class="track" aria-hidden="true"><span class="fill" style:width={`${total ? (row.count / total) * 100 : 0}%`}></span></span>
            <span class="count">{row.count}</span>
          </li>
        {/each}
      </ul>
    {/if}

  </Loadable>
</Panel>

<style>
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
    gap: 0.75rem;
  }

  .bars {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--kon-text-sm);
  }

  .bars li {
    display: grid;
    grid-template-columns: 8rem minmax(0, 1fr) 3rem;
    align-items: center;
    gap: 0.75rem;
  }

  .track {
    height: 0.5rem;
    border-radius: 999px;
    background: rgb(var(--ta-text) / 0.08);
    overflow: hidden;
  }

  .fill {
    display: block;
    height: 100%;
    background: rgb(var(--ta-accent));
  }

  .count {
    text-align: right;
  }
</style>
