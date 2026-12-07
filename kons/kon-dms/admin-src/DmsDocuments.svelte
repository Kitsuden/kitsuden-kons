<svelte:options
  customElement={{
    tag: "dms-documents",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <dms-documents>: the documents of the DMS, their folders, versions and approvals.

  Five sections behind tabs: the documents (filtered by folder, status, type and text), the
  templates, the folder tree, the caller's workflow notifications and the counts. A document opens
  in a side sheet with its details, content, versions and files, comments, diagrams, audit log and
  the documents that link to it.

  The admin mounts it with `context` ({ apiBase, theme, locale… }); calls go to the kon's REST
  routes (`/api/dms/...`) with the browser's cookies, so the kon decides who reads, edits, reviews,
  publishes or archives each document. The theme comes from the admin's `--kitsuden-*` variables
  through tallao's ThemeScope (ui/View.svelte), which also holds the Toaster the sections report to.
-->
<script lang="ts">
  import { Tabs, type TabItem } from "$lib/components";
  import { untrack } from "svelte";

  import { createApi } from "./api";
  import DocumentSheet from "./detail/DocumentSheet.svelte";
  import DocumentList from "./sections/DocumentList.svelte";
  import FolderNav from "./sections/FolderNav.svelte";
  import Folders from "./sections/Folders.svelte";
  import NewDocument from "./sections/NewDocument.svelte";
  import NewFolder from "./sections/NewFolder.svelte";
  import Notifications from "./sections/Notifications.svelte";
  import StatsSection from "./sections/Stats.svelte";
  import Totals from "./sections/Totals.svelte";
  import type { Folder, List, Notice, Stats } from "./types";
  import type { Shortcut } from "./ui/keys";
  import { createLoad } from "./ui/load.svelte";
  import View from "./ui/View.svelte";

  interface ViewContext {
    apiBase?: string;
    theme?: "light" | "dark";
    locale?: string;
  }

  let { context, params }: { context?: ViewContext; params?: unknown } = $props();

  const base = $derived(context?.apiBase || "/api");
  const api = createApi(() => `${base}/dms`);

  let section = $state("documents");
  let folder = $state<Folder | null>(null);
  let folders = $state<Folder[]>([]);
  let stats = $state<Stats | null>(null);
  let unread = $state(0);
  /** Goes up when the documents changed somewhere else (the sheet, a dialog): the list reloads. */
  let reload = $state(0);
  let creatingDocument = $state(false);
  let creatingFolder = $state(false);
  let openId = $state<string | null>(null);
  let sheetOpen = $state(false);

  const folderLoad = createLoad(async () => {
    folders = (await api.get<List<Folder>>("categories/tree")).docs ?? [];
  });
  const statsLoad = createLoad(async () => {
    stats = await api.get<Stats>("stats");
  });
  const unreadLoad = createLoad(async () => {
    const r = await api.get<List<Notice>>("notifications", { unreadOnly: "true", limit: 1 });
    unread = r.pagination?.total ?? r.docs?.length ?? 0;
  });

  // The host may set `context` before or after connecting, and again when the theme changes: the
  // sections load again only when the API base changes.
  $effect(() => {
    void base;
    untrack(() => {
      void folderLoad.load();
      void statsLoad.load();
      void unreadLoad.load();
    });
  });

  const listed = $derived(section === "documents" || section === "templates");

  const tabs = $derived<TabItem[]>([
    { id: "documents", label: "Documents" },
    { id: "templates", label: "Templates" },
    { id: "folders", label: "Folders" },
    { id: "notifications", label: "Notifications", count: unread || undefined },
    { id: "stats", label: "Statistics" },
  ]);

  const shortcuts = $derived<Shortcut[]>(
    listed
      ? [{ key: "n", label: "New document", run: () => (creatingDocument = true) }]
      : section === "folders"
        ? [{ key: "n", label: "New folder", run: () => (creatingFolder = true) }]
        : []
  );

  function open(id: string) {
    openId = id;
    sheetOpen = true;
  }

  /** A document was created, saved, archived or moved through the workflow. */
  function changed() {
    reload++;
    void statsLoad.load();
    void unreadLoad.load();
  }
</script>

<View loads={[folderLoad, statsLoad, unreadLoad]} {shortcuts}>
  {#key base}
    <Tabs items={tabs} bind:value={section} panels={false} ariaLabel="Document sections" />

    {#if listed}
      {#if stats}<Totals {stats} />{/if}
      <div class="split">
        <FolderNav load={folderLoad} {folders} bind:selected={folder} />
        <DocumentList
          {api}
          templates={section === "templates"}
          {folder}
          {reload}
          onOpen={open}
          onNew={() => (creatingDocument = true)}
          onChanged={changed}
        />
      </div>
    {:else if section === "folders"}
      <Folders load={folderLoad} {folders} onNew={() => (creatingFolder = true)} />
    {:else if section === "notifications"}
      <Notifications {api} onOpen={open} onChanged={() => void unreadLoad.load()} />
    {:else}
      <StatsSection {stats} load={statsLoad} />
    {/if}

    <NewDocument
      {api}
      bind:open={creatingDocument}
      {folders}
      folderId={folder?.id ?? ""}
      onCreated={(id) => {
        changed();
        open(id);
      }}
    />
    <NewFolder {api} bind:open={creatingFolder} {folders} onCreated={() => void folderLoad.load()} />
    <DocumentSheet {api} bind:open={sheetOpen} id={openId} {folders} onChanged={changed} onOpen={open} />
  {/key}
</View>

<style>
  :host {
    display: block;
  }

  /* The folder list beside the documents; one under the other on a narrow screen. */
  .split {
    display: grid;
    grid-template-columns: minmax(0, 15rem) minmax(0, 1fr);
    gap: 1rem;
    align-items: start;
    min-width: 0;
  }

  @media (max-width: 56rem) {
    .split {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
