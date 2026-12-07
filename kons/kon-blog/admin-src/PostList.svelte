<!--
  The posts list: search, the column filters (status, language, visibility…), sort and pages,
  select rows to export them as CSV or delete them, and each title opens the post editor.

  The list asks GET /api/blog with `status=all`: the route defaults to `published`, so an
  installation with a draft and nothing published used to show an EMPTY list (`all` is honoured
  for staff only). The route pages but has no search this view can rely on, so every page is
  fetched (pages of 100, the route's cap, up to ten) and search, filters and sort happen here.
-->
<script lang="ts">
  import { Badge, Button, DataTable, EmptyState, SearchInput, SelectionBar } from "$lib/components";
  import type { DataColumn } from "$lib/components";
  import { untrack } from "svelte";

  import type { Api } from "./api";
  import { postRow, STATUSES, toCsv, VISIBILITY_LABEL, type PostRow } from "./posts";
  import { confirmDialog } from "./ui/confirm.svelte";
  import { createLoad } from "./ui/load.svelte";
  import { toast } from "./ui/notify";
  import Panel from "./ui/Panel.svelte";
  import RowMenu from "./ui/RowMenu.svelte";

  const { api, onOpen }: { api: Api; onOpen: (id: string | null) => void } = $props();

  /** Pages of 100 (the route's cap), up to this many: a blog beyond it needs a real search. */
  const MAX_PAGES = 10;

  let rows = $state<PostRow[]>([]);
  let selected = $state<string[]>([]);
  let search = $state("");
  let busy = $state(false);
  let visibleColumns = $state(["title", "status", "locale", "author", "readingMinutes", "publishedAt", "visibility"]);

  async function loadPosts() {
    const posts: Record<string, unknown>[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await api.get<{ docs?: Record<string, unknown>[]; hasNextPage?: boolean }>("blog", {
        limit: 100,
        page,
        status: "all",
      });
      posts.push(...(r.docs ?? []));
      if (!r.hasNextPage) break;
    }
    const now = new Date();
    rows = posts.map((p) => postRow(p, now));
    selected = selected.filter((id) => rows.some((r) => r.id === id));
  }

  const data = createLoad(loadPosts);
  $effect(() => {
    untrack(data.load);
  });

  const languages = $derived([...new Set(rows.map((r) => r.locale))].sort());

  const date = (value: unknown) => {
    if (typeof value !== "string") return "";
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
  };

  const columns = $derived<DataColumn<PostRow>[]>([
    { key: "title", header: "Title", sortable: true, filter: "text", hideable: false },
    { key: "status", header: "Status", sortable: true, filter: "select", filterOptions: [...STATUSES] },
    { key: "locale", header: "Language", sortable: true, filter: "select", filterOptions: languages },
    { key: "author", header: "Author", sortable: true, filter: "text", value: (r) => r.author ?? "" },
    { key: "readingMinutes", header: "Read Time", sortable: true, align: "right", filter: "range", value: (r) => r.readingMinutes ?? 0 },
    { key: "publishedAt", header: "Published", sortable: true, value: (r) => r.publishedAt ?? "" },
    {
      key: "visibility",
      header: "Visibility",
      filter: "select",
      filterOptions: (["live", "scheduled", "hidden"] as const).map((v) => ({ value: v, label: VISIBILITY_LABEL[v] })),
    },
    { key: "slug", header: "Slug", sortable: true, filter: "text" },
  ]);

  /** The search box looks in the title, the slug and the author. */
  const shown = $derived.by(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => [r.title, r.slug, r.author ?? ""].some((v) => v.toLowerCase().includes(q)));
  });

  const selectedRows = $derived(rows.filter((r) => selected.includes(r.id)));

  async function removeRows(targets: PostRow[]) {
    if (targets.length === 0) return;
    const one = targets.length === 1;
    const ok = await confirmDialog({
      title: one ? `Delete “${targets[0].title || "post"}”?` : `Delete ${targets.length} posts?`,
      description: "This cannot be undone.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    busy = true;
    const results = await Promise.allSettled(targets.map((row) => api.del(`blog/${encodeURIComponent(row.id)}`)));
    busy = false;
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    const done = results.length - failed.length;
    if (done > 0) toast.success(`${done} deleted`);
    if (failed.length > 0) {
      toast.error(`${failed.length} could not be deleted`, { description: String(failed[0].reason?.message ?? "") });
    }
    selected = [];
    await data.load();
  }

  function exportRows(targets: PostRow[]) {
    const fields = columns.filter((c) => visibleColumns.includes(c.key));
    const csv = toCsv(
      fields.map((f) => f.header),
      targets.map((row) => fields.map((f) => row[f.key]))
    );
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "blog-posts.csv";
    link.click();
    URL.revokeObjectURL(url);
    toast.success(`${targets.length} exported`);
  }

  const statusVariant = (s: string) =>
    s === "published" ? "success" : s === "scheduled" ? "info" : s === "archived" ? "secondary" : "warning";
</script>

<Panel title="Blog posts" description="Manage your content with rich text editing, SEO, and scheduling">
  {#snippet status()}
    {#if data.ready}<Badge variant="secondary">{rows.length} posts</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    <Button onclick={() => onOpen(null)}>New post</Button>
  {/snippet}

  <DataTable
    caption="Blog posts"
    rows={shown}
    {columns}
    rowKey="id"
    rowLabel={(row) => row.title || row.slug || row.id}
    pageSize={25}
    selectable
    bind:selected
    densityToggle
    columnChooser
    bind:visibleColumns
    loading={data.loading}
    error={data.error}
    onRetry={data.load}
  >
    {#snippet toolbar()}
      <SearchInput bind:value={search} placeholder="Search blog posts…" ariaLabel="Search blog posts" size="sm" />
    {/snippet}
    {#snippet cell(row, col)}
      {#if col.key === "title"}
        <button type="button" class="row-open" data-row-open onclick={() => onOpen(row.id)}>
          {row.title || "(untitled)"}
        </button>
      {:else if col.key === "status"}
        <Badge variant={statusVariant(row.status)}>{row.status}</Badge>
      {:else if col.key === "visibility"}
        {VISIBILITY_LABEL[row.visibility]}
      {:else if col.key === "publishedAt"}
        {date(row.publishedAt)}
      {:else if col.key === "readingMinutes"}
        {row.readingMinutes === null ? "" : `${row.readingMinutes} min`}
      {:else if col.key === "slug"}
        <code>{row.slug}</code>
      {:else}
        {String(row[col.key] ?? "")}
      {/if}
    {/snippet}
    {#snippet rowActions(row)}
      <RowMenu
        label={`Actions: ${row.title || row.slug}`}
        items={[
          { label: "Open", onSelect: () => onOpen(row.id) },
          ...(row.slug ? [{ label: "View", onSelect: () => void window.open(`/blog/${encodeURIComponent(row.slug)}`, "_blank", "noopener") }] : []),
          { label: "Export CSV", onSelect: () => exportRows([row]) },
          { label: "Delete", danger: true, separated: true, disabled: busy, onSelect: () => void removeRows([row]) },
        ]}
      />
    {/snippet}
    {#snippet empty({ filtered, clear })}
      {#if filtered || search.trim()}
        <EmptyState
          variant="no-results"
          size="sm"
          level={null}
          description="Try fewer filters, or a different search."
          onClearFilters={() => {
            search = "";
            clear();
          }}
        />
      {:else}
        <EmptyState
          size="sm"
          level={null}
          title="No blog posts yet"
          description="Posts you write appear here."
          actionLabel="New post"
          onAction={() => onOpen(null)}
        />
      {/if}
    {/snippet}
  </DataTable>

  {#if selected.length > 0}
    <SelectionBar
      floating
      total={shown.length}
      selected={selected.length}
      onToggleAll={(checked) => (selected = checked ? shown.map((r) => r.id) : [])}
      ariaLabel="Bulk actions"
    >
      {#snippet actions()}
        <Button size="sm" variant="secondary" onclick={() => exportRows(selectedRows)}>Export CSV</Button>
        <Button size="sm" variant="danger-ghost" disabled={busy} onclick={() => void removeRows(selectedRows)}>Delete</Button>
      {/snippet}
    </SelectionBar>
  {/if}
</Panel>

<style>
  .row-open {
    padding: 0;
    border: 0;
    background: none;
    color: rgb(var(--ta-text));
    font: inherit;
    font-weight: 500;
    text-align: left;
    cursor: pointer;
  }
  .row-open:hover {
    text-decoration: underline;
  }
</style>
