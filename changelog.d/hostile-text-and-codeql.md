- **kon-cardsim 2.6.2: a pasted deck list can no longer stop the server.** One line with 500 spaces, from
  any signed-in account, kept the API busy for more than 20 seconds. Lists read the same as before.
- **kon-agile 1.5.1, kon-blog 2.7.1, kon-dms 2.2.1 and kon-crm 1.3.2: text is read in one pass.** HTML with
  thousands of unfinished tags in an issue, a post or a document, and an email made of dots given to
  `planCapture`, took seconds or minutes.
- **kon-ingest 0.2.4: an HTML page is read in one pass.** 100,000 unfinished tags took ten seconds of the
  worker, and a page may hold seven million characters.
- **kon-blog 2.7.1: the plain text of a FAQ keeps no unfinished tag.** `<img src=x onerror=…` with no `>`,
  or a script closed with `</script >`, came through `stripHtmlTags`. "a < b" is now kept as text.
- **kon-broadcast 1.1.2: the local agent reads the game client.** It never accepted the client's own
  certificate, so it sent nothing. It accepts it on this computer only.
- **kon-broadcast 1.1.2: `?api=` on an overlay stays on the same site.** A link could show another site's
  data under the tournament's domain.
