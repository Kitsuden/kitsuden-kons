<!--
  tallao's own words (the lamps, the dialog's Close, the toasts) in the panel's language. tallao
  keeps them in Svelte context, read when a component starts: OfficeFloor remounts this with
  {#key lang} when the language changes.
-->
<script lang="ts">
  import { en, es, setLabels } from "$lib/i18n";
  import type { Snippet } from "svelte";

  import type { Lang } from "./labels";

  const { lang, children }: { lang: Lang; children: Snippet } = $props();

  // svelte-ignore state_referenced_locally
  setLabels(lang === "es" ? es : en);
</script>

{@render children()}
