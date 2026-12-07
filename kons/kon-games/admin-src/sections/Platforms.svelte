<!--
  Gaming platforms (PC, consoles, mobile…) a game can be on. They are listed and added here; the
  kon has no route to edit or delete one.
-->
<script lang="ts">
  import { Badge, Button, DataTable, Dialog, EmptyState, Field, Input, type DataColumn } from "$lib/components";
  import { untrack } from "svelte";

  import type { Api } from "../api";
  import { followSlug, plural } from "../format";
  import type { List, Platform } from "../types";
  import FormGrid from "../ui/FormGrid.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import Panel from "../ui/Panel.svelte";
  import { unsaved } from "../ui/unsaved.svelte";

  const { api }: { api: Api } = $props();

  let platforms = $state<Platform[]>([]);
  const blank = () => ({ name: "", slug: "", manufacturer: "", shortName: "" });
  let form = $state(blank());
  let open = $state(false);
  let saving = $state(false);

  const columns: DataColumn<Platform>[] = [
    { key: "name", header: "Name", sortable: true, hideable: false },
    { key: "slug", header: "Slug" },
    { key: "manufacturer", header: "Manufacturer", sortable: true, value: (p) => p.manufacturer || "-" },
    { key: "shortName", header: "Short", value: (p) => p.shortName || "-" },
  ];

  const data = createLoad(async () => {
    platforms = (await api.get<List<Platform>>("games/platforms")).docs ?? [];
  });

  $effect(() => {
    untrack(data.load);
  });

  export function openNew() {
    form = blank();
    open = true;
  }

  function setName(value: string) {
    form.slug = followSlug(form.slug, form.name, value);
    form.name = value;
  }

  const valid = $derived(form.name.trim() !== "" && form.slug.trim() !== "");

  async function save() {
    if (!valid || saving) return;
    saving = true;
    try {
      await api.post("games/platforms", {
        name: form.name.trim(),
        slug: form.slug.trim(),
        manufacturer: form.manufacturer.trim() || undefined,
        shortName: form.shortName.trim() || undefined,
      });
      toast.success("Platform created");
      open = false;
    } catch (e) {
      failed("Could not create the platform", e);
      return;
    } finally {
      saving = false;
    }
    await data.load();
  }

  // Escape, the X or a click outside ask before throwing away what was typed.
  const guard = unsaved(() => form, { open: () => open });
</script>

<Panel title="Platforms" description="Where a game can be played. A game's platforms are set on the game.">
  {#snippet status()}
    {#if data.ready}<Badge>{plural(platforms.length, "platform")}</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    <Button onclick={openNew}>New platform</Button>
  {/snippet}
  <DataTable
    caption="Platforms"
    rows={platforms}
    {columns}
    rowKey="id"
    rowLabel={(p) => p.name}
    loading={data.loading}
    error={data.error}
    onRetry={data.load}
  >
    {#snippet cell(p, col)}
      {#if col.key === "slug"}
        <span class="hud-mono">/{p.slug}</span>
      {:else if col.value}
        {col.value(p)}
      {:else}
        {p.name}
      {/if}
    {/snippet}
    {#snippet empty()}
      <EmptyState size="sm" level={null} title="No platforms yet" actionLabel="New platform" onAction={openNew} />
    {/snippet}
  </DataTable>
</Panel>

<Dialog bind:open canClose={guard.canClose} title="New platform" closeLabel={CLOSE}>
  <FormGrid label="New platform" onsubmit={save}>
    <Field label="Name" required>
      <Input
        value={form.name}
        maxlength={100}
        placeholder="e.g. PlayStation 5"
        oninput={(e: Event) => setName((e.currentTarget as HTMLInputElement).value)}
      />
    </Field>
    <Field label="Slug" required>
      <Input bind:value={form.slug} maxlength={100} placeholder="e.g. ps5" />
    </Field>
    <Field label="Manufacturer">
      <Input bind:value={form.manufacturer} maxlength={100} placeholder="e.g. Sony" />
    </Field>
    <Field label="Short name">
      <Input bind:value={form.shortName} maxlength={20} placeholder="PS5" />
    </Field>
  </FormGrid>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (open = false)}>{CANCEL}</Button>
    <Button loading={saving} disabled={!valid} onclick={save}>Add</Button>
  {/snippet}
</Dialog>
