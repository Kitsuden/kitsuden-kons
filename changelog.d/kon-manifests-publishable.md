- **Every kon can be published to a signed registry.** 34 of the 37 kons had a kon.json that
  `kitsuden kon publish` refused, so none of them could be installed from the panel
  (Kitsuden/kitsuden#122). They now declare `author`, a `kitsuden` range where they had none
  (kon-broadcast, kon-ingest, kon-members: `>=0.9.0`), and `permissions`: the fine scope of each
  operation, the operations the core treats as sensitive, and the outside hosts the server code
  calls (kon-dc, kon-payments, kon-newsletter, kon-crm, kon-esports, kon-broadcast, kon-streamers,
  kon-blog; kon-koe already listed its own). kon-koe gains the scopes and sensitive operations its
  hosts-only block lacked. A new guard, `tests/guards/kon-permissions.test.ts`, fails when a kon
  gains or loses an operation and its kon.json does not follow. No kon version changes.
