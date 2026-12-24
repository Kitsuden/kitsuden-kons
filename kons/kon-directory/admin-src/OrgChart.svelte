<svelte:options
  customElement={{
    tag: "directory-org-chart",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <directory-org-chart>: the tree of an organization's employees by manager.

  Pick an organization, walk its chart (expand a manager to see the reports, search by name,
  position or department), open a person's card, and create an organization when there is none.
  Each node is the card the kon lets the caller see: the email only comes when they may see it.

  The admin mounts it with `context` ({ apiBase, konId, theme, locale… }); calls go to the kon's
  REST routes (/api/directory/…) with the browser's cookies, never a token.
-->
<script lang="ts">
  import { Avatar, Button, Dialog, EmptyState, Field, Icon, Input, SearchInput, Select } from "tallao";
  import { untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";

  import { createApi, seg } from "./api";
  import FormGrid from "./ui/FormGrid.svelte";
  import { CANCEL, CLOSE } from "./ui/labels";
  import Loadable from "./ui/Loadable.svelte";
  import { createLoad } from "./ui/load.svelte";
  import { failed, toast } from "./ui/notify";
  import Panel from "./ui/Panel.svelte";
  import { unsaved } from "./ui/unsaved.svelte";
  import View from "./ui/View.svelte";

  interface ViewContext {
    apiBase?: string;
    konId?: string;
    theme?: "light" | "dark";
    locale?: string;
  }

  interface Employee {
    id: string;
    firstName: string;
    lastName: string;
    displayName?: string | null;
    /** Only in the card of someone who may see it: the public card has no email. */
    email?: string | null;
    positionTitle?: string | null;
    departmentName?: string | null;
    children?: Employee[];
  }

  interface Organization {
    id: string;
    name: string;
    employeeCount?: number | null;
  }

  let { context, params }: { context?: ViewContext; params?: unknown } = $props();

  const base = $derived(context?.apiBase || "/api");
  const api = createApi(() => `${base}/directory`);
  /** The admin's pages for this kon: the employees table is where a person's record is. */
  const employeesPath = $derived(`/g/${seg(context?.konId || "kon-directory")}/grid-employees`);

  let organizations = $state<Organization[]>([]);
  let selectedOrg = $state("");
  let roots = $state<Employee[]>([]);
  const expanded = new SvelteSet<string>();
  let search = $state("");
  let selected = $state<Employee | null>(null);

  let creating = $state(false);
  let saving = $state(false);
  let newName = $state("");
  const guard = unsaved(() => newName, { open: () => creating });

  const orgs = createLoad(async () => {
    const res = await api.get<{ docs?: Organization[] }>("organizations");
    organizations = res.docs ?? [];
    if (!organizations.some((o) => o.id === selectedOrg)) selectedOrg = organizations[0]?.id ?? "";
  });

  const chart = createLoad(async () => {
    const orgId = selectedOrg;
    if (!orgId) return;
    const res = await api.get<{ roots?: Employee[] }>("org-chart", { organizationId: orgId });
    if (orgId !== selectedOrg) return;
    roots = res.roots ?? [];
    // The first level starts open.
    expanded.clear();
    for (const node of roots) expanded.add(node.id);
  });

  $effect(() => {
    void base;
    untrack(orgs.load);
  });

  $effect(() => {
    if (selectedOrg) untrack(chart.load);
  });

  const nameOf = (e: Employee) => e.displayName || `${e.firstName} ${e.lastName}`;

  const query = $derived(search.trim().toLowerCase());

  function matches(e: Employee): boolean {
    return [e.firstName, e.lastName, e.displayName, e.positionTitle, e.departmentName].some((v) =>
      v?.toLowerCase().includes(query)
    );
  }

  /** With a search: the top-level nodes that hold a match, and the managers to open on the way to one. */
  const found = $derived.by(() => {
    const open = new Set<string>();
    if (!query) return { roots, open };
    const walk = (node: Employee): boolean => {
      let below = false;
      for (const child of node.children ?? []) if (walk(child)) below = true;
      if (below) open.add(node.id);
      return below || matches(node);
    };
    return { roots: roots.filter(walk), open };
  });

  $effect(() => {
    const open = found.open;
    untrack(() => {
      for (const id of open) expanded.add(id);
    });
  });

  function toggle(id: string) {
    if (expanded.has(id)) expanded.delete(id);
    else expanded.add(id);
  }

  function openCreate() {
    newName = "";
    creating = true;
  }

  async function createOrganization() {
    const name = newName.trim();
    if (!name) return;
    saving = true;
    try {
      const created = await api.post<{ id?: string }>("organizations", { name });
      creating = false;
      newName = "";
      toast.success("Organization created");
      await orgs.load();
      if (created?.id && organizations.some((o) => o.id === created.id)) selectedOrg = created.id;
    } catch (e) {
      failed("Error creating organization", e);
    } finally {
      saving = false;
    }
  }
</script>

<View loads={[orgs, chart]} shortcuts={[{ key: "n", label: "New organization", run: openCreate }]}>
  <Panel title="Org chart" description="Hierarchical view of the organization">
    {#snippet actions()}
      {#if organizations.length > 0}
        <Select
          bind:value={selectedOrg}
          aria-label="Organization"
          options={organizations.map((o) => ({ value: o.id, label: o.name }))}
          width="auto"
        />
      {/if}
      <Button size="sm" onclick={openCreate}>New organization</Button>
    {/snippet}

    <Loadable
      load={orgs}
      empty={organizations.length === 0}
      emptyTitle="No organizations"
      emptyDescription="Create an organization to see the org chart"
      actionLabel="New organization"
      onAction={openCreate}
      errorTitle="Could not load the organizations"
    >
      <SearchInput class="search" ariaLabel="Search employee" placeholder="Search employee..." bind:value={search} />
      <Loadable
        load={chart}
        empty={roots.length === 0}
        emptyTitle="No employees"
        emptyDescription="The selected organization has no registered employees"
        errorTitle="Could not load the org chart"
      >
        {#if found.roots.length === 0}
          <EmptyState variant="no-results" size="sm" level={3} title="No employee matches the search" />
        {:else}
          <ul class="tree" aria-label="Org chart">
            {#each found.roots as node (node.id)}
              {@render orgNode(node, 0)}
            {/each}
          </ul>
        {/if}
      </Loadable>
    </Loadable>
  </Panel>
</View>

{#snippet orgNode(node: Employee, level: number)}
  {const name = $derived(nameOf(node))}
  {const reports = $derived(node.children ?? [])}
  {const open = $derived(expanded.has(node.id))}
  <li class="node">
    <div class="row" data-hud-row data-id={node.id} style:padding-inline-start="{level * 16 + 8}px">
      {#if reports.length > 0}
        <Button
          variant="ghost"
          size="icon"
          ariaLabel={`Show or hide the reports of ${name}`}
          aria-expanded={open}
          onclick={() => toggle(node.id)}
        >
          <Icon name={open ? "chevron-down" : "chevron-right"} />
        </Button>
      {:else}
        <span class="spacer" aria-hidden="true"></span>
      {/if}

      <Avatar {name} decorative />

      <button type="button" class="who" data-row-open onclick={() => (selected = node)}>
        <span class="name">{name}</span>
        <span class="position">{node.positionTitle || "No position"}</span>
      </button>

      {#if reports.length > 0}
        <span class="count" title="Direct reports">
          <Icon name="user" size={12} />{reports.length}
        </span>
      {/if}

      <Button
        variant="ghost"
        size="icon"
        class="profile"
        href={`${employeesPath}/${seg(node.id)}`}
        ariaLabel={`Open the profile of ${name}`}
      >
        <Icon name="user" />
      </Button>
    </div>

    {#if reports.length > 0 && open}
      <ul class="reports" style:--line-at="{level * 16 + 28}px">
        {#each reports as child (child.id)}
          {@render orgNode(child, level + 1)}
        {/each}
      </ul>
    {/if}
  </li>
{/snippet}

<Dialog
  open={selected !== null}
  onClose={() => (selected = null)}
  size="md"
  title={selected ? nameOf(selected) : ""}
  description={selected
    ? [selected.positionTitle || "No position", selected.departmentName].filter(Boolean).join(" · ")
    : undefined}
  closeLabel={CLOSE}
>
  {#if selected?.email}
    <Button variant="secondary" href={`mailto:${selected.email}`}>{selected.email}</Button>
  {/if}
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (selected = null)}>{CLOSE}</Button>
    <Button href={employeesPath}>Open the directory</Button>
  {/snippet}
</Dialog>

<Dialog bind:open={creating} canClose={guard.canClose} title="New organization" size="md" closeLabel={CLOSE}>
  <FormGrid label="New organization" onsubmit={createOrganization}>
    <Field label="Name" required>
      <Input bind:value={newName} required placeholder="E.g. Acme Corp" autocomplete="off" />
    </Field>
    {#snippet actions()}
      <Button variant="ghost" onclick={() => (creating = false)}>{CANCEL}</Button>
      <Button type="submit" loading={saving} disabled={saving || !newName.trim()}>
        {saving ? "Creating..." : "Create"}
      </Button>
    {/snippet}
  </FormGrid>
</Dialog>

<style>
  :host {
    display: block;
  }

  :global(.kon-view .search) {
    max-width: 28rem;
  }

  .tree,
  .reports {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .tree {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
  }

  .reports {
    position: relative;
  }

  /* The line that joins a manager to the reports under them. */
  .reports::before {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--line-at);
    width: 1px;
    background: rgb(var(--ta-border));
  }

  .row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
    padding-block: 0.375rem;
    padding-inline-end: 0.5rem;
    border-radius: var(--ta-radius-md, 0.5rem);
  }

  @media (hover: hover) and (pointer: fine) {
    .row:hover {
      background: rgb(var(--ta-text) / 0.035);
    }
    .row :global(.profile) {
      opacity: 0;
    }
    .row:hover :global(.profile),
    .row :global(.profile:focus-visible) {
      opacity: 1;
    }
  }

  .spacer {
    flex: 0 0 2.5rem;
  }

  .who {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    align-items: flex-start;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }

  .name,
  .position {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .name {
    font-weight: 500;
    color: rgb(var(--ta-text));
  }

  .position,
  .count {
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .count {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
  }
</style>
