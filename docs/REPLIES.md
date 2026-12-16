# Own Your Replies (Own Your Email side)

Offer pages for social posts, made from Own Your Post. Someone comments on an Instagram post, gets a link (from the
owner's DM tool, or later from Own Your Post itself), and lands on a short page with what the post promised. They can
also choose to join the brand's list, but only after pressing the button in one confirmation email.

Own Your Email owns every email address, consent record, list membership and suppression. Own Your Post only ever
sees the offer link and four totals.

Code: `server/replies.js`. Screen: `web/pages/replies.js` (More, Own Your Replies). Tests: `test/replies.test.js`.
Contract with Own Your Post: `docs/contracts/replies-v1.json` (the same file is in the Own Your Post repo).

## Off by default

Nothing changes for a brand until its owner makes a connection code. With no connection there are no offer pages, and
the API answers every signed call with 401. Existing forms, lists and automations behave as before.

## How a connection is made

1. Own Your Replies, Connect Own Your Post. Pick one list. "Start this list's automations" is off unless ticked.
2. A one-time code (`oyrp_…`) is shown once. It works once and expires after 15 minutes.
3. Own Your Post trades the code for a key (`oyrk_…` id plus a secret). The key is `pending` until Own Your Post's
   owner has seen this brand's and list's names and confirmed. Only then can it make offers.
4. Ending the connection (here or in Own Your Post) closes sign-up on all its offers at once.

## The signed API (`/api/replies/v1`)

Every call except `pair` carries `x-oyr-key`, `x-oyr-timestamp` (ms), `x-oyr-nonce` and `x-oyr-signature`:
base64url HMAC-SHA256, keyed with the base64url-decoded secret, over

```
OYR1\nMETHOD\nPATH\nTIMESTAMP_MS\nNONCE\nsha256hex(raw body)
```

Requests more than 5 minutes off this server's clock, or reusing a nonce, are refused. A worked example with a fixed
key, body and signature is in the contract file; both repos test against it.

| Call | What it does |
| --- | --- |
| `POST /pair` (unsigned, 10 per 15 min per address) | `{ code, peer: { origin, workspace_id, workspace_name } }` → `{ contract_version: 1, grant: { key_id, secret, status, brand, list } }` |
| `GET /grant`, `POST /grant/confirm`, `DELETE /grant` | Read, confirm, end the connection |
| `POST /campaigns` | `{ destination_id, revision, idempotency_key, name, offer }`. The same key and body returns the same campaign (`created: false`); the same key with a different body is `409 idempotency_conflict`; a second campaign for the same destination and revision is `409 revision_exists` |
| `GET /campaigns/:ref` | The campaign and its totals |
| `POST /campaigns/:ref/status` | `active`, `paused` or `archived` |

Totals (`metric_version` 1):

- `new_confirmed`: first-ever confirmed subscription to this brand, through this offer. A person is "new" for at most one offer per brand, ever.
- `returning_confirmed`: already subscribed, and confirmed through this offer.
- `new_still_subscribed`: of the new ones, those still subscribed now.
- `waiting_for_confirmation`: asked, not yet confirmed, not expired.

Comments and DMs are never counted here: Own Your Email can't see them.

## The public pages

- `/r/:token`: the offer. Content first, then an optional sign-up with an unticked box showing the owner's exact words,
  a honeypot, the postal address. `?preview=1` shows it with the form disabled. Paused: content stays, "Sign-up for
  this offer is closed". Ended: "This offer has ended". Strict CSP, `noindex`, no referrer.
- Posting the form always gives the same neutral "Check your inbox" answer, whether the address is new, known,
  unsubscribed, suppressed or throttled. At most one confirmation email per address per hour, and 300 sign-ups per
  offer per hour.
- `/rc/:token`: the link in the confirmation email. Opening it only shows a button (so mail scanners confirm nobody);
  pressing it confirms. Links last 48 hours and work once. Unsubscribed and suppressed people are never re-subscribed.
- On confirm: the person is added to the connection's list. Automations for that list start only if the connection
  allows it, and only once. A `Confirmed Offer Sign-up` event records the consent words and offer revision.

## Data and retention

| Table | Holds | Kept |
| --- | --- | --- |
| `reply_pair_codes` | hashed one-time codes | 1 day after expiry |
| `reply_grants` | connection, encrypted secret, list, peer name | until deleted with the brand |
| `reply_nonces` | used nonces | 15 minutes |
| `reply_campaigns` | offer words, status, public token | with the brand |
| `reply_attempts` | hashed confirm token, consent words, status | unconfirmed: 30 days; confirmed: with the brand |
| `reply_credits` | one row per confirmed person per offer (new / returning) | with the brand |

## Try it on your computer

```
node tools/replies-practice.js --reset
```

Starts a throwaway copy at http://localhost:4455 with one made-up brand (Jack's Cookies, list Cookie Club, two
existing subscribers at `@example.com`). Sign in as `practice-owner@example.test` / `practice-only-password`. Data lives
in `./data-replies-practice` (git-ignored). The brand is a demo brand on a localhost install, so it can never leave test
mode: confirmation emails are written to the Outbox and never sent. Pair it with Own Your Post's practice mode
(Own Your Post repo, `docs/replies.md`).

## Turning it off

- One brand: end its connections (Own Your Replies, End). Offer pages close sign-up at once.
- Whole install: the feature has no switch of its own because it does nothing until a code is made. To remove it,
  revert the `replies` commit; the six `reply_*` tables can stay (nothing reads them) or be dropped by hand.
