<!--
  The welcome card's own picture (Plus and Pro): the same one the staff set with /welcome-image in
  Discord. The server checks it by its bytes, cuts it to the card's 720 × 240 and keeps it in private
  storage; the preview is read through the API with the admin's cookies, never from a public URL.
-->
<script lang="ts">
  import { untrack } from "svelte";

  import { Alert, Button, Field } from "$lib/components";

  import { useApi } from "../../context";
  import { message } from "../../ui/load.svelte";
  import { toast } from "../../ui/notify";

  const { guildId }: { guildId: string } = $props();
  const api = useApi();

  const MAX_BYTES = 1024 * 1024;
  const TYPES = ["image/png", "image/jpeg", "image/webp"];
  const path = () => `/guilds/${encodeURIComponent(guildId)}/cards/welcome-picture`;

  let preview = $state<string | null>(null);
  let file = $state<File | null>(null);
  let input = $state<HTMLInputElement | null>(null);
  let busy = $state(false);
  let error = $state<string | null>(null);

  function show(blob: Blob | null) {
    if (preview) URL.revokeObjectURL(preview);
    preview = blob ? URL.createObjectURL(blob) : null;
  }

  async function load() {
    error = null;
    try {
      show(await api.blob(path()));
    } catch (e) {
      error = message(e);
    }
  }

  $effect(() => {
    void guildId;
    untrack(load);
  });
  // The preview's object URL goes with the dialog.
  $effect(() => () => {
    if (preview) URL.revokeObjectURL(preview);
  });

  function pick(event: Event) {
    error = null;
    const chosen = (event.currentTarget as HTMLInputElement).files?.[0] ?? null;
    // The server checks again, by the bytes: this only spares a pointless upload.
    if (chosen && chosen.size > MAX_BYTES) error = "That picture is over 1 MB.";
    else if (chosen && chosen.type && !TYPES.includes(chosen.type)) error = "That file is not a PNG, JPEG or WebP picture.";
    file = error ? null : chosen;
  }

  async function upload() {
    if (!file) return;
    busy = true;
    error = null;
    try {
      const form = new FormData();
      form.append("file", file);
      await api.upload(path(), form);
      file = null;
      if (input) input.value = "";
      toast.success("Welcome card picture saved");
      await load();
    } catch (e) {
      error = message(e);
    } finally {
      busy = false;
    }
  }

  async function remove() {
    busy = true;
    error = null;
    try {
      await api.del(path());
      show(null);
      toast.success("Welcome card picture removed");
    } catch (e) {
      error = message(e);
    } finally {
      busy = false;
    }
  }
</script>

<section class="picture" aria-label="Card picture">
  <h3>Card picture</h3>
  <p class="quiet">
    Plus and Pro. A PNG, JPEG or WebP picture of 1 MB at most, cut to 720 × 240. The card shows it while
    “Card” and “Card picture from /welcome-image” are on.
  </p>
  {#if error}<Alert variant="error" title="Card picture">{error}</Alert>{/if}
  {#if preview}
    <img src={preview} alt="The welcome card's current background" width="360" height="120" />
  {:else}
    <p class="quiet">No picture yet: the card uses its gallery background or colour.</p>
  {/if}
  <Field label="New picture">
    <input bind:this={input} type="file" accept={TYPES.join(",")} onchange={pick} disabled={busy} />
  </Field>
  <div class="actions">
    <Button loading={busy} disabled={!file || busy} onclick={upload}>Upload</Button>
    {#if preview}<Button variant="ghost" disabled={busy} onclick={remove}>Remove</Button>{/if}
  </div>
</section>

<style>
  .picture {
    display: grid;
    gap: 0.75rem;
    padding-top: 1rem;
    border-top: 1px solid rgb(var(--ta-border));
  }

  h3 {
    margin: 0;
    font-size: var(--kon-text-md);
  }

  img {
    max-width: 100%;
    height: auto;
    border-radius: 0.5rem;
  }

  .actions {
    display: flex;
    gap: 0.5rem;
  }

  .quiet {
    margin: 0;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }
</style>
