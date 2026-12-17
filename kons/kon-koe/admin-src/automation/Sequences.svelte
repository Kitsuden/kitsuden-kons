<!--
  Follow-up sequences: messages over time in one conversation, each after a delay, that stop when the
  contact answers. A person (or a rule's action) starts one in a conversation; this screen writes them.

  A text step only goes out while the channel's window is open; a template step (WhatsApp Cloud API only)
  may go out after it. The API checks both when the sequence is saved.
-->
<script lang="ts">
  import { Badge, Button, DataTable, Dialog, EmptyState, Field, Input, Select, Switch, Textarea, type DataColumn } from "tallao";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import type { Channel, Sequence, SequenceStep, Template } from "../types";
  import { confirmDialog } from "../ui/confirm.svelte";
  import FormGrid from "../ui/FormGrid.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import Panel from "../ui/Panel.svelte";
  import RowMenu from "../ui/RowMenu.svelte";
  import { unsaved } from "../ui/unsaved.svelte";

  const { api, channels }: { api: Api; channels: Channel[] } = $props();

  const channelName = (id: string) => channels.find((c) => c.id === id)?.name ?? id;
  const kindOf = (id: string) => channels.find((c) => c.id === id)?.kind;

  let sequences = $state<Sequence[]>([]);
  const data = createLoad(async () => {
    sequences = (await api.get<{ data?: Sequence[] }>("sequences")).data ?? [];
  });
  $effect(() => {
    untrack(data.load);
  });

  const delayText = (m: number) => (m === 0 ? "at once" : m % 1440 === 0 ? `${m / 1440} d` : m % 60 === 0 ? `${m / 60} h` : `${m} min`);
  const stepsText = (s: Sequence) => s.steps.map((x) => delayText(x.delayMinutes)).join(" → ");

  const columns: DataColumn<Sequence>[] = [
    { key: "name", header: "Sequence", sortable: true, hideable: false, filter: "text" },
    { key: "channel", header: "Channel", value: (s) => channelName(s.channelId) },
    { key: "steps", header: "Steps", value: stepsText },
    { key: "stopOnReply", header: "Stops on reply", value: (s) => (s.stopOnReply ? "Yes" : "No") },
    { key: "active", header: "State", value: (s) => (s.active ? "On" : "Off") },
  ];

  // ── Editor ──────────────────────────────────────────────────────────────
  type DraftStep = { delay: string; unit: "min" | "h" | "d"; mode: "text" | "template"; text: string; templateId: string };
  const UNIT = { min: 1, h: 60, d: 1440 } as const;
  const newStep = (): DraftStep => ({ delay: "1", unit: "d", mode: "text", text: "", templateId: "" });

  const toDraft = (s: SequenceStep): DraftStep => {
    const m = s.delayMinutes;
    const [delay, unit]: [number, DraftStep["unit"]] = m > 0 && m % 1440 === 0 ? [m / 1440, "d"] : m > 0 && m % 60 === 0 ? [m / 60, "h"] : [m, "min"];
    return "templateId" in s ? { delay: String(delay), unit, mode: "template", text: "", templateId: s.templateId } : { delay: String(delay), unit, mode: "text", text: s.text, templateId: "" };
  };

  const blank = () => ({ id: "", name: "", channelId: channels[0]?.id ?? "", stopOnReply: true, active: true, steps: [newStep()] });
  let form = $state(blank());
  let open = $state(false);
  let saving = $state(false);
  let errors = $state<Record<string, string>>({});
  let templates = $state<Template[]>([]);

  const canTemplate = $derived(kindOf(form.channelId) === "whatsapp");
  $effect(() => {
    const id = form.channelId;
    if (!open || !canTemplate) {
      templates = [];
      return;
    }
    untrack(async () => {
      try {
        templates = ((await api.get<{ data?: Template[] }>("templates", { channelId: id })).data ?? []).filter((t) => t.status === "approved");
      } catch (e) {
        failed("Could not read the templates", e);
      }
    });
  });

  function edit(s: Sequence | null) {
    form = s ? { id: s.id, name: s.name, channelId: s.channelId, stopOnReply: s.stopOnReply, active: s.active, steps: s.steps.map(toDraft) } : blank();
    errors = {};
    open = true;
  }

  async function save() {
    const e: Record<string, string> = {};
    if (!form.name.trim()) e.name = "Required";
    if (!form.channelId) e.channelId = "Pick a channel";
    form.steps.forEach((st, i) => {
      const n = Number(st.delay);
      if (!Number.isInteger(n) || n < 0) e[`delay${i}`] = "A whole number";
      else if (n * UNIT[st.unit] > 60 * 24 * 90) e[`delay${i}`] = "90 days at most";
      if (st.mode === "text" && !st.text.trim()) e[`body${i}`] = "Write the message";
      if (st.mode === "template" && !st.templateId) e[`body${i}`] = "Pick a template";
    });
    errors = e;
    if (Object.keys(e).length) return;
    const steps: SequenceStep[] = form.steps.map((st) => {
      const delayMinutes = Number(st.delay) * UNIT[st.unit];
      return st.mode === "template" && canTemplate ? { delayMinutes, templateId: st.templateId } : { delayMinutes, text: st.text.trim() };
    });
    const body = { name: form.name.trim(), channelId: form.channelId, stopOnReply: form.stopOnReply, active: form.active, steps };
    saving = true;
    try {
      if (form.id) await api.patch(`sequences/${seg(form.id)}`, body);
      else await api.post("sequences", body);
      toast.success(form.id ? "Sequence saved" : "Sequence created");
      open = false;
      await data.load();
    } catch (err) {
      failed("Could not save the sequence", err);
    } finally {
      saving = false;
    }
  }
  const guard = unsaved(() => form, { open: () => open });

  async function toggle(s: Sequence) {
    try {
      await api.patch(`sequences/${seg(s.id)}`, { active: !s.active });
      toast.success(s.active ? "Sequence switched off" : "Sequence switched on");
      await data.load();
    } catch (e) {
      failed("Could not change the sequence", e);
    }
  }

  async function remove(s: Sequence) {
    const ok = await confirmDialog({ title: `Delete "${s.name}"?`, description: "Conversations in the middle of it stop receiving its steps.", confirmLabel: "Delete" });
    if (!ok) return;
    try {
      await api.del(`sequences/${seg(s.id)}`);
      toast.success("Sequence deleted");
      await data.load();
    } catch (e) {
      failed("Could not delete the sequence", e);
    }
  }

  const move = (i: number, by: number) => {
    const j = i + by;
    if (j < 0 || j >= form.steps.length) return;
    const steps = [...form.steps];
    [steps[i], steps[j]] = [steps[j]!, steps[i]!];
    form.steps = steps;
  };
</script>

<Panel title="Follow-up sequences" description="Messages over time in one conversation, that stop when the contact answers. Start one from a conversation or from a rule.">
  {#snippet status()}
    {#if data.ready}<Badge>{sequences.length}</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    {#if channels.length}<Button size="sm" onclick={() => edit(null)}>New sequence</Button>{/if}
  {/snippet}
  <DataTable caption="Sequences" rows={sequences} {columns} rowKey="id" rowLabel={(s) => s.name} loading={data.loading} error={data.error} onRetry={data.load}>
    {#snippet cell(s, col)}
      {#if col.key === "name"}
        <button class="link" type="button" onclick={() => edit(s)}>{s.name}</button>
      {:else if col.key === "active"}
        <Badge variant={s.active ? "success" : "default"} dot>{s.active ? "On" : "Off"}</Badge>
      {:else}
        {col.value?.(s)}
      {/if}
    {/snippet}
    {#snippet rowActions(s)}
      <RowMenu
        label={`Actions: ${s.name}`}
        items={[
          { label: "Edit", onSelect: () => edit(s) },
          { label: s.active ? "Switch off" : "Switch on", onSelect: () => toggle(s) },
          { label: "Delete", danger: true, separated: true, onSelect: () => remove(s) },
        ]}
      />
    {/snippet}
    {#snippet empty()}
      <EmptyState size="sm" level={null} title="No sequences" description={channels.length ? "A sequence follows up a conversation when the contact goes quiet." : "Connect a channel first."} actionLabel={channels.length ? "New sequence" : undefined} onAction={channels.length ? () => edit(null) : undefined} />
    {/snippet}
  </DataTable>
</Panel>

<Dialog bind:open canClose={guard.canClose} title={form.id ? `Edit "${form.name}"` : "New sequence"} size="xl" closeLabel={CLOSE}>
  <FormGrid label="Sequence" onsubmit={save}>
    <Field label="Name" required error={errors.name}>
      <Input bind:value={form.name} autocomplete="off" placeholder="Quote follow-up" />
    </Field>
    <Field label="Channel" required error={errors.channelId}>
      <Select bind:value={form.channelId} options={channels.map((c) => ({ value: c.id, label: c.display ? `${c.name} · ${c.display}` : c.name }))} />
    </Field>
    <Field label="When the contact answers">
      <Switch bind:checked={form.stopOnReply} label={form.stopOnReply ? "Stop" : "Keep going"} />
    </Field>
    <Field label="State">
      <Switch bind:checked={form.active} label={form.active ? "On" : "Off"} />
    </Field>

    <ol class="steps wide">
      {#each form.steps as st, i (i)}
        <li class="step">
          <div class="step-head">
            <strong>Step {i + 1}</strong>
            <span class="dim">after</span>
            <span class="delay"><Input bind:value={st.delay} inputmode="numeric" size="sm" aria-label={`Step ${i + 1} delay`} /></span>
            <Select
              bind:value={st.unit}
              size="sm"
              width="auto"
              aria-label={`Step ${i + 1} unit`}
              options={[
                { value: "min", label: "minutes" },
                { value: "h", label: "hours" },
                { value: "d", label: "days" },
              ]}
            />
            <span class="dim">{i === 0 ? "from the start" : "from the previous step"}</span>
            {#if canTemplate}
              <Select
                bind:value={st.mode}
                size="sm"
                width="auto"
                aria-label={`Step ${i + 1} kind`}
                options={[
                  { value: "text", label: "Text (window open)" },
                  { value: "template", label: "Template" },
                ]}
              />
            {/if}
            <span class="spacer"></span>
            <Button size="sm" variant="ghost" disabled={i === 0} onclick={() => move(i, -1)} ariaLabel={`Move step ${i + 1} up`}>↑</Button>
            <Button size="sm" variant="ghost" disabled={i === form.steps.length - 1} onclick={() => move(i, 1)} ariaLabel={`Move step ${i + 1} down`}>↓</Button>
            <Button size="sm" variant="ghost" disabled={form.steps.length === 1} onclick={() => (form.steps = form.steps.filter((_, j) => j !== i))}>Remove</Button>
          </div>
          {#if errors[`delay${i}`]}<span class="error">{errors[`delay${i}`]}</span>{/if}
          {#if st.mode === "template" && canTemplate}
            <Select
              bind:value={st.templateId}
              aria-label={`Step ${i + 1} template`}
              placeholder={templates.length ? "Pick an approved template" : "No approved template on this number"}
              options={templates.map((t) => ({ value: t.id, label: `${t.name} (${t.language})` }))}
            />
          {:else}
            <Textarea bind:value={st.text} rows={2} maxlength={4096} aria-label={`Step ${i + 1} message`} placeholder={"Hi {{contact.name}}, did you have a look at the quote?"} />
          {/if}
          {#if errors[`body${i}`]}<span class="error">{errors[`body${i}`]}</span>{/if}
        </li>
      {/each}
    </ol>
    <div class="wide">
      <Button size="sm" variant="outline" disabled={form.steps.length >= 20} onclick={() => (form.steps = [...form.steps, newStep()])}>Add a step</Button>
    </div>
    {#snippet actions()}
      <Button variant="ghost" onclick={() => (open = false)}>{CANCEL}</Button>
      <Button type="submit" loading={saving}>{form.id ? "Save" : "Create"}</Button>
    {/snippet}
  </FormGrid>
</Dialog>

<style>
  .link {
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    font-weight: 600;
    color: rgb(var(--ta-text));
    cursor: pointer;
    text-align: left;
  }

  .link:hover {
    text-decoration: underline;
  }

  .steps {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin: 0;
    padding: 0;
    list-style: none;
    grid-column: 1 / -1;
  }

  .wide {
    grid-column: 1 / -1;
  }

  .step {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
  }

  .step-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    font-size: var(--kon-text-sm);
  }

  .delay {
    width: 4.5rem;
  }

  .spacer {
    flex: 1;
  }

  .dim {
    color: rgb(var(--ta-text-dim));
  }

  .error {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-error));
  }
</style>
