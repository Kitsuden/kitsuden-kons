<!--
  How the bot is doing: the last 24 hours against its daily limit and budget (it stops answering at
  either), and the last 30 days: questions, cost at its prices, and how people rated the answers.
  GET /bots/:id/usage (admins).
-->
<script lang="ts">
  import { Badge, Stat, UsageMeter } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import type { Bot, Usage } from "../types";
  import { createLoad } from "../ui/load.svelte";
  import Loadable from "../ui/Loadable.svelte";
  import Panel from "../ui/Panel.svelte";

  const { api, bot }: { api: Api; bot: Bot } = $props();

  let usage = $state<Usage | null>(null);
  const data = createLoad(async () => {
    usage = (await api.get<{ data: Usage }>(`bots/${seg(bot.id)}/usage`, { days: 30 })).data;
  });
  $effect(() => {
    untrack(data.load);
  });

  const usd = (n: number) => (n < 0.01 && n > 0 ? "< $0.01" : `$${n.toFixed(2)}`);
  const sum = (k: "questions" | "costUsd" | "up" | "down") => (usage?.days ?? []).reduce((t, d) => t + Number(d[k] ?? 0), 0);

  const asked = $derived(usage?.last24h.questions ?? 0);
  const limit = $derived(usage?.last24h.dailyLimit ?? bot.dailyLimit);
  const budget = $derived(usage?.last24h.dailyBudgetUsd ?? null);
  const spent = $derived(usage?.last24h.costUsd ?? 0);
  const share = $derived(Math.max(limit ? asked / limit : 0, budget ? spent / budget : 0));

  const up = $derived(sum("up"));
  const down = $derived(sum("down"));
  const rated = $derived(up + down);
</script>

<Panel title="Health" description="Today against its limits, and the last 30 days.">
  {#snippet status()}
    {#if data.ready}
      {#if share >= 1}<Badge variant="error" dot>Stopped for today</Badge>
      {:else if share >= 0.8}<Badge variant="warning" dot>Near its limit</Badge>
      {:else}<Badge variant="success" dot>Answering</Badge>{/if}
    {/if}
  {/snippet}
  <Loadable load={data} errorTitle="The usage did not load" lines={3}>
    <div class="meters">
      <UsageMeter label="Questions in the last 24 h" used={asked} max={limit} unit="questions" />
      {#if budget !== null}
        <UsageMeter label="Spent in the last 24 h" used={spent} max={budget} format={{ style: "currency", currency: "USD" }} locale="en-US" />
      {/if}
    </div>
    <div class="tiles">
      <Stat label="Questions, 30 days" value={sum("questions")} rolling />
      <Stat label="Cost, 30 days" value={usd(sum("costUsd"))} />
      <Stat
        label={rated ? `Rated good (${rated} ratings)` : "Rated good"}
        value={rated ? `${Math.round((up / rated) * 100)} %` : "—"}
        variant={rated && down / rated > 0.25 ? "warning" : "default"}
      />
    </div>
  </Loadable>
</Panel>

<style>
  .meters {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
    gap: 1rem;
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
    gap: 0.75rem;
  }
</style>
