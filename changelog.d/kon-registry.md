- **The kons of main are published to a signed registry.** The `Kon registry` workflow publishes
  each new `id@version` of main to the `registry` branch and signs the index again every week;
  installations read it as the registry `official`. It needs three secrets in the `release`
  environment (see the workflow's header). `pnpm registry:check` publishes every kon with a
  throwaway key and writes nothing; CI runs it. `pnpm registry:fields <kon>` fills in what a new
  kon's `kon.json` needs to be published (author, core range, permissions), and leaves a reviewed
  `hosts` list alone, an empty one included.
