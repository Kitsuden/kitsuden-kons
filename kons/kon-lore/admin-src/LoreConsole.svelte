<svelte:options
  customElement={{
    tag: "lore-console",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <lore-console>: configuration and oversight of kon-lore's worlds.

  What lives here is what shapes a whole world and is set once in a while: creating a world, its
  calendar (months, weekdays, eras) and its relation types, plus a check of entities whose wiki
  page or map marker was deleted. Writing characters, relations and events is daily work: it
  belongs to the site's own frontend or to an agent through MCP, not to the panel.

  The rules are NOT reimplemented here: overlapping eras, a calendar that would orphan an event's
  date, a relation type in use, all come back from the server with its reason and are shown as is.
  The admin mounts it with `context` ({ apiBase, theme, locale… }); calls use the browser's cookies.
-->
<script lang="ts">
  import { untrack } from "svelte";

  import { Badge, Button, ConfirmDialog, DataTable, EmptyState, Field, Input, SaveBar, Select, Textarea } from "$lib/components";
  import type { DataColumn } from "$lib/components";

  import { createApi } from "./api";
  import FormGrid from "./ui/FormGrid.svelte";
  import { createLoad } from "./ui/load.svelte";
  import { failed, toast } from "./ui/notify";
  import Panel from "./ui/Panel.svelte";
  import RowMenu from "./ui/RowMenu.svelte";
  import View from "./ui/View.svelte";

  interface ViewContext {
    apiBase?: string;
    theme?: "light" | "dark";
    locale?: string;
  }

  interface Counts {
    entities: Record<string, number>;
    relations: number;
    events: number;
  }

  interface World {
    id: string;
    slug: string;
    name: string;
    description: string;
    counts?: Counts;
  }

  interface Era {
    slug: string;
    name: string;
    abbreviation: string | null;
    startYear: number;
    endYear: number | null;
  }

  interface Calendar {
    months: { name: string; days: number }[];
    weekdays: string[];
    eras: Era[];
  }

  interface RelationType {
    id: string;
    slug: string;
    label: string;
    inverseLabel: string;
    symmetric: boolean;
    fromTypes: string[];
    toTypes: string[];
  }

  interface Broken {
    id: string;
    slug: string;
    name: string;
    type: string;
    what: string;
  }

  /** The calendar as the form edits it: numbers as the text the inputs hold. */
  interface Draft {
    months: { name: string; days: string }[];
    weekdays: string;
    eras: { slug: string; name: string; abbreviation: string; startYear: string; endYear: string }[];
  }

  let { context, params }: { context?: ViewContext; params?: unknown } = $props();

  const api = createApi(() => context?.apiBase || "/api");
  const TYPES = ["character", "place", "faction", "item", "event"];

  let worlds = $state<World[]>([]);
  let selected = $state("");
  const world = $derived(worlds.find((w) => w.slug === selected) ?? null);
  const worldOptions = $derived(worlds.map((w) => ({ value: w.slug, label: w.name })));

  // ── Worlds ──────────────────────────────────────────────────────────────────

  let newName = $state("");
  let newSlug = $state("");
  let newDescription = $state("");
  let creating = $state(false);
  let toDelete = $state<World | null>(null);
  let deleteOpen = $state(false);

  let loadedBase: string | null = null;
  $effect(() => {
    const base = context?.apiBase || "/api";
    if (base === loadedBase) return;
    loadedBase = base;
    untrack(data.load);
  });

  const data = createLoad(async () => {
    const list = await api.get<{ docs?: World[] }>("/lore/worlds");
    const rows: World[] = [];
    // One by one: a site has a handful of worlds, and each count is its own read.
    for (const w of list.docs ?? []) {
      const one = await api.get<{ counts: Counts }>(`/lore/worlds/${w.slug}`);
      rows.push({ ...w, counts: one.counts });
    }
    worlds = rows;
    if (!worlds.some((w) => w.slug === selected)) selected = worlds[0]?.slug ?? "";
  });

  const total = (c?: Counts) => (c ? Object.values(c.entities).reduce((a, b) => a + b, 0) : 0);

  const worldColumns: DataColumn<World>[] = [
    { key: "name", header: "World", sortable: true, hideable: false },
    { key: "slug", header: "Slug" },
    { key: "entities", header: "Entities", align: "right", value: (w) => total(w.counts) },
    { key: "relations", header: "Relations", align: "right", value: (w) => w.counts?.relations ?? 0 },
    { key: "events", header: "Events", align: "right", value: (w) => w.counts?.events ?? 0 },
  ];

  async function createWorld() {
    if (!newName.trim() || creating) return;
    creating = true;
    try {
      const body: Record<string, string> = { name: newName.trim() };
      if (newSlug.trim()) body.slug = newSlug.trim();
      if (newDescription.trim()) body.description = newDescription.trim();
      const { data: created } = await api.post<{ data: World }>("/lore/worlds", body);
      toast.success("World created", { description: `It starts with the usual relation types.` });
      newName = "";
      newSlug = "";
      newDescription = "";
      await data.load();
      selected = created.slug;
    } catch (e) {
      failed("Could not create the world", e);
    } finally {
      creating = false;
    }
  }

  async function deleteWorld() {
    if (!toDelete) return;
    try {
      await api.del(`/lore/worlds/${toDelete.slug}`);
      toast.success(`${toDelete.name} deleted`);
      await data.load();
    } catch (e) {
      failed("Could not delete the world", e);
    } finally {
      toDelete = null;
    }
  }

  // ── The selected world: calendar, relation types, broken links ──────────────

  let saved = $state<Draft>({ months: [], weekdays: "", eras: [] });
  let draft = $state<Draft>({ months: [], weekdays: "", eras: [] });
  const dirty = $derived(JSON.stringify(draft) !== JSON.stringify(saved));
  let savingCalendar = $state(false);
  let calendarError = $state("");

  let types = $state<RelationType[]>([]);
  let broken = $state<Broken[]>([]);
  let checked = $state(false);
  let checking = $state(false);

  let loadedWorld: string | null = null;
  $effect(() => {
    const slug = selected;
    if (!slug || slug === loadedWorld) return;
    loadedWorld = slug;
    untrack(detail.load);
  });

  function toDraft(c: Calendar): Draft {
    return {
      months: c.months.map((m) => ({ name: m.name, days: String(m.days) })),
      weekdays: c.weekdays.join(", "),
      eras: c.eras.map((e) => ({
        slug: e.slug,
        name: e.name,
        abbreviation: e.abbreviation ?? "",
        startYear: String(e.startYear),
        endYear: e.endYear === null ? "" : String(e.endYear),
      })),
    };
  }

  const detail = createLoad(async () => {
    if (!selected) return;
    const one = await api.get<{ data: { calendar: Calendar } }>(`/lore/worlds/${selected}`);
    saved = toDraft(one.data.calendar);
    draft = toDraft(one.data.calendar);
    calendarError = "";
    const t = await api.get<{ data: RelationType[] }>(`/lore/worlds/${selected}/relation-types`);
    types = t.data;
    broken = [];
    checked = false;
  });

  async function saveCalendar() {
    savingCalendar = true;
    calendarError = "";
    try {
      const body = {
        months: draft.months.map((m) => ({ name: m.name.trim(), days: Number(m.days) })),
        weekdays: draft.weekdays
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        eras: draft.eras.map((e) => ({
          slug: e.slug.trim(),
          name: e.name.trim(),
          abbreviation: e.abbreviation.trim() || null,
          startYear: Number(e.startYear),
          endYear: e.endYear.trim() === "" ? null : Number(e.endYear),
        })),
      };
      await api.put(`/lore/worlds/${selected}/calendar`, body);
      saved = JSON.parse(JSON.stringify(draft));
      toast.success("Calendar saved");
    } catch (e) {
      calendarError = e instanceof Error ? e.message : String(e);
      failed("Could not save the calendar", e);
    } finally {
      savingCalendar = false;
    }
  }

  // ── Relation types ──────────────────────────────────────────────────────────

  let rtSlug = $state("");
  let rtLabel = $state("");
  let rtInverse = $state("");
  let rtSymmetric = $state("no");
  let rtFrom = $state("");
  let rtTo = $state("");
  let savingType = $state(false);
  let typeToDelete = $state<RelationType | null>(null);
  let typeDeleteOpen = $state(false);

  const typeList = (text: string) =>
    text
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  function editType(t: RelationType) {
    rtSlug = t.slug;
    rtLabel = t.label;
    rtInverse = t.inverseLabel;
    rtSymmetric = t.symmetric ? "yes" : "no";
    rtFrom = t.fromTypes.join(", ");
    rtTo = t.toTypes.join(", ");
  }

  async function saveType() {
    if (!rtSlug.trim() || !rtLabel.trim() || savingType) return;
    savingType = true;
    try {
      const symmetric = rtSymmetric === "yes";
      await api.put(`/lore/worlds/${selected}/relation-types/${rtSlug.trim()}`, {
        label: rtLabel.trim(),
        inverseLabel: symmetric ? rtLabel.trim() : rtInverse.trim() || undefined,
        symmetric,
        fromTypes: typeList(rtFrom),
        toTypes: symmetric ? typeList(rtFrom) : typeList(rtTo),
      });
      toast.success(`Relation type "${rtSlug.trim()}" saved`);
      rtSlug = rtLabel = rtInverse = rtFrom = rtTo = "";
      rtSymmetric = "no";
      const t = await api.get<{ data: RelationType[] }>(`/lore/worlds/${selected}/relation-types`);
      types = t.data;
    } catch (e) {
      failed("Could not save the relation type", e);
    } finally {
      savingType = false;
    }
  }

  async function deleteType() {
    if (!typeToDelete) return;
    try {
      await api.del(`/lore/worlds/${selected}/relation-types/${typeToDelete.slug}`);
      toast.success(`Relation type "${typeToDelete.slug}" deleted`);
      types = types.filter((t) => t.id !== typeToDelete?.id);
    } catch (e) {
      failed("Could not delete the relation type", e);
    } finally {
      typeToDelete = null;
    }
  }

  const typeColumns: DataColumn<RelationType>[] = [
    { key: "slug", header: "Slug", sortable: true, hideable: false },
    { key: "label", header: "Reads", value: (t) => (t.symmetric ? t.label : `${t.label} / ${t.inverseLabel}`) },
    { key: "ends", header: "From → to", value: (t) => `${t.fromTypes.join(", ") || "any"} → ${t.toTypes.join(", ") || "any"}` },
    { key: "symmetric", header: "Symmetric", value: (t) => (t.symmetric ? "yes" : "no") },
  ];

  // ── Broken links ────────────────────────────────────────────────────────────

  /** Pages through the world's entities (up to 2,000) and keeps those whose page or marker is gone. */
  async function checkLinks() {
    checking = true;
    try {
      const found: Broken[] = [];
      for (let offset = 0; offset < 2000; offset += 200) {
        const page = await api.get<{
          docs: Array<{ id: string; slug: string; name: string; type: string; wikiPage?: { missing?: boolean } | null; mapMarker?: { missing?: boolean } | null }>;
          hasMore: boolean;
        }>(`/lore/worlds/${selected}/entities?limit=200&offset=${offset}`);
        for (const e of page.docs) {
          const what = [e.wikiPage?.missing ? "wiki page" : "", e.mapMarker?.missing ? "map marker" : ""].filter(Boolean).join(" and ");
          if (what) found.push({ id: e.id, slug: e.slug, name: e.name, type: e.type, what });
        }
        if (!page.hasMore) break;
      }
      broken = found;
      checked = true;
    } catch (e) {
      failed("Could not check the links", e);
    } finally {
      checking = false;
    }
  }

  const brokenColumns: DataColumn<Broken>[] = [
    { key: "name", header: "Entity", sortable: true, hideable: false },
    { key: "type", header: "Type", sortable: true },
    { key: "what", header: "Missing" },
  ];
</script>

<View>
  <Panel title="Worlds" description="Each world has its own entities, relation types, calendar and timeline.">
    {#snippet status()}
      {#if data.ready}<Badge>{worlds.length} {worlds.length === 1 ? "world" : "worlds"}</Badge>{/if}
    {/snippet}
    <DataTable
      caption="Worlds"
      rows={worlds}
      columns={worldColumns}
      rowKey="id"
      rowLabel={(w) => w.name}
      pageSize={10}
      loading={data.loading}
      error={data.error}
      onRetry={data.load}
    >
      {#snippet rowActions(w)}
        <RowMenu
          label={`Actions for ${w.name}`}
          items={[
            { label: "Configure", onSelect: () => (selected = w.slug) },
            {
              label: "Delete world",
              danger: true,
              separated: true,
              onSelect: () => {
                toDelete = w;
                deleteOpen = true;
              },
            },
          ]}
        />
      {/snippet}
      {#snippet empty()}
        <EmptyState size="sm" level={null} title="No worlds yet" description="Create the first one below." />
      {/snippet}
    </DataTable>

    <FormGrid label="New world" onsubmit={createWorld}>
      <Field label="Name" required>
        <Input bind:value={newName} maxlength={200} placeholder="Aldora" autocomplete="off" />
      </Field>
      <Field label="Slug">
        <Input bind:value={newSlug} maxlength={80} placeholder="made from the name" autocomplete="off" spellcheck="false" />
      </Field>
      <Field label="Description" class="wide">
        <Textarea bind:value={newDescription} maxlength={5000} />
      </Field>
      {#snippet actions()}
        <Button type="submit" disabled={!newName.trim() || creating} loading={creating}>Create world</Button>
      {/snippet}
    </FormGrid>
  </Panel>

  {#if world}
    <Panel
      title="Calendar"
      description="Months with their own length, weekday names, and eras on one absolute year line. Events keep their absolute years, so redrawing eras never moves one."
    >
      {#snippet actions()}
        <Select bind:value={selected} options={worldOptions} width="auto" />
      {/snippet}

      {#if detail.error}
        <EmptyState size="sm" level={null} variant="error" title="Could not load the calendar" description={detail.error} />
      {:else}
        <h3>Months</h3>
        {#each draft.months as month, i (i)}
          <div class="row">
            <Field label={`Month ${i + 1}`}><Input bind:value={month.name} maxlength={60} /></Field>
            <Field label="Days"><Input type="number" min="1" max="400" bind:value={month.days} /></Field>
            <Button variant="ghost" onclick={() => draft.months.splice(i, 1)} disabled={draft.months.length === 1}>Remove</Button>
          </div>
        {/each}
        <div>
          <Button variant="outline" onclick={() => draft.months.push({ name: `Month ${draft.months.length + 1}`, days: "30" })} disabled={draft.months.length >= 24}>
            Add a month
          </Button>
        </div>

        <Field label="Weekdays (comma-separated)">
          <Input bind:value={draft.weekdays} placeholder="Moonday, Tideday, …" />
        </Field>

        <h3>Eras</h3>
        {#each draft.eras as era, i (i)}
          <div class="row">
            <Field label="Slug"><Input bind:value={era.slug} maxlength={80} spellcheck="false" /></Field>
            <Field label="Name"><Input bind:value={era.name} maxlength={120} /></Field>
            <Field label="Short"><Input bind:value={era.abbreviation} maxlength={12} /></Field>
            <Field label="First year"><Input type="number" bind:value={era.startYear} /></Field>
            <Field label="Last year"><Input type="number" bind:value={era.endYear} placeholder="ongoing" /></Field>
            <Button variant="ghost" onclick={() => draft.eras.splice(i, 1)}>Remove</Button>
          </div>
        {:else}
          <p class="hint">No eras: dates read as plain years.</p>
        {/each}
        <div>
          <Button
            variant="outline"
            onclick={() => draft.eras.push({ slug: "", name: "", abbreviation: "", startYear: "1", endYear: "" })}
          >
            Add an era
          </Button>
        </div>
      {/if}

      {#snippet footer()}
        <SaveBar
          {dirty}
          saving={savingCalendar}
          error={calendarError}
          saveLabel="Save calendar"
          onSave={saveCalendar}
          onCancel={() => (draft = JSON.parse(JSON.stringify(saved)))}
        />
      {/snippet}
    </Panel>

    <Panel
      title="Relation types"
      description="How entities of this world can relate. The label reads from the first entity, the inverse from the second."
    >
      {#snippet status()}
        {#if detail.ready}<Badge>{types.length}</Badge>{/if}
      {/snippet}
      <DataTable
        caption="Relation types"
        rows={types}
        columns={typeColumns}
        rowKey="id"
        rowLabel={(t) => t.slug}
        pageSize={25}
        loading={detail.loading}
        error={detail.error}
        onRetry={detail.load}
      >
        {#snippet rowActions(t)}
          <RowMenu
            label={`Actions for ${t.slug}`}
            items={[
              { label: "Edit", onSelect: () => editType(t) },
              {
                label: "Delete",
                danger: true,
                separated: true,
                onSelect: () => {
                  typeToDelete = t;
                  typeDeleteOpen = true;
                },
              },
            ]}
          />
        {/snippet}
        {#snippet empty()}
          <EmptyState size="sm" level={null} title="No relation types" description="Add one below." />
        {/snippet}
      </DataTable>

      <FormGrid label="Add or change a relation type" onsubmit={saveType}>
        <Field label="Slug" required><Input bind:value={rtSlug} maxlength={80} placeholder="mentor-of" spellcheck="false" /></Field>
        <Field label="Label" required><Input bind:value={rtLabel} maxlength={80} placeholder="mentor of" /></Field>
        <Field label="Inverse label"><Input bind:value={rtInverse} maxlength={80} placeholder="student of" disabled={rtSymmetric === "yes"} /></Field>
        <Field label="Symmetric">
          <Select bind:value={rtSymmetric} options={[{ value: "no", label: "No" }, { value: "yes", label: "Yes, reads the same both ways" }]} />
        </Field>
        <Field label="From types"><Input bind:value={rtFrom} placeholder={`any, or ${TYPES.slice(0, 2).join(", ")}…`} /></Field>
        <Field label="To types"><Input bind:value={rtTo} placeholder="any" disabled={rtSymmetric === "yes"} /></Field>
        {#snippet actions()}
          <Button type="submit" disabled={!rtSlug.trim() || !rtLabel.trim() || savingType} loading={savingType}>Save relation type</Button>
        {/snippet}
      </FormGrid>
    </Panel>

    <Panel
      title="Broken links"
      description="Entities whose kon-wiki page or kon-maps marker was deleted after it was linked."
    >
      {#snippet actions()}
        <Button variant="outline" onclick={checkLinks} loading={checking} disabled={checking}>Check links</Button>
      {/snippet}
      {#if !checked}
        <p class="hint">Check to look through this world's entities.</p>
      {:else}
        <DataTable caption="Broken links" rows={broken} columns={brokenColumns} rowKey="id" rowLabel={(b) => b.name} pageSize={25}>
          {#snippet cell(b, col)}
            {#if col.key === "what"}<Badge variant="warning">{b.what}</Badge>{:else}{col.value ? col.value(b) : (b as unknown as Record<string, string>)[col.key]}{/if}
          {/snippet}
          {#snippet empty()}
            <EmptyState size="sm" level={null} title="No broken links" description="Every linked page and marker still exists." />
          {/snippet}
        </DataTable>
      {/if}
    </Panel>
  {/if}

  <ConfirmDialog
    bind:open={deleteOpen}
    title={`Delete ${toDelete?.name ?? "the world"}?`}
    description="Its entities, relations, relation types and timeline are deleted with it. Linked wiki pages and map markers are kept. This cannot be undone."
    confirmLabel="Delete world"
    onConfirm={deleteWorld}
    onCancel={() => (toDelete = null)}
  />
  <ConfirmDialog
    bind:open={typeDeleteOpen}
    title={`Delete the relation type "${typeToDelete?.slug ?? ""}"?`}
    description="Only an unused type can be deleted; the server refuses while relations use it."
    confirmLabel="Delete"
    onConfirm={deleteType}
    onCancel={() => (typeToDelete = null)}
  />
</View>

<style>
  :host {
    display: block;
  }

  h3 {
    margin: 0;
    font-size: 0.875rem;
    font-weight: 600;
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    align-items: flex-end;
  }

  .row > :global(*) {
    flex: 1 1 8rem;
    min-width: min(100%, 8rem);
  }

  .row > :global(button) {
    flex: 0 0 auto;
  }

  .hint {
    margin: 0;
    font-size: 0.8125rem;
    color: rgb(var(--ta-text-dim));
  }
</style>
