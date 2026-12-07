<!--
  The catalog: one page of games at a time, searched by title and filtered by status, sorted by the
  server. A game is featured on the home page from its row; several are featured or deleted at
  once from the selection. Games are edited in the kon's own grid, which the title links to.
-->
<script lang="ts">
  import {
    Badge,
    Button,
    Checkbox,
    DataTable,
    EmptyState,
    SearchInput,
    Select,
    type DataColumn,
    type DataSort,
  } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { formatDate, metacriticVariant, plural, statusVariant } from "../format";
  import type { Game, GamePage } from "../types";
  import { confirmDialog } from "../ui/confirm.svelte";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import Panel from "../ui/Panel.svelte";
  import RowMenu from "../ui/RowMenu.svelte";

  const {
    api,
    mediaBase,
    gamesHref,
    locale,
    onChanged,
  }: {
    api: Api;
    /** `<apiBase>/media`: the core's media library, where the covers come from. */
    mediaBase: string;
    /** The kon's games grid in the panel, where a game is created and edited. */
    gamesHref: string;
    locale?: string;
    /** A game was deleted: the counts above change. */
    onChanged: () => void;
  } = $props();

  const PAGE_SIZE = 15;

  let games = $state<Game[]>([]);
  let total = $state(0);
  let page = $state(1);
  let search = $state("");
  let statusFilter = $state("");
  let sort = $state<DataSort | null>({ key: "title", direction: "asc" });
  let selected = $state<string[]>([]);
  let busy = $state(false);

  const STATUS_OPTIONS = [
    { value: "", label: "All statuses" },
    { value: "published", label: "Published" },
    { value: "draft", label: "Draft" },
    { value: "archived", label: "Archived" },
  ];

  const columns: DataColumn<Game>[] = [
    { key: "cover", header: "Cover", width: "4rem" },
    { key: "title", header: "Title", sortable: true, hideable: false },
    { key: "status", header: "Status" },
    { key: "developer", header: "Developer" },
    { key: "releaseDate", header: "Released", sortable: true },
    { key: "metacriticScore", header: "Metacritic", sortable: true, align: "right" },
    { key: "isFeaturedOnHome", header: "Featured", align: "center" },
  ];

  const data = createLoad(async () => {
    const res = await api.get<GamePage>("games", {
      limit: PAGE_SIZE,
      page,
      search: search.trim() || undefined,
      status: statusFilter || undefined,
      // The server sorts the whole catalog, not only the page on screen.
      sort: sort ? `${sort.direction === "desc" ? "-" : ""}${sort.key}` : undefined,
      includeMedia: false,
    });
    games = res.docs ?? [];
    total = res.totalDocs ?? games.length;
    selected = [];
  });

  $effect(() => {
    untrack(data.load);
  });

  function firstPage() {
    page = 1;
    void data.load();
  }

  async function toggleFeatured(game: Game) {
    const next = !game.isFeaturedOnHome;
    try {
      await api.patch(`games/${seg(game.id)}`, { isFeaturedOnHome: next });
      game.isFeaturedOnHome = next;
      toast.success(next ? `"${game.title}" featured` : `"${game.title}" unfeatured`);
    } catch (e) {
      failed(`Could not update "${game.title}"`, e);
    }
  }

  async function featureSelected() {
    const ids = [...selected];
    if (!ids.length) return;
    busy = true;
    try {
      await Promise.all(ids.map((id) => api.patch(`games/${seg(id)}`, { isFeaturedOnHome: true })));
      toast.success(`${plural(ids.length, "game")} featured`);
    } catch (e) {
      failed("Could not feature the selected games", e);
    } finally {
      busy = false;
      await data.load();
    }
  }

  async function remove(game: Game) {
    const ok = await confirmDialog({
      title: `Delete "${game.title}"?`,
      description: "The game, its platform and tag links and its place in every collection are deleted. It cannot be undone.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    try {
      await api.del(`games/${seg(game.id)}`);
      toast.success("Game deleted");
    } catch (e) {
      failed(`Could not delete "${game.title}"`, e);
      return;
    }
    await data.load();
    onChanged();
  }

  async function removeSelected() {
    const ids = [...selected];
    if (!ids.length) return;
    const ok = await confirmDialog({
      title: `Delete ${plural(ids.length, "game")}?`,
      description: "Each game, its platform and tag links and its place in every collection are deleted. It cannot be undone.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    busy = true;
    try {
      await Promise.all(ids.map((id) => api.del(`games/${seg(id)}`)));
      toast.success(`${plural(ids.length, "game")} deleted`);
    } catch (e) {
      failed("Could not delete the selected games", e);
    } finally {
      busy = false;
      await data.load();
      onChanged();
    }
  }

  function edit() {
    window.location.assign(gamesHref);
  }
</script>

<Panel title="Games" description="Every game in the catalog. Games are created and edited in the games list; here they are featured and deleted.">
  {#snippet status()}
    {#if data.ready}<Badge>{plural(total, "game")}</Badge>{/if}
  {/snippet}
  <form
    class="filters"
    aria-label="Filter games"
    onsubmit={(e) => {
      e.preventDefault();
      firstPage();
    }}
  >
    <SearchInput class="search" ariaLabel="Search games" placeholder="Search by title" bind:value={search} onclear={firstPage} />
    <Select
      width="auto"
      aria-label="Status"
      options={STATUS_OPTIONS}
      value={statusFilter}
      onchange={(e: Event) => {
        statusFilter = (e.currentTarget as HTMLSelectElement).value;
        firstPage();
      }}
    />
    <Button variant="secondary" type="submit">Filter</Button>
  </form>

  {#if selected.length > 0}
    <div class="bulk" role="group" aria-label="Selected games">
      <span class="count">{selected.length} selected</span>
      <Button size="sm" variant="secondary" disabled={busy} onclick={featureSelected}>Feature</Button>
      <Button size="sm" variant="danger" disabled={busy} onclick={removeSelected}>Delete</Button>
    </div>
  {/if}

  <DataTable
    caption="Games"
    rows={games}
    {columns}
    rowKey="id"
    rowLabel={(g) => g.title}
    manual
    pageSize={PAGE_SIZE}
    {total}
    bind:page
    bind:sort
    selectable
    bind:selected
    loading={data.loading}
    error={data.error}
    onRetry={data.load}
    onPageChange={() => void data.load()}
    onSortChange={firstPage}
  >
    {#snippet cell(g, col)}
      {#if col.key === "cover"}
        <div class="cover">
          {#if g.coverArtId}
            <img src={`${mediaBase}/preset/${seg(g.coverArtId)}/thumbnail`} alt="" loading="lazy" />
          {/if}
        </div>
      {:else if col.key === "title"}
        <a class="title" href={gamesHref}>{g.title}</a>
        <div class="slug hud-mono">/{g.slug}</div>
      {:else if col.key === "status"}
        <Badge variant={statusVariant(g.status)}>{g.status}</Badge>
      {:else if col.key === "developer"}
        {g.developer || "-"}
      {:else if col.key === "releaseDate"}
        {formatDate(g.releaseDate, locale)}
      {:else if col.key === "metacriticScore"}
        <Badge variant={metacriticVariant(g.metacriticScore)}>{g.metacriticScore ?? "-"}</Badge>
      {:else if col.key === "isFeaturedOnHome"}
        <Checkbox
          ariaLabel={`Feature ${g.title} on the home page`}
          checked={!!g.isFeaturedOnHome}
          onchange={() => toggleFeatured(g)}
        />
      {/if}
    {/snippet}
    {#snippet rowActions(g)}
      <RowMenu
        label={`Actions: ${g.title}`}
        items={[
          { label: "Edit in the games list", onSelect: edit },
          { label: "Delete", danger: true, separated: true, onSelect: () => remove(g) },
        ]}
      />
    {/snippet}
    {#snippet empty()}
      <EmptyState size="sm" level={null} title="No games found" description="Nothing matches the search or the status." />
    {/snippet}
  </DataTable>
</Panel>

<style>
  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
  }

  .filters :global(.search) {
    flex: 1 1 14rem;
    min-width: 0;
  }

  .bulk {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .count {
    margin-right: auto;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .cover {
    width: 2rem;
    height: 2.5rem;
    overflow: hidden;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-sm);
    background: rgb(var(--ta-text) / 0.05);
  }

  .cover img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .title {
    color: rgb(var(--ta-text));
    font-weight: 500;
    text-decoration: none;
  }

  .title:hover {
    color: rgb(var(--ta-accent));
  }

  .slug {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
</style>
