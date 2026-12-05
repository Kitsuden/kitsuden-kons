-- 0004 — Each passage remembers the model that embedded it; an agent may reindex a bot's knowledge
-- ============================================================================
-- Idempotent: the column is added only if missing, and the policies it touches are dropped and created again.
--
-- `chat_chunks.embedding_model` holds the core's embeddings model (`<model>/<dimensions>`). Two models' vectors
-- of the same size are not comparable, so the search by meaning compares a question only with passages of the
-- model in use. Passages from before this column have NULL and are taken as the current model's when the size
-- matches, as before; `reindex-chatbot-knowledge` embeds them again and records the model.
--
-- The `_agent_reads` and `_agent_changes` policies of 0002 on chat_bots, chat_documents and chat_chunks are
-- recreated with the new operation: reindexing reads the bot, reads and updates its documents, and replaces
-- their passages. chat_conversations and chat_messages keep 0002's policies untouched.

ALTER TABLE chat_chunks ADD COLUMN IF NOT EXISTS embedding_model text;

DO $$
DECLARE
  t text;
  reads text[];
  changes text[];
  grants CONSTANT text :=
    '(kitsuden_agent_can_in_kon(''chat'', ''chat:configure'') OR EXISTS ('
    || 'SELECT 1 FROM unnest(%L::text[]) AS op WHERE kitsuden_agent_can_in_kon(''chat'', ''kon:chat:'' || op)))';
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_bots', 'chat_documents', 'chat_chunks'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_agent_reads', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_agent_changes', t);

    reads := CASE t
      WHEN 'chat_bots' THEN ARRAY['list-chatbots', 'create-chatbot', 'update-chatbot', 'delete-chatbot',
        'list-chatbot-knowledge', 'add-chatbot-knowledge', 'delete-chatbot-knowledge', 'reindex-chatbot-knowledge',
        'list-chatbot-conversations', 'get-chatbot-usage', 'list-chatbot-feedback']
      WHEN 'chat_documents' THEN ARRAY['list-chatbot-knowledge', 'add-chatbot-knowledge', 'delete-chatbot-knowledge',
        'reindex-chatbot-knowledge']
      WHEN 'chat_chunks' THEN ARRAY['add-chatbot-knowledge', 'delete-chatbot-knowledge', 'reindex-chatbot-knowledge']
    END;
    changes := CASE t
      WHEN 'chat_bots' THEN ARRAY['create-chatbot', 'update-chatbot', 'delete-chatbot']
      WHEN 'chat_documents' THEN ARRAY['add-chatbot-knowledge', 'delete-chatbot-knowledge', 'reindex-chatbot-knowledge']
      WHEN 'chat_chunks' THEN ARRAY['add-chatbot-knowledge', 'reindex-chatbot-knowledge']
    END;

    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT TO PUBLIC USING (%s)',
      t || '_agent_reads', t, format(grants, reads));
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING (%s) WITH CHECK (%s)',
      t || '_agent_changes', t, format(grants, changes), format(grants, changes));
  END LOOP;
END $$;
