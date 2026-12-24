- **kon-blog 2.6.0: translate posts with AI, one at a time or in bulk, on the site's own key.**
  Migration `0017` adds four tables and no column to `blog_posts`. A site administrator chooses the
  core agent identity that translates and a daily limit of model calls (`PUT /api/blog/ai/settings`;
  the model and key are that agent's); every call goes through the core's agent engine with no
  tools, the injection filter and a schema-checked JSON answer, and the quota is counted atomically
  outside the request's transaction, as in kon-academy-lms. `POST /api/blog/:id/ai-translations`
  translates one post; `POST /api/blog/ai/translation-jobs` plans up to 50 posts × 10 languages (at
  most 100 translations) from ids or a filter, runs one core queue job per item
  (`blog:ai-translations`) and reports each item at `GET /api/blog/ai/translation-jobs/:jobId`; a
  failed item says why and never stops the others, and a job can be cancelled. Nothing the AI
  writes is published or lands on a live row: a missing language becomes a draft made as
  `create-translation` makes one, and an existing translation (outdated, or any with
  `includeCurrent`) gets the requester's autosave to review, save and mark current, never replacing
  their unsaved work. Title, excerpt, BLUF, FAQ, SEO fields, image alt texts and captions and the
  text of the text blocks are translated; block ids, Markdown, links and other blocks are kept, and
  a translation that changes a link is refused. Each result carries an editorial note and its
  provenance (agent, provider, model, trace) in `blog_ai_translations`. 409 without an agent engine
  or a chosen agent; bulk also needs the core's job queue.
