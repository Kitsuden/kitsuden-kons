- **kon-blog 2.4.0: who can read a post, a paywall, RSS and sitemap, email per post, game patch.**
  Migration `0015`. `access` is `public`, `members` (any signed-in account) or `paid` (a live
  kon-members grant for one of `accessTierIds` or a tier above the lowest of them). A `paywall`
  block ends the free part: a reader without access gets the blocks before it, the excerpt and
  `gated: true`, and the rest leaves the API by no route, feed, search vector or event.
  `GET /api/blog/rss.xml` and `GET /api/blog/sitemap.xml` (with `hreflang` alternates).
  `emailMode` and `emailNewsletterId` choose whether and where a post is mailed;
  `POST /api/blog/:id/email-test` sends one copy to the asker. `gamePatch` records the game
  version a post was written for.
- **kon-games 2.4.0: `currentPatch`.** Migration `0004`: the version a game is at now, for a site
  to say a guide may be out of date.
- **kon-newsletter 1.5.0: mails per post.** Follows kon-blog's `emailMode` and
  `emailNewsletterId` (a missing or inactive newsletter sends nothing), mails a members or paid
  post as its excerpt and a link, and sends the editor's test copy.
