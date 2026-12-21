- **The reader is a Kitsuden account: kon-members 2.0.0, kon-newsletter 1.4.0.** Owner's decision
  2026-12-16: one identity for the reader, in the core, as WordPress does with its subscribers.
  - **kon-members 2.0.0 (breaking).** Its own sign-in is gone: `POST /signin`, `/signin/verify`,
    `/signout`, the `kitsuden_member` cookie, the `members.signin` e-mail, `MEMBERS_SIGNIN_URL`,
    `MEMBERS_SIGNIN_MAIL` and the `members.signin-requested` event. The reader signs in with the
    core (a core with `KITSUDEN_SIGNUP=readers` lets readers create an account by magic link, role
    `user`). The member is found by `authUserId`, and linked or created on the core's
    `auth:user.created` or on the first `GET /me`: an existing member with the same address is
    linked only when the account's address is verified; never for an agent. So kon-payments'
    subscriptions now reach the reader who paid. New `PATCH /api/members/me` (`update-reader`):
    the reader changes their name and newsletter choice, announced as
    `members:newsletter.subscribed` / `.unsubscribed`. `member_signins` and `member_sessions`
    stay, no longer written. Sites: point the sign-in page at the core's magic link.
  - **kon-newsletter 1.4.0.** Follows those events: a reader who turns the newsletter on is
    subscribed with the consent sealed then (no confirmation e-mail), and one who turns it off is
    unsubscribed and suppressed. Their own subscribe lifts only the suppression their own
    unsubscribe made. The unsubscribe link, the one-click and a provider's complaint announce
    `newsletter:member.unsubscribed`, and the member's flag follows. `nl_members` stays the
    delivery record; visitors without an account still use the double opt-in form.
  - **A form subscriber who later makes an account.** kon-newsletter ties their row to the new
    account (only with a verified address) and, if they are subscribed, announces
    `newsletter:member.linked`; kon-members creates or links the member already subscribed. A
    confirmed sign-up (`newsletter:member.subscribed`, now with `userId`) also marks the member
    with that address subscribed. Before, such a reader's profile said "no newsletter" while they
    kept receiving it.
  - **Linking race.** `memberForAccount` gave up when the member was linked to the same account
    between its two reads (the account's own event and `/me`, or two `/me` at once).
