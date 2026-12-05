-- 0005 — Typed relations between pages
--
-- `[[links]]` say that one page mentions another; they do not say HOW the two are related. A
-- relation does: "Margit drops Talisman Pouch", "Pikachu evolves into Raichu". Each wiki declares
-- its relation types (`drops`, read back from the other side as "dropped by"), and a page lists its
-- outgoing relations. The target page may not exist yet, as with links.
--
-- They are structured data next to the content, not syntax inside it: the public frontend renders
-- `[[…]]` with the core's shared parser, and a new syntax there would show up as text on every site.
-- Idempotent.

CREATE TABLE IF NOT EXISTS wiki_relation_types (
  id TEXT PRIMARY KEY,
  wiki_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  label TEXT NOT NULL,
  inverse_label TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS wiki_relation_types_wiki_slug_idx ON wiki_relation_types (wiki_id, slug);

CREATE TABLE IF NOT EXISTS wiki_relations (
  id TEXT PRIMARY KEY,
  wiki_id TEXT NOT NULL,
  from_slug TEXT NOT NULL,
  type TEXT NOT NULL,
  to_slug TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS wiki_relations_unique_idx ON wiki_relations (wiki_id, from_slug, type, to_slug);
CREATE INDEX IF NOT EXISTS wiki_relations_wiki_to_idx ON wiki_relations (wiki_id, to_slug);
CREATE INDEX IF NOT EXISTS wiki_relations_wiki_type_idx ON wiki_relations (wiki_id, type);
