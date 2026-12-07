<!--
  Choose (or upload) an image from the media library: the core's `/api/media`, with the browser's
  cookies. It does not decide what the image is for: it hands it to `onSelect`, and the editor puts
  it in the text or makes it the cover.

  The library loads when the dialog OPENS (most posts are written without touching an image), and
  the search runs on the SERVER: filtering the 50 loaded here would never find an older image.
-->
<script lang="ts">
  import { Alert, Button, Dialog, EmptyState, SearchInput, Spinner } from "$lib/components";
  import { untrack } from "svelte";

  import type { Api } from "./api";
  import { mediaUrl, uploadResult, type ChosenMedia, type UploadResponse } from "./media";
  import { message } from "./ui/load.svelte";

  const {
    api,
    apiBase,
    open,
    title = "Choose image",
    selectedId = null,
    onSelect,
    onClose,
  }: {
    api: Api;
    apiBase: string;
    open: boolean;
    title?: string;
    selectedId?: string | null;
    onSelect: (media: ChosenMedia) => void;
    onClose: () => void;
  } = $props();

  let media = $state<ChosenMedia[]>([]);
  let search = $state("");
  let searching = $state(false);
  let uploading = $state(false);
  let error = $state<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let fileInput = $state<HTMLInputElement>();

  $effect(() => {
    if (open) untrack(() => void load());
  });

  async function load() {
    searching = true;
    try {
      // Only images: the grid draws each item as an <img>.
      const r = await api.get<{ docs?: ChosenMedia[] }>("media", { limit: 50, type: "image", search: search.trim() || undefined });
      media = r.docs ?? [];
      error = null;
    } catch (e) {
      error = message(e) || "Could not load the library";
    } finally {
      searching = false;
    }
  }

  function onSearch(text: string) {
    search = text;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void load(), 250);
  }

  async function upload(files: FileList | null) {
    if (!files || files.length === 0) return;
    uploading = true;
    error = null;
    try {
      const form = new FormData();
      for (const f of Array.from(files)) form.append("files", f);
      const { uploaded, errors } = uploadResult(await api.post<UploadResponse>("media/upload", form));
      if (errors.length > 0) error = errors.join(" · ");
      // What was just uploaded is chosen directly: nobody should have to find it again.
      if (uploaded[0]) onSelect(uploaded[0]);
      await load();
    } catch (e) {
      error = message(e) || "Could not upload";
    } finally {
      uploading = false;
    }
  }
</script>

<Dialog {open} {title} size="lg" closeLabel="Close" {onClose}>
  <div class="picker">
    <div class="bar">
      <SearchInput class="grow" value={search} oninput={onSearch} placeholder="Search by file name…" ariaLabel="Search by file name" />
      {#if searching}<Spinner size="sm" label="Loading" />{/if}
      <Button variant="secondary" size="sm" loading={uploading} onclick={() => fileInput?.click()}>
        {uploading ? "Uploading…" : "Upload"}
      </Button>
      <input
        bind:this={fileInput}
        type="file"
        accept="image/*"
        multiple
        hidden
        tabindex="-1"
        aria-hidden="true"
        disabled={uploading}
        onchange={(e) => {
          void upload(e.currentTarget.files);
          e.currentTarget.value = "";
        }}
      />
    </div>

    {#if error}<Alert variant="error">{error}</Alert>{/if}

    {#if media.length === 0}
      {#if search.trim()}
        <EmptyState
          variant="no-results"
          size="sm"
          level={null}
          title={`No image matches «${search}»`}
          onClearFilters={() => onSearch("")}
          clearFiltersLabel="View all"
        />
      {:else if !searching}
        <EmptyState size="sm" level={null} title="No images yet" description="Use «Upload» above — no need to leave this screen." />
      {/if}
    {:else}
      <div class="grid">
        {#each media as item (item.id)}
          <button
            type="button"
            class="tile"
            class:chosen={selectedId === item.id}
            aria-pressed={selectedId === item.id}
            aria-label={item.alt || item.filename}
            onclick={() => onSelect(item)}
          >
            <img src={mediaUrl(item.url, apiBase)} alt="" loading="lazy" />
          </button>
        {/each}
      </div>
    {/if}
  </div>
</Dialog>

<style>
  .picker {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .bar :global(.grow) {
    flex: 1;
    min-width: 0;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(8rem, 1fr));
    gap: 0.75rem;
    max-height: 24rem;
    overflow-y: auto;
  }
  .tile {
    aspect-ratio: 1;
    padding: 0;
    overflow: hidden;
    border: 2px solid transparent;
    border-radius: var(--ta-radius-lg);
    background: rgb(var(--ta-text) / 0.04);
    cursor: pointer;
  }
  .tile.chosen {
    border-color: rgb(var(--ta-accent));
  }
  .tile img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
</style>
