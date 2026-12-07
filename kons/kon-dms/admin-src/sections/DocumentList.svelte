<!--
  The documents (or the templates): search, status and type filters, the columns the reader picks,
  selection with archive, a page at a time from the API. The title opens the document.
-->
<script lang="ts">
  import {
    Badge,
    Button,
    DataTable,
    EmptyState,
    SearchInput,
    Select,
    type DataColumn,
    type DataSort,
  } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { DOC_STATUSES, DOC_TYPES, formatDate, plural, statusLabel, statusVariant, typeLabel } from "../format";
  import type { DocRow, Folder, List } from "../types";
  import { confirmDialog } from "../ui/confirm.svelte";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import Panel from "../ui/Panel.svelte";
  import RowMenu from "../ui/RowMenu.svelte";

  const {
    api,
    templates,
    folder,
    reload,
    onOpen,
    onNew,
    onChanged,
  }: {
    api: Api;
    /** The Templates tab: only documents of type "template", which can be cloned. */
    templates: boolean;
    folder: Folder | null;
    reload: number;
    onOpen: (id: string) => void;
    onNew: () => void;
    onChanged: () => void;
  } = $props();

  const PAGE_SIZE = 25;

  let docs = $state<DocRow[]>([]);
  let total = $state(0);
  let page = $state(1);
  let search = $state("");
  let statusFilter = $state("");
  let typeFilter = $state("");
  let selected = $state<string[]>([]);
  let sort = $state<DataSort | null>({ key: "updatedAt", direction: "desc" });
  let archiving = $state(false);

  const columns: DataColumn<DocRow>[] = [
    { key: "code", header: "Code", sortable: true, hideable: false },
    { key: "title", header: "Title", sortable: true, hideable: false },
    { key: "type", header: "Type", sortable: true, value: (d) => typeLabel(d.type) },
    { key: "status", header: "Status", sortable: true, value: (d) => statusLabel(d.status) },
    { key: "categoryName", header: "Folder", sortable: true, value: (d) => d.categoryName ?? "—" },
    {
      key: "currentVersionNumber",
      header: "Version",
      sortable: true,
      value: (d) => (d.currentVersionNumber ? `v${d.currentVersionNumber}` : "—"),
    },
    { key: "updatedAt", header: "Updated", sortable: true, value: (d) => formatDate(d.updatedAt) },
  ];

  // The columns the reader hides are kept in this browser; Version starts hidden so the table fits
  // a laptop window beside the folders.
  const COLUMNS_KEY = "kitsuden.dms.columns";
  function readHidden(): string[] {
    try {
      const raw = localStorage.getItem(COLUMNS_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : ["currentVersionNumber"];
    } catch {
      return ["currentVersionNumber"];
    }
  }
  let hidden = $state<string[]>(readHidden());
  const visibleColumns = $derived(columns.filter((c) => c.hideable === false || !hidden.includes(c.key)).map((c) => c.key));
  function onVisibleColumnsChange(keys: string[]) {
    hidden = columns.filter((c) => !keys.includes(c.key)).map((c) => c.key);
    try {
      localStorage.setItem(COLUMNS_KEY, JSON.stringify(hidden));
    } catch {
      // A private window: the choice lasts until the page is left.
    }
  }

  const data = createLoad(async () => {
    const r = await api.get<List<DocRow>>("documents", {
      page,
      limit: PAGE_SIZE,
      categoryId: folder?.id,
      search: search.trim(),
      status: statusFilter,
      type: templates ? "template" : typeFilter,
    });
    docs = r.docs ?? [];
    total = r.pagination?.total ?? docs.length;
  });

  // A new folder, tab or filter starts at page 1 with nothing selected; `reload` keeps the page.
  let lastFilter = "";
  $effect(() => {
    const filter = JSON.stringify([folder?.id ?? null, templates, statusFilter, typeFilter]);
    void reload;
    untrack(() => {
      if (filter !== lastFilter) {
        lastFilter = filter;
        page = 1;
        selected = [];
      }
      void data.load();
    });
  });

  let typing: ReturnType<typeof setTimeout> | undefined;
  function onSearch() {
    clearTimeout(typing);
    typing = setTimeout(() => {
      page = 1;
      selected = [];
      void data.load();
    }, 250);
  }

  // The API answers newest first; a header sorts the page on screen.
  const rows = $derived.by(() => {
    if (!sort) return docs;
    const { key, direction } = sort;
    const dir = direction === "asc" ? 1 : -1;
    return [...docs].sort((a, b) => {
      const av = String((a as unknown as Record<string, unknown>)[key] ?? "");
      const bv = String((b as unknown as Record<string, unknown>)[key] ?? "");
      return av < bv ? -dir : av > bv ? dir : 0;
    });
  });

  const filtering = $derived(!!(search.trim() || statusFilter || (!templates && typeFilter)));

  function clearFilters() {
    search = "";
    statusFilter = "";
    typeFilter = "";
    page = 1;
    void data.load();
  }

  async function archive(ids: string[]) {
    if (!ids.length) return;
    const one = ids.length === 1 ? docs.find((d) => d.id === ids[0]) : undefined;
    const ok = await confirmDialog({
      title: one ? `Archive "${one.title}"?` : `Archive ${plural(ids.length, "document")}?`,
      description:
        "An archived document leaves every list and can no longer be opened or read. Its versions, files and history are kept.",
      confirmLabel: "Archive",
      variant: "danger",
    });
    if (!ok) return;
    archiving = true;
    const results = await Promise.allSettled(ids.map((id) => api.del(`documents/${seg(id)}`)));
    archiving = false;
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    const done = ids.length - failures.length;
    if (done) toast.success(`${plural(done, "document")} archived`);
    if (failures.length) failed(`Could not archive ${plural(failures.length, "document")}`, failures[0].reason);
    selected = [];
    onChanged();
  }

  async function clone(d: DocRow) {
    try {
      const copy = await api.post<DocRow>(`documents/from-template/${seg(d.id)}`);
      toast.success(`"${copy.title}" created from the template`);
      onChanged();
      onOpen(copy.id);
    } catch (e) {
      failed("Could not create a document from the template", e);
    }
  }
</script>

<Panel
  title={templates ? "Templates" : "Documents"}
  description={templates
    ? "Documents of the type Template. Clone one to start a private draft from it."
    : folder
      ? `In ${folder.name}.`
      : "Every document you can read, newest change first."}
>
  {#snippet status()}
    {#if data.ready}<Badge>{plural(total, templates ? "template" : "document")}</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    <Button onclick={onNew}>New document</Button>
  {/snippet}

  <div class="filters" role="search">
    <SearchInput
      class="search"
      bind:value={search}
      ariaLabel="Search documents"
      placeholder="Search by title, code or description"
      oninput={onSearch}
      onclear={onSearch}
    />
    <Select width="auto" aria-label="Status" placeholder="Every status" options={DOC_STATUSES} bind:value={statusFilter} />
    {#if !templates}
      <Select width="auto" aria-label="Type" placeholder="Every type" options={DOC_TYPES} bind:value={typeFilter} />
    {/if}
    {#if selected.length}
      <div class="bulk">
        <span>{selected.length} selected</span>
        <Button variant="danger-ghost" size="sm" loading={archiving} onclick={() => archive(selected)}>Archive</Button>
      </div>
    {/if}
  </div>

  <DataTable
    caption={templates ? "Templates" : "Documents"}
    {rows}
    {columns}
    rowKey="id"
    rowLabel={(d) => d.title}
    bind:sort
    bind:page
    pageSize={PAGE_SIZE}
    {total}
    manual
    selectable
    bind:selected
    columnChooser
    {visibleColumns}
    {onVisibleColumnsChange}
    onPageChange={() => {
      selected = [];
      void data.load();
    }}
    loading={data.loading}
    error={data.error}
    onRetry={data.load}
  >
    {#snippet cell(d, col)}
      {#if col.key === "code"}
        <code>{d.code}</code>
      {:else if col.key === "title"}
        <span class="title">
          <button type="button" class="doc-link" onclick={() => onOpen(d.id)}>{d.title}</button>
          {#if d.requiresReview}<Badge variant="error" size="sm">Review overdue</Badge>{/if}
        </span>
      {:else if col.key === "type"}
        <Badge variant="secondary">{typeLabel(d.type)}</Badge>
      {:else if col.key === "status"}
        <Badge variant={statusVariant(d.status)}>{statusLabel(d.status)}</Badge>
      {:else}
        <span class="nowrap">{col.value?.(d)}</span>
      {/if}
    {/snippet}
    {#snippet rowActions(d)}
      <RowMenu
        label={`Actions: ${d.title}`}
        items={[
          { label: "Open", onSelect: () => onOpen(d.id) },
          ...(templates || d.type === "template" ? [{ label: "Clone", onSelect: () => void clone(d) }] : []),
          { label: "Archive", danger: true, separated: true, onSelect: () => void archive([d.id]) },
        ]}
      />
    {/snippet}
    {#snippet empty()}
      {#if filtering}
        <EmptyState
          variant="no-results"
          size="sm"
          level={null}
          title="No documents match"
          description="Nothing matches the search and filters."
          onClearFilters={clearFilters}
          clearFiltersLabel="Clear filters"
        />
      {:else}
        <EmptyState
          size="sm"
          level={null}
          title={templates ? "No templates" : "No documents found"}
          description={folder
            ? "This folder is empty."
            : templates
              ? "A document of the type Template appears here."
              : "Create the first document."}
          actionLabel="New document"
          onAction={onNew}
        />
      {/if}
    {/snippet}
  </DataTable>
</Panel>

<style>
  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .filters :global(.search) {
    flex: 1 1 14rem;
    min-width: 0;
  }

  .bulk {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-left: auto;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .title {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    min-width: 10rem;
  }

  .doc-link {
    padding: 0;
    border: 0;
    border-radius: var(--ta-radius-sm);
    background: none;
    color: rgb(var(--ta-text));
    font: inherit;
    font-weight: 500;
    text-align: left;
    cursor: pointer;
  }

  .doc-link:hover {
    text-decoration: underline;
    text-decoration-color: rgb(var(--ta-accent));
    text-underline-offset: 3px;
  }

  .nowrap {
    white-space: nowrap;
  }
</style>
