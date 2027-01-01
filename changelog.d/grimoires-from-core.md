- **The grimoires live here now.** The eight grimoires (`default`, `commerce`, `corporate`,
  `documents`, `gaming`, `sharepoint`, `tournaments`, `worlds`) moved from the core's
  `packages/grimoires` to `grimoires/` in this repository, unchanged. A grimoire is a list of kons
  with a theme, and the core names no kon it does not ship, so the list belongs next to the kons it
  names. A server finds them through `KITSUDEN_GRIMOIRES_DIR`, and the production image copies
  them from its `kons` build context (Kitsuden/kitsuden, same day). A new guard,
  `tests/guards/grimoires.test.ts`, takes over what the core checked against a sibling checkout:
  every kon a grimoire names exists, none is named twice, none is one every installation already
  has, the manifest's id is the folder's name, and the description does not promise a kon the
  list lacks. No kon changes.
