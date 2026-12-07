<!--
  The side preview ("Preview" in the editor's header): the post as content, not as the published
  page, at desktop, tablet or phone width. Ported from the core's LivePreview, which wrote the
  title, the excerpt and the text into an iframe's HTML without escaping them (a title with
  markup ran as markup in it). Here every value is drawn as TEXT. The body is shown as written,
  line breaks kept, as the core's was.

  Blocks: the core drew them with the API's block renderer (`@kitsuden/shared`), HTML this view
  does not paint. They are listed by type and order, and the site renders them.
-->
<script lang="ts">
  import { ToggleGroup } from "$lib/components";

  const {
    title = "",
    content = "",
    excerpt = "",
    featuredImageUrl = "",
    status = "",
    blocks = [],
  }: {
    title?: string;
    content?: string;
    excerpt?: string;
    featuredImageUrl?: string;
    status?: string;
    blocks?: unknown[];
  } = $props();

  let viewport = $state("desktop");
  const WIDTH: Record<string, string> = { desktop: "100%", tablet: "768px", mobile: "375px" };

  const blockTypes = $derived(
    blocks.map((b) => (b && typeof b === "object" && typeof (b as { type?: unknown }).type === "string" ? (b as { type: string }).type : "block"))
  );
</script>

<section class="preview" aria-label="Post Preview">
  <div class="bar">
    <span class="label">Content Preview</span>
    <ToggleGroup
      bind:value={viewport}
      required
      size="sm"
      ariaLabel="Preview width"
      options={[
        { value: "desktop", label: "Desktop", ariaLabel: "Desktop view" },
        { value: "tablet", label: "Tablet", ariaLabel: "Tablet view" },
        { value: "mobile", label: "Mobile", ariaLabel: "Mobile view" },
      ]}
    />
  </div>
  <div class="canvas">
    <article class="page" style:width={WIDTH[viewport]}>
      {#if featuredImageUrl}<img class="cover" src={featuredImageUrl} alt="" />{/if}
      <h1>{title || "Untitled Post"}</h1>
      {#if status}<p class="meta">{status.charAt(0).toUpperCase() + status.slice(1)}</p>{/if}
      {#if excerpt}<p class="excerpt">{excerpt}</p>{/if}
      <div class="content">{content}</div>
      {#if blockTypes.length}
        <p class="blocks">{blockTypes.length} block{blockTypes.length === 1 ? "" : "s"} after the text ({blockTypes.join(", ")}): the site renders them.</p>
      {/if}
    </article>
  </div>
</section>

<style>
  .preview {
    display: flex;
    flex-direction: column;
    min-width: 0;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
    overflow: hidden;
  }
  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    border-bottom: 1px solid rgb(var(--ta-border));
  }
  .label {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .canvas {
    display: flex;
    justify-content: center;
    padding: 1rem;
    overflow: auto;
    max-height: 48rem;
  }
  .page {
    max-width: 100%;
    padding: 2rem 1rem;
    border-radius: var(--ta-radius-lg);
    /* A neutral page, like the core's: the site brings its own styles. */
    background: #fff;
    color: #1f2937;
    font-family: system-ui, sans-serif;
    line-height: 1.6;
  }
  .cover {
    width: 100%;
    height: 300px;
    object-fit: cover;
    border-radius: 12px;
    margin-bottom: 1.5rem;
  }
  h1 {
    margin: 0 0 0.75rem;
    font-size: 2rem;
    line-height: 1.2;
    color: #111827;
  }
  .meta {
    margin: 0 0 1.5rem;
    font-size: 0.875rem;
    color: #6b7280;
  }
  .excerpt {
    margin: 0 0 1.5rem;
    padding-bottom: 1.5rem;
    border-bottom: 1px solid #e5e7eb;
    font-size: 1.125rem;
    font-style: italic;
    color: #4b5563;
  }
  .content {
    font-size: 1.125rem;
    color: #374151;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .blocks {
    margin: 1rem 0 0;
    padding-left: 0.6rem;
    border-left: 3px solid #b9b9c6;
    font-size: 0.75rem;
    color: #6b6b7b;
  }
</style>
