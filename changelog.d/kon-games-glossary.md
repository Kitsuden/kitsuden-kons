- **kon-games 2.6.0: a glossary per game.** `glossary` on a game (create and update, replaced as a
  whole, at most 300 terms): `[{ term, keep?, translations?: { <locale>: text }, note? }]`. `keep`
  means the name is never translated; `translations` holds its official name per language.
  kon-blog 2.7.0 gives the terms that appear in a post to its AI when it translates the post or
  helps write it. Migration `0005_glossary.sql` adds one nullable column.
