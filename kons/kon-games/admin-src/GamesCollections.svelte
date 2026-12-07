<svelte:options
  customElement={{
    tag: "games-collections",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <games-collections>: the game library's desk. Counts of the catalog on top, then four tabs:
  the games (featured and deleted here, one by one or several at once), the curated collections,
  the platforms and the tags.

  It was the core admin's GamesView until the kon shipped its own view: everything it did is a
  call to one of this kon's routes (`/api/games/…`), so the view needs nothing from the panel but
  the `context` it mounts it with ({ apiBase, viewId, theme, locale… }). Calls carry the browser's
  cookies, never a token: the kon's rules (staff to write, admin to delete a game) apply as they
  do to any other client. The theme comes from the panel's `--kitsuden-*` variables through
  tallao's ThemeScope (ui/View.svelte), which also holds the Toaster every result goes to.
-->
<script lang="ts">
  import { Button, Skeleton, Stat, Tabs } from "$lib/components";

  import { createApi } from "./api";
  import type { GamePage, List } from "./types";
  import { createLoad } from "./ui/load.svelte";
  import type { Shortcut } from "./ui/keys";
  import View from "./ui/View.svelte";
  import Collections from "./sections/Collections.svelte";
  import Games from "./sections/Games.svelte";
  import Platforms from "./sections/Platforms.svelte";
  import Tags from "./sections/Tags.svelte";

  interface ViewContext {
    apiBase?: string;
    konId?: string;
    viewId?: string;
    theme?: "light" | "dark";
    locale?: string;
  }

  let { context, params }: { context?: ViewContext; params?: unknown } = $props();

  const base = $derived(context?.apiBase || "/api");
  const api = createApi(() => base);
  /** The kon's games grid in the panel: where a game is created (`?create=1`) and edited. */
  const gamesHref = $derived(`/g/${encodeURIComponent(context?.konId || "kon-games")}`);

  type Tab = "games" | "collections" | "platforms" | "tags";
  const TABS = [
    { id: "games", label: "Games" },
    { id: "collections", label: "Collections" },
    { id: "platforms", label: "Platforms" },
    { id: "tags", label: "Tags" },
  ];

  /**
   * The tab a view opens on: `collections`, `kon-games-platforms`… end in the tab's name. This
   * element is the kon's "Collections" view, so that is where it opens when the id says nothing.
   */
  function tabOf(id: string | undefined): Tab {
    for (const t of ["games", "collections", "platforms", "tags"] as const) {
      if (id?.endsWith(t)) return t;
    }
    return "collections";
  }

  let tab = $state<Tab>("collections");
  // The panel may reuse the element when it moves between views: the tab follows the view.
  let appliedView: string | undefined | null = null;
  $effect(() => {
    const id = context?.viewId;
    if (id === appliedView) return;
    appliedView = id;
    tab = tabOf(id);
  });

  let stats = $state({ total: 0, published: 0, drafts: 0, collections: 0 });
  const counts = createLoad(async () => {
    const [all, published, drafts, collections] = await Promise.all([
      api.get<GamePage>("games", { limit: 1, includeMedia: false }),
      api.get<GamePage>("games", { limit: 1, status: "published", includeMedia: false }),
      api.get<GamePage>("games", { limit: 1, status: "draft", includeMedia: false }),
      api.get<List<unknown>>("games/collections"),
    ]);
    stats = {
      total: all.totalDocs ?? 0,
      published: published.totalDocs ?? 0,
      drafts: drafts.totalDocs ?? 0,
      collections: collections.totalDocs ?? collections.docs?.length ?? 0,
    };
  });

  // Load once per API base (the host may set `context` again when the theme changes).
  let loadedBase: string | null = null;
  $effect(() => {
    if (base === loadedBase) return;
    loadedBase = base;
    void counts.load();
  });

  const fmt = (n: number) => n.toLocaleString(context?.locale);

  let collectionsSection = $state<{ openNew: () => void }>();
  let platformsSection = $state<{ openNew: () => void }>();
  let tagsSection = $state<{ openNew: () => void }>();

  function newInTab() {
    if (tab === "games") window.location.assign(`${gamesHref}?create=1`);
    else if (tab === "collections") collectionsSection?.openNew();
    else if (tab === "platforms") platformsSection?.openNew();
    else tagsSection?.openNew();
  }

  const NEW_LABEL: Record<Tab, string> = {
    games: "New game",
    collections: "New collection",
    platforms: "New platform",
    tags: "New tag",
  };
  const keys: Shortcut[] = $derived([{ key: "n", label: NEW_LABEL[tab], run: newInTab }]);

  const onChanged = () => void counts.load();
</script>

<View loads={[counts]} shortcuts={keys}>
  <section class="library" aria-label="Game library">
    <div class="stats">
      {#if counts.loading}
        {#each [0, 1, 2, 3] as i (i)}<Skeleton height="4rem" />{/each}
      {:else if counts.error !== null}
        <p class="error" role="alert">The counts did not load: {counts.error}</p>
      {:else}
        <Stat label="Total games" value={fmt(stats.total)} />
        <Stat label="Published" value={fmt(stats.published)} variant="success" />
        <Stat label="Drafts" value={fmt(stats.drafts)} variant="warning" />
        <Stat label="Collections" value={fmt(stats.collections)} />
      {/if}
    </div>
    <Button href={`${gamesHref}?create=1`}>New game</Button>
  </section>

  <Tabs items={TABS} bind:value={tab} ariaLabel="Games sections">
    {#snippet children(active)}
      {#key base}
        {#if active === "games"}
          <Games {api} mediaBase={`${base}/media`} {gamesHref} locale={context?.locale} {onChanged} />
        {:else if active === "collections"}
          <Collections bind:this={collectionsSection} {api} {onChanged} />
        {:else if active === "platforms"}
          <Platforms bind:this={platformsSection} {api} />
        {:else}
          <Tags bind:this={tagsSection} {api} />
        {/if}
      {/key}
    {/snippet}
  </Tabs>
</View>

<style>
  :host {
    display: block;
  }

  .library {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 1rem;
  }

  .stats {
    flex: 1 1 32rem;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
    gap: 0.75rem;
    min-width: 0;
  }

  .error {
    margin: 0;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-error));
  }
</style>
