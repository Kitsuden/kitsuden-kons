-- 0001 — Lore: worlds, typed entities, typed relations and a timeline
--
-- Editorial content, read by everyone and written by the team: no owner columns and no row
-- security (the same as kon-wiki and kon-maps). Slugs are unique inside their world.
--
-- Links to kon-wiki pages and kon-maps markers are plain text ids with NO foreign key: those
-- kons are optional and their tables are not this kon's. Idempotent.

CREATE TABLE IF NOT EXISTS lore_worlds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  calendar JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS lore_worlds_slug_idx ON lore_worlds (slug);

CREATE TABLE IF NOT EXISTS lore_entities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  world_id UUID NOT NULL REFERENCES lore_worlds (id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('character', 'place', 'faction', 'item', 'event')),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  wiki_page_id TEXT,
  map_marker_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS lore_entities_world_slug_idx ON lore_entities (world_id, slug);
CREATE INDEX IF NOT EXISTS lore_entities_world_type_idx ON lore_entities (world_id, type, name);
-- Entities by their kon-wiki page: kon-wiki's page relations are read between linked entities.
CREATE INDEX IF NOT EXISTS lore_entities_world_page_idx ON lore_entities (world_id, wiki_page_id) WHERE wiki_page_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS lore_relation_types (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  world_id UUID NOT NULL REFERENCES lore_worlds (id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  label TEXT NOT NULL,
  inverse_label TEXT NOT NULL,
  is_symmetric BOOLEAN NOT NULL DEFAULT false,
  from_types TEXT[] NOT NULL DEFAULT '{}',
  to_types TEXT[] NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS lore_relation_types_world_slug_idx ON lore_relation_types (world_id, slug);

-- A relation type in use cannot be deleted (RESTRICT): the route answers 409 first.
CREATE TABLE IF NOT EXISTS lore_relations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  world_id UUID NOT NULL REFERENCES lore_worlds (id) ON DELETE CASCADE,
  type_id UUID NOT NULL REFERENCES lore_relation_types (id) ON DELETE RESTRICT,
  from_id UUID NOT NULL REFERENCES lore_entities (id) ON DELETE CASCADE,
  to_id UUID NOT NULL REFERENCES lore_entities (id) ON DELETE CASCADE,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lore_relations_not_self CHECK (from_id <> to_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS lore_relations_unique_idx ON lore_relations (type_id, from_id, to_id);
CREATE INDEX IF NOT EXISTS lore_relations_from_idx ON lore_relations (from_id);
CREATE INDEX IF NOT EXISTS lore_relations_to_idx ON lore_relations (to_id);

-- Dates are an absolute year plus an optional month (1-based) and day; the era is derived.
CREATE TABLE IF NOT EXISTS lore_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  world_id UUID NOT NULL REFERENCES lore_worlds (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  start_year INTEGER NOT NULL,
  start_month SMALLINT,
  start_day SMALLINT,
  end_year INTEGER,
  end_month SMALLINT,
  end_day SMALLINT,
  entity_id UUID REFERENCES lore_entities (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lore_events_day_needs_month CHECK (start_day IS NULL OR start_month IS NOT NULL),
  CONSTRAINT lore_events_end_day_needs_month CHECK (end_day IS NULL OR end_month IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS lore_events_world_start_idx
  ON lore_events (world_id, start_year, start_month, start_day);

CREATE TABLE IF NOT EXISTS lore_event_entities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES lore_events (id) ON DELETE CASCADE,
  entity_id UUID NOT NULL REFERENCES lore_entities (id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS lore_event_entities_unique_idx ON lore_event_entities (event_id, entity_id);
CREATE INDEX IF NOT EXISTS lore_event_entities_entity_idx ON lore_event_entities (entity_id);
