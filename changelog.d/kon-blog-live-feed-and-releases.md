- **kon-blog 2.5.0: sites update by themselves, and posts ship with a content release.** The
  public realtime channel `kon:blog:published` announces `post:changed` and `post:gone` (ids,
  slugs and language only, after commit) whenever a published post is created, edited,
  published, restored, unpublished or deleted, so a site refetches it at once instead of waiting
  for its cache; a draft is never announced. With a core that has content releases
  (`/api/releases`), kon-blog offers the kind `blog:post` (`publish`, `unpublish`), applied in the
  release's single transaction and reverted from its snapshot; a post a release publishes emits
  `blog:post:published` after commit like any other.
