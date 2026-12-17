<!--
  The versions of this post in other languages, and a button to start each one that is missing.

  Before, a translation was tied to its original by pasting the original's group id into a text
  field. Starting one here creates the draft (from this post's text, to translate over it) and
  ties both to the same group on the server. The editor is told the group (`onGrouped`), because
  its form still holds "no group" and its next save would send that back.
-->
<script lang="ts">
  import { Badge, Button, Spinner } from "tallao";
  import { onMount } from "svelte";

  import { ApiError, seg, type Api } from "./api";
  import { message } from "./ui/load.svelte";
  import { failed, toast } from "./ui/notify";

  interface Version {
    id: string;
    locale: string;
    slug: string;
    title: string;
    status: string;
    current: boolean;
  }

  const {
    api,
    postId,
    languages,
    onGrouped,
    onOpen,
  }: {
    api: Api;
    postId: string;
    languages: Array<{ value: string; label: string }>;
    /** The post now belongs to this translation group. */
    onGrouped: (groupId: string) => void;
    /** Open another post in the editor (asks first when this one has unsaved changes). */
    onOpen?: (postId: string) => void;
  } = $props();

  let versions = $state<Version[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let creating = $state<string | null>(null);

  const missing = $derived(languages.filter((l) => !versions.some((v) => v.locale === l.value)));
  const others = $derived(versions.filter((v) => !v.current));
  const label = (locale: string) => languages.find((l) => l.value === locale)?.label ?? locale;

  onMount(load);

  async function load() {
    try {
      const r = await api.get<{ docs?: Version[] }>(`blog/${seg(postId)}/translations`);
      versions = r.docs ?? [];
      error = null;
    } catch (e) {
      error = message(e) || "Could not load the translations";
    } finally {
      loading = false;
    }
  }

  async function start(locale: string) {
    creating = locale;
    try {
      const made = await api.post<{ id: string; translationGroupId: string | null }>(`blog/${seg(postId)}/translations`, { locale });
      if (made.translationGroupId) onGrouped(made.translationGroupId);
      toast.success(`${label(locale)} draft created`, { description: "It starts from this post's text." });
      await load();
    } catch (e) {
      // Someone made it meanwhile: show it instead of failing.
      if (e instanceof ApiError && e.status === 409) await load();
      failed(`Could not start the ${label(locale)} version`, e);
    } finally {
      creating = null;
    }
  }
</script>

{#if loading}
  <Spinner size="sm" label="Loading translations…" />
{:else if error}
  <p class="dim">{error}</p>
{:else}
  {#if others.length === 0}
    <p class="dim">This post has no translations yet.</p>
  {:else}
    <ul class="list">
      {#each others as version (version.id)}
        <li>
          <span class="what">
            <span class="name">{label(version.locale)} <Badge variant="secondary">{version.status}</Badge></span>
            <span class="dim">{version.title}</span>
          </span>
          {#if onOpen}
            <Button variant="ghost" size="sm" onclick={() => onOpen(version.id)}>Open</Button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if missing.length > 0}
    <div class="start">
      {#each missing as language (language.value)}
        <Button variant="soft" size="sm" loading={creating === language.value} disabled={creating !== null} onclick={() => start(language.value)}>
          Translate to {language.label}
        </Button>
      {/each}
    </div>
  {/if}
{/if}

<style>
  .dim {
    margin: 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin: 0 0 0.5rem;
    padding: 0;
    list-style: none;
  }
  .list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .what {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .name {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    font-size: var(--kon-text-sm);
  }
  .start {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.5rem;
  }
</style>
