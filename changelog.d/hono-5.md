- **Kons accept hono 5.** Every kon's `hono` peer is `^4.7.0 || ^5.0.0`, so a kon installs on a
  0.9.5 server (hono 4) and on one with hono 5 (Kitsuden/kitsuden#101). kon-games, kon-academy-lms
  and kon-crm compile on both: the routes that read a body field by field ask for
  `c.req.json<LooseBody>()` (hono 5 types the body as `unknown`), and kon-crm's custom-field
  filters take a query value that may be `undefined`.
