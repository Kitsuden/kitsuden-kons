<svelte:options
  customElement={{
    tag: "office-room",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <office-room>: the kon's "Office" screen, the agents drawn in a pixel-art room (Room.svelte),
  live. See Root.svelte for the session, the language and the motion level.
-->
<script lang="ts">
  import Room from "./Room.svelte";
  import Root, { type ViewContext } from "./Root.svelte";

  let { context, params }: { context?: ViewContext; params?: unknown } = $props();
</script>

<Root {context}>
  {#snippet children(env)}
    <Room {...env} />
  {/snippet}
</Root>

<style>
  :host {
    display: block;
  }
</style>
