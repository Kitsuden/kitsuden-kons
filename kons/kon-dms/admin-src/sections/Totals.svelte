<!-- The counts above the documents: what there is, what is published and what waits for a review. -->
<script lang="ts">
  import { Stat } from "$lib/components";

  import type { Stats } from "../types";

  const { stats }: { stats: Stats } = $props();

  const reviews = $derived(stats.upcomingReviews?.length ?? 0);
</script>

<div class="totals" role="group" aria-label="Totals">
  <Stat label="Total documents" value={stats.documents?.total ?? 0} />
  <Stat label="Published" value={stats.documents?.published ?? 0} variant="success" />
  <Stat label="Drafts" value={stats.documents?.draft ?? 0} />
  <Stat label="Reviews due in 30 days" value={reviews} variant={reviews ? "warning" : "default"} />
  <Stat label="Waiting for your review" value={stats.pendingApprovals ?? 0} />
</div>

<style>
  .totals {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
    gap: 0.75rem;
  }
</style>
