<!--
  Game tags: genre, feature, topic, series… with a colour. They are listed and added here; the kon
  has no route to edit or delete one.
-->
<script lang="ts">
  import { Badge, Button, DataTable, Dialog, EmptyState, Field, Input, type DataColumn } from "$lib/components";
  import { untrack } from "svelte";

  import type { Api } from "../api";
  import { followSlug, plural } from "../format";
  import type { List, Tag } from "../types";
  import FormGrid from "../ui/FormGrid.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import Panel from "../ui/Panel.svelte";
  import { unsaved } from "../ui/unsaved.svelte";

  const { api }: { api: Api } = $props();

  let tags = $state<Tag[]>([]);
  const blank = () => ({ name: "", slug: "", color: "", category: "" });
  let form = $state(blank());
  let open = $state(false);
  let saving = $state(false);

  const columns: DataColumn<Tag>[] = [
    { key: "name", header: "Name", sortable: true, hideable: false },
    { key: "slug", header: "Slug" },
    { key: "color", header: "Color" },
    { key: "category", header: "Category", sortable: true, value: (t) => t.category || "-" },
  ];

  const data = createLoad(async () => {
    tags = (await api.get<List<Tag>>("games/tags")).docs ?? [];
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
      await api.post("games/tags", {
        name: form.name.trim(),
        slug: form.slug.trim(),
        color: form.color.trim() || undefined,
        category: form.category.trim() || undefined,
      });
      toast.success("Tag created");
      open = false;
    } catch (e) {
      failed("Could not create the tag", e);
      return;
    } finally {
      saving = false;
    }
    await data.load();
  }

  // Escape, the X or a click outside ask before throwing away what was typed.
  const guard = unsaved(() => form, { open: () => open });
</script>

<Panel title="Tags" description="Genres, features, topics and series a game is tagged with. A game's tags are set on the game.">
  {#snippet status()}
    {#if data.ready}<Badge>{plural(tags.length, "tag")}</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    <Button onclick={openNew}>New tag</Button>
  {/snippet}
  <DataTable
    caption="Tags"
    rows={tags}
    {columns}
    rowKey="id"
    rowLabel={(t) => t.name}
    loading={data.loading}
    error={data.error}
    onRetry={data.load}
  >
    {#snippet cell(t, col)}
      {#if col.key === "slug"}
        <span class="hud-mono">/{t.slug}</span>
      {:else if col.key === "color"}
        {#if t.color}
          <span class="color">
            <!-- A style property, not markup: a value the browser cannot read leaves the dot empty. -->
            <span class="dot" style:background-color={t.color}></span>
            <span class="hud-mono">{t.color}</span>
          </span>
        {:else}
          -
        {/if}
      {:else if col.value}
        {col.value(t)}
      {:else}
        {t.name}
      {/if}
    {/snippet}
    {#snippet empty()}
      <EmptyState size="sm" level={null} title="No tags yet" actionLabel="New tag" onAction={openNew} />
    {/snippet}
  </DataTable>
</Panel>

<Dialog bind:open canClose={guard.canClose} title="New tag" closeLabel={CLOSE}>
  <FormGrid label="New tag" onsubmit={save}>
    <Field label="Name" required>
      <Input
        value={form.name}
        maxlength={100}
        placeholder="e.g. RPG"
        oninput={(e: Event) => setName((e.currentTarget as HTMLInputElement).value)}
      />
    </Field>
    <Field label="Slug" required>
      <Input bind:value={form.slug} maxlength={100} placeholder="e.g. rpg" />
    </Field>
    <Field label="Color">
      <!-- The kon keeps 7 characters: #rrggbb. -->
      <Input bind:value={form.color} maxlength={7} placeholder="#ff00ff" />
    </Field>
    <Field label="Category">
      <Input bind:value={form.category} placeholder="e.g. genre" />
    </Field>
  </FormGrid>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (open = false)}>{CANCEL}</Button>
    <Button loading={saving} disabled={!valid} onclick={save}>Add</Button>
  {/snippet}
</Dialog>

<style>
  .color {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
  }

  .dot {
    width: 0.75rem;
    height: 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: 999px;
  }
</style>
