# API for your website

Three calls let your site tell Own Your Email about people and what they do. Create a key in **Settings → Connect your website → New key**. Each key works for one brand.

**Call these from your server only.** The key is a secret, and the endpoints do not answer browser (CORS) requests. For a sign-up box on a page, use a Sign-up form.

A website key does not sign Claude or ChatGPT in. That connection is a different address (`/mcp`) and is described in the README under "Use it from Claude or ChatGPT".

Every request is JSON with these headers:

```
Authorization: Bearer YOUR_KEY
Content-Type: application/json
```

## POST /api/v1/identify

Adds or updates a person.

| Field | Type | Notes |
|---|---|---|
| `email` | text, required | |
| `first_name`, `last_name` | text | A blank value does not erase a saved name |
| `props` | object | Your own details, such as `{ "plan": "gold" }`. Merged with what is saved. Values are text, numbers or true/false |
| `lists` | array | List names or ids. Joining a list can start an automation |
| `consent` | `true` | They asked for marketing email just now. Must be the JSON value `true`, not the text `"true"`. Without it the person is saved with no consent and gets no marketing email |
| `consent_source` | text | Where they agreed, for your records. Example: `"website footer form"` |
| `resubscribe` | `true` | Only when the person themself opted back in after unsubscribing |
| `phone` | text | Mobile number. A 10-digit number is read as the brand's home country |
| `sms_consent` | `true` | They gave written agreement to marketing texts at this number just now |
| `sms_consent_source` | text | Where they agreed to texts |
| `sms_confirmed` | `true` | Only if your site already confirmed this number itself (for example with its own reply-YES text). Without it, Own Your Email texts the number once asking for a YES, and `sms_status` is `pending` until the reply arrives |

Answer: `{ "ok": true, "created": true, "id": 12, "status": "subscribed", "sms_status": "none" }`

A person who unsubscribed stays unsubscribed unless `resubscribe` is `true`. A person who texted STOP can only opt back in by texting START.

## POST /api/v1/track

Records something a person did, and starts any automation tied to that event.

| Field | Type | Notes |
|---|---|---|
| `email` | text, required | The person is created if new (without marketing consent) |
| `event` | text, required | Example: `"Package Shipped"`. Spelling must match the automation exactly |
| `props` | object | Details the email can use, such as `{{ event.item }}`. 16,000 characters at most |
| `value` | number | A money amount, if there is one |
| `time` | number or text | When it happened: milliseconds, or an ISO date. Default: now |
| `dedupe_key` | text | The same key twice is recorded once, so retries are safe. Use your own order or shipment id |
| `profile` | object | `first_name`, `last_name`, `props` to save on the person at the same time |

Answer: `{ "ok": true, "recorded": true }`. `recorded` is `false` when the `dedupe_key` was seen before.

## POST /api/v1/unsubscribe

`{ "email": "ann@example.com" }` records an email opt-out that reached you some other way (a reply, a phone call).

## GET /api/v1/lists

Answer: `{ "brand": { "name": "Acme", "live": true }, "lists": [{ "id": 3, "name": "VIP" }] }`. Also a quick way to check a key.

## POST /api/v1/templates

`{ "name": "Fall sale", "subject": "Fall sale starts Friday", "html": "<!doctype html>…", "source_url": "https://…" }` keeps a finished email as a saved email (raw HTML), for bringing emails over from another service. Scripts, frames, event handlers and unsafe links are removed. At most 400,000 characters. The query and `#` part of `source_url` are dropped. Answer: `{ "ok": true, "id": 7, "name": "Fall sale" }`.

## POST /api/v1/forms/TOKEN

The address behind each Sign-up form. This one may be called from a browser. Send `{ "email": "…", "first_name": "…" }`. With "confirm by email first" switched on, the person is added only after pressing the button in the confirmation email.

## Product views: /s/PUBLIC_KEY.js and POST /t/v/PUBLIC_KEY

Settings → Your website → Product views gives one line to add to every page: `<script src="https://your-address/s/PUBLIC_KEY.js" async></script>`.

- Once a site has loaded the script, email links to that site (the brand's website and its Shopify store) carry a signed `_oye` code for the person who clicked. The script keeps it in that browser and removes it from the address bar.
- With the code, the script sends `Viewed Product` on product pages (Shopify product data, or `og:type` product) and `Active on Site` once a visit on other pages. Visitors without a code send nothing.
- `Viewed Product` props: `product_id`, `name`, `url` (must be on the shop's own site), `image` (https only), `price`. The same product counts once an hour; `Active on Site` once a day.
- Custom sites can send their own: `window.ownYourEmail.track("Viewed Product", { name, url, image, price })`.

## Limits and errors

| Call | Limit per sender address |
|---|---|
| identify, unsubscribe | 600 a minute |
| track | 1,200 a minute |
| forms | 12 a minute, and 300 sign-ups an hour per form |

| Status | Meaning |
|---|---|
| 400 | Something in the request is wrong. `error` says what |
| 401 | The key is missing or not valid |
| 415 | The body was not sent as JSON |
| 429 | Too many requests. Wait a minute |

Requests over 256 KB are refused.

## Health and backups

`GET /api/health` needs no key. It answers `{ "ok": true, "version": "0.3.1", "worker": "ok", "last_backup": "2026-12-02T15:00:00.000Z" }`. `last_backup` is the time of the newest automatic or on-demand backup, or `null` if there is none. Status 503 means the background worker has stalled.

The backup calls below are not part of the website API. They need the owner to be signed in to the app in the same browser (the session cookie), not a brand key. A team member gets 403.

| Call | What it does |
|---|---|
| `GET /api/admin/backups` | `{ "daily": true, "keep": 7, "last_error": null, "link": null, "backups": [{ "name": "backup-2026-12-02-15-00-00", "at": "2026-12-02T15:00:00.000Z", "size": 1234567 }] }`, newest first. `size` is in bytes. `link` is `{ "created_at", "last_used_at" }` when a backup link exists. `last_error` is `{ "at", "message" }` when the last attempt failed |
| `POST /api/admin/backups` | Takes a backup now. Sends the app's `X-CSRF` header like every signed-in change. Answers the same as the list, plus `"backup": { "name", "at", "people" }`. 409 if one was taken in the same second. 12 an hour |
| `GET /api/admin/backups/latest.tar.gz` | The newest backup as one file: the database copy, `secret.key` and `uploads/`, inside a folder named after the backup. 404 if there is none. 12 an hour. Keep the file private |
| `POST /api/admin/backups/link` | Makes the backup link, replacing any older one. Sends `X-CSRF`. Answers `{ "url": "https://your-address/backup/latest.tar.gz#<secret>", "created_at": "..." }`. The address is given only in this answer; only its SHA-256 hash is stored. 12 an hour |
| `DELETE /api/admin/backups/link` | Cancels the backup link. Answers `{ "ok": true }` |

`GET /backup/latest.tar.gz` with the header `Authorization: Bearer <secret>` needs no sign-in: the secret is the permission, and it travels in a header so it is not written to request logs. It answers the same file as the owner's download. A wrong, replaced, cancelled or missing secret answers 404, the same as an unknown address. Limit: 6 tries an hour per address.

## Own Your Replies

The signed API that Own Your Post uses to make offer pages (`/api/replies/v1`) is described in
[REPLIES.md](REPLIES.md), with the shared contract and a worked signing example in
[contracts/replies-v1.json](contracts/replies-v1.json). It does not use API keys from this page.
