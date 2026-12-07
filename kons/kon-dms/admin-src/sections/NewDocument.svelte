<!-- "New document": the first details of a document. Its content goes in versions, after it exists. -->
<script lang="ts">
  import { Button, Dialog, Field, Input, Select, Textarea } from "$lib/components";

  import type { Api } from "../api";
  import { DOC_TYPES, folderOptions, splitList, VISIBILITIES } from "../format";
  import type { DocRow, Folder } from "../types";
  import FormGrid from "../ui/FormGrid.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import { failed, toast } from "../ui/notify";
  import { unsaved } from "../ui/unsaved.svelte";

  let {
    api,
    open = $bindable(false),
    folders,
    folderId,
    onCreated,
  }: {
    api: Api;
    open?: boolean;
    folders: Folder[];
    /** The folder chosen in the list: the new document starts there. */
    folderId: string;
    onCreated: (id: string) => void;
  } = $props();

  const blank = () => ({ title: "", type: "manual", description: "", categoryId: folderId, visibility: "internal", tags: "" });
  let form = $state(blank());
  let saving = $state(false);

  // A fresh form every time the dialog opens.
  let wasOpen = false;
  $effect.pre(() => {
    if (open && !wasOpen) form = blank();
    wasOpen = open;
  });

  const guard = unsaved(() => form, { open: () => open });
  const valid = $derived(form.title.trim().length > 0);

  async function save() {
    if (!valid || saving) return;
    saving = true;
    try {
      const created = await api.post<DocRow>("documents", {
        title: form.title.trim(),
        type: form.type,
        description: form.description.trim() || undefined,
        categoryId: form.categoryId || undefined,
        visibility: form.visibility,
        tags: splitList(form.tags),
      });
      toast.success(`"${created.title}" created`);
      open = false;
      onCreated(created.id);
    } catch (e) {
      failed("Could not create the document", e);
    } finally {
      saving = false;
    }
  }
</script>

<Dialog bind:open canClose={guard.canClose} title="New document" closeLabel={CLOSE} size="lg">
  <FormGrid label="New document" onsubmit={save}>
    <Field label="Title" required class="wide">
      <Input bind:value={form.title} maxlength={500} placeholder="Document title" />
    </Field>
    <Field label="Type">
      <Select bind:value={form.type} options={DOC_TYPES} />
    </Field>
    <Field label="Visibility">
      <Select bind:value={form.visibility} options={VISIBILITIES} />
    </Field>
    <Field label="Folder">
      <Select bind:value={form.categoryId} placeholder="No folder" options={folderOptions(folders)} />
    </Field>
    <Field label="Tags (comma separated)">
      <Input bind:value={form.tags} placeholder="policy, hr, 2026" />
    </Field>
    <Field label="Description" class="wide">
      <Textarea bind:value={form.description} rows={3} maxlength={10000} placeholder="Short description" />
    </Field>
  </FormGrid>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (open = false)}>{CANCEL}</Button>
    <Button loading={saving} disabled={!valid} onclick={save}>Create document</Button>
  {/snippet}
</Dialog>
