-- kon-blog 2.3.0: which site a post belongs to, and when a draft is planned for
-- ============================================================================
--
-- 1. `blog_posts_to_games.position`. The sites give a post to the collection of its FIRST game that
--    is in a collection (Valhalla's `dueno-del-blog.ts`), but the link table kept no order: "first"
--    was whatever order Postgres returned the rows in. Now the order is the one the writer sent in
--    `gameIds`, and every read follows it. Existing links are numbered in the order they were
--    written (their physical order); a post whose links are already numbered is left alone, so
--    running this twice changes nothing. On 2026-12-16 one published post had two games, both in
--    the same collection: no post changes site.
--
-- 2. `blog_posts.planned_at`. When a draft is meant to come out, for the editorial calendar. It is
--    a plan, not a schedule: nothing publishes on it (`published_at` and `status = 'scheduled'`
--    do that).
--
-- Neither touches `blog_posts.updated_at`: no row of `blog_posts` is rewritten.

ALTER TABLE blog_posts_to_games ADD COLUMN IF NOT EXISTS position integer NOT NULL DEFAULT 0;

WITH unnumbered AS (
  SELECT post_id
  FROM blog_posts_to_games
  GROUP BY post_id
  HAVING count(*) > 1 AND max(position) = 0
),
numbered AS (
  SELECT l.ctid AS row_id,
         (row_number() OVER (PARTITION BY l.post_id ORDER BY l.ctid) - 1)::integer AS n
  FROM blog_posts_to_games l
  JOIN unnumbered u ON u.post_id = l.post_id
)
UPDATE blog_posts_to_games l
SET position = numbered.n
FROM numbered
WHERE l.ctid = numbered.row_id;

CREATE INDEX IF NOT EXISTS blog_posts_to_games_position_idx ON blog_posts_to_games (post_id, position);

ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS planned_at timestamptz;

CREATE INDEX IF NOT EXISTS blog_posts_planned_idx ON blog_posts (planned_at) WHERE planned_at IS NOT NULL;
