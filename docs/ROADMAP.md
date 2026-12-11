# Roadmap and capability register

Built in phases so each one can be checked before the next starts. Status words: **Done** (built and tested as described), **Next**, **Later**, **Out of scope**.

## Phase 1: working product, local (done 2026-11-30)

| Capability | Status | Evidence |
|---|---|---|
| Multiple brands, fully separate data | Done | `test/engine.test.js` "brands stay separate", "a key only ever writes to its own brand" |
| Owner sign-in, sessions, CSRF guard, rate limits | Done | http test: 401 without session, 403 on bad token, second setup refused |
| Profiles, custom details, event history | Done | engine tests; profile screen checked in browser |
| Lists, segments (rule engine) | Done | "segments and rules" test |
| CSV import with consent handling; CSV export | Done | "import keeps unsubscribes…" test |
| Automations: list-join and event triggers, email / wait / split, filters, re-entry, exit event | Done | "welcome series" and "event flow" tests; builder checked in browser |
| Campaigns with approve step, scheduling, cancel | Done | "campaign" test; approve dialog and test run checked in browser |
| Block editor, HTML mode, merge tags, live preview | Done | render tests; editor checked in browser. Rich text, signatures and sender settings added 2026-12-01 (below) |
| Unsubscribe page, one-click header, suppression on bounce/complaint | Done | http test; consent test |
| Open and click tracking with signed redirect | Done | http test (tampered redirect refused) |
| Test mode and go-live guard | Done | "a brand in test mode never calls the sending service"; guard checked through the API |
| Sending: Resend, SMTP | Resend: real test emails delivered 2026-12-01 (SPF, DKIM and DMARC passed at Gmail). SMTP: built | SMTP client tested against a local socket only. No full campaign to a real list yet |
| Hosted sign-up forms | Done | http test |
| Resend bounce/complaint webhook | Confirmed with a real "delivered" event 2026-12-01 | a real bounce and a real complaint have not been seen yet |
| SPF / DKIM / DMARC checker | Run against a real domain 2026-12-01 | all three found |
| Safety rules from the 2026-11-30 code review (no blind retries, held mail on pause, test runs stay test runs, form cannot undo an unsubscribe, setup code on public servers) | Done | `test/safety.test.js` |

## Phase 2: first real brand

- Put it online (host, `PUBLIC_URL`, persistent disk, backups, uptime check). Online on Railway since 2026-12-01; no backup on Railway yet (its own backups need the Pro plan; on Hobby use `node server/cli.js backup` from the Console) and uptime check still to set.
- Sending domain set up and verified with the chosen service.
- Rebuild the first brand's automations from its current tool, in test mode, and compare output email by email.
- Point the site's event calls at Own Your Email, go live, switch the old tool off.
- Confirm real delivery, a real unsubscribe, a real bounce.

## Phase 2b: text messages and hardening (0.2, 2026-12-02)

| Capability | Status | Evidence |
|---|---|---|
| Text campaigns and automation steps (Twilio) | Built. Never run against real Twilio | `test/sms.test.js` uses a stand-in service |
| Separate consent per phone number, STOP / START, carrier-refused numbers | Done | `test/sms.test.js` |
| Daytime-only marketing texts in each recipient's time zone (from the area code) | Done | `test/sms.test.js` |
| Confirmed sign-up (double opt-in) for forms, per-form hourly cap | Done | `test/hardening.test.js` |
| Image upload | Done | `test/hardening.test.js` |
| Rate limits that cannot be dodged with a forged address or a trailing slash; per-account sign-in lock | Done | `test/hardening.test.js` |
| Backup and owner password reset commands | Done | run by hand 2026-12-02 |
| Clean shutdown, downgrade guard, lost-key guard | Done | `test/hardening.test.js` |

## Phase 3: parity items people expect

| Capability | Status | Note |
|---|---|---|
| Double opt-in for forms | Done 2026-12-02 | |
| Text-only contacts (a phone number with no email address) | Next | every person needs an email address today |
| Click tracking and short links in texts | Later | |
| MMS (pictures in texts) | Later | |
| Date-based triggers (birthday, renewal) without the site sending an event | Next | today the site sends the event on the day |
| "Wait until" a time of day or weekday | Next | |
| Revenue attributed to emails | Done 2026-12-08 | last email opened or clicked within 5 days |
| Product views and a browse reminder automation | Done 2026-12-08 | people who arrived from an email only; script on the shop's site |
| Recognize visitors who signed up on the site (not from an email click) | Next | forms could hand the visitor code to the script |
| A/B subject tests | Later | |
| Amazon SES, Postmark, Mailgun adapters | Later | adapter interface is one function |
| Importer that reads another tool's API directly | Later | CSV works today |
| Drag-and-drop block reordering | Later | blocks move with up and down buttons today |
| More than one sign-in, roles | Done 2026-12-01 | owner + members, per-brand access, invite and new-password links (`test/safety.test.js`) |
| Message retention / pruning | Later | every sent email's HTML is kept |
| SMS | Done | through your own Twilio account; see TEXTING.md. Not yet run against real Twilio |
| Push, product feeds | Later | product blocks are among the most-asked gaps for shops (audit 2026-12-04); on-site sign-up pop-ups shipped in 0.10.0 |

## Shopify sync (0.5, 2026-12-04)

Checked live on 2026-12-04 against a Shopify development store connected to a test brand in test mode.

| Capability | Status | Evidence |
|---|---|---|
| Connect a store with the owner's own Shopify app (OAuth), tokens renewed on their own | Done | `test/shopify.test.js`; connected live |
| Import customers, with Shopify's email consent | Done | live: test customers imported |
| Shopify opt-in and opt-out carried over | Done | live: a customer subscribed, then unsubscribed in Shopify admin; both arrived within seconds |
| Orders become "Placed Order" (total, items, order number) | Done | live: orders #1002 and #1003 |
| Checkouts with an email become "Started Checkout" once | Done | live: two test checkouts |
| Cart link in the reminder | Done | Shopify sends no recovery link while a checkout is open, so the link is the store's cart refilled with the same items (plain cart page for personalized or subscription items). Live: the link opened checkout with the same items |
| Shopper's name on a checkout | Done | arrives once the shopper enters a delivery address; before that the email falls back to "there" |
| Ready-made "Abandoned checkout" automation stops when the order comes in | Done | live: the reminder ended with "did Placed Order" and sent nothing |
| Shopify's "email me" box at checkout | Not available | Shopify reports it as unticked during checkout; the real answer only comes with the order |
| Approval for other people's stores (Shopify app review for protected customer data) | Next | the development store needs no review; real shops do |

## Phase 4: public source release

| Item | Status |
|---|---|
| Install guide (Railway, Docker, local) | Done 2026-12-01: `docs/INSTALL.md` |
| Sending guide with free options and DNS steps | Done 2026-12-01: `docs/SENDING.md` |
| Security policy, contributing guide, bug template | Done 2026-12-01 |
| CI running the tests on Windows, macOS and Linux, plus a Docker build | Done 2026-12-01: `.github/workflows/test.yml` |
| Dockerfile | Done 2026-12-01. Built and started in CI, not yet run on a real server |
| One-click "Deploy on Railway" template | Done 2026-12-01. Test deploy came up with storage, address and a generated setup code |
| Screenshots in the README | Done 2026-12-01, from a demo with made-up sample businesses |
| Name | Own Your Email, chosen 2026-12-02. Web search only; no trademark search yet |
| Brevo HTTPS adapter (a free option that works on Railway Hobby) | Later |

## Email editor upgrade (done 2026-12-01)

| Capability | Status | Evidence |
|---|---|---|
| Rich text in text blocks: font and size per word (any point size, Times New Roman and the other inbox-safe fonts), bold, italic, underline, strikethrough, text and highlight color, links, alignment, lists, indent, clear formatting, undo / redo | Done | `test/editor.test.js`; toolbar checked in a local preview |
| Rich text cleaned on the server: on save and again on every render, one shared cleaner (`web/richtext.js`) also used on paste | Done | "rich text cleaner" test: scripts, event handlers, images, `javascript:` / `data:` links, `url()` styles removed |
| Older `**bold**` text blocks open in the new editor unchanged | Done | "old text blocks convert" test |
| Edit any text block as HTML (`</>` button); whole-email HTML mode kept | Done | checked in preview; HTML mode tests unchanged |
| Brand default font and size (Settings → How the email looks); link color separate from button color | Done | "rendered email" test. 12 pt (16px) stays the default, so existing email looks the same |
| Saved signatures per brand: create, name, edit (rich text or HTML), delete, pick a default | Done | "http: signatures" test |
| Use a signature: Signature block (always the current version), "Signature" button in a text box (pastes a copy), `{% signature %}` / `{% signature "Name" %}` in HTML mode | Done | "signatures" test |
| Per-email From name and reply-to on campaigns, saved emails and automation emails, also used by test sends | Done | "http: …sender settings" and "automation email: per-email reply-to" tests |
| Image width and position; button colors; line color; heading color; duplicate a block | Done | "image width and position…" test |
| Brand file export / import carries signatures and per-email sender settings | Done | "brand file carries signatures" test |
| Fixed after review: quoted fallbacks in links, addresses without a site, the 80-block limit in the editor, signature renames (tags follow), long signature names on import, wrong-type theme fonts | Done | "review 2" tests |
| Fixed: font names with quotes (Times New Roman, Georgia, Trebuchet) broke the email's style attribute | Done | "rendered email" test |
| Fixed: stray "null" text in Settings → Sending service, the empty People list and an automation's Split step (new `fill()` helper in `web/ui.js`) | Done | checked in preview |

Left out on purpose:

- Image upload: needs file storage and a public file host; images are still linked by URL.
- Web fonts (Google Fonts and similar): Gmail and most Outlook versions ignore them and fall back, so the list stays with fonts every inbox already has.
- Drag-and-drop block ordering: the up / down and duplicate buttons cover it for now.
- Multi-column layouts and per-block padding / background: they need table layouts that are easy to break in Outlook; worth a separate piece of work.
- "View in browser" link: needs a public page per sent message and a decision on how long to keep them.
- CC / BCC and attachments: not suited to marketing mail and they hurt delivery.
- Dark-mode versions of emails: inbox support is uneven.

## Known limits

- One process and one SQLite file: no horizontal scaling. Segment evaluation walks every profile of the brand.
- If the process dies in the middle of a send, or an SMTP connection drops after the message was handed over, that one email is marked failed rather than retried, so nobody gets a duplicate. There is no resend button yet.
- A sign-up form cannot re-subscribe someone who unsubscribed (it cannot prove who is typing). They can use the link on the unsubscribe page, or the owner can mark them subscribed.
- Running an automation in test mode uses up each test person's one trip through it. Test with test addresses, not your real list.
- Open tracking over-counts (mail privacy features) and under-counts (blocked images).
