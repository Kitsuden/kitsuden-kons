<!--
  The content of the version being edited (the newest draft, or one sent back with changes), with
  [[CODE]] wiki links suggested while typing, and the published version beside it. A published
  version does not change: "New version" keeps what is in the editor as a new draft.

  The preview draws the published HTML in a sandboxed frame (no scripts, no forms, no access to the
  admin): it is content an author wrote, never put into the admin's own page.
-->
<script lang="ts">
  import { Alert, Badge, Button, Field, Input, Select, Textarea } from "$lib/components";
  import { tick, untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { CHANGE_TYPES, CONTENT_FORMATS, editable, versionStatusLabel } from "../format";
  import type { DocDetail, DocRow, Version } from "../types";
  import { message } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";

  let {
    api,
    doc,
    version,
    content = $bindable(""),
    format = $bindable("markdown"),
    dirty,
    onSaved,
    onRevert,
    createVersion,
  }: {
    api: Api;
    doc: DocDetail;
    version: Version | null;
    content?: string;
    format?: string;
    dirty: boolean;
    onSaved: () => void;
    onRevert: () => void;
    createVersion: (changeType: string, changelog: string) => Promise<boolean>;
  } = $props();

  let saving = $state(false);
  let creating = $state(false);
  let changelog = $state("");
  let changeType = $state("minor");
  let editor = $state<HTMLTextAreaElement>();

  let suggestions = $state<DocRow[]>([]);
  let caret = 0;
  let asked = 0;

  let preview = $state<{ content: string; contentFormat: string } | null>(null);
  let previewNote = $state("Loading the published version…");

  async function loadPreview() {
    try {
      const r = await api.get<{ content?: string; contentFormat?: string }>(`render/${seg(doc.slug)}`);
      preview = { content: r.content ?? "", contentFormat: r.contentFormat ?? "markdown" };
    } catch (e) {
      preview = null;
      previewNote = message(e);
    }
  }

  $effect(() => {
    untrack(loadPreview);
  });

  const canEdit = $derived(!!version && editable(version.status));

  async function save() {
    if (!version) return;
    saving = true;
    try {
      await api.patch(`versions/${seg(version.id)}`, { content, contentFormat: format });
      toast.success("Content saved");
      onSaved();
    } catch (e) {
      failed("Could not save the content", e);
    } finally {
      saving = false;
    }
  }

  async function newVersion() {
    if (!changelog.trim()) return;
    creating = true;
    if (await createVersion(changeType, changelog.trim())) {
      changelog = "";
      changeType = "minor";
    }
    creating = false;
  }

  /** Puts text at the caret (or at the end) and leaves the caret after it. */
  async function insert(text: string) {
    const start = editor?.selectionStart ?? content.length;
    const end = editor?.selectionEnd ?? content.length;
    content = content.slice(0, start) + text + content.slice(end);
    await tick();
    if (editor) {
      editor.focus();
      editor.selectionStart = editor.selectionEnd = start + text.length;
    }
  }

  // "[[" followed by at least two characters asks the kon for documents to link to.
  async function onEditorInput(e: Event) {
    const ta = e.currentTarget as HTMLTextAreaElement;
    caret = ta.selectionStart;
    const match = ta.value.slice(0, caret).match(/\[\[([^\]\n]*)$/);
    const q = match?.[1]?.trim() ?? "";
    if (!match || q.startsWith("diagram:") || q.length < 2) {
      suggestions = [];
      return;
    }
    const mine = ++asked;
    try {
      const r = await api.get<{ documents?: DocRow[] }>("search", { q, limit: 8 });
      if (mine === asked) suggestions = r.documents ?? [];
    } catch {
      if (mine === asked) suggestions = [];
    }
  }

  async function link(target: DocRow) {
    const before = content.slice(0, caret).replace(/\[\[[^\]\n]*$/, `[[${target.code}]]`);
    content = before + content.slice(caret);
    suggestions = [];
    await tick();
    if (editor) {
      editor.focus();
      editor.selectionStart = editor.selectionEnd = before.length;
    }
  }
</script>

<div class="content">
  {#if version}
    <p class="lead">
      Editing <code>v{version.versionNumber}</code>
      <Badge size="sm">{versionStatusLabel(version.status)}</Badge>
      {#if !canEdit}— a {versionStatusLabel(version.status).toLowerCase()} version does not change: save what you write as a new version.{/if}
    </p>
  {:else}
    <Alert variant="info">This document has no version yet: write its content and create the first version below.</Alert>
  {/if}

  <div class="bar">
    <Select width="auto" aria-label="Content format" bind:value={format} options={CONTENT_FORMATS} />
    <Button variant="secondary" size="sm" onclick={() => insert("[[diagram:DIAGRAM-ID]]")}>Insert diagram</Button>
    <Button variant="secondary" size="sm" onclick={() => insert("[[")}>Wiki link</Button>
    <span class="grow"></span>
    {#if dirty}<Button variant="ghost" size="sm" onclick={onRevert}>Discard</Button>{/if}
    <Button size="sm" loading={saving} disabled={!canEdit || !dirty} onclick={save}>Save content</Button>
  </div>

  <div class="panes">
    <div class="editor">
      <Textarea
        bind:ref={editor}
        bind:value={content}
        mono
        rows={18}
        aria-label="Content"
        placeholder="Write the content here. [[CODE]] links another document; [[diagram:id]] embeds a diagram."
        oninput={onEditorInput}
      />
      {#if suggestions.length}
        <div class="suggest" role="listbox" aria-label="Documents to link">
          {#each suggestions as s (s.id)}
            <button type="button" role="option" aria-selected="false" onclick={() => link(s)}>
              <code>{s.code}</code> <span>{s.title}</span>
            </button>
          {/each}
        </div>
      {/if}
    </div>
    <section class="preview" aria-label="Published version">
      <h3>Published version</h3>
      {#if preview && preview.contentFormat === "html"}
        <iframe title="Published version of {doc.title}" sandbox="" srcdoc={preview.content}></iframe>
      {:else if preview}
        <pre>{preview.content}</pre>
      {:else}
        <p class="note">{previewNote}</p>
      {/if}
    </section>
  </div>

  <form
    class="version"
    aria-label="New version"
    onsubmit={(e) => {
      e.preventDefault();
      void newVersion();
    }}
  >
    <Field label="Changelog for this edit" class="changelog">
      <Input bind:value={changelog} maxlength={5000} placeholder="What changed" />
    </Field>
    <Field label="Change type">
      <Select bind:value={changeType} options={CHANGE_TYPES} />
    </Field>
    <Button type="submit" loading={creating} disabled={!changelog.trim()}>New version</Button>
  </form>
</div>

<style>
  .content {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
  }

  .lead {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.375rem;
    margin: 0;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .grow {
    flex: 1 1 auto;
  }

  .panes {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
    gap: 0.75rem;
    min-width: 0;
  }

  .editor {
    position: relative;
    min-width: 0;
  }

  .suggest {
    position: absolute;
    left: 0.75rem;
    bottom: 0.75rem;
    z-index: 5;
    display: flex;
    flex-direction: column;
    width: min(18rem, calc(100% - 1.5rem));
    max-height: 12rem;
    overflow-y: auto;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
    background: rgb(var(--ta-elevated));
    box-shadow: 0 12px 32px -12px rgb(0 0 0 / 0.5);
  }

  .suggest button {
    display: flex;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    border: 0;
    background: none;
    color: rgb(var(--ta-text));
    font: inherit;
    font-size: var(--kon-text-sm);
    text-align: left;
    cursor: pointer;
  }

  .suggest button:hover {
    background: rgb(var(--ta-text) / 0.06);
  }

  .suggest span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .preview {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    min-width: 0;
    padding: 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
  }

  .preview h3 {
    margin: 0;
  }

  iframe {
    width: 100%;
    min-height: 22rem;
    border: 0;
    border-radius: var(--ta-radius-sm);
    background: #fff;
  }

  pre {
    margin: 0;
    max-height: 26rem;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: var(--ta-font-mono);
    font-size: var(--kon-text-xs);
  }

  .note {
    margin: 0;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .version {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 0.5rem 0.75rem;
    padding-top: 0.75rem;
    border-top: 1px solid rgb(var(--ta-border));
  }

  .version :global(.changelog) {
    flex: 1 1 14rem;
  }
</style>
