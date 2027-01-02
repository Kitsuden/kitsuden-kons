# Grimoires

A grimoire is a curated set of kons with a theme: one folder that says "this installation is a
shop" or "this installation is a world wiki". It holds no code.

| Grimoire | Kons it turns on | Optional |
| --- | --- | --- |
| `grimoire-default` | none | kon-crm |
| `grimoire-commerce` | kon-ecommerce, kon-payments | kon-newsletter, kon-crm, kon-comments, kon-booking |
| `grimoire-corporate` | kon-crm, kon-dms, kon-directory | |
| `grimoire-documents` | kon-vlkr, kon-dms | kon-directory, kon-members |
| `grimoire-gaming` | kon-games, kon-wiki | kon-tierlist, kon-maps, kon-formulas, kon-character-builder, kon-cardsim, kon-collection, kon-streamers, kon-comments, kon-newsletter |
| `grimoire-sharepoint` | kon-dms | kon-directory |
| `grimoire-tournaments` | kon-esports, kon-broadcast, kon-games | kon-booking, kon-payments, kon-streamers |
| `grimoire-worlds` | kon-wiki, kon-maps, kon-lore | kon-character-builder, kon-formulas, kon-collection, kon-comments |

They lived in the core (`packages/grimoires` of Kitsuden/kitsuden) until 2027-01-01. The core
is a backend for any app and names no kon it does not ship, so a list of kons belongs next to
the kons it names.

## What is in a folder

| File | What it is |
| --- | --- |
| `grimoire.json` | The manifest: `id` (the folder's name), `kons`, `optional_kons`, `konConfig`, the theme's entry |
| `kitsuden.json` | The theme's own manifest (`"type": "theme"`). It is not the grimoire: its id is another |
| `variables.css` | The theme: CSS custom properties the panel loads |
| `seed.sql` | Run once, the first time the grimoire is activated |

## Using one

The server looks for grimoires in the folder `KITSUDEN_GRIMOIRES_DIR` names, and otherwise in
its own `packages/grimoires`, where an image or a checkout keeps the ones it installed.

```bash
# A checkout of the core next to this repository
KITSUDEN_GRIMOIRES_DIR=../kitsuden-kons/grimoires
KITSUDEN_ACTIVE_GRIMOIRE=grimoire-worlds
```

The production image copies every folder here into `packages/grimoires` when it is built with
this repository as its `kons` build context (`docker/install-kons.mjs` in the core). A project
made by `kitsuden init --template <id>` gets `KITSUDEN_GRIMOIRES_DIR` from its `setup`.

Activating a grimoire turns its kons on; it does not install them. A kon it names that is not
installed stays off, and the panel says so.

## Adding one

1. `grimoires/grimoire-<name>/` with the four files above. The `id` in `grimoire.json` is the
   folder's name: the server finds a grimoire by that id, not by the folder.
2. Name kons by their full id (`kon-wiki`). `kons` is what the grimoire needs; `optional_kons`
   is what it offers. Do not list a kon every installation already has (the core's own, and the
   `essential` tier: kon-blog, kon-members).
3. `pnpm test:guards` runs `tests/guards/grimoires.test.ts`, which checks all of that.
