<!--
  A document's details: title, slug, type, status, folder, who it is shared with, its dates and tags.
  Saving sends only what changed, so an author who is not the owner can save the title without
  touching the sharing fields only the owner may change. Readers do not get the sharing fields, and
  the form does not show them.
-->
<script lang="ts">
  import { Checkbox, Field, Input, SaveBar, Select, Textarea } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { dayOf, DOC_STATUSES, DOC_TYPES, folderOptions, splitList, VISIBILITIES } from "../format";
  import type { DocDetail, Folder } from "../types";
  import { failed, toast } from "../ui/notify";

  let {
    api,
    doc,
    folders,
    dirty = $bindable(false),
    onSaved,
  }: { api: Api; doc: DocDetail; folders: Folder[]; dirty?: boolean; onSaved: () => unknown } = $props();

  const fromDoc = (d: DocDetail) => ({
    title: d.title ?? "",
    slug: d.slug ?? "",
    type: d.type ?? "other",
    status: d.status ?? "draft",
    categoryId: d.categoryId ?? "",
    visibility: d.visibility ?? "",
    effectiveDate: dayOf(d.effectiveDate),
    reviewDueDate: dayOf(d.reviewDueDate),
    expirationDate: dayOf(d.expirationDate),
    requiresAcknowledgment: !!d.requiresAcknowledgment,
    description: d.description ?? "",
    tags: (d.tags ?? []).join(", "),
    allowedUserIds: (d.allowedUserIds ?? []).join(", "),
    allowedRoleIds: (d.allowedRoleIds ?? []).join(", "),
  });
  type Form = ReturnType<typeof fromDoc>;

  // svelte-ignore state_referenced_locally
  let base = $state<Form>(fromDoc(doc));
  // svelte-ignore state_referenced_locally
  let form = $state<Form>(fromDoc(doc));
  let saving = $state(false);

  const changed = $derived(JSON.stringify(form) !== JSON.stringify(base));
  $effect(() => {
    dirty = changed;
  });

  // The document was read again (after a save, a publish…): the form follows it unless it holds
  // changes of its own.
  $effect(() => {
    const next = fromDoc(doc);
    untrack(() => {
      if (changed) return;
      base = next;
      form = { ...next };
    });
  });

  /** Readers do not get the ACL fields: then there is nothing about sharing to edit. */
  const shares = $derived(doc.allowedUserIds !== undefined);
  const overdue = $derived(!!form.reviewDueDate && new Date(form.reviewDueDate) < new Date());

  function body(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const diff = <K extends keyof Form>(k: K) => form[k] !== base[k];
    if (diff("title")) out.title = form.title.trim();
    if (diff("slug") && form.slug.trim()) out.slug = form.slug.trim();
    if (diff("type")) out.type = form.type;
    if (diff("status")) out.status = form.status;
    if (diff("categoryId")) out.categoryId = form.categoryId || null;
    if (diff("visibility") && form.visibility) out.visibility = form.visibility;
    for (const k of ["effectiveDate", "reviewDueDate", "expirationDate"] as const) {
      if (diff(k)) out[k] = form[k] || null;
    }
    if (diff("requiresAcknowledgment")) out.requiresAcknowledgment = form.requiresAcknowledgment;
    if (diff("description")) out.description = form.description.trim() || null;
    if (diff("tags")) out.tags = splitList(form.tags);
    if (diff("allowedUserIds")) out.allowedUserIds = splitList(form.allowedUserIds);
    if (diff("allowedRoleIds")) out.allowedRoleIds = splitList(form.allowedRoleIds);
    return out;
  }

  async function save() {
    if (!form.title.trim()) return toast.error("A document needs a title");
    const patch = body();
    if (!Object.keys(patch).length) return;
    saving = true;
    try {
      await api.patch(`documents/${seg(doc.id)}`, patch);
      base = { ...form };
      toast.success("Document saved");
      await onSaved();
    } catch (e) {
      failed("Could not save the document", e);
    } finally {
      saving = false;
    }
  }
</script>

<form
  class="details"
  aria-label="Document details"
  onsubmit={(e) => {
    e.preventDefault();
    void save();
  }}
>
  <div class="grid">
    <Field label="Title" required>
      <Input bind:value={form.title} maxlength={500} />
    </Field>
    <Field label="Code" hint="Set when the document is created.">
      <Input value={doc.code} readonly class="mono" />
    </Field>
    <Field label="Slug">
      <Input bind:value={form.slug} maxlength={200} />
    </Field>
    <Field label="Type">
      <Select bind:value={form.type} options={DOC_TYPES} />
    </Field>
    <Field label="Status" hint="The approval workflow moves it; the owner can archive or deprecate.">
      <Select bind:value={form.status} options={DOC_STATUSES} />
    </Field>
    <Field label="Folder">
      <Select bind:value={form.categoryId} placeholder="No folder" options={folderOptions(folders)} />
    </Field>
    {#if shares}
      <Field label="Visibility">
        <Select bind:value={form.visibility} options={VISIBILITIES} />
      </Field>
    {/if}
    <Field label="Effective date">
      <Input type="date" bind:value={form.effectiveDate} />
    </Field>
    <Field label="Review due date" error={overdue ? "Review overdue" : undefined}>
      <Input type="date" bind:value={form.reviewDueDate} />
    </Field>
    <Field label="Expiration date">
      <Input type="date" bind:value={form.expirationDate} />
    </Field>
    <div class="check">
      <Checkbox bind:checked={form.requiresAcknowledgment} label="Readers must acknowledge it" />
    </div>
  </div>
  <Field label="Description">
    <Textarea bind:value={form.description} rows={3} maxlength={10000} />
  </Field>
  <Field label="Tags (comma separated)">
    <Input bind:value={form.tags} />
  </Field>
  {#if shares}
    <div class="grid">
      <Field label="Shared with users (ids, comma separated)">
        <Input bind:value={form.allowedUserIds} />
      </Field>
      <Field label="Shared with roles (comma separated)">
        <Input bind:value={form.allowedRoleIds} />
      </Field>
    </div>
  {/if}
  <SaveBar
    sticky={false}
    savedText="No unsaved changes"
    dirty={changed}
    {saving}
    saveLabel="Save changes"
    cancelLabel="Discard"
    ariaLabel="Save the document's details"
    onSave={save}
    onCancel={changed ? () => (form = { ...base }) : undefined}
  />
</form>

<style>
  .details {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    max-width: 48rem;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
    gap: 0.75rem 1rem;
    align-items: end;
  }

  .check {
    align-self: center;
  }

  .details :global(.mono) {
    font-family: var(--ta-font-mono);
  }
</style>
