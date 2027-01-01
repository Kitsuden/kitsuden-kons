- **kon-blog 2.7.2: installs from the panel on a production database.** Its first migration replaced
  `update_updated_at_column()`, a core function the limited role of a panel install does not own, so
  the install failed with "must be owner of function". It now uses the core's. Databases that already
  applied that migration are not touched: its previous checksums are declared in `history.json`.
  It needs a core without the leftover blog functions and types (core migration 0107), which is also
  what lets kon-games install.
