<svelte:options
  customElement={{
    tag: "vlkr-connection",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <vlkr-connection>: where vlkr is and its key, set here instead of in environment variables.

  The key is write-only: the page says whether one is set and where it comes from (this panel or
  the server's VLKR_API_KEY), never the key. It is stored sealed with the installation's secrets key.
  Results come back because the kon follows its own jobs; the webhook is an option for a vlkr that
  takes long or lives far away, and the kon makes its secret itself. The retention is sent with each
  job, so vlkr needs no setting for it.

  The admin mounts it with `context` ({ apiBase, theme, locale… }); calls use the browser's cookies.
-->
<script lang="ts">
  import { untrack } from "svelte";

  import { Alert, Badge, Button, Field, Input, SaveBar } from "$lib/components";

  import { createApi } from "./api";
  import Loadable from "./ui/Loadable.svelte";
  import { createLoad } from "./ui/load.svelte";
  import { failed, toast } from "./ui/notify";
  import Panel from "./ui/Panel.svelte";
  import View from "./ui/View.svelte";

  interface ViewContext {
    apiBase?: string;
    theme?: "light" | "dark";
    locale?: string;
  }

  interface Connection {
    url: string;
    urlSource: "settings" | "env" | "default";
    keySet: boolean;
    keySource: "settings" | "env" | "none";
    webhook: { enabled: boolean; source: "settings" | "env" | "off"; url: string | null; customUrl: string | null };
    inputRetentionDays: number;
    secretsKey: boolean;
    migrated: boolean;
  }

  interface Check {
    reachable: boolean;
    status: string | null;
    keyAccepted: boolean | null;
    problem: string | null;
  }

  // `params` is passed by the admin too; this view has no use for it.
  let { context }: { context?: ViewContext; params?: unknown } = $props();

  const api = createApi(() => context?.apiBase || "/api");

  let info = $state<Connection | null>(null);
  let check = $state<Check | null>(null);
  let checking = $state(false);
  let saving = $state(false);
  let error = $state("");

  // The form. The key field starts empty: typing replaces it, "Remove" clears it.
  let url = $state("");
  let apiKey = $state("");
  let removeKey = $state(false);
  let webhookEnabled = $state(false);
  let callbackUrl = $state("");
  let retention = $state("30");

  const SOURCES: Record<string, string> = {
    settings: "set here",
    env: "server environment",
    default: "default",
    none: "none",
    off: "off",
  };

  function paint() {
    if (!info) return;
    url = info.urlSource === "settings" ? info.url : "";
    apiKey = "";
    removeKey = false;
    webhookEnabled = info.webhook.enabled;
    callbackUrl = info.webhook.customUrl ?? "";
    retention = String(info.inputRetentionDays);
    error = "";
  }

  const data = createLoad(async () => {
    info = await api.get<Connection>("/vlkr/connection");
    paint();
  });

  let loadedBase: string | null = null;
  $effect(() => {
    const base = context?.apiBase || "/api";
    if (base === loadedBase) return;
    loadedBase = base;
    untrack(data.load);
  });

  const savedUrl = $derived(info?.urlSource === "settings" ? info.url : "");
  const retentionValue = $derived(Number.parseInt(retention, 10));
  const retentionBad = $derived(!Number.isInteger(retentionValue) || retentionValue < 0 || retentionValue > 3650);
  const urlChanged = $derived(Boolean(info) && url.trim().replace(/\/+$/, "") !== savedUrl);
  const dirty = $derived(
    Boolean(info) &&
      (urlChanged ||
        apiKey.trim() !== "" ||
        removeKey ||
        webhookEnabled !== info!.webhook.enabled ||
        callbackUrl.trim() !== (info!.webhook.customUrl ?? "") ||
        (!retentionBad && retentionValue !== info!.inputRetentionDays))
  );
  // A stored key never travels to a new address unasked: the server refuses it too.
  const needsKey = $derived(urlChanged && info?.keySource === "settings" && apiKey.trim() === "" && !removeKey);

  async function save() {
    if (!info || saving || retentionBad) return;
    if (needsKey) {
      error = "Changing vlkr's address needs its key again.";
      return;
    }
    const body: Record<string, unknown> = {};
    if (urlChanged) body.url = url.trim() || null;
    if (apiKey.trim()) body.apiKey = apiKey.trim();
    else if (removeKey) body.apiKey = null;
    if (webhookEnabled !== info.webhook.enabled) body.webhookEnabled = webhookEnabled;
    if (callbackUrl.trim() !== (info.webhook.customUrl ?? "")) body.callbackUrl = callbackUrl.trim() || null;
    if (retentionValue !== info.inputRetentionDays) body.inputRetentionDays = retentionValue;
    saving = true;
    error = "";
    try {
      info = await api.put<Connection>("/vlkr/connection", body);
      paint();
      check = null;
      toast.success("Connection saved");
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      failed("Could not save the connection", e);
    } finally {
      saving = false;
    }
  }

  async function tryIt() {
    if (checking) return;
    checking = true;
    try {
      check = await api.post<Check>("/vlkr/connection/check", {});
      if (check.reachable && check.keyAccepted !== false) toast.success("vlkr answered");
    } catch (e) {
      failed("Could not try the connection", e);
    } finally {
      checking = false;
    }
  }
</script>

<View>
  <Panel title="vlkr" description="Where vlkr is and its key. Nothing to set in environment variables.">
    {#snippet status()}
      {#if check}
        <Badge variant={check.reachable && check.keyAccepted !== false ? "success" : "error"}>
          {check.reachable ? (check.keyAccepted === false ? "Key refused" : "Connected") : "Not reachable"}
        </Badge>
      {/if}
    {/snippet}
    {#snippet actions()}
      <Button variant="secondary" onclick={tryIt} loading={checking} disabled={checking || dirty}>Try connection</Button>
    {/snippet}
    {#snippet footer()}
      <SaveBar
        sticky={false}
        savedText="No unsaved changes"
        {dirty}
        {saving}
        error={error || undefined}
        cancelLabel="Discard"
        ariaLabel="Save the connection to vlkr"
        onSave={save}
        onCancel={dirty ? paint : undefined}
      />
    {/snippet}

    <Loadable load={data}>
      {#if info}
        {#if !info.migrated}
          <Alert variant="warning" title="The kon is not migrated">Run kon-vlkr's migrations to save the connection here.</Alert>
        {/if}
        {#if !info.secretsKey}
          <Alert variant="warning" title="No secrets key">
            This Kitsuden has no KITSUDEN_SECRETS_KEY, so a key cannot be stored here. The address can.
          </Alert>
        {/if}
        {#if check && check.problem}
          <Alert variant="error" title="vlkr did not accept the connection">{check.problem}</Alert>
        {/if}

        <form
          class="grid"
          aria-label="Connection to vlkr"
          onsubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <Field label="Address">
            <Input bind:value={url} placeholder={info.urlSource === "settings" ? "" : info.url} autocomplete="off" spellcheck="false" />
          </Field>
          <p class="hint">
            In use: <code>{info.url}</code> ({SOURCES[info.urlSource]}). Empty uses the server's VLKR_URL, else
            <code>http://vlkr:8015</code>.
          </p>

          <Field label="API key" error={needsKey ? "Give the key again for the new address" : undefined}>
            <Input
              bind:value={apiKey}
              type="password"
              autocomplete="new-password"
              placeholder={info.keySet ? "•••••••• (stored; type to replace)" : "One of vlkr's VLKR_API_KEYS"}
              disabled={!info.secretsKey || removeKey}
            />
          </Field>
          <p class="hint">
            {#if info.keySet}
              A key is set ({SOURCES[info.keySource]}). It is never shown.
            {:else}
              No key: vlkr on this machine's network may not need one.
            {/if}
            {#if info.keySource === "settings"}
              <label class="check"><input type="checkbox" bind:checked={removeKey} /> Remove the stored key</label>
            {/if}
          </p>

          <Field label="Keep originals in vlkr (days)" error={retentionBad ? "From 0 to 3650" : undefined}>
            <Input bind:value={retention} inputmode="numeric" autocomplete="off" />
          </Field>
          <p class="hint">
            vlkr deletes the photo or PDF this many days after the job's last activity (read or corrected) and keeps the result. 0 leaves it to vlkr.
            The original still stays in koe under its own retention.
          </p>
        </form>
      {/if}
    </Loadable>
  </Panel>

  <Panel
    title="Results"
    description="The kon follows the documents it sends, so results arrive within seconds with no webhook."
  >
    {#snippet status()}
      {#if info}
        <Badge variant={info.webhook.source === "off" ? "secondary" : "info"}>
          {info.webhook.source === "off" ? "Following jobs" : "Webhook on"}
        </Badge>
      {/if}
    {/snippet}

    <Loadable load={data}>
      {#if info}
        <form class="grid" aria-label="Webhook" onsubmit={(e) => e.preventDefault()}>
          <label class="check">
            <input type="checkbox" bind:checked={webhookEnabled} disabled={!info.secretsKey} />
            vlkr calls Kitsuden back when a document is done or corrected
          </label>
          <p class="hint">
            Only worth it when vlkr takes minutes (GPU or vision tiers) or corrections are made in vlkr's own Studio. The
            kon makes the secret and sends it with each job; vlkr only has to allow this host in
            VLKR_WEBHOOK_ALLOWED_HOSTS.
            {#if info.webhook.source === "env"}Now on through the server's VLKR_CALLBACK_URL.{/if}
          </p>
          {#if webhookEnabled}
            <Field label="Callback address">
              <Input bind:value={callbackUrl} placeholder={info.webhook.url ?? ""} autocomplete="off" spellcheck="false" />
            </Field>
            <p class="hint">Empty uses <code>{info.webhook.url ?? "the site's address + /api/vlkr/webhook"}</code>.</p>
          {/if}
        </form>
      {/if}
    </Loadable>
  </Panel>
</View>

<style>
  .grid {
    display: grid;
    gap: 0.5rem;
    max-width: 40rem;
  }
  .hint {
    margin: -0.25rem 0 0.75rem;
    font-size: 0.8125rem;
    color: rgb(var(--ta-muted-foreground, 120 120 120));
  }
  .check {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-top: 0.25rem;
  }
  code {
    font-size: 0.8125rem;
  }
</style>
