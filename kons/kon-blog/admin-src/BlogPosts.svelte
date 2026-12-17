<svelte:options
  customElement={{
    tag: "blog-posts",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <blog-posts>: every post of the blog (drafts, scheduled, published and archived) and the editor
  that opens one. The list and the editor live in the same element: opening a post swaps the list
  for the editor, and saving, deleting or "All posts" swap it back (the list reads the posts again).

  The admin mounts it with `context` ({ apiBase, theme, locale… }). Calls go with the browser's
  cookies to the kon's routes (`<apiBase>/blog`) and, for what the editor needs from elsewhere, to
  the core's media library, data sets and session and to kon-games' tags and games.
  `params.postId` (optional) opens that post directly.

  Keys: N opens a new post from the list; R reloads the list. The editor registers no load, so R
  does nothing there (reloading would throw away what is being written).
-->
<script lang="ts">
  import { untrack } from "svelte";

  import { createApi } from "./api";
  import PostEditor from "./PostEditor.svelte";
  import PostList from "./PostList.svelte";
  import View from "./ui/View.svelte";

  interface ViewContext {
    apiBase?: string;
    theme?: "light" | "dark";
    locale?: string;
  }

  let { context, params }: { context?: ViewContext; params?: { postId?: unknown } } = $props();

  const base = $derived(context?.apiBase || "/api");
  const api = createApi(() => base);

  type Screen = { kind: "list" } | { kind: "edit"; postId: string | null };
  let screen = $state<Screen>(
    untrack(() => (typeof params?.postId === "string" && params.postId ? { kind: "edit", postId: params.postId } : { kind: "list" }))
  );

  function open(postId: string | null) {
    screen = { kind: "edit", postId };
  }

  function toList() {
    screen = { kind: "list" };
  }

  const shortcuts = $derived(screen.kind === "list" ? [{ key: "n", label: "New post", run: () => open(null) }] : []);
</script>

<View {shortcuts}>
  {#key base}
    {#if screen.kind === "list"}
      <PostList {api} onOpen={open} />
    {:else}
      {#key screen.postId}
        <PostEditor {api} apiBase={base} postId={screen.postId} onDone={toList} onBack={toList} onOpen={open} />
      {/key}
    {/if}
  {/key}
</View>

<style>
  :host {
    display: block;
  }
</style>
