<!--
  A version's attached files: each one downloads through the kon (a short-lived signed link), and a
  version that can still change takes new ones. Both routes are admin-only in the kon's gates.
-->
<script lang="ts">
  import { Button, EmptyState } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { editable, formatBytes } from "../format";
  import type { DocFile, Version } from "../types";
  import Loadable from "../ui/Loadable.svelte";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";

  const { api, version, onUploaded }: { api: Api; version: Version; onUploaded: () => void } = $props();

  /** What the kon accepts (dms.routes.ts FILE_TYPES): nothing a browser would run. */
  const ACCEPT = [
    ".pdf",
    ".doc",
    ".docx",
    ".xls",
    ".xlsx",
    ".ppt",
    ".pptx",
    ".odt",
    ".ods",
    ".zip",
    ".txt",
    ".csv",
    ".md",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
  ].join(",");
  const MAX = 25 * 1024 * 1024;

  let files = $state<DocFile[]>([]);
  let uploading = $state(false);
  let picker = $state<HTMLInputElement>();

  const data = createLoad(async () => {
    files = (await api.get<{ files?: DocFile[] }>(`versions/${seg(version.id)}`, { files: "true" })).files ?? [];
  });

  $effect(() => {
    untrack(data.load);
  });

  const canUpload = $derived(editable(version.status));

  async function upload(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > MAX) {
      toast.error(`"${file.name}" is larger than 25 MB`);
      input.value = "";
      return;
    }
    uploading = true;
    try {
      const saved = await api.upload<DocFile>(`versions/${seg(version.id)}/files`, file);
      toast.success(`"${saved.filename}" attached to v${version.versionNumber}`);
      await data.load();
      onUploaded();
    } catch (err) {
      failed(`Could not upload "${file.name}"`, err);
    } finally {
      uploading = false;
      input.value = "";
    }
  }
</script>

<div class="files">
  <Loadable load={data} lines={2} errorTitle="Could not load the files">
    {#if files.length}
      <ul>
        {#each files as f (f.id)}
          <li>
            <a href={api.href(`files/${seg(f.id)}/download`)} target="_blank" rel="noopener">{f.filename}</a>
            <span class="meta">{f.mimeType} · {formatBytes(f.sizeBytes)}</span>
          </li>
        {/each}
      </ul>
    {:else}
      <EmptyState size="sm" level={null} title="No files on this version" />
    {/if}
  </Loadable>
  {#if canUpload}
    <div class="upload">
      <input
        bind:this={picker}
        class="picker"
        type="file"
        accept={ACCEPT}
        tabindex="-1"
        aria-hidden="true"
        onchange={upload}
        disabled={uploading}
      />
      <Button
        variant="secondary"
        size="sm"
        loading={uploading}
        ariaLabel={`Attach a file to v${version.versionNumber}`}
        onclick={() => picker?.click()}
      >
        Attach a file
      </Button>
      <span class="meta">PDF, Office, text, CSV, ZIP or images, up to 25 MB.</span>
    </div>
  {:else}
    <p class="meta">Files are attached to a draft, or to a version sent back with changes.</p>
  {/if}
</div>

<style>
  .files {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin-top: 0.5rem;
    padding: 0.75rem;
    border-radius: var(--ta-radius-sm);
    background: rgb(var(--ta-text) / 0.03);
  }

  ul {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  li {
    display: flex;
    flex-wrap: wrap;
    gap: 0 0.75rem;
    overflow-wrap: anywhere;
  }

  a {
    color: rgb(var(--ta-accent));
  }

  .upload {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  /* The native picker is out of sight and out of the tab order: the button opens it. */
  .picker {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    overflow: hidden;
  }

  .meta {
    margin: 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
</style>
