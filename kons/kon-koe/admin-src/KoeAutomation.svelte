<svelte:options
  customElement={{
    tag: "koe-automation",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <koe-automation>: what koe sends by itself. Campaigns (an approved WhatsApp template to contacts who
  agreed), follow-up sequences (messages over time that stop when the contact answers) and bot flows
  (menus and questions without AI).

  For supervisors and admins: the API refuses an agent's changes, and each section shows the API's own
  reason when it does. Conversations are answered in the inbox, never here.
-->
<script lang="ts">
  import { untrack } from "svelte";

  import { createApi } from "./api";
  import Campaigns from "./automation/Campaigns.svelte";
  import Flows from "./automation/Flows.svelte";
  import Sequences from "./automation/Sequences.svelte";
  import type { Channel } from "./types";
  import { createLoad } from "./ui/load.svelte";
  import View from "./ui/View.svelte";

  interface ViewContext {
    apiBase?: string;
    theme?: "light" | "dark";
    locale?: string;
  }

  let { context }: { context?: ViewContext; params?: unknown } = $props();

  const koeBase = $derived(`${context?.apiBase || "/api"}/koe`);
  const api = createApi(() => koeBase);

  let channels = $state<Channel[]>([]);
  const channelsLoad = createLoad(async () => {
    channels = (await api.get<{ data?: Channel[] }>("channels")).data ?? [];
  });
  $effect(() => {
    void koeBase;
    untrack(channelsLoad.load);
  });
</script>

<View loads={[channelsLoad]}>
  {#key koeBase}
    <Campaigns {api} {channels} />
    <Sequences {api} {channels} />
    <Flows {api} {channels} />
  {/key}
</View>

<style>
  :host {
    display: block;
  }
</style>
