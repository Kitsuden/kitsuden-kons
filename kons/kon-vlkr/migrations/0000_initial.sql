-- kon-vlkr — initial migration
-- Mirror/link table for vlkr jobs. vlkr keeps the document and its result; here each job is
-- correlated with its sender and, optionally, with any Kitsuden record.

CREATE TABLE IF NOT EXISTS vlkr_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id VARCHAR(64) NOT NULL UNIQUE,
    filename TEXT,
    document_type VARCHAR(64),
    -- vlkr job state: pending | running | done | failed
    state VARCHAR(16) NOT NULL DEFAULT 'pending',
    -- result status: ok | review | unreadable (NULL until done)
    status VARCHAR(16),
    needs_review BOOLEAN,
    backend VARCHAR(64),
    tier SMALLINT,
    confidence DOUBLE PRECISION,
    processing_time_ms INTEGER,
    left_server BOOLEAN,
    error TEXT,
    entity_type VARCHAR(64),
    entity_id VARCHAR(64),
    reviewed BOOLEAN NOT NULL DEFAULT false,
    created_by VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS vlkr_documents_state_idx ON vlkr_documents(state);
CREATE INDEX IF NOT EXISTS vlkr_documents_status_idx ON vlkr_documents(status);
CREATE INDEX IF NOT EXISTS vlkr_documents_entity_idx ON vlkr_documents(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS vlkr_documents_created_idx ON vlkr_documents(created_at DESC);

-- Carry over the links kept by kon-vekstudio (ocr_documents), if that table exists: who sent each
-- job and which record it was linked to keep deciding who may see it. Old gateway states are
-- mapped to vlkr's; rows already here are left alone.
DO $$
BEGIN
  IF to_regclass('public.ocr_documents') IS NOT NULL THEN
    INSERT INTO vlkr_documents (job_id, filename, state, backend, confidence, processing_time_ms, error,
                                entity_type, entity_id, reviewed, created_by, created_at, updated_at)
    SELECT job_id, filename,
           CASE upper(state) WHEN 'SUCCESS' THEN 'done' WHEN 'FAILURE' THEN 'failed'
                             WHEN 'STARTED' THEN 'running' WHEN 'RETRY' THEN 'running' ELSE 'pending' END,
           engine, confidence, processing_time_ms, error, entity_type, entity_id, reviewed, created_by,
           created_at, updated_at
    FROM ocr_documents
    ON CONFLICT (job_id) DO NOTHING;
  END IF;
END $$;

-- Stored scopes and tool names of the two kons this one replaces keep working: agents, OAuth
-- grants and pending approvals move to the new names. A denial keeps its "!". Tables that do not
-- exist are skipped.
DO $$
DECLARE
  m jsonb := '{
    "vekstudio:*":"vlkr:*","vekstudio:submit":"vlkr:submit","vekstudio:view":"vlkr:view","vekstudio:edit":"vlkr:edit","vekstudio:operate":"vlkr:operate",
    "kon:vekstudio:list-documents":"kon:vlkr:list-documents","vekstudio:list-documents":"vlkr:list-documents","vekstudio__list-documents":"vlkr__list-documents",
    "kon:vekstudio:get-document":"kon:vlkr:get-document","vekstudio:get-document":"vlkr:get-document","vekstudio__get-document":"vlkr__get-document",
    "kon:vekstudio:update-document":"kon:vlkr:update-document","vekstudio:update-document":"vlkr:update-document","vekstudio__update-document":"vlkr__update-document",
    "kon:vekstudio:get-health":"kon:vlkr:get-health","vekstudio:get-health":"vlkr:get-health","vekstudio__get-health":"vlkr__get-health",
    "ocr-training:*":"vlkr:*","ocr-training:operate":"vlkr:operate","ocr-training:configure":"vlkr:operate",
    "kon:ocr-training:get-summary":"kon:vlkr:get-summary","ocr-training:get-summary":"vlkr:get-summary","ocr-training__get-summary":"vlkr__get-summary",
    "kon:ocr-training:get-health":"kon:vlkr:get-health","ocr-training:get-health":"vlkr:get-health","ocr-training__get-health":"vlkr__get-health"
  }'::jsonb;
  t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('agent_identities', 'scopes'), ('agent_identities', 'allowed_tools'), ('agent_proposals', 'scopes'),
    ('oauth_authorization_requests', 'requested_scopes'), ('oauth_codes', 'scopes'), ('oauth_grants', 'scopes'), ('oauth_tokens', 'scopes')
  ) AS v(tbl, col) LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = t.tbl AND column_name = t.col) THEN
      EXECUTE format($f$
        UPDATE %1$I SET %2$I = (
          SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(e) <> 'string' THEN e
                                         WHEN left(e #>> '{}', 1) = '!' THEN to_jsonb('!' || coalesce($1 ->> substr(e #>> '{}', 2), substr(e #>> '{}', 2)))
                                         ELSE to_jsonb(coalesce($1 ->> (e #>> '{}'), e #>> '{}')) END), '[]'::jsonb)
          FROM jsonb_array_elements(%2$I) AS e)
        WHERE jsonb_typeof(%2$I) = 'array' AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(%2$I) AS e
          WHERE jsonb_typeof(e) = 'string' AND $1 ? ltrim(e #>> '{}', '!'))
      $f$, t.tbl, t.col) USING m;
    END IF;
  END LOOP;
END $$;
