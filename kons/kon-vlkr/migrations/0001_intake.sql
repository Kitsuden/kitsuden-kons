-- kon-vlkr — where a document came from, what was done with it, and where documents go
--
-- vlkr_documents still stores no fields and no text: vlkr keeps the result. These columns say who
-- or what sent each document (a person, a koe conversation, a rule, an agent), how it was applied
-- to a Kitsuden record, and what to answer a contact who sent it through koe.

ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS source_kind VARCHAR(16) NOT NULL DEFAULT 'user';
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS source_id VARCHAR(128);
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS conversation_id VARCHAR(64);
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS contact_id VARCHAR(64);
-- none | waiting_review | applied | skipped | failed
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS apply_state VARCHAR(16) NOT NULL DEFAULT 'none';
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS apply_error TEXT;
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS applied_at TIMESTAMPTZ;
-- What each destination did: [{ target, outcome, detail }]
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS applied JSONB;
-- Attempts in the same koe conversation (1 = the first photo)
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS attempt SMALLINT NOT NULL DEFAULT 1;
-- How many corrections the mirror has seen (vlkr's review.corrections): a higher one is news
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS corrections INTEGER NOT NULL DEFAULT 0;
-- What to tell a koe contact about this document (texts, maxAttempts, teamId), from the rule
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS intake JSONB;
-- When the koe answer for the result went out (once per document)
ALTER TABLE vlkr_documents ADD COLUMN IF NOT EXISTS answered_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vlkr_documents_source_kind_check') THEN
    ALTER TABLE vlkr_documents ADD CONSTRAINT vlkr_documents_source_kind_check
      CHECK (source_kind IN ('user', 'koe', 'rule', 'agent'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vlkr_documents_apply_state_check') THEN
    ALTER TABLE vlkr_documents ADD CONSTRAINT vlkr_documents_apply_state_check
      CHECK (apply_state IN ('none', 'waiting_review', 'applied', 'skipped', 'failed'));
  END IF;
END $$;

-- One document per file a koe contact sent, however often the rule runs.
CREATE UNIQUE INDEX IF NOT EXISTS vlkr_documents_source_idx ON vlkr_documents(source_kind, source_id)
  WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS vlkr_documents_conversation_idx ON vlkr_documents(conversation_id, created_at DESC)
  WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS vlkr_documents_resync_idx ON vlkr_documents(updated_at)
  WHERE state IN ('pending', 'running') OR apply_state = 'waiting_review';

-- What to do with a document once it is read, per document type. vlkr's recipes say how to READ a
-- type; a destination says what Kitsuden does with what was read.
CREATE TABLE IF NOT EXISTS vlkr_destinations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_type VARCHAR(64) NOT NULL,
    -- link | crm-contact | conta-payment | conta-expense
    target VARCHAR(32) NOT NULL,
    -- vlkr field → destination field
    field_map JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Target settings (conta-expense: projectExternalRef, category; link: entityType)
    options JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- wait: apply once a person corrected it; skip: never apply a document that needed review
    on_review VARCHAR(16) NOT NULL DEFAULT 'wait',
    enabled BOOLEAN NOT NULL DEFAULT true,
    -- The account recorded as the author of what the destination writes
    acting_user_id VARCHAR(64),
    created_by VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT vlkr_destinations_target_check CHECK (target IN ('link', 'crm-contact', 'conta-payment', 'conta-expense')),
    CONSTRAINT vlkr_destinations_on_review_check CHECK (on_review IN ('wait', 'skip')),
    CONSTRAINT vlkr_destinations_unique UNIQUE (document_type, target)
);

CREATE INDEX IF NOT EXISTS vlkr_destinations_type_idx ON vlkr_destinations(document_type) WHERE enabled;
