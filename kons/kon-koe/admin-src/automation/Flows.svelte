<!--
  Bot flows without AI: menus, questions with validation, branches, labels, handoff to a team. A channel
  runs one (its settings name the flow, or the flow names the channel).

  The definition is the API's own JSON ({ start, nodes }), edited as text here with the node types listed
  beside it, and checked by the API on every save (unknown types, targets that do not exist, loops that
  never wait for the contact). "Try it" plays the flow against replies and shows the transcript: it sends
  nothing and changes nothing, and it tries what is in the editor, saved or not.
-->
<script lang="ts">
  import { Alert, Badge, Button, DataTable, Dialog, EmptyState, Field, Input, Select, Switch, Textarea, type DataColumn } from "tallao";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import type { Channel, Flow, FlowSummary, TranscriptLine } from "../types";
  import { confirmDialog } from "../ui/confirm.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import { createLoad, message } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import Panel from "../ui/Panel.svelte";
  import RowMenu from "../ui/RowMenu.svelte";
  import { unsaved } from "../ui/unsaved.svelte";

  const { api, channels }: { api: Api; channels: Channel[] } = $props();

  const channelName = (id: string | null) => (id ? (channels.find((c) => c.id === id)?.name ?? id) : "");

  let flows = $state<FlowSummary[]>([]);
  const data = createLoad(async () => {
    flows = (await api.get<{ data?: FlowSummary[] }>("flows")).data ?? [];
  });
  $effect(() => {
    untrack(data.load);
  });

  const columns: DataColumn<FlowSummary>[] = [
    { key: "name", header: "Flow", sortable: true, hideable: false, filter: "text" },
    { key: "channel", header: "Channel", value: (f) => channelName(f.channelId) || "Named by a channel" },
    { key: "nodes", header: "Steps", value: (f) => String(f.nodes) },
    { key: "active", header: "State", value: (f) => (f.active ? "On" : "Off") },
    { key: "updatedAt", header: "Changed", sortable: true, value: (f) => new Date(f.updatedAt).toLocaleString() },
  ];

  const STARTER = {
    start: "menu",
    nodes: {
      menu: {
        type: "ask",
        var: "choice",
        interactive: {
          type: "buttons",
          body: "Hi {{contact.name}}! What do you need?",
          buttons: [
            { id: "sales", title: "Buy" },
            { id: "support", title: "Support" },
          ],
        },
        validate: { kind: "choice" },
        next: "route",
      },
      route: {
        type: "branch",
        cases: [
          { reply: "sales", next: "sales" },
          { reply: "support", next: "support" },
        ],
        default: "menu",
      },
      sales: { type: "set", labels: ["sales"], next: "to-team" },
      support: { type: "message", text: "Tell us what happened and someone will answer shortly.", next: "to-team" },
      "to-team": { type: "handoff", text: "Passing you to a person." },
    },
  };

  const NODE_HELP: Array<[string, string]> = [
    ["message", "text or interactive, then next (none: the flow ends)"],
    ["ask", "text or interactive, saves the answer in var, validate, next / onFail"],
    ["branch", "cases by reply id, keywords or a var condition; default"],
    ["set", "labels, priority, contact attributes and fields, next"],
    ["handoff", "to a team (teamId), with a message and a summary"],
    ["resolve", "closes the conversation, with an optional text"],
    ["goto", "jumps to next"],
  ];

  // ── Editor ──────────────────────────────────────────────────────────────
  const blank = () => ({ id: "", name: "", channelId: "", active: true, json: JSON.stringify(STARTER, null, 2) });
  let form = $state(blank());
  let open = $state(false);
  let saving = $state(false);
  let errors = $state<Record<string, string>>({});
  let problems = $state<string[]>([]);
  let warnings = $state<string[]>([]);

  let replies = $state("Hi\nsales");
  let kind = $state("whatsapp");
  let transcript = $state<TranscriptLine[] | null>(null);
  let outcome = $state("");
  let trying = $state(false);

  function parseDefinition(): unknown | null {
    try {
      const v = JSON.parse(form.json);
      errors = { ...errors, json: "" };
      return v;
    } catch (e) {
      errors = { ...errors, json: `Not valid JSON: ${message(e)}` };
      return null;
    }
  }

  async function edit(f: FlowSummary | null) {
    problems = [];
    warnings = [];
    transcript = null;
    errors = {};
    if (!f) {
      form = blank();
      open = true;
      return;
    }
    try {
      const full = (await api.get<{ data: Flow }>(`flows/${seg(f.id)}`)).data;
      form = { id: full.id, name: full.name, channelId: full.channelId ?? "", active: full.active, json: JSON.stringify(full.definition, null, 2) };
      problems = full.check?.problems ?? [];
      warnings = full.check?.warnings ?? [];
      const ch = channels.find((c) => c.id === full.channelId);
      if (ch) kind = ch.kind;
      open = true;
    } catch (e) {
      failed("Could not open the flow", e);
    }
  }

  /** The API's 422 names each problem after "cannot be saved:"; show them one per line. */
  const problemsOf = (e: unknown) => {
    const text = message(e);
    const i = text.indexOf(": ");
    return i >= 0 ? text.slice(i + 2).split("; ") : [text];
  };

  async function save() {
    const e: Record<string, string> = {};
    if (!form.name.trim()) e.name = "Required";
    errors = e;
    const definition = parseDefinition();
    if (Object.keys(e).length || !definition) return;
    saving = true;
    problems = [];
    try {
      const body = { name: form.name.trim(), channelId: form.channelId || null, active: form.active, definition };
      const res = form.id
        ? await api.patch<{ data: { id: string }; warnings?: string[] }>(`flows/${seg(form.id)}`, body)
        : await api.post<{ data: { id: string }; warnings?: string[] }>("flows", body);
      warnings = res.warnings ?? [];
      form.id = res.data.id;
      toast.success("Flow saved", warnings.length ? { description: `${warnings.length} warning(s): see the editor` } : undefined);
      await data.load();
    } catch (err) {
      problems = problemsOf(err);
      failed("The flow was not saved", err);
    } finally {
      saving = false;
    }
  }
  const guard = unsaved(() => form, { open: () => open });

  async function tryIt() {
    const definition = parseDefinition();
    if (!definition) return;
    if (!form.id) {
      toast.info("Save the flow once to try it");
      return;
    }
    trying = true;
    try {
      const list = replies
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => (l.startsWith("#") ? { id: l.slice(1) } : l));
      const r = (await api.post<{ data: { transcript: TranscriptLine[]; outcome: string; warnings: string[] } }>(`flows/${seg(form.id)}/test`, { replies: list, channelKind: kind, definition })).data;
      transcript = r.transcript;
      outcome = r.outcome;
      warnings = r.warnings ?? [];
      problems = [];
    } catch (e) {
      transcript = null;
      problems = problemsOf(e);
    } finally {
      trying = false;
    }
  }

  async function toggle(f: FlowSummary) {
    try {
      await api.patch(`flows/${seg(f.id)}`, { active: !f.active });
      toast.success(f.active ? "Flow switched off" : "Flow switched on");
      await data.load();
    } catch (e) {
      failed("Could not change the flow", e);
    }
  }

  async function remove(f: FlowSummary) {
    const ok = await confirmDialog({ title: `Delete "${f.name}"?`, description: "Channels that named it fall back to their AI bot or the queue.", confirmLabel: "Delete" });
    if (!ok) return;
    try {
      await api.del(`flows/${seg(f.id)}`);
      toast.success("Flow deleted");
      await data.load();
    } catch (e) {
      failed("Could not delete the flow", e);
    }
  }

  const interactiveText = (i: NonNullable<Extract<TranscriptLine, { from: "bot" }>["interactive"]>) => {
    const options = i.buttons?.map((b) => b.title) ?? i.sections?.flatMap((s) => s.rows.map((r) => r.title)) ?? [];
    return `${i.body ?? ""}${options.length ? `\n[${options.join("] [")}]` : ""}`;
  };
</script>

<Panel title="Bot flows" description="Menus, questions and branches without AI, with handoff to a team. A channel runs the flow its settings name.">
  {#snippet status()}
    {#if data.ready}<Badge>{flows.length}</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    <Button size="sm" onclick={() => edit(null)}>New flow</Button>
  {/snippet}
  <DataTable caption="Bot flows" rows={flows} {columns} rowKey="id" rowLabel={(f) => f.name} loading={data.loading} error={data.error} onRetry={data.load}>
    {#snippet cell(f, col)}
      {#if col.key === "name"}
        <button class="link" type="button" onclick={() => edit(f)}>{f.name}</button>
      {:else if col.key === "active"}
        <Badge variant={f.active ? "success" : "default"} dot>{f.active ? "On" : "Off"}</Badge>
      {:else}
        {col.value?.(f)}
      {/if}
    {/snippet}
    {#snippet rowActions(f)}
      <RowMenu
        label={`Actions: ${f.name}`}
        items={[
          { label: "Edit and try", onSelect: () => edit(f) },
          { label: f.active ? "Switch off" : "Switch on", onSelect: () => toggle(f) },
          { label: "Delete", danger: true, separated: true, onSelect: () => remove(f) },
        ]}
      />
    {/snippet}
    {#snippet empty()}
      <EmptyState size="sm" level={null} title="No bot flows" description="Start from the example menu and change it." actionLabel="New flow" onAction={() => edit(null)} />
    {/snippet}
  </DataTable>
</Panel>

<Dialog bind:open canClose={guard.canClose} title={form.id ? `Flow "${form.name}"` : "New flow"} size="2xl" closeLabel={CLOSE}>
  <div class="editor">
    <div class="left">
      <div class="fields">
        <Field label="Name" required error={errors.name}>
          <Input bind:value={form.name} autocomplete="off" placeholder="Welcome menu" />
        </Field>
        <Field label="Channel that runs it">
          <Select bind:value={form.channelId} options={[{ value: "", label: "None (a channel names it)" }, ...channels.map((c) => ({ value: c.id, label: c.name }))]} />
        </Field>
        <Field label="State">
          <Switch bind:checked={form.active} label={form.active ? "On" : "Off"} />
        </Field>
      </div>
      <Field label="Definition (JSON)" error={errors.json}>
        <Textarea bind:value={form.json} rows={24} spellcheck="false" class="code" />
      </Field>
      {#if problems.length}
        <Alert variant="error" title="Problems">
          <ul>{#each problems as p, i (i)}<li>{p}</li>{/each}</ul>
        </Alert>
      {/if}
      {#if warnings.length}
        <Alert variant="warning" title="Warnings">
          <ul>{#each warnings as w, i (i)}<li>{w}</li>{/each}</ul>
        </Alert>
      {/if}
      <div class="row">
        <Button variant="ghost" onclick={() => (open = false)}>{CANCEL}</Button>
        <Button loading={saving} onclick={save}>{form.id ? "Save" : "Create"}</Button>
      </div>
    </div>

    <aside class="right">
      <section>
        <h3>Steps</h3>
        <dl class="help">
          {#each NODE_HELP as [type, text] (type)}
            <div><dt>{type}</dt><dd>{text}</dd></div>
          {/each}
        </dl>
        <p class="dim">Texts take <code>{"{{contact.name}}"}</code> and <code>{"{{vars.x}}"}</code>.</p>
      </section>

      <section>
        <h3>Try it</h3>
        <Field label="The contact's replies, one per line (#id for a tapped button)" hint="The first one only starts the flow, as a first message does.">
          <Textarea bind:value={replies} rows={4} spellcheck="false" />
        </Field>
        <div class="row">
          <Select
            bind:value={kind}
            size="sm"
            width="auto"
            aria-label="Channel kind"
            options={[...new Set(["whatsapp", "messenger", "instagram", "webchat", ...channels.map((c) => c.kind)])].map((k) => ({ value: k, label: k }))}
          />
          <Button size="sm" variant="outline" loading={trying} onclick={tryIt}>Try</Button>
        </div>
        {#if transcript}
          <ol class="transcript" aria-label="Transcript">
            {#each transcript as line, i (i)}
              {#if "from" in line && line.from === "contact"}
                <li class="contact">{line.text}</li>
              {:else if "from" in line && line.from === "bot"}
                <li class="bot">{line.text ?? (line.interactive ? interactiveText(line.interactive) : "")}</li>
              {:else if "action" in line && line.action === "set"}
                <li class="action">set {line.labels?.length ? `labels ${line.labels.join(", ")}` : ""} {line.priority ? `priority ${line.priority}` : ""}</li>
              {:else if "action" in line && line.action === "handoff"}
                <li class="action">handoff{line.teamId ? ` to ${line.teamId}` : ""}: {line.summary}</li>
              {:else if "action" in line}
                <li class="action">resolve</li>
              {/if}
            {/each}
          </ol>
          <p class="dim">Ends: {outcome}</p>
        {/if}
      </section>
    </aside>
  </div>
</Dialog>

<style>
  .link {
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    font-weight: 600;
    color: rgb(var(--ta-text));
    cursor: pointer;
    text-align: left;
  }

  .link:hover {
    text-decoration: underline;
  }

  .editor {
    display: grid;
    grid-template-columns: minmax(0, 3fr) minmax(16rem, 2fr);
    gap: 1.25rem;
  }

  @media (max-width: 767px) {
    .editor {
      grid-template-columns: 1fr;
    }
  }

  .left,
  .right,
  section {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
  }

  .fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
    gap: 0.75rem;
  }

  :global(.code) {
    font-family: var(--ta-font-mono);
    font-size: var(--kon-text-sm);
  }

  .row {
    display: flex;
    gap: 0.5rem;
    justify-content: flex-end;
    align-items: center;
  }

  h3 {
    margin: 0;
    font-size: var(--kon-text-sm);
    font-weight: 600;
  }

  .help {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: var(--kon-text-sm);
  }

  .help div {
    display: flex;
    gap: 0.5rem;
  }

  .help dt {
    min-width: 4.5rem;
    font-family: var(--ta-font-mono);
  }

  .help dd {
    margin: 0;
    color: rgb(var(--ta-text-dim));
  }

  .dim {
    margin: 0;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  ul {
    margin: 0;
    padding-left: 1.1rem;
  }

  .transcript {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin: 0;
    padding: 0.75rem;
    list-style: none;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
    font-size: var(--kon-text-sm);
  }

  .transcript li {
    max-width: 85%;
    padding: 0.375rem 0.625rem;
    border-radius: var(--ta-radius);
    white-space: pre-wrap;
  }

  .transcript .contact {
    align-self: flex-end;
    background: rgb(var(--ta-accent) / 0.15);
  }

  .transcript .bot {
    align-self: flex-start;
    background: rgb(var(--ta-bg));
    border: 1px solid rgb(var(--ta-border));
  }

  .transcript .action {
    align-self: center;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
</style>
