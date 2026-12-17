<svelte:options
  customElement={{
    tag: "koe-baileys-admin",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <koe-baileys-admin>: pair WhatsApp numbers by QR for koe.

  A number is a koe channel of kind `whatsapp-web` (created here through koe's own API, so koe keeps its
  rows) plus a WhatsApp Web session in the sidecar. Adding one creates the channel and shows the QR at
  once; the QR refreshes every few seconds until the phone scans it. A phone that cannot scan types a
  pairing code instead. Unlinking logs the session out; removing also deletes the koe channel with its
  conversations.

  The warning stays on top on purpose: this is an unofficial client and the number can be banned.
-->
<script lang="ts">
  import { untrack } from "svelte";

  import { Alert, Badge, Button, DataTable, Dialog, Field, Input, type DataColumn } from "tallao";

  import { createApi } from "./api";
  import { CANCEL, CLOSE } from "./ui/labels";
  import { confirmDialog } from "./ui/confirm.svelte";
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

  interface Channel {
    id: string;
    kind: string;
    name: string;
    externalId: string;
    display: string | null;
    status: "active" | "disabled" | "error";
    statusDetail: string | null;
  }

  interface Status {
    configured: boolean;
    reachable: boolean;
    sessions?: number | null;
    version?: string | null;
    error?: string;
  }

  interface Session {
    status: "new" | "qr" | "connecting" | "open" | "logged_out" | "closed";
    qr?: string | null;
    phone?: string | null;
    name?: string | null;
    detail?: string | null;
  }

  let { context }: { context?: ViewContext; params?: unknown } = $props();
  const base = $derived(context?.apiBase || "/api");
  // Paths below are relative ("koe/channels"): the base ends with a slash.
  const api = createApi(() => `${base.replace(/\/+$/, "")}/`);

  let sidecar = $state<Status | null>(null);
  let numbers = $state<Channel[]>([]);

  const statusLoad = createLoad(async () => {
    sidecar = (await api.get<{ data: Status }>("koe-baileys/status")).data;
  });
  const numbersLoad = createLoad(async () => {
    const all = (await api.get<{ data: Channel[] }>("koe/channels")).data ?? [];
    numbers = all.filter((c) => c.kind === "whatsapp-web");
  });

  $effect(() => {
    void base;
    untrack(() => {
      void statusLoad.load();
      void numbersLoad.load();
    });
  });

  // ── Adding a number and pairing it ────────────────────────────────────────

  let addOpen = $state(false);
  let newName = $state("");
  let adding = $state(false);

  let pairing = $state<Channel | null>(null);
  let pairOpen = $state(false);
  let session = $state<Session | null>(null);
  let pairError = $state("");
  let codePhone = $state("");
  let code = $state("");
  let asking = $state(false);
  let timer: ReturnType<typeof setInterval> | null = null;

  const seg = encodeURIComponent;

  async function add() {
    if (!newName.trim()) return;
    adding = true;
    try {
      const created = (await api.post<{ data: Channel }>("koe/channels", { kind: "whatsapp-web", name: newName.trim() })).data;
      addOpen = false;
      newName = "";
      await numbersLoad.load();
      await pair(created);
    } catch (e) {
      failed("Could not add the number", e);
    } finally {
      adding = false;
    }
  }

  function stopPolling() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  async function poll() {
    if (!pairing) return;
    try {
      session = (await api.get<{ data: Session }>(`koe-baileys/sessions/${seg(pairing.externalId)}`)).data;
      pairError = "";
      if (session.status === "open") {
        stopPolling();
        toast.success(`"${pairing.name}" is linked`, { description: session.phone ? `+${session.phone}` : undefined });
        pairOpen = false;
        await numbersLoad.load();
      }
    } catch (e) {
      pairError = e instanceof Error ? e.message : String(e);
    }
  }

  async function pair(c: Channel) {
    pairing = c;
    session = null;
    code = "";
    codePhone = "";
    pairError = "";
    pairOpen = true;
    try {
      session = (await api.post<{ data: Session }>(`koe-baileys/sessions/${seg(c.externalId)}/start`, {})).data;
    } catch (e) {
      pairError = e instanceof Error ? e.message : String(e);
      return;
    }
    stopPolling();
    timer = setInterval(() => void poll(), 3000);
  }

  async function askCode() {
    if (!pairing || !codePhone.trim()) return;
    asking = true;
    try {
      code = (await api.post<{ data: { code: string } }>(`koe-baileys/sessions/${seg(pairing.externalId)}/pairing-code`, { phone: codePhone.trim() })).data.code;
    } catch (e) {
      failed("Could not get a pairing code", e);
    } finally {
      asking = false;
    }
  }

  $effect(() => {
    if (!pairOpen) stopPolling();
  });

  async function unlink(c: Channel) {
    const ok = await confirmDialog({
      title: `Unlink "${c.name}"?`,
      description: "The number is logged out of WhatsApp Web here. The koe channel and its conversations stay; pair it again to keep using it.",
      confirmLabel: "Unlink",
    });
    if (!ok) return;
    try {
      await api.post(`koe-baileys/sessions/${seg(c.externalId)}/logout`, {});
      toast.success(`"${c.name}" unlinked`);
      await numbersLoad.load();
    } catch (e) {
      failed("Could not unlink the number", e);
    }
  }

  async function remove(c: Channel) {
    const ok = await confirmDialog({
      title: `Remove "${c.name}" from koe?`,
      description: "The number is unlinked and the koe channel is deleted with its conversations and messages.",
      confirmLabel: "Remove",
    });
    if (!ok) return;
    try {
      await api.del(`koe/channels/${seg(c.id)}`);
      toast.success(`"${c.name}" removed`);
      await numbersLoad.load();
    } catch (e) {
      failed("Could not remove the number", e);
    }
  }

  const columns: DataColumn<Channel>[] = [
    { key: "name", header: "Number", sortable: true, hideable: false },
    { key: "display", header: "Phone", value: (c) => c.display ?? "Not linked" },
    { key: "status", header: "State", sortable: true },
  ];

  const stateLabel = (c: Channel) => (c.status === "active" ? "Linked" : c.status === "disabled" ? "Disabled" : "Not linked");
  const stateVariant = (c: Channel) => (c.status === "active" ? "success" : c.status === "disabled" ? "default" : "warning");
  const sessionLabel: Record<Session["status"], string> = {
    new: "Starting…",
    qr: "Scan the QR",
    connecting: "Connecting…",
    open: "Linked",
    logged_out: "Logged out",
    closed: "Closed",
  };
</script>

<View loads={[statusLoad, numbersLoad]}>
  <Alert variant="warning" title="Unofficial client: the number can be banned">
    WhatsApp (QR) links a number the way WhatsApp Web does, through Baileys, which WhatsApp does not support. Use a number you can lose,
    answer people who wrote to you, and keep bulk messages away from it: koe refuses campaigns, templates and cold messages here. For
    production, connect the number through the WhatsApp Cloud API channel in koe.
  </Alert>

  <Panel title="Sidecar" description="The service that keeps the WhatsApp Web sessions (sidecar/ in this kon).">
    {#snippet status()}
      {#if sidecar}
        <Badge variant={sidecar.reachable ? "success" : "error"} dot>{sidecar.reachable ? "Reachable" : sidecar.configured ? "Not answering" : "Not set up"}</Badge>
      {/if}
    {/snippet}
    <Loadable load={statusLoad}>
      {#if sidecar && !sidecar.reachable}
        <p class="hint">{sidecar.error}</p>
        <p class="hint">Run the sidecar and set <code>KOE_BAILEYS_URL</code> and <code>KOE_BAILEYS_TOKEN</code> in the API (the same token in both).</p>
      {:else if sidecar}
        <p class="hint">{sidecar.sessions ?? 0} {sidecar.sessions === 1 ? "session" : "sessions"} open{sidecar.version ? ` · sidecar ${sidecar.version}` : ""}.</p>
      {/if}
    </Loadable>
  </Panel>

  <Panel title="Numbers" description="Each one is a koe channel: its conversations land in koe's inbox like any other.">
    {#snippet status()}
      <Badge>{numbers.length} {numbers.length === 1 ? "number" : "numbers"}</Badge>
    {/snippet}
    {#snippet actions()}
      <Button size="sm" onclick={() => (addOpen = true)} disabled={!sidecar?.reachable}>Add a number</Button>
    {/snippet}
    <DataTable caption="Numbers" rows={numbers} {columns} rowKey="id" rowLabel={(c) => c.name} loading={numbersLoad.loading} error={numbersLoad.error} onRetry={numbersLoad.load}>
      {#snippet cell(c, col)}
        {#if col.key === "status"}
          <Badge variant={stateVariant(c)} dot>{stateLabel(c)}</Badge>
          {#if c.status === "error" && c.statusDetail}<span class="detail">{c.statusDetail}</span>{/if}
        {:else if col.key === "display"}
          <span class="mono">{c.display ?? "Not linked"}</span>
        {:else}
          <span class="name">{c.name}</span>
        {/if}
      {/snippet}
      {#snippet rowActions(c)}
        <div class="row-actions">
          <Button size="sm" variant="ghost" onclick={() => pair(c)}>{c.status === "active" ? "Reconnect" : "Link"}</Button>
          <Button size="sm" variant="ghost" onclick={() => unlink(c)}>Unlink</Button>
          <Button size="sm" variant="ghost" onclick={() => remove(c)}>Remove</Button>
        </div>
      {/snippet}
      {#snippet empty()}
        <p class="hint">No number yet. Add one and scan its QR from WhatsApp → Linked devices.</p>
      {/snippet}
    </DataTable>
  </Panel>
</View>

<Dialog bind:open={addOpen} title="Add a number" size="md" closeLabel={CLOSE}>
  <form
    class="form"
    onsubmit={(e) => {
      e.preventDefault();
      void add();
    }}
  >
    <Field label="Name in koe" required>
      <Input bind:value={newName} autocomplete="off" placeholder="Sales WhatsApp" />
    </Field>
    <div class="actions">
      <Button variant="ghost" onclick={() => (addOpen = false)}>{CANCEL}</Button>
      <Button type="submit" loading={adding} disabled={!newName.trim()}>Add and show the QR</Button>
    </div>
  </form>
</Dialog>

<Dialog bind:open={pairOpen} title={`Link "${pairing?.name ?? ""}"`} size="md" closeLabel={CLOSE}>
  <div class="pair">
    {#if pairError}
      <Alert variant="error" title="The sidecar did not answer">{pairError}</Alert>
    {/if}
    {#if session}
      <Badge variant={session.status === "open" ? "success" : session.status === "qr" ? "info" : "default"} dot>{sessionLabel[session.status]}</Badge>
      {#if session.status === "qr" && session.qr}
        <img class="qr" src={session.qr} alt="QR code to link this number" width="264" height="264" />
        <p class="hint">On the phone: WhatsApp → Settings → Linked devices → Link a device, and point it at the code. It refreshes by itself.</p>
      {:else if session.detail}
        <p class="hint">{session.detail}</p>
      {/if}
    {:else if !pairError}
      <p class="hint">Starting the session…</p>
    {/if}

    <details class="code">
      <summary>The phone cannot scan? Link with a code</summary>
      <form
        class="form"
        onsubmit={(e) => {
          e.preventDefault();
          void askCode();
        }}
      >
        <Field label="The number, with country code">
          <Input bind:value={codePhone} inputmode="tel" autocomplete="off" placeholder="+507 6000 0000" />
        </Field>
        <Button type="submit" size="sm" loading={asking} disabled={!codePhone.trim()}>Get a code</Button>
      </form>
      {#if code}
        <p class="pairing-code" aria-live="polite">{code}</p>
        <p class="hint">WhatsApp → Linked devices → Link a device → Link with phone number instead, then type it.</p>
      {/if}
    </details>
  </div>
</Dialog>

<style>
  :host {
    display: block;
  }

  .name {
    font-weight: 600;
  }

  .mono,
  .pairing-code {
    font-family: var(--ta-font-mono);
  }

  .pairing-code {
    margin: 0.5rem 0;
    font-size: 1.75rem;
    letter-spacing: 0.25em;
  }

  .detail {
    display: block;
    margin-top: 0.125rem;
    max-width: 24rem;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }

  .hint {
    margin: 0;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .row-actions,
  .actions {
    display: flex;
    gap: 0.25rem;
    justify-content: flex-end;
  }

  .form {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .pair {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.75rem;
  }

  .qr {
    align-self: center;
    padding: 0.75rem;
    border-radius: var(--ta-radius);
    background: #fff;
  }

  .code summary {
    cursor: pointer;
    font-size: var(--kon-text-sm);
  }
</style>
