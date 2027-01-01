- **kon-blog 2.7.2: it can be installed from the panel's catalog on a production server.** Its first
  migration defined `update_updated_at_column()` again, a function that is the core's. As the
  administrator that changed nothing; from the catalog, where a running API migrates with the limited
  DDL role, the install stopped at "must be owner of function update_updated_at_column" and rolled
  back. The migration now uses the core's function. A database that already applied it is not touched
  (its earlier checksum is declared in `history.json`).
- **Every kon's migrations are run as the limited DDL role in CI.** `scripts/limited-role-migrations.mjs`
  migrates the core alone as the administrator, creates the role with the grants of Kitsuden's
  `docker/start-with-check.sh`, and applies each kon's migrations as that role, listing every statement
  it refuses. A migration that replaces, alters or drops something the kon did not create used to pass
  CI (which migrated only as the administrator) and fail on a production server. kon-blog and kon-games
  also need Kitsuden's migration 0107, which drops the types and search functions that their tables
  left in the core.
- **The shop's order-number tests no longer fail on the first of January.** They expected the number
  to start with `2026`; it starts with the year the order is placed in.
