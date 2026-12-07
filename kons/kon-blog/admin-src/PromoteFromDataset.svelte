<!--
  "From Dataset": draft a new post from a dataset entry. Three steps in one dialog: pick a dataset,
  pick an entry (searched and paged by the API), see what the post would get, and use it. The
  datasets are the core's (`/api/data-sets`); what an entry becomes is ./dataset.ts.

  The datasets load once per opening: an effect that reads the list it writes looped forever on an
  installation with no datasets (the core's lesson), so a plain flag guards it.
-->
<script lang="ts">
  import { Alert, Badge, Button, Dialog, EmptyState, SearchInput, Spinner } from "$lib/components";
  import { untrack } from "svelte";

  import type { Api } from "./api";
  import { transformEntryToPost, type Dataset, type DatasetEntry, type PostFromEntry } from "./dataset";
  import { message } from "./ui/load.svelte";

  const {
    api,
    open,
    onClose,
    onSelect,
  }: { api: Api; open: boolean; onClose: () => void; onSelect: (data: PostFromEntry) => void } = $props();

  type Step = "datasets" | "entries" | "preview";
  let step = $state<Step>("datasets");
  let loading = $state(false);
  let error = $state<string | null>(null);
  let search = $state("");
  let datasets = $state<Dataset[]>([]);
  let dataset = $state<Dataset | null>(null);
  let entries = $state<DatasetEntry[]>([]);
  let entry = $state<DatasetEntry | null>(null);
  let totalEntries = $state(0);
  let page = $state(1);
  const PER_PAGE = 20;
  /** A newer request replaces an older one: only the last answer is drawn. */
  let turn = 0;

  let tried = false;
  $effect(() => {
    if (!open) {
      tried = false;
      return;
    }
    if (tried) return;
    tried = true;
    untrack(() => void loadDatasets());
  });

  async function loadDatasets() {
    const mine = ++turn;
    loading = true;
    error = null;
    try {
      const r = await api.get<{ docs?: Dataset[] }>("data-sets", { limit: 100, search: search || undefined });
      if (mine === turn) datasets = r.docs ?? [];
    } catch (e) {
      if (mine === turn) error = message(e) || "Failed to load datasets. Please try again.";
    } finally {
      if (mine === turn) loading = false;
    }
  }

  async function loadEntries(id: string, to = 1) {
    const mine = ++turn;
    loading = true;
    error = null;
    page = to;
    try {
      const r = await api.get<{ docs?: DatasetEntry[]; totalDocs?: number }>(`data-sets/${encodeURIComponent(id)}/entries`, {
        limit: PER_PAGE,
        page: to,
        search: search || undefined,
      });
      if (mine !== turn) return;
      entries = r.docs ?? [];
      totalEntries = r.totalDocs ?? 0;
    } catch (e) {
      if (mine === turn) error = message(e) || "Failed to load entries. Please try again.";
    } finally {
      if (mine === turn) loading = false;
    }
  }

  function chooseDataset(d: Dataset) {
    dataset = d;
    step = "entries";
    search = "";
    void loadEntries(d.id, 1);
  }

  function chooseEntry(e: DatasetEntry) {
    entry = e;
    step = "preview";
  }

  const preview = $derived.by(() => {
    if (step !== "preview" || !entry || !dataset) return null;
    try {
      return transformEntryToPost(entry, dataset);
    } catch {
      return null;
    }
  });

  function confirm() {
    if (!entry || !dataset) {
      error = "Please select a dataset entry";
      return;
    }
    try {
      onSelect(transformEntryToPost(entry, dataset));
      close();
    } catch (e) {
      error = message(e) || "Failed to process entry data";
    }
  }

  function close() {
    turn++;
    step = "datasets";
    dataset = null;
    entry = null;
    search = "";
    page = 1;
    error = null;
    loading = false;
    onClose();
  }

  function back() {
    error = null;
    if (step === "entries") {
      step = "datasets";
      dataset = null;
      search = "";
    } else if (step === "preview") {
      step = "entries";
      entry = null;
    }
  }

  function runSearch() {
    if (step === "datasets") void loadDatasets();
    else if (step === "entries" && dataset) void loadEntries(dataset.id, 1);
  }

  const shownDatasets = $derived(
    search
      ? datasets.filter(
          (d) => d.name.toLowerCase().includes(search.toLowerCase()) || d.description?.toLowerCase().includes(search.toLowerCase())
        )
      : datasets
  );
  const totalPages = $derived(Math.ceil(totalEntries / PER_PAGE));

  const day = (s: string | undefined) => {
    if (!s) return "";
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  };
  const field = (e: DatasetEntry, ...keys: string[]) => {
    for (const k of keys) if (typeof e.data?.[k] === "string" && e.data[k]) return e.data[k] as string;
    return "";
  };

  const dialogTitle = $derived(
    step === "datasets" ? "New post from a dataset" : step === "entries" ? `Select from ${dataset?.name ?? ""}` : "Preview Content"
  );
</script>

<Dialog {open} title={dialogTitle} size="2xl" closeLabel="Close" onClose={close}>
  <div class="promote">
    <nav class="steps" aria-label="Steps">
      {#if step !== "datasets"}<Button variant="ghost" size="sm" onclick={back} disabled={loading}>← Back</Button>{/if}
      <ol>
        <li aria-current={step === "datasets" ? "step" : undefined}>Datasets</li>
        <li aria-current={step === "entries" ? "step" : undefined}>Entries</li>
        <li aria-current={step === "preview" ? "step" : undefined}>Preview</li>
      </ol>
    </nav>

    {#if step !== "preview"}
      <form
        role="search"
        onsubmit={(e) => {
          e.preventDefault();
          runSearch();
        }}
      >
        <SearchInput
          bind:value={search}
          placeholder={step === "datasets" ? "Search datasets..." : "Search entries..."}
          ariaLabel={step === "datasets" ? "Search datasets" : "Search entries"}
          onclear={runSearch}
          disabled={loading}
        />
      </form>
      <p class="meta">
        {#if step === "datasets"}
          {shownDatasets.length} dataset{shownDatasets.length !== 1 ? "s" : ""}
        {:else}
          {entries.length} of {totalEntries} entries{#if totalPages > 1}<span> · Page {page} of {totalPages}</span>{/if}
        {/if}
      </p>
    {/if}

    {#if error}
      <Alert variant="error">
        <p>{error}</p>
        <Button
          variant="ghost"
          size="sm"
          onclick={() => {
            error = null;
            runSearch();
          }}>Retry</Button
        >
      </Alert>
    {/if}

    <div class="body">
      {#if loading}
        <div class="loading"><Spinner size="lg" label="Loading" /></div>
      {:else if step === "datasets"}
        {#each shownDatasets as d (d.id)}
          <button type="button" class="choice" onclick={() => chooseDataset(d)}>
            <span class="choice-title">{d.name}</span>
            {#if d.description}<span class="choice-desc">{d.description}</span>{/if}
            <span class="choice-meta">{d.entryCount || 0} entries · Updated {day(d.updatedAt)}</span>
          </button>
        {/each}
        {#if shownDatasets.length === 0}
          <EmptyState
            size="sm"
            level={null}
            variant={search ? "no-results" : "empty"}
            title={search ? "No datasets match your search" : "No datasets available"}
          />
        {/if}
      {:else if step === "entries"}
        {#each entries as e (e.id)}
          <button type="button" class="choice" onclick={() => chooseEntry(e)}>
            <span class="choice-title">{field(e, "title", "name") || "Untitled"}</span>
            {#if field(e, "description", "summary")}<span class="choice-desc">{field(e, "description", "summary")}</span>{/if}
            <span class="choice-meta">
              {#if e.status}<Badge variant="secondary">{e.status}</Badge>{/if}
              {day(e.updatedAt)}
            </span>
          </button>
        {/each}
        {#if entries.length === 0}
          <EmptyState
            size="sm"
            level={null}
            variant={search ? "no-results" : "empty"}
            title={search ? "No entries match your search" : "No entries available"}
          />
        {/if}
        {#if totalPages > 1}
          <div class="pages">
            <Button variant="ghost" size="sm" disabled={page <= 1} onclick={() => dataset && loadEntries(dataset.id, page - 1)}>Previous</Button>
            <span>Page {page} of {totalPages}</span>
            <Button variant="ghost" size="sm" disabled={page >= totalPages} onclick={() => dataset && loadEntries(dataset.id, page + 1)}>Next</Button>
          </div>
        {/if}
      {:else if preview}
        <dl class="preview">
          <dt>Title</dt>
          <dd class="big">{preview.title}</dd>
          <dt>Excerpt</dt>
          <dd>{preview.excerpt}</dd>
          {#if preview.tags.length > 0}
            <dt>Tags ({preview.tags.length})</dt>
            <dd class="tags">
              {#each preview.tags.slice(0, 10) as tag (tag)}<Badge variant="secondary">{tag}</Badge>{/each}
              {#if preview.tags.length > 10}<Badge variant="secondary">+{preview.tags.length - 10} more</Badge>{/if}
            </dd>
          {/if}
          {#if preview.featuredImageId}
            <dt>Featured Image</dt>
            <dd><code>{preview.featuredImageId}</code></dd>
          {/if}
          <dt>Content Preview</dt>
          <dd>
            <pre>{preview.content.substring(0, 500)}{preview.content.length > 500 ? "..." : ""}</pre>
            <span class="meta">{preview.content.length} characters</span>
          </dd>
        </dl>
        <Alert variant="info">Source: {dataset?.name} → {entry?.id.substring(0, 8)}...</Alert>
      {/if}
    </div>
  </div>
  {#snippet footer()}
    <Button variant="ghost" onclick={close} disabled={loading}>Cancel</Button>
    {#if step === "preview"}<Button onclick={confirm} disabled={loading}>New post</Button>{/if}
  {/snippet}
</Dialog>

<style>
  .promote {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
  }
  .steps {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .steps ol {
    display: flex;
    gap: 1rem;
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }
  .steps li[aria-current] {
    color: rgb(var(--ta-accent));
    font-weight: 500;
  }
  .meta {
    margin: 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    max-height: 55vh;
    overflow-y: auto;
  }
  .loading {
    display: flex;
    justify-content: center;
    padding: 3rem 0;
  }
  .choice {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 0.75rem 1rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .choice:hover {
    border-color: rgb(var(--ta-accent) / 0.5);
  }
  .choice-title {
    font-weight: 500;
  }
  .choice-desc,
  .choice-meta {
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }
  .choice-meta {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: var(--kon-text-xs);
  }
  .pages {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    font-size: var(--kon-text-sm);
  }
  .preview {
    margin: 0;
  }
  .preview dt {
    margin-top: 0.75rem;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .preview dd {
    margin: 0.25rem 0 0;
  }
  .preview .big {
    font-size: var(--kon-text-lg);
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
  }
  pre {
    margin: 0;
    padding: 0.75rem;
    white-space: pre-wrap;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-md, 0.5rem);
    font-size: var(--kon-text-xs);
  }
</style>
