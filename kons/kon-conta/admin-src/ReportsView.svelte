<svelte:options
  customElement={{
    tag: "conta-reports",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <conta-reports>: the trial balance, the balance sheet and profit & loss of the posted journals.
  The trial balance and P&L take a period (from, to), the balance sheet a day (as of); empty
  means all of it, or today. "Run report" (or R) reads the open report again.

  The admin mounts it with `context` ({ apiBase, theme, locale… }); calls go to kon-conta's REST
  routes (`/api/conta`) with the browser's cookies. Amounts use the reader's `locale`.
-->
<script lang="ts">
  import {
    Button,
    Field,
    Input,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
    Tabs,
    type TabItem,
  } from "$lib/components";
  import { untrack } from "svelte";

  import { createApi } from "./api";
  import { contaBase, moneyFormat, type ViewContext } from "./context";
  import type { BalanceSheet, ProfitLoss, ReportLine, TrialBalanceRow } from "./types";
  import FormGrid from "./ui/FormGrid.svelte";
  import Loadable from "./ui/Loadable.svelte";
  import { createLoad } from "./ui/load.svelte";
  import Panel from "./ui/Panel.svelte";
  import View from "./ui/View.svelte";

  let { context }: { context?: ViewContext; params?: unknown } = $props();

  const base = $derived(contaBase(context));
  const api = createApi(() => base);
  const amount = $derived(moneyFormat(context?.locale));

  type Report = "trial" | "balance" | "pl";
  const tabs: TabItem[] = [
    { id: "trial", label: "Trial balance" },
    { id: "balance", label: "Balance sheet" },
    { id: "pl", label: "Profit & loss" },
  ];
  let active = $state<Report>("trial");
  let dateFrom = $state("");
  let dateTo = $state("");
  let asOf = $state("");

  let trial = $state<TrialBalanceRow[]>([]);
  let balance = $state<BalanceSheet | null>(null);
  let pl = $state<ProfitLoss | null>(null);

  const report = createLoad(async () => {
    if (active === "trial") {
      trial = (await api.get<{ data?: TrialBalanceRow[] }>("reports/trial-balance", { dateFrom, dateTo })).data ?? [];
    } else if (active === "balance") {
      balance = (await api.get<{ data?: BalanceSheet }>("reports/balance-sheet", { asOf })).data ?? null;
    } else {
      pl = (await api.get<{ data?: ProfitLoss }>("reports/profit-loss", { dateFrom, dateTo })).data ?? null;
    }
  });

  $effect(() => {
    void base;
    untrack(report.load);
  });

  function choose(id: string) {
    active = id as Report;
    void report.load();
  }

  const name = (line: ReportLine) => line.account?.name ?? "";
  const title = $derived(tabs.find((t) => t.id === active)?.label ?? "Reports");
</script>

<View loads={[report]} onRefresh={report.load}>
  <Panel title="Reports" description="From posted journals only. An empty date takes everything, or today.">
    <Tabs items={tabs} value={active} panels={false} ariaLabel="Reports" onchange={choose} />

    <FormGrid label="Report period" onsubmit={report.load}>
      {#if active === "balance"}
        <Field label="As of"><Input type="date" bind:value={asOf} /></Field>
      {:else}
        <Field label="From"><Input type="date" bind:value={dateFrom} /></Field>
        <Field label="To"><Input type="date" bind:value={dateTo} /></Field>
      {/if}
      {#snippet actions()}
        <Button type="submit" loading={report.refreshing}>Run report</Button>
      {/snippet}
    </FormGrid>

    <Loadable load={report} errorTitle={`Could not run the ${title.toLowerCase()}`} lines={6}>
      {#if active === "trial"}
        <Table aria-label="Trial balance">
          <TableHeader>
            <TableRow>
              <TableHead>Code</TableHead>
              <TableHead>Account</TableHead>
              <TableHead class="num">Debit</TableHead>
              <TableHead class="num">Credit</TableHead>
              <TableHead class="num">Balance</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {#each trial as row, i (row.account?.id ?? i)}
              <TableRow>
                <TableCell><code>{row.account?.code ?? ""}</code></TableCell>
                <TableCell>{name(row)}</TableCell>
                <TableCell class="num">{amount(row.totalDebit)}</TableCell>
                <TableCell class="num">{amount(row.totalCredit)}</TableCell>
                <TableCell class="num">{amount(row.balance)}</TableCell>
              </TableRow>
            {:else}
              <TableRow><TableCell colspan={5} class="empty">No data.</TableCell></TableRow>
            {/each}
          </TableBody>
        </Table>
      {:else if active === "balance" && balance}
        <dl class="figures">
          <div><dt>Assets</dt><dd>{amount(balance.totalAssets)}</dd></div>
          <div><dt>Liabilities</dt><dd>{amount(balance.totalLiabilities)}</dd></div>
          <div><dt>Equity</dt><dd>{amount(balance.totalEquity)}</dd></div>
        </dl>
        <Table aria-label="Balance sheet">
          <TableHeader>
            <TableRow>
              <TableHead>Account</TableHead>
              <TableHead class="num">Balance</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {#each [...(balance.assets ?? []), ...(balance.liabilities ?? []), ...(balance.equity ?? [])] as line, i (i)}
              <TableRow>
                <TableCell>{name(line)}</TableCell>
                <TableCell class="num">{amount(line.balance)}</TableCell>
              </TableRow>
            {:else}
              <TableRow><TableCell colspan={2} class="empty">No data.</TableCell></TableRow>
            {/each}
          </TableBody>
        </Table>
      {:else if active === "pl" && pl}
        <dl class="figures">
          <div><dt>Revenue</dt><dd class="gain">{amount(pl.totalRevenue)}</dd></div>
          <div><dt>Expenses</dt><dd class="loss">{amount(pl.totalExpenses)}</dd></div>
          <div><dt>Net income</dt><dd>{amount(pl.netIncome)}</dd></div>
        </dl>
        <Table aria-label="Profit & loss">
          <TableHeader>
            <TableRow>
              <TableHead>Account</TableHead>
              <TableHead class="num">Balance</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {#each [...(pl.revenue ?? []), ...(pl.expenses ?? [])] as line, i (i)}
              <TableRow>
                <TableCell>{name(line)}</TableCell>
                <TableCell class="num">{amount(line.balance)}</TableCell>
              </TableRow>
            {:else}
              <TableRow><TableCell colspan={2} class="empty">No data.</TableCell></TableRow>
            {/each}
          </TableBody>
        </Table>
      {/if}
    </Loadable>
  </Panel>
</View>

<style>
  :host {
    display: block;
  }

  .figures {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr));
    gap: 0.75rem;
    margin: 0;
  }

  .figures > div {
    padding: 0.75rem 1rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
  }

  .figures dt {
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .figures dd {
    margin: 0.25rem 0 0;
    font-size: var(--kon-text-xl);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  .figures dd.gain {
    color: rgb(var(--ta-success));
  }

  .figures dd.loss {
    color: rgb(var(--ta-danger));
  }

  :global(.kon-view .ta-table th.num),
  :global(.kon-view .ta-table td.num) {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  :global(.kon-view .ta-table td.empty) {
    text-align: center;
    color: rgb(var(--ta-text-dim));
  }
</style>
