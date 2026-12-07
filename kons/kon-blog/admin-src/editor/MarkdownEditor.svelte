<!--
  Markdown mode: the text on the left, its preview on the right (one above the other on a narrow
  screen). The same `content` field as the Quick mode: switching modes loses nothing.

  The core's version was CodeMirror with a preview from `marked` + DOMPurify painted with
  `{@html}`. This view bundles no third-party packages, so the text is a plain monospace textarea
  and the preview is ../markdown.ts drawn by MarkdownView: the author's text is painted as text,
  never as HTML.

  Images pasted or dropped onto the text are handed to the container (`onUploadFiles`), which
  uploads them and inserts them back through `insertImage` at the cursor.
-->
<script lang="ts">
  import { Textarea } from "$lib/components";
  import { untrack } from "svelte";

  import { imagesOf } from "../media";
  import { parseMarkdown } from "../markdown";
  import MarkdownView from "./MarkdownView.svelte";

  const {
    value = "",
    onChange,
    onUploadFiles,
  }: {
    value?: string;
    onChange?: (value: string) => void;
    onUploadFiles?: (files: File[]) => void;
  } = $props();

  let ref = $state<HTMLTextAreaElement>();
  let text = $state(untrack(() => value));
  // The field follows the value it is given when THAT changes (a draft recovered, a dataset
  // entry): reading only `value` here, so typing is never undone by a stale one.
  $effect.pre(() => {
    const next = value;
    if (next !== untrack(() => text)) text = next;
  });

  // The preview is computed a moment after typing stops, not on every key.
  let shown = $state(untrack(() => value));
  $effect(() => {
    const current = text;
    const first = untrack(() => shown === "");
    const timer = setTimeout(() => (shown = current), first ? 0 : 250);
    return () => clearTimeout(timer);
  });
  const blocks = $derived(parseMarkdown(shown));

  /**
   * Where the cursor was when the library opened. Opening the modal takes the focus away, and
   * the image has to land where one was writing, not at the start of the post.
   */
  let savedPosition: number | null = null;

  export function rememberPosition() {
    savedPosition = ref?.selectionStart ?? text.length;
  }

  /** Inserts `![alt](url)` at the remembered cursor (or the end). */
  export function insertImage(url: string, alt = "") {
    const markdown = `![${alt}](${url})`;
    const pos = Math.min(savedPosition ?? ref?.selectionStart ?? text.length, text.length);
    text = text.slice(0, pos) + markdown + text.slice(pos);
    savedPosition = pos + markdown.length;
    onChange?.(text);
    requestAnimationFrame(() => {
      ref?.focus();
      ref?.setSelectionRange(pos + markdown.length, pos + markdown.length);
    });
  }

  function oninput(e: Event) {
    text = (e.currentTarget as HTMLTextAreaElement).value;
    onChange?.(text);
  }

  function onpaste(e: ClipboardEvent) {
    const images = imagesOf(e.clipboardData);
    // Text pastes as usual: only images are taken over.
    if (images.length === 0 || !onUploadFiles) return;
    e.preventDefault();
    rememberPosition();
    onUploadFiles(images);
  }

  let dragging = $state(false);
  function ondrop(e: DragEvent) {
    dragging = false;
    const images = imagesOf(e.dataTransfer);
    if (images.length === 0 || !onUploadFiles) return;
    e.preventDefault();
    onUploadFiles(images);
  }
  function ondragover(e: DragEvent) {
    // Without cancelling it the browser OPENS the dropped file and takes the post with it.
    if (!onUploadFiles) return;
    e.preventDefault();
    dragging = true;
  }
</script>

<div class="md-editor">
  <section class="pane" aria-label="Markdown">
    <h3 class="pane-title">Markdown</h3>
    <Textarea
      bind:ref
      value={text}
      {oninput}
      {onpaste}
      {ondrop}
      {ondragover}
      ondragleave={() => (dragging = false)}
      mono
      rows={20}
      class={dragging ? "md-input dragging" : "md-input"}
      aria-label="Content (Markdown)"
      spellcheck="false"
    />
  </section>
  <section class="pane preview" aria-label="Content Preview">
    <h3 class="pane-title">Content Preview</h3>
    <article class="md-preview">
      {#if text.trim()}
        <MarkdownView {blocks} />
      {:else}
        <p class="placeholder">Preview will appear here...</p>
      {/if}
    </article>
  </section>
</div>

<style>
  .md-editor {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
    overflow: hidden;
    min-height: 32rem;
  }
  .pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .pane + .pane {
    border-left: 1px solid rgb(var(--ta-border));
  }
  .pane-title {
    margin: 0;
    padding: 0.5rem 1rem;
    border-bottom: 1px solid rgb(var(--ta-border));
    font-size: var(--kon-text-xs);
    font-weight: 500;
    color: rgb(var(--ta-text-dim));
  }
  .pane :global(.md-input) {
    flex: 1;
    min-height: 30rem;
    border: 0;
    border-radius: 0;
    resize: vertical;
  }
  .pane :global(.md-input.dragging) {
    outline: 2px dashed rgb(var(--ta-accent));
    outline-offset: -4px;
  }
  .md-preview {
    flex: 1;
    overflow: auto;
    max-height: 40rem;
    padding: 1rem 1.25rem;
    font-size: var(--kon-text-md);
    line-height: 1.6;
  }
  .placeholder {
    color: rgb(var(--ta-text-dim));
    font-size: var(--kon-text-sm);
  }
  .md-preview :global(:is(h1, h2, h3, h4, h5, h6)) {
    margin: 1.25em 0 0.5em;
    line-height: 1.25;
    font-weight: 500;
  }
  .md-preview :global(h1) {
    font-size: var(--kon-text-xl);
  }
  .md-preview :global(h2) {
    font-size: var(--kon-text-lg);
  }
  .md-preview :global(:is(p, ul, ol, blockquote, pre, .table-wrap)) {
    margin: 0 0 1em;
  }
  .md-preview :global(blockquote) {
    padding-left: 1em;
    border-left: 3px solid rgb(var(--ta-border));
    color: rgb(var(--ta-text-dim));
  }
  .md-preview :global(pre) {
    padding: 0.75rem 1rem;
    overflow-x: auto;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-md, 0.5rem);
    background: rgb(var(--ta-text) / 0.04);
    font-size: var(--kon-text-sm);
  }
  .md-preview :global(a) {
    color: rgb(var(--ta-accent));
  }
  .md-preview :global(img) {
    max-width: 100%;
    border-radius: var(--ta-radius-lg);
  }
  .md-preview :global(li.task) {
    list-style: none;
  }
  .md-preview :global(table) {
    border-collapse: collapse;
  }
  .md-preview :global(:is(th, td)) {
    padding: 0.25rem 0.75rem;
    border: 1px solid rgb(var(--ta-border));
  }
  .md-preview :global(hr) {
    border: 0;
    border-top: 1px solid rgb(var(--ta-border));
  }
  @media (max-width: 720px) {
    .md-editor {
      grid-template-columns: minmax(0, 1fr);
    }
    .pane + .pane {
      border-left: 0;
      border-top: 1px solid rgb(var(--ta-border));
    }
  }
</style>
