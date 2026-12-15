<!-- The inline pieces of a markdown block (see ../markdown.ts), drawn as elements with their text as text. -->
<script lang="ts">
  import type { Inline } from "../markdown";
  import InlineView from "./InlineView.svelte";

  const { nodes }: { nodes: Inline[] } = $props();
</script>

{#each nodes as node, i (i)}
  {#if node.t === "text"}{node.v}{:else if node.t === "strong"}<strong><InlineView nodes={node.c} /></strong
    >{:else if node.t === "em"}<em><InlineView nodes={node.c} /></em
    >{:else if node.t === "del"}<del><InlineView nodes={node.c} /></del
    >{:else if node.t === "code"}<code>{node.v}</code
    >{:else if node.t === "link"}<a href={node.href} target="_blank" rel="noopener noreferrer nofollow"
      ><InlineView nodes={node.c} /></a
    >{:else if node.t === "img"}<img src={node.src} alt={node.alt} loading="lazy" referrerpolicy="no-referrer" />{:else if node.t === "br"}<br
    />{/if}
{/each}
