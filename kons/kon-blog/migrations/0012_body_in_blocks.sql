-- 0012 — A post's body lives in its blocks
-- ============================================================================
-- Idempotent. Only `blog_posts` is read or written.
--
-- The sites draw `blocks` and then `content` as raw HTML. Posts keep their text in `richtext`
-- blocks (Markdown); a few old ones keep an HTML body in `content`. This migration leaves one
-- place for the body:
--
--   1. A `richtext` block with no `format` gets `format: "markdown"`. Every reader already took
--      it that way (the site's RichtextBlock, the shared renderer); now it is stated. The API
--      writes it on every save from this version on (sanitizeBlocks).
--   2. An HTML body in `content` moves to a `richtext` block with `format: "html"` placed AFTER
--      the post's blocks (where the site drew it), and `content` is emptied. It is not turned
--      into Markdown: those bodies carry styled boxes (`<div class>`) Markdown cannot hold.
--      `content` that is not a string (a JSON document from an old editor) is left alone.
--   3. Search indexes the text of the `richtext` blocks too. Until now it read `content` only,
--      so a post whose text is in blocks could not be found by its words.
--
-- `updated_at` is NOT moved: this changes how the body is stored, not what a reader sees, and a
-- new date would tell sitemaps every post changed and give an editor with a post open a
-- conflict on save. The trigger that sets it is paused for this file's updates only (one file =
-- one transaction, so no other write sees it paused).

CREATE OR REPLACE FUNCTION blog_posts_blocks_text(blocks jsonb)
RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE WHEN jsonb_typeof(blocks) = 'array' THEN
    (SELECT coalesce(string_agg(b -> 'data' ->> 'content', ' ' ORDER BY i), '')
       FROM jsonb_array_elements(blocks) WITH ORDINALITY AS t(b, i)
      WHERE b ->> 'type' = 'richtext' AND jsonb_typeof(b -> 'data' -> 'content') = 'string')
  ELSE '' END
$fn$;

CREATE OR REPLACE FUNCTION blog_posts_search_update()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  NEW.search_vector := to_tsvector('english',
    COALESCE(NEW.title, '') || ' ' ||
    COALESCE(NEW.excerpt, '') || ' ' ||
    COALESCE(NEW.content::text, '') || ' ' ||
    blog_posts_blocks_text(NEW.blocks)
  );
  RETURN NEW;
END;
$function$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_blog_posts_updated_at' AND tgrelid = 'blog_posts'::regclass) THEN
    ALTER TABLE blog_posts DISABLE TRIGGER update_blog_posts_updated_at;
  END IF;
END $$;

-- 1. `format` stated on the Markdown `richtext` blocks.
UPDATE blog_posts p
   SET blocks = (
     SELECT jsonb_agg(
              CASE WHEN b ->> 'type' = 'richtext'
                        AND jsonb_typeof(b -> 'data') = 'object'
                        AND NOT ((b -> 'data') ? 'format')
                   THEN jsonb_set(b, '{data,format}', '"markdown"')
                   ELSE b END
              ORDER BY i)
       FROM jsonb_array_elements(p.blocks) WITH ORDINALITY AS t(b, i))
 WHERE jsonb_typeof(p.blocks) = 'array'
   AND EXISTS (
     SELECT 1 FROM jsonb_array_elements(p.blocks) AS b
      WHERE b ->> 'type' = 'richtext'
        AND jsonb_typeof(b -> 'data') = 'object'
        AND NOT ((b -> 'data') ? 'format'));

-- 2. An HTML body in `content` becomes the last block. Its `order` follows the post's highest,
--    so the renderer (which sorts by `order`, a missing one counting as 0) draws it last.
UPDATE blog_posts p
   SET blocks = CASE WHEN jsonb_typeof(p.blocks) = 'array' THEN p.blocks ELSE '[]'::jsonb END
                || jsonb_build_array(jsonb_build_object(
                     'id', gen_random_uuid()::text,
                     'type', 'richtext',
                     'order', (SELECT coalesce(max(CASE WHEN jsonb_typeof(b -> 'order') = 'number'
                                                        THEN (b ->> 'order')::numeric END), 0) + 1
                                 FROM jsonb_array_elements(
                                   CASE WHEN jsonb_typeof(p.blocks) = 'array' THEN p.blocks ELSE '[]'::jsonb END) AS b),
                     'data', jsonb_build_object('content', p.content #>> '{}', 'format', 'html'))),
       content = NULL
 WHERE jsonb_typeof(p.content) = 'string'
   AND btrim(p.content #>> '{}') <> '';

-- 3. Every post's search text again, with its blocks in it.
UPDATE blog_posts SET title = title;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_blog_posts_updated_at' AND tgrelid = 'blog_posts'::regclass) THEN
    ALTER TABLE blog_posts ENABLE TRIGGER update_blog_posts_updated_at;
  END IF;
END $$;
