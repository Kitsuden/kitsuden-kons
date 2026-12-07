<svelte:options
  customElement={{
    tag: "conta-journal-form",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <conta-journal-form>: one journal entry, its header and its ledger lines, saved as a draft or
  posted. Post needs the lines to balance (debits equal credits over two or more lines); the totals
  and the Balanced / Unbalanced badge follow every keystroke.

  With no record in `params` it is a new entry, and after a save it starts over for the next one.
  With `params.id` (or `params.journalId`) it edits that journal: a draft can be saved or posted; a
  posted or reversed one is shown as it is (the API corrects it by reversing, not editing).

  The admin mounts it with `context` ({ apiBase, theme, locale… }); calls go to kon-conta's REST
  routes (`/api/conta`) with the browser's cookies.
-->
<script lang="ts">
  import {
    Badge,
    Button,
    Field,
    Icon,
    Input,
    Select,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
    Textarea,
  } from "$lib/components";
  import { untrack } from "svelte";

  import { createApi, seg } from "./api";
  import { contaBase, moneyFormat, recordId, snapshot, type ViewContext } from "./context";
  import {
    blankJournal,
    blankLine,
    fromStored,
    isBalanced,
    JOURNAL_TYPES,
    journalPayload,
    totals,
    unitsToNumber,
    type JournalDraft,
  } from "./journal";
  import type { Account, Counterparty, Currency, One, Rows } from "./types";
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
  const money = $derived(moneyFormat(context?.locale));
  const wanted = $derived(recordId(params, context, "journalId"));

  let journalId = $state<string | null>(null);
  let journal = $state<JournalDraft>(blankJournal());
  /** What the form held after its last load or save: the unsaved-changes guard compares with it. */
  let pristine = $state<JournalDraft>(snapshot(blankJournal()));
  let accounts = $state<Account[]>([]);
  let counterparties = $state<Counterparty[]>([]);
  let currencies = $state<Currency[]>([]);
  let saving = $state<"draft" | "post" | null>(null);

  const sums = $derived(totals(journal.lines));
  const balanced = $derived(isBalanced(journal.lines));
  /** A stored journal that is no longer a draft: the API refuses to change it. */
  const locked = $derived(!!journalId && journal.status !== "draft");
  const typeOptions = $derived(
    JOURNAL_TYPES.some((t) => t.value === journal.journalType)
      ? JOURNAL_TYPES
      : [...JOURNAL_TYPES, { value: journal.journalType, label: journal.journalType }]
  );

  const guard = unsaved(() => journal, { base: () => pristine });

  async function lookups() {
    const [acc, cp, curr] = await Promise.all([
      api.get<Rows<Account>>("accounts", { limit: 500 }),
      api.get<Rows<Counterparty>>("counterparties"),
      api.get<Rows<Currency>>("currencies"),
    ]);
    accounts = acc.data ?? [];
    counterparties = cp.data ?? [];
    currencies = curr.data ?? [];
  }

  const data = createLoad(async () => {
    await lookups();
    if (journalId) {
      const res = await api.get<One<Record<string, unknown>>>(`journals/${seg(journalId)}`);
      journal = fromStored(res.data);
    } else {
      journal = blankJournal();
    }
    pristine = snapshot(journal);
  });

  // Again when the API base or the record the host names changes.
  $effect(() => {
    void base;
    const id = wanted;
    untrack(() => {
      journalId = id;
      void data.load();
    });
  });

  /** R: the accounts, counterparties and currencies again; what is typed in the form stays. */
  async function refresh() {
    try {
      await lookups();
    } catch (e) {
      failed("Could not reload the accounts", e);
    }
  }

  function currencyOptions(current: string): string[] {
    const codes = currencies.map((c) => c.code);
    return current && !codes.includes(current) ? [current, ...codes] : codes;
  }

  function addLine() {
    journal.lines.push(blankLine(journal.lines.at(-1)?.currency || "USD"));
  }

  function removeLine(idx: number) {
    journal.lines.splice(idx, 1);
  }

  /** After a save: a stored journal is read again; a new one starts over for the next entry. */
  async function done() {
    if (journalId) {
      await data.load();
    } else {
      journal = blankJournal();
      pristine = snapshot(journal);
    }
  }

  async function saveDraft() {
    saving = "draft";
    try {
      if (journalId) await api.patch(`journals/${seg(journalId)}`, journalPayload(journal));
      else await api.post("journals", journalPayload(journal, "draft"));
      toast.success("Journal saved");
      await done();
    } catch (e) {
      failed("Could not save the journal", e);
    } finally {
      saving = null;
    }
  }

  async function post() {
    if (!balanced) {
      toast.error("Journal is not balanced");
      return;
    }
    const ok = await confirmDialog({
      title: "Post this journal?",
      description: "Posting makes it final and moves the account balances. A posted journal is corrected by reversing it.",
      confirmLabel: "Post",
      variant: "primary",
    });
    if (!ok) return;
    saving = "post";
    try {
      if (journalId) {
        await api.patch(`journals/${seg(journalId)}`, journalPayload(journal));
        await api.post(`journals/${seg(journalId)}/post`);
      } else {
        await api.post("journals", journalPayload(journal, "posted"));
      }
      toast.success("Journal posted");
      await done();
    } catch (e) {
      failed("Could not post the journal", e);
    } finally {
      saving = null;
    }
  }

  async function discard() {
    if (!(await guard.canClose())) return;
    journal = snapshot(pristine);
  }

  /** N: a blank entry, after asking if the one on screen has unsaved changes. */
  async function startNew() {
    if (saving || !(await guard.canClose())) return;
    journalId = null;
    journal = blankJournal();
    pristine = snapshot(journal);
  }

  function beforeunload(e: BeforeUnloadEvent) {
    if (guard.changed) e.preventDefault();
  }
</script>

<svelte:window onbeforeunload={beforeunload} />

<View loads={[data]} onRefresh={refresh} shortcuts={[{ key: "n", label: "New journal entry", run: startNew }]}>
  <Panel
    title={journalId ? "Journal entry" : "New journal entry"}
    description="Double entry: the debits of its lines must equal the credits."
  >
    {#snippet status()}
      {#if data.ready}
        <Badge variant={balanced ? "success" : "error"} dot>{balanced ? "Balanced" : "Unbalanced"}</Badge>
        {#if locked}<Badge variant="info">{journal.status}</Badge>{/if}
      {/if}
    {/snippet}
    {#snippet actions()}
      {#if data.ready}
        <p class="totals" aria-live="polite">
          <span>Debit <span class="figure">{money(unitsToNumber(sums.debit))}</span></span>
          <span>Credit <span class="figure">{money(unitsToNumber(sums.credit))}</span></span>
        </p>
      {/if}
    {/snippet}

    <Loadable load={data} errorTitle="Could not load the journal" lines={6}>
      <div class="header">
        <Field label="Date">
          <Input type="date" bind:value={journal.date} disabled={locked} />
        </Field>
        <Field label="Reference">
          <Input bind:value={journal.reference} placeholder="INV-001, CASE-123..." disabled={locked} />
        </Field>
        <Field label="Type">
          <Select bind:value={journal.journalType} disabled={locked}>
            {#each typeOptions as type (type.value)}
              <option value={type.value}>{type.label}</option>
            {/each}
          </Select>
        </Field>
        <div class="wide">
          <Field label="Description">
            <Textarea bind:value={journal.description} rows={2} disabled={locked} />
          </Field>
        </div>
        <div class="wide">
          <Field label="Counterparty">
            <Select bind:value={journal.counterpartyId} disabled={locked}>
              <option value="">— None —</option>
              {#each counterparties as cp (cp.id)}
                <option value={cp.id}>{cp.name} ({cp.type})</option>
              {/each}
            </Select>
          </Field>
        </div>
      </div>

      <div class="lines-head">
        <h3>Ledger lines</h3>
        <Button variant="secondary" size="sm" onclick={addLine} disabled={locked}>
          <Icon name="plus" />
          Add line
        </Button>
      </div>
      <Table density="compact" aria-label="Ledger lines">
        <TableHeader>
          <TableRow>
            <TableHead>Account</TableHead>
            <TableHead>Description</TableHead>
            <TableHead class="num">Debit</TableHead>
            <TableHead class="num">Credit</TableHead>
            <TableHead>Currency</TableHead>
            <TableHead><span class="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {#each journal.lines as line, idx}
            <TableRow>
              <TableCell>
                <Select
                  size="sm"
                  bind:value={line.accountId}
                  aria-label={`Account, line ${idx + 1}`}
                  data-row-open
                  disabled={locked}
                >
                  <option value="">Select</option>
                  {#each accounts as a (a.id)}
                    <option value={a.id}>{a.code} - {a.name}</option>
                  {/each}
                </Select>
              </TableCell>
              <TableCell>
                <Input bind:value={line.description} aria-label={`Description, line ${idx + 1}`} disabled={locked} />
              </TableCell>
              <TableCell>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  inputmode="decimal"
                  class="num"
                  bind:value={line.debit}
                  aria-label={`Debit, line ${idx + 1}`}
                  disabled={locked}
                />
              </TableCell>
              <TableCell>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  inputmode="decimal"
                  class="num"
                  bind:value={line.credit}
                  aria-label={`Credit, line ${idx + 1}`}
                  disabled={locked}
                />
              </TableCell>
              <TableCell>
                <Select size="sm" bind:value={line.currency} aria-label={`Currency, line ${idx + 1}`} disabled={locked}>
                  {#each currencyOptions(line.currency) as code (code)}<option value={code}>{code}</option>{/each}
                </Select>
              </TableCell>
              <TableCell>
                <Button
                  variant="danger-ghost"
                  size="icon"
                  ariaLabel={`Remove line ${idx + 1}`}
                  title="Remove line"
                  onclick={() => removeLine(idx)}
                  disabled={locked}
                >
                  <Icon name="x" />
                </Button>
              </TableCell>
            </TableRow>
          {:else}
            <TableRow>
              <TableCell colspan={6} class="empty">No lines yet. A journal needs two or more: add them here.</TableCell>
            </TableRow>
          {/each}
        </TableBody>
      </Table>

      <div class="form-actions">
        {#if guard.changed}
          <Button variant="ghost" onclick={discard} disabled={!!saving}>Discard changes</Button>
        {/if}
        <Button variant="secondary" onclick={saveDraft} loading={saving === "draft"} disabled={!!saving || locked}>
          <Icon name="check" />
          Save draft
        </Button>
        <Button onclick={post} loading={saving === "post"} disabled={!balanced || !!saving || locked}>
          Post
        </Button>
      </div>
    </Loadable>
  </Panel>
</View>

<style>
  :host {
    display: block;
  }

  .header {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
    gap: 0.75rem;
  }

  .wide {
    grid-column: 1 / -1;
  }

  .lines-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .lines-head h3 {
    margin: 0;
  }

  .totals {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 1rem;
    margin: 0;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .figure {
    color: rgb(var(--ta-text));
    font-variant-numeric: tabular-nums;
  }

  :global(.kon-view .ta-table th.num),
  :global(.kon-view .ta-input.num) {
    text-align: right;
  }

  :global(.kon-view .ta-table td.empty) {
    text-align: center;
    color: rgb(var(--ta-text-dim));
  }

  .form-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.5rem;
    padding-top: 1rem;
    border-top: 1px solid rgb(var(--ta-border));
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
</style>
