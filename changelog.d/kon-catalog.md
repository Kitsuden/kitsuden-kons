- **A kon catalog that agents read before building one.** `catalog.json` lists every kon of the
  repository with what an agent needs to decide whether one already does what was asked:
  description, category, maturity, version, keywords, features, tables, the kons it needs and its
  mount path. `catalog/<id>.json` adds that kon's operations, one line each (id, method, path,
  summary). Two levels so an agent reads the 35 KB index and then only the kons that look close;
  every operation in one file was 270 KB. `pnpm catalog` writes both from the manifests and from
  the OpenAPI the core builds of the kons' declarations (as `pnpm api:lint` does), and
  `pnpm catalog:check` fails CI when they are out of date. The `new-kon` skill and `AGENTS.md`
  now say to search it, and to propose installing or extending a kon, before scaffolding a new one.
