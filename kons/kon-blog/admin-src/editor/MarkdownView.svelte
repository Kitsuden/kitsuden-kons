<!--
  Markdown blocks (see ../markdown.ts) drawn as elements. Every piece of the author's text is
  painted as TEXT: no `{@html}`, so nothing written in a post can become markup in the admin.
-->
<script lang="ts">
  import type { Block } from "../markdown";
  import InlineView from "./InlineView.svelte";
  import MarkdownView from "./MarkdownView.svelte";

  const { blocks }: { blocks: Block[] } = $props();
</script>

{#each blocks as block, i (i)}
  {#if block.t === "h"}
    <svelte:element this={`h${block.level}`}><InlineView nodes={block.c} /></svelte:element>
  {:else if block.t === "p"}
    <p><InlineView nodes={block.c} /></p>
  {:else if block.t === "pre"}
    <pre data-lang={block.lang || undefined}><code>{block.v}</code></pre>
  {:else if block.t === "quote"}
    <blockquote><MarkdownView blocks={block.c} /></blockquote>
  {:else if block.t === "hr"}
    <hr />
  {:else if block.t === "ul" || block.t === "ol"}
    <svelte:element this={block.t} start={block.t === "ol" && block.start !== 1 ? block.start : undefined}>
      {#each block.items as item, k (k)}
        <li class={{ task: item.task !== null }}>
          {#if item.task !== null}<input type="checkbox" checked={item.task} disabled aria-label={item.task ? "Done" : "To do"} />{/if}
          {#if item.c.length === 1 && item.c[0].t === "p"}<InlineView nodes={item.c[0].c} />{:else}<MarkdownView blocks={item.c} />{/if}
        </li>
      {/each}
    </svelte:element>
  {:else if block.t === "table"}
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            {#each block.head as cell, k (k)}<th style:text-align={block.align[k] ?? undefined}><InlineView nodes={cell} /></th>{/each}
          </tr>
        </thead>
        <tbody>
          {#each block.rows as row, r (r)}
            <tr>
              {#each row as cell, k (k)}<td style:text-align={block.align[k] ?? undefined}><InlineView nodes={cell} /></td>{/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
{/each}
