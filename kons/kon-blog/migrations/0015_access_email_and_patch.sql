-- 0015 — Who may read a post, whether it is mailed, and the game version it was written for
-- ============================================================================
-- Idempotent. Adds columns, two CHECK constraints and replaces the search trigger's function.
-- No row of `blog_posts` is rewritten: every new column has a default or is NULL, so
-- `updated_at` does not move and no post changes for its readers.
--
--   · `access`: `public` (every post today), `members` (any signed-in person) or `paid`.
--   · `access_tier_ids`: with `paid`, the kon-members tiers whose live grant opens the post
--     (a JSON array of tier ids); NULL = any paid tier (level 1 or more).
--   · `email_mode`: NULL keeps what kon-newsletter did before 2.4.0 (with NEWSLETTER_AUTO_SEND,
--     a published post went to the first newsletter); `web_and_email`, `email_only` (mailed,
--     never listed on the web) or `none` (never mailed).
--   · `email_newsletter_id`: the kon-newsletter newsletter it goes to (no foreign key: that table
--     is another kon's and may not be installed).
--   · `game_patch`: the game version the post was written for, so a site can say it is out of
--     date when kon-games' `current_patch` moved on.
--
-- Search: a post that is not public indexes only what a reader without access sees (title,
-- excerpt and the text blocks before its first `paywall` block, in the order the renderer draws
-- them), so a search never matches, or quotes, the part behind the wall.

ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS access varchar(10) NOT NULL DEFAULT 'public';
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS access_tier_ids jsonb;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS email_mode varchar(20);
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS email_newsletter_id uuid;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS game_patch varchar(40);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'blog_posts_access_check') THEN
    ALTER TABLE blog_posts ADD CONSTRAINT blog_posts_access_check
      CHECK (access IN ('public', 'members', 'paid'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'blog_posts_email_mode_check') THEN
    ALTER TABLE blog_posts ADD CONSTRAINT blog_posts_email_mode_check
      CHECK (email_mode IS NULL OR email_mode IN ('web_and_email', 'email_only', 'none'));
  END IF;
END $$;

-- The text of the `richtext` blocks a reader without access sees: those drawn before the first
-- `paywall` block. The renderer draws by `order` (a missing one counts as 0), then by position.
-- No `paywall` block: nothing.
CREATE OR REPLACE FUNCTION blog_posts_free_blocks_text(blocks jsonb)
RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  WITH drawn AS (
    SELECT b,
           row_number() OVER (
             ORDER BY CASE WHEN jsonb_typeof(b -> 'order') = 'number' THEN (b ->> 'order')::numeric ELSE 0 END, i
           ) AS n
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(blocks) = 'array' THEN blocks ELSE '[]'::jsonb END)
           WITH ORDINALITY AS t(b, i)
  ),
  wall AS (SELECT min(n) AS n FROM drawn WHERE b ->> 'type' = 'paywall')
  SELECT coalesce(string_agg(d.b -> 'data' ->> 'content', ' ' ORDER BY d.n), '')
    FROM drawn d, wall w
   WHERE w.n IS NOT NULL
     AND d.n < w.n
     AND d.b ->> 'type' = 'richtext'
     AND jsonb_typeof(d.b -> 'data' -> 'content') = 'string'
$fn$;

CREATE OR REPLACE FUNCTION blog_posts_search_update()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  IF COALESCE(NEW.access, 'public') = 'public' THEN
    NEW.search_vector := to_tsvector('english',
      COALESCE(NEW.title, '') || ' ' ||
      COALESCE(NEW.excerpt, '') || ' ' ||
      COALESCE(NEW.content::text, '') || ' ' ||
      blog_posts_blocks_text(NEW.blocks)
    );
  ELSE
    NEW.search_vector := to_tsvector('english',
      COALESCE(NEW.title, '') || ' ' ||
      COALESCE(NEW.excerpt, '') || ' ' ||
      blog_posts_free_blocks_text(NEW.blocks)
    );
  END IF;
  RETURN NEW;
END;
$function$;
