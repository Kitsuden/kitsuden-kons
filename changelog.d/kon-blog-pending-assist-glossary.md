- **kon-blog 2.7.0: a guide's new text waits for the patch, the AI helps write, and it follows the game's glossary.**
  - **Pending version.** `PUT/GET/DELETE /api/blog/:id/pending` keeps a published post's next text
    without showing it: readers see the published text until a content release applies it with the
    new `blog:post` action `apply-pending` (in the release's transaction, like `publish`). The
    release's revert puts the old text back and the pending version with it. The post's preview link
    shows it with `?version=pending`, so a patch day can be checked post by post before it goes out.
  - **Writing help.** `POST /api/blog/ai/assist` shortens, lengthens or proofreads a text, or
    proposes up to 3 SEO titles, excerpts or meta descriptions. It writes nothing; it uses the agent
    and the daily limit chosen in `/ai/settings`, and refuses an answer that adds a link.
  - **Glossary.** AI translation and writing help get the terms of the post's games' glossaries
    (kon-games 2.6.0) that appear in the text: names that are never translated, and official names
    per language.
  - **Slugs from a title keep their letters.** A post created without a slug took it from the title
    with accented letters turned into hyphens («Guía» was `gu-a`); it now drops the accent (`guia`),
    as `generateSlug` already did for content targets. Applies to `POST /api/blog`, the workflow's
    create and translation prefixes. Existing slugs are not changed.
