- **kon-streamers: is the site's own channel live.** New public `GET /api/streamers/site-live`
  (`get-site-live`): whether the Twitch channel saved in General settings → Social is live right
  now, as `{ configured, live, reason? }`, cached for 60 s. It is the route the core served as
  `GET /api/settings/social-live`, with the same body; the core no longer holds a Twitch client and
  hands kons the site's links instead (`ctx.site.social()`). It needs `TWITCH_CLIENT_ID` and
  `TWITCH_CLIENT_SECRET` in the API's environment, as before, and a Kitsuden that has
  `ctx.site.social`; on an older one it answers `configured: false`. A site that read the old
  address points at the new one and has kon-streamers enabled.
