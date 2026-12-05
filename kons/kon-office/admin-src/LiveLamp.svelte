<!-- Whether the office is live: the socket is open, still connecting, or the view re-reads every 30 s. -->
<script lang="ts">
  import { StatusLight } from "$lib/components";

  import type { Words } from "./labels";
  import type { LiveState } from "./realtime";

  const { live, w }: { live: LiveState; w: Words } = $props();
</script>

{#if live === "live"}
  <StatusLight status="live" size="sm">{w.live}</StatusLight>
{:else if live === "connecting"}
  <StatusLight status="unknown" size="sm">{w.connecting}</StatusLight>
{:else}
  <StatusLight status="warn" size="sm">{w.polling}</StatusLight>
{/if}
