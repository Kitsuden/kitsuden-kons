<!--
  Curated collections: the shelves the sites draw ("Indie gems", "Co-op"…), in display order, with
  how many published games each holds. Created, renamed, reordered and deleted here; the games a
  collection holds are not edited from this view.
-->
<script lang="ts">
  import { Badge, Button, DataTable, Dialog, EmptyState, Field, Input, NumberInput, type DataColumn } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { followSlug, plural } from "../format";
  import type { Collection, List } from "../types";
  import { confirmDialog } from "../ui/confirm.svelte";
  import FormGrid from "../ui/FormGrid.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import Panel from "../ui/Panel.svelte";
  import RowMenu from "../ui/RowMenu.svelte";
  import { unsaved } from "../ui/unsaved.svelte";

  const { api, onChanged }: { api: Api; onChanged: () => void } = $props();

  let collections = $state<Collection[]>([]);
  /** The collection the dialog edits; null while it creates one. */
  let editing = $state<Collection | null>(null);
  let form = $state({ title: "", slug: "", displayOrder: 0 as number | null });
  let open = $state(false);
  let saving = $state(false);

  const columns: DataColumn<Collection>[] = [
    { key: "title", header: "Name", sortable: true, hideable: false },
    { key: "slug", header: "Slug" },
    { key: "displayOrder", header: "Order", sortable: true, align: "right", value: (c) => c.displayOrder ?? 0 },
    { key: "games", header: "Games", align: "right", value: (c) => c.games?.length ?? 0 },
  ];

  const data = createLoad(async () => {
    collections = (await api.get<List<Collection>>("games/collections")).docs ?? [];
  });

  $effect(() => {
    untrack(data.load);
  });

  /** Opens the dialog: empty to create, filled to edit. */
  export function openNew() {
    edit(null);
  }

  function edit(c: Collection | null) {
    editing = c;
    form = { title: c?.title ?? "", slug: c?.slug ?? "", displayOrder: c?.displayOrder ?? 0 };
    open = true;
  }

  function setTitle(value: string) {
    // While creating, the slug follows the name until it is written by hand.
    if (!editing) form.slug = followSlug(form.slug, form.title, value);
    form.title = value;
  }

  const valid = $derived(form.title.trim() !== "" && form.slug.trim() !== "");

  async function save() {
    if (!valid || saving) return;
    saving = true;
    const target = editing;
    try {
      if (target) {
        await api.patch(`games/collections/${seg(target.id)}`, {
          title: form.title.trim(),
          slug: form.slug.trim(),
          displayOrder: form.displayOrder ?? 0,
        });
        toast.success("Collection updated");
      } else {
        await api.post("games/collections", { title: form.title.trim(), slug: form.slug.trim() });
        toast.success("Collection created");
      }
      open = false;
    } catch (e) {
      failed(target ? `Could not update "${target.title}"` : "Could not create the collection", e);
      return;
    } finally {
      saving = false;
    }
    await data.load();
    if (!target) onChanged();
  }

  async function remove(c: Collection) {
    const ok = await confirmDialog({
      title: `Delete "${c.title}"?`,
      description: "The collection and its list of games are deleted; the games themselves stay. It cannot be undone.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    try {
      await api.del(`games/collections/${seg(c.id)}`);
      toast.success("Collection deleted");
    } catch (e) {
      failed(`Could not delete "${c.title}"`, e);
      return;
    }
    await data.load();
    onChanged();
  }

  // Escape, the X or a click outside ask before throwing away what was typed.
  const guard = unsaved(() => form, { open: () => open });
</script>

<Panel title="Collections" description="Curated shelves of games, in display order. The count is of published games.">
  {#snippet status()}
    {#if data.ready}<Badge>{plural(collections.length, "collection")}</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    <Button onclick={openNew}>New collection</Button>
  {/snippet}
  <DataTable
    caption="Collections"
    rows={collections}
    {columns}
    rowKey="id"
    rowLabel={(c) => c.title}
    loading={data.loading}
    error={data.error}
    onRetry={data.load}
  >
    {#snippet cell(c, col)}
      {#if col.key === "slug"}
        <span class="hud-mono">/{c.slug}</span>
      {:else if col.key === "title"}
        {c.title}
      {:else}
        {col.value?.(c)}
      {/if}
    {/snippet}
    {#snippet rowActions(c)}
      <RowMenu
        label={`Actions: ${c.title}`}
        items={[
          { label: "Edit", onSelect: () => edit(c) },
          { label: "Delete", danger: true, separated: true, onSelect: () => remove(c) },
        ]}
      />
    {/snippet}
    {#snippet empty()}
      <EmptyState size="sm" level={null} title="No collections yet" actionLabel="New collection" onAction={openNew} />
    {/snippet}
  </DataTable>
</Panel>

<Dialog bind:open canClose={guard.canClose} title={editing ? `Edit "${editing.title}"` : "New collection"} closeLabel={CLOSE}>
  <FormGrid label={editing ? `Edit ${editing.title}` : "New collection"} onsubmit={save}>
    <Field label="Name" required>
      <Input
        value={form.title}
        maxlength={200}
        placeholder="e.g. Indie Gems"
        oninput={(e: Event) => setTitle((e.currentTarget as HTMLInputElement).value)}
      />
    </Field>
    <Field label="Slug" required>
      <Input bind:value={form.slug} maxlength={200} placeholder="e.g. indie-gems" />
    </Field>
    {#if editing}
      <Field label="Order">
        <NumberInput bind:value={form.displayOrder} step={1} />
      </Field>
    {/if}
  </FormGrid>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (open = false)}>{CANCEL}</Button>
    <Button loading={saving} disabled={!valid} onclick={save}>{editing ? "Save" : "Create"}</Button>
  {/snippet}
</Dialog>
