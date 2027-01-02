# kon-lore

Worldbuilding data for writers, game masters and the agents that help them. A world holds typed
entities (characters, places, factions, items, events), typed relations between them that read
correctly from either end, and a timeline on the world's own calendar, with eras and months of any
length. Entities can link to a kon-wiki page and a kon-maps marker, so the wiki keeps the prose,
the map keeps the geography and this kon keeps the structure.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| experimental | content | 0.2.0 | `/api/lore` | core `auth` |

## Install

```bash
kitsuden kon add lore --enable
```

Run it inside a Kitsuden project. The kon is off by default (`defaultEnabled: false` in
`package.json`): use `--enable`, or switch it on in the admin panel (**Kons**). Restart the API
afterwards. No environment variable is required.

kon-wiki and kon-maps are optional. Without them the kon works the same; an entity simply cannot
be linked to a page or a marker (a link asked for answers `422`). It is part of the
`grimoire-worlds` grimoire with both.

## What it adds

| Table | What it holds |
| --- | --- |
| `lore_worlds` | One row per world: `slug` (unique), `name`, `description`, `calendar` (months, weekdays, eras). |
| `lore_entities` | Characters, places, factions, items and events of a world: `type`, `slug` (unique in its world), `name`, `summary`, `fields` (the type's own fields), `wiki_page_id`, `map_marker_id`, `visibility`, `is_draft`. |
| `lore_relation_types` | The kinds of relation of a world: `label` ("child of"), `inverse_label` ("parent of"), `is_symmetric`, and the entity types allowed at each end. |
| `lore_relations` | One relation: type, `from_id`, `to_id`, `note`, `visibility`. |
| `lore_events` | Timeline events: `title`, `summary`, a start and an optional end (absolute year, month, day), the `event` entity that tells it at length, and `visibility`. |
| `lore_event_entities` | The entities an event names, each with a free `role` ("victor", "site"). |

- **Typed fields.** Each type takes its own fields in `fields` (`GET /api/lore/entity-types` lists
  them): a character has `aliases`, `species`, `gender`, `occupation`, `status`
  (alive, dead, unknown); a place `kind`, `population`, `climate`, `government`; a faction `kind`,
  `motto`, `ideology`, `status`; an item `kind`, `rarity`, `material`, `status`; an event `kind`
  and `outcome`. Every type also takes `custom`, up to 30 free text, number or yes/no values. A
  field of another type, or a value outside its list, is a `422`.
- **Dates are not fields.** A birth, a founding or a battle is a timeline event that names the
  entity, so each date lives in one place and an entity's page can list them all.
- **Links.** `wikiPage: { wiki, page }` links a kon-wiki page and `mapMarker: { map, marker }` a
  kon-maps marker; both must exist when set. They are stored as plain ids, with no foreign key: a
  page or marker deleted later reads back as `{ id, missing: true }`.
- **Relations** read from either end: "Ysolde *child of* Aldric" is "Aldric *parent of* Ysolde".
  A relation type can restrict the entity types at each end (`member of` goes to a faction). A
  symmetric type ("enemy of") is stored once per pair, whichever order it is given in.
- **Wiki page relations are read, not copied.** kon-wiki 1.4 relates pages too ("Margit *drops*
  Talisman Pouch"). When two entities are linked to pages of the same wiki, the page relations
  between them show up in `get-entity` and the graph with `source: "wiki"` and the wiki's own labels.
  They stay in kon-wiki: edit them there (its `save-page-relations` operation). A
  page relation that says the same as a lore relation (same two entities, same label and direction)
  is listed once, as the lore one. Use lore relations for entities without a page, and when you
  want what kon-wiki's do not have: a note, a symmetric pair, or entity types checked at each end.
- **The graph** around an entity: nodes and edges up to 4 hops, both directions, optionally only
  some relation types, at most 300 nodes.
- **The calendar.** A world has months with their own length (1 to 24 months, 1 to 400 days),
  optional weekday names, and eras on one absolute year line (`startYear`, `endYear`, or none while
  the era lasts). Eras may not overlap. An event stores the absolute year; its era and the year
  inside that era are worked out when it is read, so eras can be redrawn without moving any
  event. A date is written as `{ year, month?, day?, era? }`: with `era`, the year counts inside it
  (year 1 is the era's first year); `month` is a number or the month's name.
- **Secrets and drafts.** An entity, a relation and an event each have a `visibility`: `public`
  (everyone, the default) or `team` (admins, editors and agents that open the whole kon). An
  entity can also be a `draft`: not finished, so the team only. Outside the team a hidden entity
  or event is a `404`, and nothing says it exists: lists, totals, the world's counts, relations,
  the graph, the timeline and an exported file hold only what the caller reads. See
  [Who reads what](#who-reads-what).
- **Search.** `q` on the list of entities finds any part of a name, and words of the summary and
  of a character's aliases (every word typed, each matched from its start: `river cou` finds
  "Queen of the river court").
- **A world as one file.** `GET …/export` gives the whole world as one JSON document, every
  reference by slug; `POST /worlds/import` creates a new world from it, all or nothing.
- **New worlds** start with twelve 30-day months, no eras and ten usual relation types: child of,
  sibling of, spouse of, member of, leader of, ally of, enemy of, located in, owns, took part in.

## Limits

- Experimental: written and tested on PGlite and in the `worlds` template, not yet used on a
  real site.
- Two audiences only: everyone, and the team. There is no per-player or per-world access, and a
  signed-in reader who is not admin or editor reads what a visitor reads. A hidden entity's
  linked wiki page and map marker are not hidden by this kon: they are as visible as kon-wiki
  and kon-maps make them.
- A public event keeps its `title` and `summary` when it names a hidden entity; only the entity
  is left out. Make the event `team` if its text gives the secret away.
- No rich text and no history. `summary` is stored and returned as sent; the kon does not render
  or sanitize Markdown or HTML, and keeps no revisions. **A frontend must escape it, or render it
  as Markdown and sanitize the result, before it reaches a page**: an editor or an agent can put
  `<script>` in it. Long-form text belongs in kon-wiki, which has both.
- One calendar per world, with whole days only: no hours, no moons or leap years, no second
  calendar shown side by side. Events sort by year, month and day; two events on the same day sort
  by title.
- Bounded reads: the graph walks at most 4 hops, 300 nodes and 2,000 relations per hop, and says
  `truncated` when it cuts; lists of entities take at most 200 per page and the timeline 500.
- kon-wiki page relations are read only between two entities linked to pages of the same wiki: one
  whose other page has no entity in this world is not shown here (kon-wiki's `get-page` still lists
  it). They need kon-wiki 1.4; with an older kon-wiki there are none.
- Search is inside one world, by words (no language stemming, no ranking: results are by name).
  There is no search across worlds and none in relations or events.
- A world file holds at most 5,000 entities, 20,000 relations and 10,000 events, and an import
  must fit the server's request size (10 MB by default). A larger world moves through the
  database. Import always creates a new world: it does not merge into one that exists. Pages and
  markers are not in the file, only the links to them.

## HTTP API

All paths are under `/api/lore`. `:world` is a world slug, `:slug` an entity (or relation type)
slug inside it, `:id` a uuid.

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/lore/entity-types` | anyone | The five entity types and the fields each takes. |
| `GET /api/lore/worlds` | anyone | Every world: id, slug, name, description. |
| `POST /api/lore/worlds` | admin | Body `{ name, slug?, description?, calendar?, relationTypes? }`. `409` if the slug is taken, `422` if the calendar is inconsistent. |
| `POST /api/lore/worlds/import` | admin | Body: a world file (`GET …/export`). Creates a new world from it; `world.slug` names it. `422` naming the first item that is not valid, with nothing written; `409` if the slug is taken. `201` with `counts` and `skippedLinks` (pages and markers the file names that are not here). |
| `GET /api/lore/worlds/:world` | anyone | The world with its calendar (eras in order) and `counts` of entities by type, relations and events, of what the caller reads. |
| `GET /api/lore/worlds/:world/export` | anyone | The world as one JSON document: `format`, `version`, `world`, `relationTypes`, `entities`, `relations`, `events`. It holds what the caller reads. `422` above 5,000 entities, 20,000 relations or 10,000 events. |
| `PATCH /api/lore/worlds/:world` | admin | Body `{ name?, description? }`. |
| `DELETE /api/lore/worlds/:world` | admin | Deletes the world and everything in it. |
| `PUT /api/lore/worlds/:world/calendar` | admin | Body `{ months, weekdays?, eras? }`. `409` if an event's month or day would no longer exist (it names them). |
| `GET /api/lore/worlds/:world/relation-types` | anyone | The world's relation types. |
| `PUT /api/lore/worlds/:world/relation-types/:slug` | admin | Body `{ label, inverseLabel?, symmetric?, fromTypes?, toTypes? }`. `201` on create, `200` on change; `409` if relations already stored would contradict the change. |
| `DELETE /api/lore/worlds/:world/relation-types/:slug` | admin | Deletes an unused type; `409` while relations use it. |
| `GET /api/lore/worlds/:world/entities` | anyone | Entities by name, with their wiki page and map marker resolved; `type`, `q` (part of the name, words of the summary or the aliases), `hidden` (`true`/`false`, for the team), `limit` (1-200, default 50), `offset`. `{ docs, total, hasMore }`. |
| `POST /api/lore/worlds/:world/entities` | admin, editor | Body `{ type, name, slug?, summary?, fields?, wikiPage?, mapMarker?, visibility?, draft? }`. `409` if the slug is taken, `422` for a field or a link that is not valid. |
| `GET /api/lore/worlds/:world/entities/:slug` | anyone | `{ data, relations }`: the entity with its resolved wiki page and map marker, and each relation read from this entity (`source` lore or wiki, `direction`, `label`, the `entity` at the other end). |
| `PATCH /api/lore/worlds/:world/entities/:slug` | admin, editor | Body `{ name?, slug?, summary?, fields?, wikiPage?, mapMarker?, visibility?, draft? }`. `fields` merges; a key set to `null` is removed. The type never changes. |
| `DELETE /api/lore/worlds/:world/entities/:slug` | admin, editor | Deletes the entity, its relations and its place in events. |
| `GET /api/lore/worlds/:world/entities/:slug/graph` | anyone | `{ root, depth, nodes, edges, truncated }`; `depth` 1-4 (default 1), `types` (relation type slugs, lore or wiki, comma-separated). Edges carry `source`: kon-wiki page relations count between linked entities. |
| `POST /api/lore/worlds/:world/relations` | admin, editor | Body `{ type, from, to, note?, visibility? }` (slugs). `422` for an unknown type or entity, a self-relation or an entity type the relation type does not allow; `409` if it exists. |
| `PATCH /api/lore/worlds/:world/relations/:id` | admin, editor | Body `{ note?, visibility? }`. The type and the two entities do not change. |
| `DELETE /api/lore/worlds/:world/relations/:id` | admin, editor | Deletes one lore relation. A `wiki:<id>` relation answers `404`: remove it in kon-wiki. |
| `GET /api/lore/worlds/:world/timeline` | anyone | Events in calendar order, each date described (`year`, `era`, `eraYear`, `monthName`, `label`). Filters `entity`, `era`, `from`, `to`; `limit` (1-500, default 100), `offset`. `{ docs, hasMore }`. |
| `POST /api/lore/worlds/:world/timeline` | admin, editor | Body `{ title, summary?, start, end?, entity?, entities?, visibility? }`. `422` for a date the calendar does not have, an end before the start or an unknown entity. |
| `GET /api/lore/worlds/:world/timeline/:id` | anyone | One event. |
| `PATCH /api/lore/worlds/:world/timeline/:id` | admin, editor | Any of the create fields; `entities` replaces the list. |
| `DELETE /api/lore/worlds/:world/timeline/:id` | admin, editor | Deletes the event. |

`404` when the world, entity, relation, relation type or event does not exist, including ids that
are not uuids, and when the caller may not read it. Validation errors are `422 application/problem+json`.

## Who can do what

Two policies in `lore.policy.ts`:

| Policy | Action | Allowed |
| --- | --- | --- |
| `lore` (entities, relations, events) | `view` | everyone, for what is public |
| | `create`, `update`, `delete` | `admin`, `editor`, or an agent that opens the whole kon |
| `lore-world` (worlds, calendars, relation types) | `view` | everyone |
| | `create`, `update`, `delete` | `admin`, or an agent that opens the whole kon |

Ordinary signed-in accounts cannot write. The tables have no row security: the routes decide who
reads a row.

### Who reads what

The team is an admin, an editor, or an agent whose key opens the whole kon (`lore:*`,
`kon:lore:*`). An agent with single operations (`kon:lore:get-entity`) reads what a visitor reads.

| Row | Everyone reads it when |
| --- | --- |
| Entity | `visibility` is `public` and it is not a `draft` |
| Event | `visibility` is `public`. Entities it names that are hidden are left out of it |
| Relation | `visibility` is `public` **and both its entities are read by everyone** |
| kon-wiki page relation | both its entities are read by everyone |

A relation takes the most restrictive of its own visibility and its two ends': a public
"child of" to a team-only mother would otherwise give her away. Opening the entity later opens the
relation with it. The filters run in the database before any limit or count.

## Configuration

None. The kon reads no environment variables or settings.

## Agents and MCP

Every operation is an MCP tool named `lore__<operation>`:

| Operation | MCP tool | Fine scope | Writes | Sensitive |
| --- | --- | --- | --- | --- |
| `list-entity-types` | `lore__list-entity-types` | `kon:lore:list-entity-types` | no | no |
| `list-worlds` | `lore__list-worlds` | `kon:lore:list-worlds` | no | no |
| `create-world` | `lore__create-world` | `kon:lore:create-world` | yes | no |
| `get-world` | `lore__get-world` | `kon:lore:get-world` | no | no |
| `update-world` | `lore__update-world` | `kon:lore:update-world` | yes | no |
| `delete-world` | `lore__delete-world` | `kon:lore:delete-world` | yes | yes |
| `export-world` | `lore__export-world` | `kon:lore:export-world` | no | no |
| `import-world` | `lore__import-world` | `kon:lore:import-world` | yes | yes |
| `set-calendar` | `lore__set-calendar` | `kon:lore:set-calendar` | yes | yes |
| `list-relation-types` | `lore__list-relation-types` | `kon:lore:list-relation-types` | no | no |
| `save-relation-type` | `lore__save-relation-type` | `kon:lore:save-relation-type` | yes | no |
| `delete-relation-type` | `lore__delete-relation-type` | `kon:lore:delete-relation-type` | yes | yes |
| `list-entities` | `lore__list-entities` | `kon:lore:list-entities` | no | no |
| `create-entity` | `lore__create-entity` | `kon:lore:create-entity` | yes | no |
| `get-entity` | `lore__get-entity` | `kon:lore:get-entity` | no | no |
| `update-entity` | `lore__update-entity` | `kon:lore:update-entity` | yes | no |
| `delete-entity` | `lore__delete-entity` | `kon:lore:delete-entity` | yes | yes |
| `entity-graph` | `lore__entity-graph` | `kon:lore:entity-graph` | no | no |
| `create-relation` | `lore__create-relation` | `kon:lore:create-relation` | yes | no |
| `update-relation` | `lore__update-relation` | `kon:lore:update-relation` | yes | no |
| `delete-relation` | `lore__delete-relation` | `kon:lore:delete-relation` | yes | yes |
| `list-timeline` | `lore__list-timeline` | `kon:lore:list-timeline` | no | no |
| `create-event` | `lore__create-event` | `kon:lore:create-event` | yes | no |
| `get-event` | `lore__get-event` | `kon:lore:get-event` | no | no |
| `update-event` | `lore__update-event` | `kon:lore:update-event` | yes | no |
| `delete-event` | `lore__delete-event` | `kon:lore:delete-event` | yes | yes |

Writes are also granted by the broad `lore:*` and by the policy scopes `lore:create`,
`lore:update`, `lore:delete` (entities, relations, events) and `lore-world:create`,
`lore-world:update`, `lore-world:delete` (worlds, calendars, relation types). Notes for agents:
[AGENTS.md](AGENTS.md).

## Admin panel

The **Worlds** view (`admin/lore-console.js`, custom element `lore-console`) is for configuration
and oversight, not daily writing: it lists the worlds with their counts, creates a world, edits
its calendar and eras and its relation types, and lists the entities whose wiki page or map
marker no longer exists. It calls the REST routes with the admin's own session. The panel also
has grid views of `lore_entities` and `lore_events`.

## Website pages

`site/` holds pages for an Astro site made from Kitsuden's starter, in the same layout as the
site (`site/src/lib`, `site/src/pages`). A project made with `kitsuden init --template worlds`
gets them from `setup`, which lays every kon's `site/` over the project's `site/` and keeps
files the project already has. Any other site can copy them.

| File | What it is |
| --- | --- |
| `src/lib/lore.ts` | The reads a site needs, and `summaryHtml`: everything in a summary is escaped, then bold, italic, code, safe links and `[[Page]]` become tags the function writes itself |
| `src/lib/lore-graph.ts` | Pure functions: where each entity of a graph goes, an entity's family, and the eras as bands on one line of years |
| `src/pages/world/entities/[slug].astro` | An entity: summary, fields, family, relations, the graph around it and its events |
| `src/pages/world/timeline.astro` | The timeline, with the eras as bands and each event marked |

They draw on the server (SVG and HTML, no script in the browser) and read as a visitor, so they
show only what is public. The two libraries import nothing from outside the kon. The pages use
the starter's layout and API client (`layouts/Base.astro`, `lib/kitsuden.ts`), live under
`/world`, and link to wiki pages at `/world/<page>`.

## Tests

| File | What it covers |
| --- | --- |
| `tests/unit/kon-lore-engine.test.ts` | Typed fields per type, field merging, the calendar (eras, months, dates, labels, sorting), the graph walk and its cap. |
| `tests/unit/kon-lore-visibility.test.ts` | On PGlite, a world with secrets read by a visitor, a reader, a scoped agent and the team: lists, totals, counts, relations, the graph, the timeline and the exported file; search in names, summaries and aliases; export, import, the copy exporting the same file, and files that are refused with nothing written. |
| `tests/unit/kon-lore.test.ts` | Every route on PGlite with kon-wiki and kon-maps: who may write, typed fields, links to pages and markers, relations from both ends, kon-wiki page relations read and deduplicated, the graph, the timeline and its filters, calendar changes, deletes. |

```bash
pnpm vitest run tests/unit/kon-lore-engine.test.ts
pnpm vitest run tests/unit/kon-lore.test.ts
pnpm vitest run tests/unit/kon-lore-visibility.test.ts
```

## License

MIT.
