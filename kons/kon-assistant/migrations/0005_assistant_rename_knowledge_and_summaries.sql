-- 0005 — kon-chat is kon-assistant: its scopes in the row security, the core's knowledge, summaries
-- ============================================================================
-- Idempotent: columns are added only if missing, and every policy it touches is dropped and created again.
--
-- 1. THE RENAME. The kon's id is `kon-assistant` (2.0.0), so the scopes the core derives from it are
--    `assistant:*`, `kon:assistant:*` and `kon:assistant:<operation>`, and its policy is `assistant`
--    (`assistant:configure`, `assistant:use`). Every policy of 0001–0004 named `chat` in those places; here
--    each is created again with `assistant`. The core migration 0101_kon_chat_renamed_to_assistant.sql rewrites
--    the scopes agents already hold, so an agent with `kon:chat:list-chatbots` now holds
--    `kon:assistant:list-chatbots`. The tables keep their `chat_*` names.
--
-- 2. THE CORE'S KNOWLEDGE. `chat_documents.knowledge_indexed_at`: when the core's `ctx.knowledge` indexed the
--    document (collection = bot id, source = document id, scope = the conversation of an attachment). A host
--    with `ctx.knowledge` indexes every document still NULL once, in the background (the `knowledge-move`
--    queue), and from then on searches there. `chat_chunks` stays as it is for one version: it is what a host
--    without `ctx.knowledge` searches, and what nothing reads once every document is moved. It goes in 3.0.
--
-- 3. LONG CONVERSATIONS. `chat_conversations.summary` and `summary_through`: past 30 messages, what came
--    before the last 20 is summarized by the bot's own agent (no tools) and sent as context, instead of
--    dropping it.
--
-- 4. FILTERS. `chat_messages.blocked` and `chat_channel_turns.blocked`: what a core filter (`processors`)
--    stopped, when it did. The stored answer is then the filter's refusal.

ALTER TABLE chat_documents ADD COLUMN IF NOT EXISTS knowledge_indexed_at timestamp with time zone;
CREATE INDEX IF NOT EXISTS idx_chat_documents_not_in_knowledge ON chat_documents (created_at) WHERE knowledge_indexed_at IS NULL;

ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS summary text;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS summary_through timestamp with time zone;

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS blocked jsonb;
ALTER TABLE chat_channel_turns ADD COLUMN IF NOT EXISTS blocked jsonb;

-- 0001's policies, with the kon's new short id.
DO $$
DECLARE
  t text;
  system_only text := $q$(coalesce(current_setting('app.current_user_id', true), '') = '' AND coalesce(current_setting('app.current_user_role', true), '') = '')$q$;
  admin text := $q$kitsuden_effective_admin('assistant')$q$;
  me text := $q$coalesce(current_setting('app.current_user_id', true), '')$q$;
  team text := $q$kitsuden_effective_staff('assistant')$q$;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_bots', 'chat_documents', 'chat_chunks', 'chat_conversations', 'chat_messages'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_access', t);
  END LOOP;
  EXECUTE format('CREATE POLICY chat_bots_access ON chat_bots FOR ALL USING (%s OR %s OR %s) WITH CHECK (%s OR %s)', system_only, admin, team, system_only, admin);
  EXECUTE format('CREATE POLICY chat_documents_access ON chat_documents FOR ALL USING (%s OR %s) WITH CHECK (%s OR %s)', system_only, admin, system_only, admin);
  EXECUTE format('CREATE POLICY chat_chunks_access ON chat_chunks FOR ALL USING (%s OR %s) WITH CHECK (%s OR %s)', system_only, admin, system_only, admin);
  EXECUTE format('CREATE POLICY chat_conversations_access ON chat_conversations FOR ALL USING (%s OR %s OR user_id = %s) WITH CHECK (%s)', system_only, admin, me, system_only);
  EXECUTE format('CREATE POLICY chat_messages_access ON chat_messages FOR ALL USING (%s OR %s OR EXISTS (SELECT 1 FROM chat_conversations c WHERE c.id = conversation_id AND c.user_id = %s)) WITH CHECK (%s)', system_only, admin, me, system_only);
END $$;

-- 0002's and 0004's fine-scope policies, with `assistant:configure` and `kon:assistant:<operation>`.
DO $$
DECLARE
  t text;
  reads text[];
  changes text[];
  grants CONSTANT text :=
    '(kitsuden_agent_can_in_kon(''assistant'', ''assistant:configure'') OR EXISTS ('
    || 'SELECT 1 FROM unnest(%L::text[]) AS op WHERE kitsuden_agent_can_in_kon(''assistant'', ''kon:assistant:'' || op)))';
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_bots', 'chat_documents', 'chat_chunks', 'chat_conversations', 'chat_messages'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_agent_reads', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_agent_changes', t);

    reads := CASE t
      WHEN 'chat_bots' THEN ARRAY['list-chatbots', 'create-chatbot', 'update-chatbot', 'delete-chatbot',
        'list-chatbot-knowledge', 'add-chatbot-knowledge', 'delete-chatbot-knowledge', 'reindex-chatbot-knowledge',
        'list-chatbot-conversations', 'get-chatbot-usage', 'list-chatbot-feedback']
      WHEN 'chat_documents' THEN ARRAY['list-chatbot-knowledge', 'add-chatbot-knowledge', 'delete-chatbot-knowledge',
        'reindex-chatbot-knowledge']
      WHEN 'chat_chunks' THEN ARRAY['add-chatbot-knowledge', 'delete-chatbot-knowledge', 'reindex-chatbot-knowledge']
      WHEN 'chat_conversations' THEN ARRAY['list-chatbot-conversations']
      WHEN 'chat_messages' THEN ARRAY['get-chatbot-usage', 'list-chatbot-feedback']
    END;
    changes := CASE t
      WHEN 'chat_bots' THEN ARRAY['create-chatbot', 'update-chatbot', 'delete-chatbot']
      WHEN 'chat_documents' THEN ARRAY['add-chatbot-knowledge', 'delete-chatbot-knowledge', 'reindex-chatbot-knowledge']
      WHEN 'chat_chunks' THEN ARRAY['add-chatbot-knowledge', 'reindex-chatbot-knowledge']
      ELSE NULL
    END;

    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT TO PUBLIC USING (%s)',
      t || '_agent_reads', t, format(grants, reads));
    IF changes IS NOT NULL THEN
      EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING (%s) WITH CHECK (%s)',
        t || '_agent_changes', t, format(grants, changes), format(grants, changes));
    END IF;
  END LOOP;
END $$;

-- 0003's channel-turn policies, with the new id.
DO $$
DECLARE
  system_only text := $q$(coalesce(current_setting('app.current_user_id', true), '') = '' AND coalesce(current_setting('app.current_user_role', true), '') = '')$q$;
  admin text := $q$kitsuden_effective_admin('assistant')$q$;
BEGIN
  DROP POLICY IF EXISTS chat_channel_turns_access ON chat_channel_turns;
  DROP POLICY IF EXISTS chat_channel_turns_agent_reads ON chat_channel_turns;
  EXECUTE format('CREATE POLICY chat_channel_turns_access ON chat_channel_turns FOR ALL USING (%s OR %s) WITH CHECK (%s)', system_only, admin, system_only);
  EXECUTE 'CREATE POLICY chat_channel_turns_agent_reads ON chat_channel_turns FOR SELECT TO PUBLIC USING ('
    || 'kitsuden_agent_can_in_kon(''assistant'', ''assistant:configure'') OR kitsuden_agent_can_in_kon(''assistant'', ''kon:assistant:get-chatbot-usage''))';
END $$;
