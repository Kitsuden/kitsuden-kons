# Connecting WhatsApp, Messenger and Instagram: the Meta app

What to create at Meta and what to paste into koe, in order. Spanish: [meta-setup.es.md](meta-setup.es.md).

> This guide is written from koe's code and Meta's documentation. It has not yet been walked through
> on a live Meta account, and Meta renames its screens often: trust the names of the values (phone
> number id, system user token…) over the names of the menus.

## Before you start

- A Kitsuden API reachable over **HTTPS** from the internet. Meta does not call `localhost`.
- `KITSUDEN_SECRETS_KEY` set in the API. Without it koe answers 409 when you connect a Meta channel.
- koe installed, and you as a koe admin (the **koe** view in the Kitsuden admin).
- A Meta Business portfolio (business.facebook.com) you administer. For WhatsApp, a phone number
  that is not registered in the WhatsApp or WhatsApp Business app.

## 1. Create the Meta app

1. Go to developers.facebook.com → **My Apps** → **Create App**.
2. Choose the **Business** type and link it to your Business portfolio.
3. Add the products you need: **WhatsApp**, **Messenger**, **Instagram**.
4. In **App settings → Basic**, copy the **App secret**. koe uses it to check that each webhook
   really comes from Meta. Every channel of this app uses the same secret.

## 2. The webhook (once per app)

1. In the Kitsuden admin open **koe → Webhook**. Copy the **Callback URL**
   (`https://<api>/api/koe/webhooks/meta`), type a **verify token** of your own (any long random
   text) and save it.
2. In the Meta app, open the webhook configuration of each product, paste the callback URL and the
   same verify token, and verify. Meta calls koe at once; it only passes when the token matches.
3. Subscribe to these fields:

| Product | Fields |
| --- | --- |
| WhatsApp Business Account | `messages`, `message_template_status_update`, `message_template_quality_update`, `phone_number_quality_update` |
| Messenger (Page) | `messages`, `messaging_postbacks` |
| Instagram | `messages` |

## 3. WhatsApp

You need four values:

| koe field | Where it comes from |
| --- | --- |
| Phone number id | WhatsApp → API Setup, under the number. It is **not** the phone number. |
| WhatsApp Business Account id | The same screen. Templates live in this account. |
| Access token | A **system user** token (below). The temporary token of API Setup expires in a day. |
| App secret | Step 1. |

The system user token:

1. Business settings → **Users → System users** → add one with the **Admin** role.
2. **Assign assets**: the app (full control) and the WhatsApp account (full control).
3. **Generate token** for the app, with no expiry, and the permissions
   `whatsapp_business_messaging` and `whatsapp_business_management`.

Then in **koe → Channels → Connect channel** choose WhatsApp, paste the four values, and use
**Check connection** in the channel's menu. Templates: **koe → Templates → Sync from Meta**.

## 4. Messenger

1. In the app's Messenger settings, add your Facebook **Page** and generate its **Page access
   token** (permissions `pages_messaging` and `pages_manage_metadata`).
2. In koe connect a **Messenger** channel with the **Page id**, the Page token and the app secret.

## 5. Instagram

1. The Instagram account must be a **professional** account linked to a Facebook Page, with
   message access allowed for connected tools in the Instagram app's settings.
2. Use the linked Page's token, with `instagram_basic` and `instagram_manage_messages` as well.
3. In koe connect an **Instagram** channel with the **Instagram account id**, that token and the app
   secret.

## 6. Before real customers: going live

- While the app is in **development** mode only people with a role in the app can write to it.
- To talk to anyone, Meta asks for **business verification** and, for Messenger and Instagram,
  **App Review** of the permissions above (advanced access). Then switch the app to **Live**.
- WhatsApp: add a payment method to the WhatsApp account. Meta bills templates, and since
  2026-10-01 also free-form answers past each number's free monthly allowance. Keep the price
  table in **koe** (`PUT /api/koe/config/pricing`, categories `marketing`, `utility`,
  `authentication`, `service`) up to date from Meta's rate card: koe assumes no prices.

## If it does not work

| What you see | Usual cause |
| --- | --- |
| Meta refuses to verify the webhook | The verify token differs from the one saved in koe, or the API is not reachable over HTTPS. |
| 409 when connecting a channel | `KITSUDEN_SECRETS_KEY` is not set in the API. |
| The channel shows an error after **Check connection** | The token expired or lacks a permission, or the id is the phone number instead of its id. |
| Messages arrive at Meta but not at koe | The webhook fields are not subscribed, or the app secret in the channel is another app's. |
| You can answer but not write first | Outside the 24-hour window WhatsApp only accepts an approved template. |
