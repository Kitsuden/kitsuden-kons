- **kon-games 2.5.0: a game's new patch ships inside a content release.** With a core that has
  content releases (`/api/releases`), kon-games offers the kind `games:patch`: `set-patch` with
  `{ "version": "5.3" }` moves the game's `currentPatch` when the release publishes, in the same
  transaction as the posts and pages that go with it, and the release's revert puts the previous
  patch back. The item names the game by slug or id. An older core has no releases and the kind is
  simply not offered.
