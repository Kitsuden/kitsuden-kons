- **Kons declare what the core knew about them by name.** The core no longer keeps lists of kon
  ids; each kon says it in its kon.json, which an older core ignores and a core from 2026-12-21 on
  reads. kon-ecommerce and kon-payments claim their event namespaces (`events.namespaces`:
  `shop`, `payment`); kon-koe, kon-assistant and kon-ingest their former queue names
  (`queues.formerNames`), and kon-ingest the core's `kitsuden-embeddings` queue
  (`queues.coreQueues`); kon-assistant its former id (`formerIds: ["kon-chat"]`); kon-games its
  `games` and `games-editorial` contracts (`contracts`); kon-academy-lms and kon-booking that their
  tables stay out of the merged schema (`schema.merge: false`); kon-blog that the team works in it
  (`admin.team`, jump key `b`, a Posts count on the panel's home page). The schema in
  `schemas/kon-schema.json` documents each key. **Ship these kons before or with that core:** it
  reads only the declarations, so an older kon on it loses its event names and legacy queues.
- **kon-comments: the commentable subjects are the kon's own.** `COMMENTABLE_SUBJECTS` and its
  helpers moved from the core's `@kitsuden/shared` to `comments.subjects.ts`, with the same three
  subjects (`blog_post`, `block_page`, `wiki_page`). The kon works on an older core and on a core
  that no longer exports them.
