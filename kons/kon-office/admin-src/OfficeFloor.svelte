<svelte:options
  customElement={{
    tag: "office-floor",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <office-floor>: the kon's "Desks" screen, one card per agent (Floor.svelte). The same agents as
  the room, as a list that reads well at any width and with a screen reader. See Root.svelte for
  the session, the language and the motion level.
-->
<script lang="ts">
  import Floor from "./Floor.svelte";
  import Root, { type ViewContext } from "./Root.svelte";

  let { context, params }: { context?: ViewContext; params?: unknown } = $props();
</script>

<Root {context}>
  {#snippet children(env)}
    <Floor {...env} />
  {/snippet}
</Root>

<style>
  :host {
    display: block;
  }
</style>
