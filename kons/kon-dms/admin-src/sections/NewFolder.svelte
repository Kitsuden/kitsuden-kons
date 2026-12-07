<!-- "New folder": name, description, icon, colour and the folder it hangs from. Admins create folders. -->
<script lang="ts">
  import { Button, Dialog, Field, Input, Select, Textarea } from "$lib/components";

  import type { Api } from "../api";
  import { folderOptions } from "../format";
  import type { Folder } from "../types";
  import FormGrid from "../ui/FormGrid.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import { failed, toast } from "../ui/notify";
  import { unsaved } from "../ui/unsaved.svelte";

  let {
    api,
    open = $bindable(false),
    folders,
    onCreated,
  }: { api: Api; open?: boolean; folders: Folder[]; onCreated: () => void } = $props();

  const blank = () => ({ name: "", description: "", icon: "📁", color: "#6366f1", parentId: "" });
  let form = $state(blank());
  let saving = $state(false);

  let wasOpen = false;
  $effect.pre(() => {
    if (open && !wasOpen) form = blank();
    wasOpen = open;
  });

  const guard = unsaved(() => form, { open: () => open });
  const valid = $derived(form.name.trim().length > 0);

  async function save() {
    if (!valid || saving) return;
    saving = true;
    try {
      await api.post("categories", {
        name: form.name.trim(),
        description: form.description.trim() || undefined,
        icon: form.icon.trim() || undefined,
        color: /^#[0-9a-fA-F]{6}$/.test(form.color) ? form.color : undefined,
        parentId: form.parentId || undefined,
      });
      toast.success(`Folder "${form.name.trim()}" created`);
      open = false;
      onCreated();
    } catch (e) {
      failed("Could not create the folder", e);
    } finally {
      saving = false;
    }
  }
</script>

<Dialog bind:open canClose={guard.canClose} title="New folder" closeLabel={CLOSE} size="md">
  <FormGrid label="New folder" onsubmit={save}>
    <Field label="Name" required class="wide">
      <Input bind:value={form.name} maxlength={255} placeholder="Folder name" />
    </Field>
    <Field label="Description" class="wide">
      <Textarea bind:value={form.description} rows={2} maxlength={5000} placeholder="Short description" />
    </Field>
    <Field label="Icon">
      <Input bind:value={form.icon} maxlength={50} />
    </Field>
    <Field label="Colour">
      <Input type="color" bind:value={form.color} />
    </Field>
    <Field label="Parent folder" class="wide">
      <Select bind:value={form.parentId} placeholder="None (top level)" options={folderOptions(folders)} />
    </Field>
  </FormGrid>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (open = false)}>{CANCEL}</Button>
    <Button loading={saving} disabled={!valid} onclick={save}>Create folder</Button>
  {/snippet}
</Dialog>
