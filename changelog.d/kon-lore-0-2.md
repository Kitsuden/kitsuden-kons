- **kon-lore 0.2.0: secrets and drafts, search, and a world as one file.** Entities, relations and
  timeline events take a `visibility` (`public` or `team`), and an entity can be a `draft`.
  Outside the team a hidden entity or event is a 404 and nothing says it exists: lists and their
  totals, a world's counts, relations, the graph and the timeline hold only what the caller reads,
  and a public relation is hidden while either of its entities is. `update-relation` changes a
  relation's note or visibility. `list-entities` searches names, summaries and aliases (`q`), and
  lists only hidden entities for the team (`hidden`). `export-world` gives a world as one JSON
  document and `import-world` creates a new world from it, all or nothing. Migration `0002` adds
  the columns and a text index; rows that exist stay public. The README now says a frontend must
  escape or sanitize `summary`.
- **kon-lore ships its website pages.** `kons/kon-lore/site/` has the lore client and the entity
  and timeline pages the worlds template used to carry in the core, plus what is new: an entity's
  family, the graph of what is within two relations of it, and the eras as bands on one line of
  years, all drawn on the server. A summary is escaped, then shown with bold, italic and links. A
  template project's `setup` lays the folder over its `site/` (needs the core change that adds
  that step; merge this one first).
