<!--
  A link that shows this post, unpublished, to someone without an account (a reviewer, a studio's
  press contact). The API shows the token ONCE and stores only its hash, so the link can be copied
  here and nowhere else afterwards: a lost link is replaced by a new one, which stops the old one.

  What it opens is the API's answer (`GET <apiBase>/blog/preview/<token>`). A site shows it with
  its own design when it has a preview page that reads that address.
-->
<script lang="ts">
  import { Alert, Button, Dialog, Field, Input, Select, Spinner } from "tallao";
  import { untrack } from "svelte";

  import { seg, type Api } from "./api";
  import { message } from "./ui/load.svelte";
  import { failed, toast } from "./ui/notify";

  const {
    api,
    apiBase,
    postId,
    open,
    onClose,
  }: {
    api: Api;
    apiBase: string;
    postId: string;
    open: boolean;
    onClose: () => void;
  } = $props();

  const DURATIONS = [
    { value: "24", label: "1 day" },
    { value: "72", label: "3 days" },
    { value: "168", label: "1 week" },
    { value: "720", label: "30 days" },
  ];

  let live = $state<{ active: boolean; expiresAt: string | null }>({ active: false, expiresAt: null });
  let hours = $state("72");
  let link = $state("");
  let loading = $state(false);
  let working = $state(false);
  let error = $state<string | null>(null);

  $effect(() => {
    if (open) untrack(() => void load());
  });

  async function load() {
    loading = true;
    link = "";
    try {
      live = await api.get(`blog/${seg(postId)}/preview-link`);
      error = null;
    } catch (e) {
      error = message(e) || "Could not read the preview link";
    } finally {
      loading = false;
    }
  }

  /** The address someone outside can open: absolute, because it is pasted somewhere else. */
  function absolute(path: string): string {
    const base = apiBase.replace(/\/$/, "");
    const rest = path.replace(/^\/api/, "");
    const url = `${base}${rest}`;
    return /^https?:\/\//.test(url) ? url : `${location.origin}${url}`;
  }

  async function create() {
    working = true;
    try {
      const made = await api.post<{ token: string; path: string; expiresAt: string }>(`blog/${seg(postId)}/preview-link`, {
        expiresInHours: Number(hours),
      });
      link = absolute(made.path);
      live = { active: true, expiresAt: made.expiresAt };
    } catch (e) {
      failed("Could not make the preview link", e);
    } finally {
      working = false;
    }
  }

  async function revoke() {
    working = true;
    try {
      await api.del(`blog/${seg(postId)}/preview-link`);
      link = "";
      live = { active: false, expiresAt: null };
      toast.success("Preview link revoked");
    } catch (e) {
      failed("Could not revoke the preview link", e);
    } finally {
      working = false;
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      toast.success("Link copied");
    } catch {
      toast.error("Could not copy", { description: "Select the link and copy it by hand." });
    }
  }
</script>

<Dialog {open} title="Preview link" closeLabel="Close" {onClose}>
  <div class="stack">
    <p class="dim">Anyone who holds the link can read this post, published or not, until it expires. They need no account.</p>
    {#if error}
      <Alert variant="error">{error}</Alert>
    {:else if loading}
      <div class="center"><Spinner label="Loading…" /></div>
    {:else}
      {#if link}
        <Field label="Link" hint="Copy it now: it is shown only once.">
          <span class="row">
            <Input value={link} readonly class="mono" aria-label="Preview link" />
            <Button size="sm" onclick={copy}>Copy</Button>
          </span>
        </Field>
      {/if}
      <p class="state">
        {#if live.active && live.expiresAt}
          A link is live until <strong>{new Date(live.expiresAt).toLocaleString()}</strong>.
          {#if !link}It cannot be shown again: make a new one, which stops the old one.{/if}
        {:else}
          This post has no live preview link.
        {/if}
      </p>
      <Field label="Valid for"><Select bind:value={hours} options={DURATIONS} /></Field>
    {/if}
  </div>
  {#snippet footer()}
    {#if live.active}
      <Button variant="danger-ghost" onclick={revoke} disabled={working}>Revoke</Button>
    {/if}
    <Button onclick={create} loading={working} disabled={working || loading}>{live.active ? "Make a new link" : "Make link"}</Button>
  {/snippet}
</Dialog>

<style>
  .stack {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .dim,
  .state {
    margin: 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .state {
    font-size: var(--kon-text-sm);
  }
  .center {
    display: flex;
    justify-content: center;
    padding: 1.5rem 0;
  }
  .row {
    display: flex;
    gap: 0.5rem;
  }
  .row :global(.mono) {
    flex: 1;
    min-width: 0;
    font-family: var(--ta-font-mono);
  }
</style>
