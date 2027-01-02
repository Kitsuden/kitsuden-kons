# AGENTS.md — kon-lore

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Repository-wide rules: [../../AGENTS.md](../../AGENTS.md).

## What it is

Structured worldbuilding: worlds (`lore_worlds`, each with its calendar), typed entities
(`lore_entities`: character, place, faction, item, event), typed relations (`lore_relation_types`,
`lore_relations`) and a timeline (`lore_events`, `lore_event_entities`). Entities may point at a
kon-wiki page and a kon-maps marker by id. Everything is editorial: written by the team, and
public to read except what the team keeps to itself (`visibility: "team"`, drafts).

## Calling it

- **Start here.** `lore__list-worlds`, then `lore__get-world` for the calendar (months, eras) and
  `lore__list-entity-types` for the fields each type takes. Relation types:
  `lore__list-relation-types`.
- **Scopes.** Every read is public, for what is public. Team-only rows and drafts are read by
  admins, editors and a key that opens the whole kon (`lore:*`): a key with single operations
  reads what a visitor reads, so an entity it has just created as `team` answers 404 to its own
  `get-entity`. Writes:
  - Entities, relations, events: `kon:lore:<operation>`, or the policy scopes `lore:create`,
    `lore:update`, `lore:delete`.
  - Worlds, calendars, relation types: `kon:lore:<operation>`, or `lore-world:create`,
    `lore-world:update`, `lore-world:delete`.
  - Everything: `lore:*` (or `kon:lore:*`).
  - Example writer key: `["kon:lore:create-entity", "kon:lore:update-entity",
    "kon:lore:create-relation", "kon:lore:create-event", "kon:lore:get-entity"]`.
- **MCP tools** (`lore__<operation>`); bodies go under `body`:
  - `lore__create-entity` `{ type, name, slug?, summary?, fields?, wikiPage?: { wiki, page },
    mapMarker?: { map, marker } }` → `{ data }` (201). The marker id comes from
    `maps__get-map`.
  - `lore__get-entity` → `{ data, relations: [{ id, type, source, direction, label, entity, note }] }`.
    `label` is already read from this entity ("parent of" for an incoming "child of"). `source:
    "wiki"` is a kon-wiki page relation between the two entities' pages (id `wiki:<id>`): change it
    with `wiki__save-page-relations`, never by creating a lore relation that repeats it.
  - `lore__entity-graph` (`depth` 1-4, `types`) → `{ root, depth, nodes, edges, truncated }`.
  - `lore__create-relation` `{ type, from, to, note?, visibility? }` (slugs) → `{ data }` (201).
    `lore__update-relation` `{ note?, visibility? }` changes those two and nothing else.
  - `visibility` (`public` | `team`) on entities, relations and events, and `draft` on entities,
    in the create and update bodies. Keep a secret by making the ENTITY `team`: its relations
    hide with it. A public event that names it only drops the name, so make the event `team`
    too if its title or summary tells.
  - `lore__list-entities` `q` searches names (any part), summaries and aliases (words, each from
    its start); `hidden: "true"` lists only team-only entities and drafts (team).
  - `lore__export-world` → the world as one document; `lore__import-world` (body: that
    document, `world.slug` for the new world) creates a NEW world from it, all or nothing, and
    answers `{ data, counts, skippedLinks }`. It does not merge into an existing world.
  - `lore__create-event` `{ title, start, end?, entity?, entities?: [{ entity, role? }] }`;
    a date is `{ year, month?, day?, era? }`. With `era`, year 1 is that era's first year.
  - `lore__list-timeline` (`entity`, `era`, `from`, `to`, `limit`, `offset`) →
    `{ docs, hasMore }`, each date with `label`, `era` and `eraYear`.
- **Approval.** `import-world`, `delete-world`, `set-calendar`, `delete-relation-type`, `delete-entity`,
  `delete-relation` and `delete-event` are sensitive: with human approval on they come back
  `202 KITSUDEN_E_APPROVAL_REQUIRED`. Report it, do not retry.
- **404s.** The world, entity, event or relation does not exist in that world, an id is not a
  uuid, or the caller is outside the team and the row is team-only or a draft. The two cases
  read the same on purpose.
- **Idempotency.** `save-relation-type` (PUT) and `set-calendar` (PUT) are idempotent.
  `create-*` are not: a second `create-entity` with the same slug is `409`; a second
  `create-relation` is `409`; a second `create-event` makes a second event, so retry with an
  `Idempotency-Key`.
- **Refused, and why.**
  - A field of another type, or a value outside a choice list: 422 with `issues`.
  - A link to a page or marker that does not exist, or to a kon that is not installed: 422.
  - A date the calendar does not have (month 14, Frostfall 30), a day without a month, an end
    before its start: 422 with the reason.
  - An entity type the relation type does not allow at that end: 422.
  - A calendar that would orphan stored dates: 409 naming up to ten events.
  - Switching a used relation type between symmetric and directed, or narrowing its allowed
    entity types under existing relations: 409.
  - An entity's `type` cannot change: send a new entity instead.

## Map of the code

| File | Responsibility |
| --- | --- |
| `kon.json` | Manifest: tables, admin views, mount path, maturity. |
| `package.json` | npm package; `files` and `version` kept in sync by `pnpm kon:sync`. |
| `index.ts` | `defineKonSdk` definition; re-exports the engine, schema, policy and operations. |
| `lore.routes.ts` | All 26 operations, who reads what (`PUBLIC_ENTITY`, `PUBLIC_RELATION`, `PUBLIC_EVENT`, `hidden`), the world file (`WorldFile`), the lookups (`worldOf`, `entityOf`), links to kon-wiki and kon-maps and kon-wiki page relations (`wikiEdgesOf`) behind `to_regclass`, event serialization. |
| `lore.engine.ts` | Pure rules: entity types and `ENTITY_FIELDS` (the one source of the field schemas and of `list-entity-types`), `mergeFields`, `slugOf`, the calendar (`calendarIssues`, `resolveDate`, `describeDate`, `compareDates`, `fitsCalendar`), `walkGraph`, `dropWikiDuplicates`, `DEFAULT_RELATION_TYPES`, `VISIBILITIES`, `searchQuery`. |
| `lore.policy.ts` | Policies `lore` and `lore-world`. |
| `lore.schema.ts` | Drizzle tables. |
| `migrations/0001_lore.sql` | The six tables, foreign keys inside the kon, checks. |
| `migrations/0002_visibility_and_search.sql` | `visibility` on entities, relations and events, `is_draft` on entities, and the text index list-entities searches. |
| `admin-src/` | Svelte source of the Worlds view: `LoreConsole.svelte`, `api.ts`, `ui/` (the frame every kon's admin view shares, copies of kon-crm's); `views.json`. tallao comes from npm (`import … from "tallao"`). |
| `admin/lore-console.js` | Built view (custom element `lore-console`). Generated; committed. |
| `tsconfig.json` | Extends `../../tsconfig.kons.json`. |

`site/` is not part of the server: it is the pages a website uses to show a world (see the
README's "Website pages"). Everything a site needs that only kon-lore knows goes there, never in
the core's templates. Its two libraries import nothing from outside the kon (`node scripts/pack-check.mjs`
refuses one that does) and `tests/unit/kon-lore-site.test.ts` tests them as they are. `summaryHtml`
escapes first and writes every tag itself: never let text choose a tag or an attribute.

## Rules that must hold

- **A hidden row does not exist for the public.** Every read that is `access: "optional"` asks
  `isStaff(user)` once and passes `all` down. Outside the team the filters (`PUBLIC_ENTITY`,
  `PUBLIC_RELATION`, `PUBLIC_EVENT`) go in the SQL, before any `LIMIT` or `count`: a filter
  applied to the rows afterwards would leak through `total`, `hasMore` or `truncated`. A new
  read of these tables needs the same filter and a case in `kon-lore-visibility.test.ts`.
- **A relation is as hidden as its most hidden part:** its own `visibility` and both entities'.
  That is `PUBLIC_RELATION`; do not test `lore_relations.visibility` alone.
- **Import checks everything before it writes anything.** The host may or may not wrap the
  request in a transaction; the order of `import-world` (validate, then insert) is what makes it
  all or nothing.
- **The search index and the query share one expression** (`SEARCH_TEXT` in the routes,
  `lore_entities_search_idx` in migration 0002). Change one and the other stops being used.
- **Years are absolute.** Events store the absolute year; the era is derived when read
  (`describeDate`). Never store an era-relative year: redrawing eras must move no event.
- **A calendar change never orphans a date.** `set-calendar` refuses (409) while any event's
  month or day would not exist.
- **One row per symmetric pair**, with the lower id as `from_id`; directed relations are unique
  per (type, from, to) (`lore_relations_unique_idx`).
- **Fields come from `ENTITY_FIELDS` only.** The zod schemas and `list-entity-types` are built
  from it; add a field there, not in a route.
- **Wiki page relations are read, never stored here.** `wikiEdgesOf` reads `wiki_relations`
  between entities linked to pages of one wiki; `dropWikiDuplicates` keeps the lore relation when
  both say the same. Do not copy page relations into `lore_relations`.
- **Other kons' tables are optional.** Ask `to_regclass` before reading `wiki_pages`, `wikis`,
  `wiki_relations`, `wiki_relation_types`, `map_markers` or `game_maps`; a failed statement would abort the request's transaction. No
  foreign key to them.
- **Queries in series** inside a request: no `Promise.all` over `ctx.db.instance`.
- **Bounded public reads:** graph depth 4, 300 nodes, 2,000 edges per hop; entities 200 per page;
  timeline 500 per page.
- **Slugs** use kon-wiki's page rule (`wikiPageSlug`), so an entity and its page share a slug when
  they share a name.

## Changing it

- **New migration:** next number in `migrations/` (`0002_...`); never edit an applied one.
  Renames and comment-only edits go in `migrations/history.json`.
- **New file at the root:** run `pnpm kon:sync`.
- **Behaviour change:** bump `version` in `package.json` and run `pnpm kon:sync`, which copies it to
  `kon.json`.
- **New route:** classify it in `authorization-matrix.kons.json` and list it in the README.
- **Admin view:** edit `admin-src/`, then `pnpm build:admin kon-lore` and `pnpm check:admin kon-lore`.
  tallao is the npm package (root devDependency, `catalog:` in `pnpm-workspace.yaml`); a newer tallao is a catalog bump, then `pnpm build:admin`.
- Do not rename operation ids: they are MCP tool names and fine scopes stored in agent keys.

## Tests

```bash
pnpm vitest run tests/unit/kon-lore-engine.test.ts
pnpm vitest run tests/unit/kon-lore.test.ts
pnpm vitest run tests/unit/kon-lore-visibility.test.ts
pnpm vitest run tests/guards/kon-docs.test.ts -t "kon-lore"
```

- `lore.engine.ts`: `kon-lore-engine.test.ts`.
- `lore.routes.ts`, `lore.policy.ts`, migrations: `kon-lore.test.ts`; who reads what, search and
  the world file: `kon-lore-visibility.test.ts`.
- `kon.json`, docs, matrix: `pnpm test:guards`.
