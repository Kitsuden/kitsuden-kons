<!--
  What both of the kon's screens share around their content: the API base, the language and the
  motion level. OfficeRoom (<office-room>) and OfficeFloor (<office-floor>) are thin elements over it.

  The admin mounts an element with `context` ({ apiBase, theme, locale… }); every call goes out with
  the browser's cookies, so the viewer sees what their own session may see: an admin all of it, an
  editor the approvals and the live runs, nobody else anything (the kon's routes are team only).

  Language: `<html lang>`, followed while the page lives; `context.locale` when the page has none.
  Motion: the "calm" level (no ambient loops) unless the page set `data-tallao-motion="full"` on
  <html>; "reduce" there, or the system setting, stills everything. The level is copied onto a
  wrapper inside the shadow root, where tallao's `[data-tallao-motion]` rules can see it.
-->
<script lang="ts">
  import { motion } from "tallao/motion";
  import type { Snippet } from "svelte";

  import { createApi, type Api } from "./api";
  import Lang from "./Lang.svelte";
  import { langOf, words, type Lang as LangCode, type Words } from "./labels";
  import View from "./ui/View.svelte";

  export interface ViewContext {
    apiBase?: string;
    theme?: "light" | "dark";
    locale?: string;
  }

  export interface Env {
    api: Api;
    core: (path: string) => Promise<unknown | null>;
    officeBase: string;
    lang: LangCode;
    w: Words;
  }

  const { context, children }: { context?: ViewContext; children: Snippet<[Env]> } = $props();

  const base = $derived((context?.apiBase || "/api").replace(/\/+$/, ""));

  /** A read of a core or another kon's route: null when the viewer may not, or it is not there. */
  function coreOf(root: string) {
    return async (path: string): Promise<unknown | null> => {
      const res = await fetch(`${root}/${path}`, { credentials: "include" });
      if (res.status === 401 || res.status === 403 || res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
  }

  let pageLang = $state(typeof document === "undefined" ? "en" : document.documentElement.lang);
  $effect(() => {
    const observer = new MutationObserver(() => (pageLang = document.documentElement.lang));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
    return () => observer.disconnect();
  });
  // `<html lang>` first: it is what the panel shows. The host's `context.locale` defaults to "es"
  // whatever the panel's language (CustomViewHost in Kitsuden), so it only fills in a page without one.
  const lang = $derived(langOf(pageLang || context?.locale));

  const level = $derived(
    motion.level === "full" && document.documentElement.dataset.tallaoMotion !== "full" ? "calm" : motion.level
  );
</script>

{#key lang}
  <Lang {lang}>
    <div class="office" data-tallao-motion={level}>
      <View>
        {#key base}
          {@render children({
            api: createApi(() => `${base}/office`),
            core: coreOf(base),
            officeBase: `${base}/office`,
            lang,
            w: words[lang] as Words,
          })}
        {/key}
      </View>
    </div>
  </Lang>
{/key}
