- **kon-character-builder 1.4.0: a short share address for any build, with or without an account.**
  `POST /api/builder/builds/share` (`share-build`) stores a build as `unlisted` and returns its row;
  the site serves `/b/<id>`. With a session the build is saved to the account. Without one it is
  stored with no owner: the same build is stored once, one address shares at most 20 in 10 minutes,
  and anonymous shares as a whole are capped. New builds get a 10-character id (builds saved before
  keep theirs), and a pieces build can carry `build.page`, the site path of its planner. A link planner
  whose path has `//` or `..` is now refused on save (422): that path ends up in a link of the site.
