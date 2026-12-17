<!--
  Campaigns: one approved WhatsApp template to many contacts who agreed to receive it.

  The order the API enforces is the order of the screen: a draft (channel, template, values, pace, quiet
  hours), its recipients (the segment, or a pasted list where each row says where that contact agreed), the
  estimate (who it reaches, who it skips and why, and the cost when an admin keeps a price table), approval
  (sensitive: an agent's key gets a proposal for a person), then the schedule. Running campaigns can be
  paused, resumed or cancelled. Nothing here sends a message by itself before "Schedule".
-->
<script lang="ts">
  import { untrack } from "svelte";

  import { Alert, Badge, Button, DataTable, Dialog, EmptyState, Field, Input, Select, Switch, Textarea, type DataColumn } from "tallao";

  import { seg, type Api } from "../api";
  import type { Campaign, CampaignEstimate, CampaignStatus, Channel, Template } from "../types";
  import { confirmDialog } from "../ui/confirm.svelte";
  import FormGrid from "../ui/FormGrid.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import { createLoad, message } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import Panel from "../ui/Panel.svelte";
  import RowMenu from "../ui/RowMenu.svelte";
  import { unsaved } from "../ui/unsaved.svelte";

  const { api, channels }: { api: Api; channels: Channel[] } = $props();

  // Campaigns need templates, and only WhatsApp Cloud API numbers have them.
  const whatsapp = $derived(channels.filter((c) => c.kind === "whatsapp"));
  const channelName = (id: string) => channels.find((c) => c.id === id)?.name ?? id;

  let campaigns = $state<Campaign[]>([]);
  let statusFilter = $state<"" | CampaignStatus>("");
  const data = createLoad(async () => {
    campaigns = (await api.get<{ data?: Campaign[] }>("campaigns", { limit: 100, ...(statusFilter ? { status: statusFilter } : {}) })).data ?? [];
  });
  $effect(() => {
    void statusFilter;
    untrack(data.load);
  });

  const STATUS: Record<CampaignStatus, { label: string; variant: "success" | "warning" | "error" | "default" | "info" }> = {
    draft: { label: "Draft", variant: "default" },
    scheduled: { label: "Scheduled", variant: "info" },
    running: { label: "Sending", variant: "success" },
    paused: { label: "Paused", variant: "warning" },
    done: { label: "Done", variant: "success" },
    cancelled: { label: "Cancelled", variant: "default" },
  };

  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "");
  const progress = (c: Campaign) => {
    const s = c.stats ?? {};
    return s.total ? `${s.sent ?? 0} / ${s.total}` : "";
  };

  const columns: DataColumn<Campaign>[] = [
    { key: "name", header: "Campaign", sortable: true, hideable: false, filter: "text" },
    { key: "channel", header: "Number", value: (c) => channelName(c.channelId) },
    { key: "status", header: "Status", sortable: true, value: (c) => STATUS[c.status]?.label ?? c.status },
    { key: "progress", header: "Sent", value: progress },
    { key: "scheduledAt", header: "Starts", sortable: true, value: (c) => when(c.scheduledAt) },
  ];

  // ── Templates of the chosen number ──────────────────────────────────────
  let templates = $state<Template[]>([]);
  async function loadTemplates(channelId: string) {
    templates = channelId ? ((await api.get<{ data?: Template[] }>("templates", { channelId })).data ?? []).filter((t) => t.status === "approved") : [];
  }
  const slotsOf = (templateId: string) => {
    const t = templates.find((x) => x.id === templateId);
    const text = t?.components.map((c) => c.text ?? "").join(" ") ?? "";
    return [...new Set([...text.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]!))];
  };

  // ── New draft ───────────────────────────────────────────────────────────
  const blank = () => ({
    name: "",
    channelId: whatsapp[0]?.id ?? "",
    templateId: "",
    values: {} as Record<string, string>,
    labels: "",
    ratePerMinute: "60",
    quiet: false,
    quietFrom: "21:00",
    quietTo: "08:00",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  });
  let form = $state(blank());
  let open = $state(false);
  let saving = $state(false);
  let errors = $state<Record<string, string>>({});
  const slots = $derived(slotsOf(form.templateId));

  $effect(() => {
    const id = form.channelId;
    if (!open) return;
    untrack(() => void loadTemplates(id).catch((e) => failed("Could not read the templates", e)));
  });

  function startNew() {
    form = blank();
    errors = {};
    open = true;
  }

  async function create() {
    const e: Record<string, string> = {};
    if (!form.name.trim()) e.name = "Required";
    if (!form.channelId) e.channelId = "Pick a WhatsApp number";
    if (!form.templateId) e.templateId = "Pick an approved template";
    const rate = Number(form.ratePerMinute);
    if (!Number.isInteger(rate) || rate < 1 || rate > 6000) e.ratePerMinute = "1 to 6000";
    if (form.quiet && (!/^\d{2}:\d{2}$/.test(form.quietFrom) || !/^\d{2}:\d{2}$/.test(form.quietTo))) e.quiet = "HH:MM";
    errors = e;
    if (Object.keys(e).length) return;
    const labels = form.labels
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    saving = true;
    try {
      const created = (
        await api.post<{ data: Campaign }>("campaigns", {
          name: form.name.trim(),
          channelId: form.channelId,
          templateId: form.templateId,
          variables: Object.fromEntries(slots.map((s) => [s, form.values[s] ?? ""])),
          segment: labels.length ? { labels } : {},
          ratePerMinute: rate,
          quietHours: form.quiet ? { from: form.quietFrom, to: form.quietTo, timezone: form.timezone } : null,
        })
      ).data;
      toast.success(`Draft "${created.name}" created`, { description: "Add its recipients next." });
      open = false;
      await data.load();
      await show(created);
    } catch (err) {
      failed("Could not create the campaign", err);
    } finally {
      saving = false;
    }
  }
  const guard = unsaved(() => form, { open: () => open });

  // ── One campaign: recipients, estimate, approval, schedule ──────────────
  let current = $state<Campaign | null>(null);
  let estimate = $state<CampaignEstimate | null>(null);
  let detailOpen = $state(false);
  let detailError = $state("");
  let busy = $state("");
  let importText = $state("");
  let scheduleAt = $state("");

  async function refresh(id: string) {
    detailError = "";
    try {
      current = (await api.get<{ data: Campaign }>(`campaigns/${seg(id)}`)).data;
      estimate = (await api.get<{ data: CampaignEstimate }>(`campaigns/${seg(id)}/estimate`)).data;
    } catch (e) {
      detailError = message(e);
    }
  }

  async function show(c: Campaign) {
    current = c;
    estimate = null;
    importText = "";
    scheduleAt = "";
    detailOpen = true;
    await refresh(c.id);
  }

  async function act(label: string, run: () => Promise<unknown>, done: string) {
    if (!current) return;
    busy = label;
    try {
      await run();
      toast.success(done);
      await refresh(current.id);
      await data.load();
    } catch (e) {
      failed(`Could not ${label}`, e);
    } finally {
      busy = "";
    }
  }

  const addSegment = () => act("add the segment", () => api.post(`campaigns/${seg(current!.id)}/recipients`, { fromSegment: true }), "Segment added");

  /** One row per line: phone, name, where this contact agreed (the third column records consent). */
  function parseImport(text: string) {
    return text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [phone = "", name = "", source = ""] = l.split(/[,;\t]/).map((x) => x.trim());
        return { phone, ...(name ? { name } : {}), ...(source.length >= 3 ? { optIn: { source } } : {}) };
      });
  }
  const importRows = $derived(parseImport(importText));
  const addImport = () =>
    act("import the list", () => api.post(`campaigns/${seg(current!.id)}/recipients`, { contacts: importRows }), `${importRows.length} rows imported`).then(() => (importText = ""));

  async function approve() {
    if (!current || !estimate) return;
    const ok = await confirmDialog({
      title: `Approve "${current.name}"?`,
      description: `It will go to ${estimate.eligible} contacts who agreed; ${estimate.recipients - estimate.eligible} are skipped. Recipients cannot change afterwards.`,
      confirmLabel: "Approve",
      variant: "primary",
    });
    if (ok) await act("approve the campaign", () => api.post(`campaigns/${seg(current!.id)}/approve`, {}), "Approved");
  }

  async function schedule() {
    if (!current) return;
    const at = scheduleAt ? new Date(scheduleAt) : null;
    const ok = await confirmDialog({
      title: at ? `Start "${current.name}" on ${at.toLocaleString()}?` : `Start "${current.name}" now?`,
      description: `It sends at ${current.ratePerMinute} per minute${current.quietHours ? `, never between ${current.quietHours.from} and ${current.quietHours.to}` : ""}.`,
      confirmLabel: at ? "Schedule" : "Start now",
      variant: "primary",
    });
    if (ok) await act("schedule the campaign", () => api.post(`campaigns/${seg(current!.id)}/schedule`, at ? { scheduledAt: at.toISOString() } : {}), at ? "Scheduled" : "Started");
  }

  async function transition(c: Campaign, verb: "pause" | "resume" | "cancel") {
    if (verb === "cancel") {
      const ok = await confirmDialog({ title: `Cancel "${c.name}"?`, description: "Recipients not reached yet are never sent to. It cannot be restarted.", confirmLabel: "Cancel campaign" });
      if (!ok) return;
    }
    try {
      await api.post(`campaigns/${seg(c.id)}/${verb}`, {});
      toast.success(verb === "pause" ? "Paused" : verb === "resume" ? "Resumed" : "Cancelled");
      await data.load();
      if (current?.id === c.id) await refresh(c.id);
    } catch (e) {
      failed(`Could not ${verb} the campaign`, e);
    }
  }

  async function remove(c: Campaign) {
    const ok = await confirmDialog({ title: `Delete "${c.name}"?`, description: "The campaign and its recipient list are deleted. One that sent anything is kept: koe refuses.", confirmLabel: "Delete" });
    if (!ok) return;
    try {
      await api.del(`campaigns/${seg(c.id)}`);
      toast.success("Campaign deleted");
      await data.load();
    } catch (e) {
      failed("Could not delete the campaign", e);
    }
  }

  const approved = $derived(!!current?.approvedBy);
</script>

<Panel title="Campaigns" description="An approved WhatsApp template to the contacts who agreed to receive it, at a pace, outside quiet hours.">
  {#snippet status()}
    {#if data.ready}<Badge>{campaigns.length}</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    <Select
      bind:value={statusFilter}
      size="sm"
      width="auto"
      aria-label="Status"
      options={[{ value: "", label: "Any status" }, ...Object.entries(STATUS).map(([value, s]) => ({ value, label: s.label }))]}
    />
    {#if whatsapp.length}<Button size="sm" onclick={startNew}>New campaign</Button>{/if}
  {/snippet}
  {#if !whatsapp.length && !campaigns.length && data.ready}
    <EmptyState size="sm" level={null} title="No WhatsApp Cloud API number" description="Campaigns send approved templates, which only WhatsApp Cloud API numbers have: connect one in koe's Channels." />
  {:else}
    <DataTable caption="Campaigns" rows={campaigns} {columns} rowKey="id" rowLabel={(c) => c.name} loading={data.loading} error={data.error} onRetry={data.load}>
      {#snippet cell(c, col)}
        {#if col.key === "name"}
          <button class="link" type="button" onclick={() => show(c)}>{c.name}</button>
        {:else if col.key === "status"}
          <Badge variant={STATUS[c.status]?.variant ?? "default"} dot>{STATUS[c.status]?.label ?? c.status}</Badge>
        {:else}
          <span class="num">{col.value?.(c)}</span>
        {/if}
      {/snippet}
      {#snippet rowActions(c)}
        <RowMenu
          label={`Actions: ${c.name}`}
          items={[
            { label: "Open", onSelect: () => show(c) },
            { label: "Pause", disabled: c.status !== "running" && c.status !== "scheduled", onSelect: () => transition(c, "pause") },
            { label: "Resume", disabled: c.status !== "paused", onSelect: () => transition(c, "resume") },
            { label: "Cancel", danger: true, separated: true, disabled: c.status === "done" || c.status === "cancelled", onSelect: () => transition(c, "cancel") },
            { label: "Delete", danger: true, disabled: c.status !== "draft" && c.status !== "cancelled", onSelect: () => remove(c) },
          ]}
        />
      {/snippet}
      {#snippet empty()}
        <EmptyState size="sm" level={null} title="No campaigns" description="A campaign is a draft until it has recipients, is approved and is scheduled." actionLabel={whatsapp.length ? "New campaign" : undefined} onAction={whatsapp.length ? startNew : undefined} />
      {/snippet}
    </DataTable>
  {/if}
</Panel>

<Dialog bind:open canClose={guard.canClose} title="New campaign" description="A draft: nothing is sent until it is approved and scheduled." size="xl" closeLabel={CLOSE}>
  <FormGrid label="New campaign" onsubmit={create}>
    <Field label="Name" required error={errors.name}>
      <Input bind:value={form.name} autocomplete="off" placeholder="December reminders" />
    </Field>
    <Field label="WhatsApp number" required error={errors.channelId}>
      <Select bind:value={form.channelId} options={whatsapp.map((c) => ({ value: c.id, label: c.display ? `${c.name} · ${c.display}` : c.name }))} />
    </Field>
    <Field label="Template (approved)" required error={errors.templateId} class="wide">
      <Select
        bind:value={form.templateId}
        placeholder={templates.length ? "Pick one" : "No approved template on this number"}
        options={templates.map((t) => ({ value: t.id, label: `${t.name} (${t.language}) · ${t.category}` }))}
      />
    </Field>
    {#each slots as s (s)}
      <Field label={`Value for {{${s}}}`} hint={'Text, or "{{contact.name}}" / "{{contact.attributes.x}}" for each recipient\'s own'}>
        <Input bind:value={form.values[s]} autocomplete="off" />
      </Field>
    {/each}
    <Field label="Segment: contacts with a conversation labelled (comma separated)" class="wide">
      <Input bind:value={form.labels} placeholder="vip, december" />
    </Field>
    <Field label="Messages per minute" error={errors.ratePerMinute}>
      <Input bind:value={form.ratePerMinute} inputmode="numeric" />
    </Field>
    <Field label="Quiet hours">
      <Switch bind:checked={form.quiet} label="Do not send at night" />
    </Field>
    {#if form.quiet}
      <Field label="From" error={errors.quiet}><Input bind:value={form.quietFrom} placeholder="21:00" /></Field>
      <Field label="To"><Input bind:value={form.quietTo} placeholder="08:00" /></Field>
      <Field label="Time zone (when the contact has none)" class="wide"><Input bind:value={form.timezone} spellcheck="false" /></Field>
    {/if}
    {#snippet actions()}
      <Button variant="ghost" onclick={() => (open = false)}>{CANCEL}</Button>
      <Button type="submit" loading={saving}>Create draft</Button>
    {/snippet}
  </FormGrid>
</Dialog>

<Dialog bind:open={detailOpen} title={current?.name ?? ""} size="xl" closeLabel={CLOSE}>
  {#if current}
    <div class="detail">
      {#if detailError}<Alert variant="error" title="Could not read the campaign">{detailError}</Alert>{/if}
      <div class="facts">
        <Badge variant={STATUS[current.status]?.variant ?? "default"} dot>{STATUS[current.status]?.label ?? current.status}</Badge>
        <span>{channelName(current.channelId)}</span>
        <span>{current.ratePerMinute}/min</span>
        {#if current.quietHours}<span>quiet {current.quietHours.from}–{current.quietHours.to}</span>{/if}
        {#if approved}<Badge variant="success">Approved</Badge>{/if}
      </div>

      {#if current.recipients}
        <dl class="counts">
          {#each ["total", "pending", "sent", "failed", "skipped"] as k (k)}
            <div><dt>{k}</dt><dd>{current.recipients[k] ?? 0}</dd></div>
          {/each}
        </dl>
      {/if}

      {#if estimate}
        <section>
          <h3>Estimate</h3>
          <p>
            Reaches <strong>{estimate.eligible}</strong> of {estimate.recipients}.
            Skipped: {estimate.skipped.noConsent} without consent, {estimate.skipped.optedOut} opted out, {estimate.skipped.blocked} blocked, {estimate.skipped.noPhone} without a phone.
          </p>
          <p class="dim">
            {#if estimate.cost.estimated !== null}
              Estimated cost: {estimate.cost.estimated} {estimate.cost.currency}{estimate.cost.complete ? "" : ` (${estimate.cost.recipientsWithoutPrice} without a price)`}.
            {:else}
              {estimate.cost.note}
            {/if}
          </p>
        </section>
      {/if}

      {#if current.status === "draft" && !approved}
        <section>
          <h3>Recipients</h3>
          <div class="row">
            <Button size="sm" variant="outline" loading={busy === "add the segment"} onclick={addSegment}>Add the segment</Button>
            <span class="dim">{current.segment?.labels?.length ? `Labels: ${current.segment.labels.join(", ")}` : "The segment is empty: import a list instead"}</span>
          </div>
          <Field label="Or paste a list: phone, name, where this contact agreed (one per line)" hint="Rows without the third column are added but skipped unless the contact already agreed. An opt-out is never overwritten.">
            <Textarea bind:value={importText} rows={4} spellcheck="false" placeholder={"+50760001111, Ana, store sign-up form 2026-11"} />
          </Field>
          <div class="row">
            <Button size="sm" variant="outline" disabled={!importRows.length} loading={busy === "import the list"} onclick={addImport}>Import {importRows.length || ""} rows</Button>
          </div>
        </section>
      {/if}

      <div class="row end">
        {#if current.status === "draft" && !approved}
          <Button disabled={!estimate?.eligible} loading={busy === "approve the campaign"} onclick={approve}>Approve</Button>
        {:else if current.status === "draft" && approved}
          <Field label="Start at (empty: now)">
            <Input type="datetime-local" bind:value={scheduleAt} />
          </Field>
          <Button loading={busy === "schedule the campaign"} onclick={schedule}>{scheduleAt ? "Schedule" : "Start now"}</Button>
        {:else if current.status === "running" || current.status === "scheduled"}
          <Button variant="outline" onclick={() => transition(current!, "pause")}>Pause</Button>
        {:else if current.status === "paused"}
          <Button onclick={() => transition(current!, "resume")}>Resume</Button>
        {/if}
      </div>
    </div>
  {/if}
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

  .num {
    font-variant-numeric: tabular-nums;
  }

  .detail {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .facts,
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    font-size: var(--kon-text-sm);
  }

  .row.end {
    justify-content: flex-end;
    align-items: flex-end;
  }

  .counts {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 0.5rem;
    margin: 0;
  }

  .counts div {
    padding: 0.5rem 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
  }

  .counts dt {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
    text-transform: capitalize;
  }

  .counts dd {
    margin: 0;
    font-size: var(--kon-text-lg);
    font-variant-numeric: tabular-nums;
  }

  section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  h3 {
    margin: 0;
    font-size: var(--kon-text-sm);
    font-weight: 600;
  }

  p {
    margin: 0;
    font-size: var(--kon-text-sm);
  }

  .dim {
    color: rgb(var(--ta-text-dim));
  }
</style>
