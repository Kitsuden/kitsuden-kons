<svelte:options
  customElement={{
    tag: "conta-disbursement-form",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <conta-disbursement-form>: a reimbursable expense paid for a project. Recording it posts its
  journal (credit the account it was paid from, debit disbursements receivable) and leaves it
  pending; then it is billed to the client, and marked paid when the client pays.

  With no record in `params` it records a new one, and starts over after each. With `params.id`
  (or `params.disbursementId`) it shows that one, read only, with Bill while it is pending and
  Pay once billed.

  The admin mounts it with `context` ({ apiBase, theme, locale… }); calls go to kon-conta's REST
  routes (`/api/conta`) with the browser's cookies.
-->
<script lang="ts">
  import { Badge, Button, Field, Input, Select, Textarea } from "$lib/components";
  import { untrack } from "svelte";

  import { createApi, seg } from "./api";
  import { contaBase, recordId, snapshot, type ViewContext } from "./context";
  import type { Account, Disbursement, One, Project, Rows } from "./types";
  import { confirmDialog } from "./ui/confirm.svelte";
  import Loadable from "./ui/Loadable.svelte";
  import { createLoad } from "./ui/load.svelte";
  import { failed, toast } from "./ui/notify";
  import Panel from "./ui/Panel.svelte";
  import { unsaved } from "./ui/unsaved.svelte";
  import View from "./ui/View.svelte";

  let { context, params }: { context?: ViewContext; params?: unknown } = $props();

  const base = $derived(contaBase(context));
  const api = createApi(() => base);
  const wanted = $derived(recordId(params, context, "disbursementId"));

  const blank = () => ({ projectId: "", paidFromAccountId: "", amount: "", description: "" });

  let disbursementId = $state<string | null>(null);
  let disbursement = $state<Disbursement | null>(null);
  let projects = $state<Project[]>([]);
  let accounts = $state<Account[]>([]);
  let form = $state(blank());
  let pristine = $state(blank());
  let busy = $state<"save" | "bill" | "pay" | null>(null);

  const guard = unsaved(() => form, { base: () => pristine });

  const STATUS: Record<string, { variant: "success" | "info" | "warning"; label: string }> = {
    paid: { variant: "success", label: "Paid" },
    billed: { variant: "info", label: "Billed" },
    pending: { variant: "warning", label: "Pending" },
  };
  const badge = $derived(disbursement ? (STATUS[disbursement.status] ?? STATUS.pending) : null);
  const projectLabel = $derived(
    disbursement
      ? disbursement.projectNumber ||
          projects.find((p) => p.id === disbursement?.projectId)?.number ||
          disbursement.projectId
      : ""
  );

  async function lookups() {
    const [p, a] = await Promise.all([
      api.get<Rows<Project>>("projects"),
      api.get<Rows<Account>>("accounts", { type: "asset", limit: 500 }),
    ]);
    projects = p.data ?? [];
    accounts = a.data ?? [];
  }

  const data = createLoad(async () => {
    await lookups();
    if (disbursementId) {
      const res = await api.get<One<Disbursement>>(`disbursements/${seg(disbursementId)}`);
      disbursement = res.data ?? null;
      form = {
        projectId: disbursement?.projectId ?? "",
        paidFromAccountId: disbursement?.paidFromAccountId ?? "",
        amount: disbursement?.amount ?? "",
        description: disbursement?.description ?? "",
      };
    } else {
      disbursement = null;
      form = blank();
    }
    pristine = snapshot(form);
  });

  $effect(() => {
    void base;
    const id = wanted;
    untrack(() => {
      disbursementId = id;
      void data.load();
    });
  });

  async function refresh() {
    try {
      if (disbursementId) await data.load();
      else await lookups();
    } catch (e) {
      failed("Could not reload the projects and accounts", e);
    }
  }

  async function save() {
    const body = {
      projectId: form.projectId,
      description: form.description.trim(),
      amount: String(form.amount ?? "").trim(),
      paidFromAccountId: form.paidFromAccountId,
    };
    if (!body.projectId || !body.description || !body.amount || !body.paidFromAccountId) {
      toast.error("All fields are required");
      return;
    }
    busy = "save";
    try {
      await api.post("disbursements", body);
      toast.success("Disbursement created");
      form = blank();
      pristine = snapshot(form);
    } catch (e) {
      failed("Could not record the disbursement", e);
    } finally {
      busy = null;
    }
  }

  async function bill() {
    if (!disbursementId) return;
    const ok = await confirmDialog({
      title: "Bill this disbursement?",
      description: "It posts the journal that moves it to the client's accounts receivable. It cannot be undone here.",
      confirmLabel: "Bill",
      variant: "primary",
    });
    if (!ok) return;
    busy = "bill";
    try {
      await api.post(`disbursements/${seg(disbursementId)}/bill`);
      toast.success("Disbursement billed");
      await data.load();
    } catch (e) {
      failed("Could not bill the disbursement", e);
    } finally {
      busy = null;
    }
  }

  async function pay() {
    if (!disbursementId) return;
    const ok = await confirmDialog({
      title: "Mark this disbursement paid?",
      description: "It records that the client paid it. It cannot be undone here.",
      confirmLabel: "Pay",
      variant: "primary",
    });
    if (!ok) return;
    busy = "pay";
    try {
      await api.post(`disbursements/${seg(disbursementId)}/pay`);
      toast.success("Disbursement paid");
      await data.load();
    } catch (e) {
      failed("Could not mark the disbursement paid", e);
    } finally {
      busy = null;
    }
  }

  async function discard() {
    if (!(await guard.canClose())) return;
    form = snapshot(pristine);
  }

  /** N: a blank form for a new expense, after asking if this one has unsaved changes. */
  async function startNew() {
    if (busy || !(await guard.canClose())) return;
    disbursementId = null;
    disbursement = null;
    form = blank();
    pristine = snapshot(form);
  }

  function beforeunload(e: BeforeUnloadEvent) {
    if (guard.changed) e.preventDefault();
  }
</script>

<svelte:window onbeforeunload={beforeunload} />

<View loads={[data]} onRefresh={refresh} shortcuts={[{ key: "n", label: "New disbursement", run: startNew }]}>
  <Panel
    title={disbursement ? "Reimbursable expense" : "New reimbursable expense"}
    description="An expense paid for a project, billed to its client later."
  >
    {#snippet status()}
      {#if disbursement && badge}
        <Badge variant={badge.variant} dot>{badge.label}</Badge>
        <span class="project">{projectLabel}</span>
      {/if}
    {/snippet}

    <Loadable load={data} errorTitle="Could not load the disbursement">
      <div class="fields">
        <Field label="Project">
          <Select bind:value={form.projectId} disabled={!!disbursement}>
            <option value="">Select</option>
            {#each projects as p (p.id)}
              <option value={p.id}>{p.number} - {p.name}</option>
            {/each}
          </Select>
        </Field>
        <Field label="Paid from account">
          <Select bind:value={form.paidFromAccountId} disabled={!!disbursement}>
            <option value="">Select</option>
            {#each accounts as a (a.id)}
              <option value={a.id}>{a.code} - {a.name}</option>
            {/each}
          </Select>
        </Field>
        <Field label="Amount">
          <Input
            type="number"
            step="0.01"
            min="0"
            inputmode="decimal"
            bind:value={form.amount}
            disabled={!!disbursement}
            placeholder="0.00"
          />
        </Field>
        <div class="wide">
          <Field label="Description">
            <Textarea
              bind:value={form.description}
              disabled={!!disbursement}
              rows={2}
              placeholder="What was paid for?"
            />
          </Field>
        </div>
      </div>

      <div class="form-actions">
        {#if disbursement}
          {#if disbursement.status === "pending"}
            <Button variant="secondary" onclick={bill} loading={busy === "bill"} disabled={!!busy}>Bill</Button>
          {/if}
          {#if disbursement.status === "billed"}
            <Button onclick={pay} loading={busy === "pay"} disabled={!!busy}>Pay</Button>
          {/if}
        {:else}
          {#if guard.changed}
            <Button variant="ghost" onclick={discard} disabled={!!busy}>Discard changes</Button>
          {/if}
          <Button onclick={save} loading={busy === "save"} disabled={!!busy}>Create</Button>
        {/if}
      </div>
    </Loadable>
  </Panel>
</View>

<style>
  :host {
    display: block;
  }

  .fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
    gap: 0.75rem;
  }

  .wide {
    grid-column: 1 / -1;
  }

  .project {
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
    font-variant-numeric: tabular-nums;
  }

  .form-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.5rem;
    padding-top: 1rem;
    border-top: 1px solid rgb(var(--ta-border));
  }

  .form-actions:empty {
    display: none;
  }
</style>
