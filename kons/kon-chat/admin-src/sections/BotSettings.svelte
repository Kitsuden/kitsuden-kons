<!--
  A bot's settings after it was created: its name and greeting, its tool group (not for public bots),
  its limits, its prices and its daily budget. PATCH /bots/:id sends only what changed; the API keeps
  the audience rules (422 says why).
-->
<script lang="ts">
  import { Button, Dialog, Field, Input, NumberInput, Switch, Textarea } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import type { Bot } from "../types";
  import FormGrid from "../ui/FormGrid.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import { failed, toast } from "../ui/notify";
  import { unsaved } from "../ui/unsaved.svelte";

  let {
    api,
    bot,
    open = $bindable(false),
    onSaved,
  }: { api: Api; bot: Bot; open?: boolean; onSaved: (bot: Bot) => void } = $props();

  const num = (v: number | string | null | undefined) => (v === null || v === undefined || v === "" ? null : Number(v));

  const fromBot = (b: Bot) => ({
    name: b.name,
    greeting: b.greeting ?? "",
    toolset: b.toolset ?? "",
    dailyLimit: num(b.dailyLimit),
    userDailyLimit: num(b.userDailyLimit),
    visitorHourlyLimit: num(b.visitorHourlyLimit),
    priceInPerMillion: num(b.priceInPerMillion),
    priceOutPerMillion: num(b.priceOutPerMillion),
    dailyBudgetUsd: num(b.dailyBudgetUsd),
    active: b.active,
  });

  let form = $state(untrack(() => fromBot(bot)));
  let saving = $state(false);

  // Each time it opens it starts from the bot as it is now.
  $effect(() => {
    if (open) form = fromBot(bot);
  });

  async function save() {
    const was = fromBot(bot);
    const body: Record<string, unknown> = {};
    if (form.name.trim() !== was.name) body.name = form.name.trim();
    if (form.greeting.trim() !== was.greeting) body.greeting = form.greeting.trim() || null;
    if (bot.audience !== "public" && form.toolset.trim() !== was.toolset) body.toolset = form.toolset.trim() || null;
    for (const k of ["dailyLimit", "userDailyLimit", "visitorHourlyLimit", "priceInPerMillion", "priceOutPerMillion"] as const) {
      if (form[k] !== null && form[k] !== was[k]) body[k] = form[k];
    }
    if (form.dailyBudgetUsd !== was.dailyBudgetUsd) body.dailyBudgetUsd = form.dailyBudgetUsd && form.dailyBudgetUsd > 0 ? form.dailyBudgetUsd : null;
    if (form.active !== was.active) body.active = form.active;
    if (!Object.keys(body).length) {
      open = false;
      return;
    }
    saving = true;
    try {
      const { data } = await api.patch<{ data: Bot }>(`bots/${seg(bot.id)}`, body);
      toast.success(`"${data.name}" saved`);
      onSaved(data);
      open = false;
    } catch (e) {
      failed("Could not save the bot", e);
    } finally {
      saving = false;
    }
  }
  // Escape, the X or a click outside ask before throwing away what was typed.
  const guard = unsaved(() => form, { base: () => fromBot(bot) });
</script>

<Dialog bind:open canClose={guard.canClose} title={`Settings of ${bot.name}`} description="It stops answering for the day at its daily limit or its budget, whichever comes first." size="xl" closeLabel={CLOSE}>
  <FormGrid label={`Settings of ${bot.name}`} onsubmit={save}>
    <Field label="Name" required>
      <Input bind:value={form.name} autocomplete="off" />
    </Field>
    <Field label="Answering">
      <Switch bind:checked={form.active} label={form.active ? "On" : "Off"} />
    </Field>
    <Field label="Greeting" class="wide">
      <Textarea bind:value={form.greeting} rows={2} />
    </Field>
    {#if bot.audience !== "public"}
      <Field label="Tool group" class="wide" hint={bot.audience === "channel" ? "A read-only group: anyone with the number talks to it." : "Empty: no tools."}>
        <Input bind:value={form.toolset} placeholder="kon:crm/assistant" autocomplete="off" spellcheck="false" />
      </Field>
    {/if}
    <Field label="Questions per day">
      <NumberInput bind:value={form.dailyLimit} min={1} max={100000} />
    </Field>
    {#if bot.audience === "team"}
      <Field label="Per person per day">
        <NumberInput bind:value={form.userDailyLimit} min={1} max={100000} />
      </Field>
    {:else}
      <Field label={bot.audience === "public" ? "Per visitor per hour" : "Per conversation per hour"}>
        <NumberInput bind:value={form.visitorHourlyLimit} min={1} max={1000} />
      </Field>
    {/if}
    <Field label="Budget per day (USD)" hint="Empty: no budget.">
      <NumberInput bind:value={form.dailyBudgetUsd} min={0} step={0.5} />
    </Field>
    <Field label="Input price per million tokens (USD)">
      <NumberInput bind:value={form.priceInPerMillion} min={0} step={0.01} />
    </Field>
    <Field label="Output price per million tokens (USD)">
      <NumberInput bind:value={form.priceOutPerMillion} min={0} step={0.01} />
    </Field>
    {#snippet actions()}
      <Button variant="ghost" onclick={() => (open = false)}>{CANCEL}</Button>
      <Button type="submit" loading={saving}>Save</Button>
    {/snippet}
  </FormGrid>
</Dialog>
