<svelte:options
  customElement={{
    tag: "conta-template-form",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <conta-template-form>: a journal template, the rules that turn variables into ledger lines.
  Rules and required metadata are written as JSON; "Test" previews the lines a saved template
  makes for some variables, and writes nothing.

  With no record in `params` it writes a new template; once saved, the form keeps it so it can be
  tested and saved again. With `params.id` (or `params.templateId`) it edits that one.

  The admin mounts it with `context` ({ apiBase, theme, locale… }); calls go to kon-conta's REST
  routes (`/api/conta`) with the browser's cookies.
-->
<script lang="ts">
  import { Button, Field, Input, Textarea } from "$lib/components";
  import { untrack } from "svelte";

  import { createApi, seg } from "./api";
  import { contaBase, recordId, snapshot, type ViewContext } from "./context";
  import { parseJson } from "./template";
  import type { JournalTemplate, One } from "./types";
  import Loadable from "./ui/Loadable.svelte";
  import { createLoad } from "./ui/load.svelte";
  import { failed, toast } from "./ui/notify";
  import Panel from "./ui/Panel.svelte";
  import { unsaved } from "./ui/unsaved.svelte";
  import View from "./ui/View.svelte";

  let { context, params }: { context?: ViewContext; params?: unknown } = $props();

  const base = $derived(contaBase(context));
  const api = createApi(() => base);
  const wanted = $derived(recordId(params, context, "templateId"));

  const RULE_EXAMPLE = `{ "accountCode": "1200", "side": "debit|credit", "amountFormula": "total", "description": "..." }`;

  const blank = () => ({ name: "", templateType: "", description: "", rules: "[]", requiredMetadata: "[]" });

  let templateId = $state<string | null>(null);
  let form = $state(blank());
  let pristine = $state(blank());
  let saving = $state(false);
  let variables = $state("{}");
  let preview = $state<unknown>(null);
  let testing = $state(false);

  const guard = unsaved(() => form, { base: () => pristine });

  function fromTemplate(t: JournalTemplate | undefined) {
    return {
      name: t?.name ?? "",
      templateType: t?.templateType ?? "",
      description: t?.description ?? "",
      rules: JSON.stringify(t?.rules ?? [], null, 2),
      requiredMetadata: JSON.stringify(t?.requiredMetadata ?? [], null, 2),
    };
  }

  const data = createLoad(async () => {
    if (templateId) {
      const res = await api.get<One<JournalTemplate>>(`templates/${seg(templateId)}`);
      form = fromTemplate(res.data);
    } else {
      form = blank();
    }
    pristine = snapshot(form);
    preview = null;
  });

  $effect(() => {
    void base;
    const id = wanted;
    untrack(() => {
      templateId = id;
      void data.load();
    });
  });

  async function save() {
    const rules = parseJson<unknown[]>(form.rules, Array.isArray);
    if (!rules.ok) return toast.error("The rules are not a JSON array", { description: rules.error });
    const required = parseJson<unknown[]>(form.requiredMetadata, Array.isArray);
    if (!required.ok) return toast.error("Required metadata is not a JSON array", { description: required.error });
    const body = {
      name: form.name.trim(),
      templateType: form.templateType.trim(),
      ...(form.description.trim() ? { description: form.description.trim() } : {}),
      rules: rules.value,
      requiredMetadata: required.value,
    };
    saving = true;
    try {
      if (templateId) {
        await api.patch(`templates/${seg(templateId)}`, body);
      } else {
        const res = await api.post<One<JournalTemplate>>("templates", body);
        // Kept on screen as the template it now is: Test needs a saved one, and a second Save
        // changes it instead of writing a copy.
        if (res.data?.id) templateId = res.data.id;
      }
      pristine = snapshot(form);
      toast.success("Template saved");
    } catch (e) {
      failed("Could not save the template", e);
    } finally {
      saving = false;
    }
  }

  async function test() {
    if (!templateId) {
      toast.error("Save the template first");
      return;
    }
    const vars = parseJson<Record<string, unknown>>(
      variables,
      (v) => !!v && typeof v === "object" && !Array.isArray(v)
    );
    if (!vars.ok) return toast.error("The variables are not a JSON object", { description: vars.error });
    testing = true;
    try {
      const res = await api.post<{ data?: unknown }>(`templates/${seg(templateId)}/apply`, { variables: vars.value });
      preview = res.data ?? null;
      toast.success("Template applied (preview)");
    } catch (e) {
      preview = null;
      failed("Could not apply the template", e);
    } finally {
      testing = false;
    }
  }

  async function discard() {
    if (!(await guard.canClose())) return;
    form = snapshot(pristine);
  }

  /** N: a blank template, after asking if this one has unsaved changes. */
  async function startNew() {
    if (saving || !(await guard.canClose())) return;
    templateId = null;
    form = blank();
    pristine = snapshot(form);
    preview = null;
  }

  function beforeunload(e: BeforeUnloadEvent) {
    if (guard.changed) e.preventDefault();
  }
</script>

<svelte:window onbeforeunload={beforeunload} />

<View loads={[data]} shortcuts={[{ key: "n", label: "New template", run: startNew }]}>
  <Panel
    title={templateId ? "Journal template" : "New template"}
    description="Rules that turn variables into ledger lines: an account code, a side and an arithmetic formula."
  >
    <Loadable load={data} errorTitle="Could not load the template">
      <div class="fields">
        <Field label="Name">
          <Input bind:value={form.name} placeholder="Legal fees with tax" />
        </Field>
        <Field label="Template type">
          <Input bind:value={form.templateType} placeholder="legal_fees" />
        </Field>
        <div class="wide">
          <Field label="Description">
            <Textarea bind:value={form.description} rows={2} />
          </Field>
        </div>
        <div class="wide">
          <Field label="Rules (JSON)" hint={`Each rule: ${RULE_EXAMPLE}`}>
            <Textarea bind:value={form.rules} rows={10} mono />
          </Field>
        </div>
        <div class="wide">
          <Field label="Required metadata (JSON array)">
            <Textarea bind:value={form.requiredMetadata} rows={3} mono />
          </Field>
        </div>
      </div>

      <div class="form-actions">
        {#if guard.changed}
          <Button variant="ghost" onclick={discard} disabled={saving}>Discard changes</Button>
        {/if}
        <Button onclick={save} loading={saving}>Save template</Button>
      </div>

      {#if templateId}
        <section class="test" aria-labelledby="conta-template-test">
          <h3 id="conta-template-test">Test apply</h3>
          <div class="test-grid">
            <Field label="Variables (JSON)">
              <Textarea bind:value={variables} rows={4} mono placeholder={`{ "total": 1000, "taxRate": 0.07 }`} />
            </Field>
            <div class="result">
              <p class="result-label">Preview result</p>
              <div class="result-box" aria-live="polite">
                {#if testing}
                  <span class="dim">Applying…</span>
                {:else if preview}
                  <pre>{JSON.stringify(preview, null, 2)}</pre>
                {:else}
                  <span class="dim">Click test to see preview</span>
                {/if}
              </div>
            </div>
          </div>
          <div>
            <Button variant="secondary" size="sm" onclick={test} loading={testing}>Test</Button>
          </div>
        </section>
      {/if}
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

  .form-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.5rem;
    padding-top: 1rem;
    border-top: 1px solid rgb(var(--ta-border));
  }

  .test {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .test h3 {
    margin: 0;
  }

  .test-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
    gap: 0.75rem;
  }

  .result {
    min-width: 0;
  }

  .result-label {
    margin: 0 0 0.25rem;
    font-size: var(--kon-text-sm);
    font-weight: 500;
  }

  .result-box {
    min-height: 6.25rem;
    padding: 0.75rem;
    overflow: auto;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
    font-family: var(--ta-font-mono);
    font-size: var(--kon-text-xs);
  }

  .result-box pre {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .dim {
    color: rgb(var(--ta-text-dim));
  }
</style>
