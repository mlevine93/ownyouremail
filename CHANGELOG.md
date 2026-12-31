# Changelog

## Unreleased

**One address for each public page**
- On the hosted site, `www` and a trailing slash now permanently redirect to the same page on `https://ownyouremail.io`, and keep any query string. Self-hosted copies are unchanged.
- A signed-out visit to `/` now uses a permanent redirect to `/welcome`. Signed-in visits and `/?signin` still open the app.
- A HEAD request to a public page now gets the same answer as GET, without the page body.

**A warning when email stops**
- `/api/health` lists `problems`: email the sending service has not taken for 15 minutes, emails that keep failing, marketing paused for bounces or spam reports, a campaign that stopped itself, sending on hold, and a daily backup that failed or is over 36 hours old. It never names a brand or an address.
- `/api/health/alerts` gives the same answer with a 503 when there is a problem, for an uptime checker. `/api/health` keeps its status code, so a paused brand cannot block a deploy.

**A limit that leaves room for everyday email**
- Settings, Sending has a new owner setting: stop campaigns once all brands together have sent a set number of emails in a day or month. Waiting campaign emails keep their place and continue the next day. Welcomes, receipts and tests are not held. It is off until you set it.
- With Resend, the count also includes email other apps sent from the same account, as Resend reports it.
- Review and approve says how many days a campaign needs when the limit stretches it, and so does a connected app's pre-send check.

**Claude reads your email before it goes out**
- With `ANTHROPIC_API_KEY` set, Review and approve shows what a subscriber would trip over: leftover notes, dates or offers that disagree, anything misleading. It is advice and never stops a send.
- This replaces the fixed lists for "spam words", capital letters, exclamation marks, long subjects and picture-heavy emails, which flagged honest emails and missed bad ones. Checks of plain facts (tags, links, size, domain records, audience) stay. A connected assistant is asked to do the same read itself.
- Omnisend-style tags such as `[[contact.first_name]]` now stop a campaign instead of printing as written.

**A connected app can draft automations**
- `draft_automation` writes a welcome series, abandoned checkout and so on with finished emails. It is always a draft and always marketing. Only you can switch it on, in the app.
- The check for unfilled blanks in starter automations no longer misses `[Subject]`.

**Importing people keeps opt-outs, whatever the column is called**
- Before an import is saved, you see what each word in a consent column will do ("Unsubscribed", "Active", a date) and can change it.
- If you say everyone signed up but no column is marked as consent, the import now asks you to confirm that none of the other columns say who unsubscribed. Before, an unrecognised column (Omnisend's "Email subscription status" was one, and is now known) was ignored and those people were subscribed.
- Several consent columns can be used at once, such as Mailchimp's unsubscribe and clean dates. The strictest one wins.
- With `ANTHROPIC_API_KEY` set, Claude reads the columns first and you check its answer. It is never sent rows, emails or phone numbers.

**Connected apps must give a real send time**
- `schedule_campaign` refuses a time without a time zone and a time in the past. Before, a past date went out in 30 minutes.

**Included sending: 20,000 emails a month, shared by the account**
- The included monthly allowance is now 20,000 emails (`MANAGED_MONTHLY_LIMIT`, was 10,000), counted across every brand on one hosted account instead of per brand. A brand that is not part of a hosted account counts alone, as before. The shared address keeps its own 1,000 a month per brand.

## 0.15.0 (2026-12-10)

**Add a person from a connected app, and connect with a key**
- A connected app can add or update a person. They are subscribed only when consent is given as true, and someone who unsubscribed stays unsubscribed. Joining a list does not start an automation unless the app asks for that.
- Scheduling a campaign now also needs `confirm` set to true, on top of the tick on the Allow screen, the audience count, and the 30 minute wait.
- A draft can be written as plain text as well as blocks.
- Settings, under Connected apps, can make an assistant key for screens that ask for an API key, and for Claude Code. It works as that login. A website key does not.
- The connector speaks Streamable HTTP. `node server/mcp-stdio.js` is a local stand-in that forwards to a running copy. The steps for Claude, Claude Code and ChatGPT are in the README.
- The protocol lives in `server/mcp.js`, separate from the email tools.

## 0.14.0 (2026-12-09)

**Connected apps can send, if you allow it**
- The Allow screen has a new box, unticked by default: "Also let it schedule campaigns to send." An app can never get this by asking for it; only your tick grants it.
- With it, an app can schedule an email campaign (`schedule_campaign`) and cancel one (`cancel_campaign`). Each campaign still passes the same pre-send check as the app, needs the audience size it was shown, and goes out no sooner than 30 minutes later.
- You get an email the moment it is scheduled, with a link to review or cancel it. If that email cannot be queued, the campaign goes back to a draft. Text message campaigns are still scheduled only in the app.
- Settings marks connections that can schedule sends.

**Public page**
- The home page now speaks to small businesses and solo founders, with Shopify listed as one connection rather than the headline.

## 0.13.0 (2026-12-09)

**Connected apps (Claude, ChatGPT and others)**
- Own Your Email now has a connector at `<your address>/mcp`. Add it in Claude (Settings, then Connectors, then Add custom connector) or any app that takes MCP connectors.
- The app signs in with OAuth: you sign in here and press Allow on a screen that lists what it can and cannot do. Its access covers the brands your login can see.
- It can read brands, lists, segments, people, campaigns, automations and their results; write and edit draft campaigns (including a second subject line for a test); run the pre-send check; and send a test to your own address (20 an hour).
- It can never approve, schedule or send a campaign, delete anything, or change settings. Every draft comes back with a link to review and approve it yourself.
- Settings, under "Blocked and account", lists each connected app with when it was last used, and disconnects it at once.
- Sign-in uses PKCE. Codes work once, access lasts an hour, and a refresh token seen twice ends that connection. A refresh cannot widen what was allowed.

## 0.12.0 (2026-12-09)

**Subject line tests**
- A campaign can try two subject lines. Write a second subject and pick a test size (10%, 20% or 30% of the audience for each subject) and a wait (1 to 24 hours).
- Each subject goes to its own random group. The wait starts once the test emails are all out. Then the subject with the higher open rate (click rate when open tracking is off) goes to everyone else who was in the audience at the start and is still subscribed. A tie goes to the first subject. The measure is fixed when the test starts.
- A test needs at least 20 people per subject. With fewer, everyone gets the first subject right away and no winner is claimed. The review box says which will happen.
- The campaign page shows both subjects side by side (sent, opened, clicked) and marks the winner. Stop, pause, resume and retry all work during a test, and a test where no email went out pauses instead of guessing.
- Text message campaigns are not tested.

## 0.11.0 (2026-12-09)

**Product blocks**
- New "Products" block for emails: a row of up to 6 products, each with its picture, name, price and a button. Pick what it shows: best sellers from the last 30 days, what that person looked at, or the items in their cart or order.
- Products come from Shopify. Own Your Email now asks for read-only access to products (`read_products`). A store connected before this version keeps working; Settings → Shopify shows how to allow products (add the scope in the Shopify app, then press "Allow products").
- The catalog comes in on connect and once a day, and product changes arrive as they happen. Best sellers count units sold in the store's last 30 days of orders (the newest 2,000 at most). A shop without Shopify products gets best sellers from orders recorded here with their items.
- Cart and order reminders show the cart's own items, quantities and prices, with the link back to that cart. "What they looked at" uses that person's own product views from the site script, newest first.
- A block with nothing to show for someone is left out of their email. A product's name is never read as a merge tag. The pre-send check warns that a cart block is left out of campaigns.
- Orders and checkouts from Shopify now keep their items (up to 10) on the event.

## 0.10.0 (2026-12-08)

**Sign-up pop-up**
- Any sign-up form can also show as a pop-up on the shop's own site, using the same site script as product views (Settings → Your website). It opens after a set number of seconds or when the visitor moves to leave (phones wait the seconds instead), and can leave a small tab in the corner after it is closed.
- Nobody sees it who came from one of the brand's emails, who signed up before, or who closed it in the last 14 days (the owner can change the days). If more than one form has it on, the newest is used.
- Optional thank-you code, such as a Shopify discount code. It is shown only after someone signs up, or on the page the confirm email opens when confirming is on. It is never in the page or the site script.
- The pop-up keeps keyboard focus inside it, closes with Escape, and scrolls on short screens.

## 0.9.0 (2026-12-08)

**Product views and browse reminders**
- New script for the shop's site (Settings → Your website → Product views). It records "Viewed Product" on product pages and "Active on Site" once a visit, only for people who reached the site by clicking one of the brand's emails. Anonymous visitors send nothing.
- Email links to the shop carry a signed visitor code, but only to a web address whose pages have loaded the script in the last 30 days. Links to other sites never get it. A code works for 60 days and is taken out of the address bar as soon as the page opens.
- New automation, "Browsed but did not buy": one email 4 hours after a product view, with the product's picture and a link back, skipped if they ordered or started checking out, and at most one a week per person.
- A wait at the end of an automation now keeps the person in until it is over. With "one at a time", they cannot start it again during that wait.

**Website**
- The public pages are calmer and shorter: one main button, a plain Klaviyo comparison near the top, the founder note, then pricing. The arcade styling is gone from them; the app itself is unchanged.
- An email picture whose address comes from a personal detail and is empty for that person is now left out instead of showing as broken.
- A ready-made automation no longer says it needs your site connected once its event has already arrived.

## 0.8.1 (2026-12-08)

**Money made per email**
- Each order ("Placed Order" with an amount) is credited to the last campaign or automation email the buyer opened or clicked in the 5 days before buying. Each order counts once. Practice runs, test emails and texts never get credit.
- Shown as "Money made" on the campaign list, each campaign's page, the automation list and each email in an automation, and as "Money from email" on the home page for the last 30 days, next to all orders.
- The credit is saved when the order arrives, so it stays when old open and click records are cleared after a year. Orders already recorded are credited once, on upgrade.

## 0.8.0 (2026-12-08)

**Open source**
- From this version, Own Your Email is under the GNU Affero General Public License v3.0 (AGPL-3.0-only). Earlier versions keep their licenses: 0.1.0 is MIT, and 0.2.0 through 0.7.7 are FSL-1.1-MIT.
- The app's side menu links to the source code.

**Website**
- New public page: plans and buttons up front, Shopify features first, the hosted plan as the main way in, and self-hosting in its own section.
- New page at /klaviyo-alternative with a yearly bill calculator and a side-by-side table, including what is not built yet.
- The plan buttons now start the paid sign-up when it is switched on. Before, the script ran before the page had loaded, so the button never changed.
- robots.txt and sitemap.xml for the two public pages, served only when the public page is fully on.

## 0.7.7 (2026-12-08)

**Privacy blur**
- New "Blur private info" switch in the side menu. While it is on, names, email addresses, mobile numbers, message copies and the numbers (subscribers, sends, opens, clicks, list sizes) are blurred, so a screenshot or a shared screen shows no personal details. It stays on in that browser until switched off, and a person's address is kept out of the browser tab's name.
- It changes only what the screen shows. Exports are not blurred. Search boxes and a person's details show clearly while the cursor is in them, and blur again when it leaves. The brand's own sender name, From address and postal address stay readable, since every email already prints them.

**Look**
- No more shadows behind boxes, buttons or pop-ups, in the app and on the landing page. Screenshots on the landing page and in the README were retaken.

## 0.7.6 (2026-12-08)

**No lost mail**
- When the sending service is down or unreachable, email now waits and is tried again (at most every half hour, for about two days) and goes out when the service is back. Before, it was marked failed after about 14 minutes.
- Welcomes, receipts and automation steps go out ahead of campaign mail, so a big campaign cannot make them wait.

**An honest health check**
- `/api/health` turns red (503) when the campaigns, automations or sending job has kept failing for five minutes, not only when the worker stops. Each job now runs on its own, so one that breaks does not stop the others.

**Restoring a backup**
- New `HOLD_SENDING=1` setting: nothing is sent, and everything waiting keeps its place, so the queue can be checked after a restore before old mail goes out twice. Steps, including Railway, are in `docs/RESTORE.md`.

**Unsubscribes**
- A person who unsubscribed can no longer be switched back to subscribed from their page in the app. Only they can sign back up, from their own unsubscribe page.

**Fixes**
- A personal-detail tag with no ending, followed by a long run of `|` or spaces, could keep the app busy for minutes or hours. Tags are now read in one pass.
- Hosted sign-up through a Stripe payment link (off unless `STRIPE_SECRET_KEY` and `HOSTED_PLINK_IDS` are set).

## 0.7.5 (2026-12-07)

**Easier email editor**
- Personal details such as `{{ first_name }}` show as plain-word chips ("First name", "Brand name") while you write. The saved email still holds the tags.
- Undo and redo cover the chips. Bold, colors and links now wrap a chip along with the words around it.

**Safer accounts**
- Only the owner can add or import brands. Each brand carries its own month of included emails.
- Passwords are stored at a stronger setting and checked without pausing the app. Older passwords upgrade by themselves at your next sign-in.

**Restarts**
- An email cut off mid-send by a restart now goes again when it was going through Resend (your own account or included sending). Resend drops the repeat, so nobody gets two. It only goes again through the same service and saved key, and only within 23 hours of when it first came due; otherwise it is marked failed. Texts and your own mail server still mark it failed, so nobody gets two there either.

**Big lists**
- Segments with list or activity conditions are worked out in a few lookups for the whole brand, not one per person. On 20,000 people this takes well under 3 seconds.
- CSV imports save 2,000 rows at a time, so sending and the pages keep working during a big import. If one stops partway, importing the same file again finishes it. A file where a repeated address opts out further down is still saved in one go, so nobody is mailed before the opt-out is read.
- Daily and "run one now" backups copy the database on a separate thread.

**Tidier storage**
- Opens, clicks and delivery receipts older than the message-keep age (`MESSAGE_KEEP_DAYS`, default 365) are cleared with the old email bodies. Each email keeps its own opened and clicked marks, so reports are unchanged. Bounces, spam reports and unsubscribes are kept.
- Sign-up and reset links that were used or expired over 30 days ago are cleared.

**Shopify**
- The connect steps are in plain English. They say what each box is for, and that the app can read customers, orders and carts but cannot change the store.

## 0.7.4 (2026-12-07)

**Your own texting frequency line**
- New setting under Settings > Text messages: "How often you text". Each brand can set the line the carriers approved, such as "Up to 4 msgs/month", in place of "Msg frequency varies".
- It is used in the "Reply YES" confirmation text and in the standard texting wording on sign-up forms. Forms with their own texting wording keep it.
- Up to 40 characters; a live preview shows the first text exactly as people will get it.

## 0.7.3 (2026-12-05)

**Texting quiet hours in each person's time zone**
- Marketing texts now wait for daytime where the recipient is, read from their area code, instead of the brand's time zone. A New York brand's 10 am campaign reaches a 415 number at 9 am California time.
- Area codes that cover two time zones (850, 541, 915 and others) wait until it is daytime in both. Arizona, Saskatchewan and the Caribbean are read without daylight saving; 928 also covers the Navajo Nation, which keeps it.
- Numbers whose area code does not say (other countries, 800-style numbers) still use the brand's time zone.
- Overlay codes share their parent's zones (930 with 812, 986 with 208). Lloydminster (306), Phenix City (334), Kenton (580) and Quebec's Lower North Shore (418) are covered for the neighbour's clock they keep.
- If the hours are too short to be open in every zone of an area code at once, the text waits for the start hour in the westernmost one, so nobody gets it early.
- Fixed: on the day clocks go forward, a held text opened an hour late (and with a one-hour window, skipped the day).
- The list of 454 area codes is generated from the North American Numbering Plan Administrator's database (file date 12/05/2026) by `tools/area-codes-from-nanpa.py`.

## 0.7.2 (2026-12-05)

**Check before sending**
- The campaign review screen now checks the email before it can be approved. Merge tags from another service, such as Mailchimp's `*|FNAME|*` or `{{ subscriber.first_name }}`, block approval and name the tag to use instead; they would otherwise print blank or as code.
- Warnings that do not block: missing SPF or DMARC records, links that go nowhere, links or pictures pointing at your own computer, http:// links, emails near Gmail's 102 KB cut-off, mostly-picture emails, pictures with no description, all-caps or "!!" subjects, phrases spam filters watch for, no preview text, merge tags nobody has a value for, and event details used outside an automation.
- Audience warnings: mistyped addresses (gmial.com and the like), shared inboxes (info@, support@), and people who never open.
- New option on campaigns: "Leave out people who never open". It skips people who joined over 30 days ago and opened or clicked none of their last 5 or more emails in 120 days. People picked by name are kept. Only campaign and automation emails sent while open or click tracking was on count; with both off, nobody is judged.
- `GET /api/admin/b/:bid/campaigns/:id/check` returns `{ stops, warns }`.

## 0.7.1 (2026-12-04)

**Browser extension (first version, load it unpacked from `extension/`)**
- Add a person: offers the email addresses on the page you are on (Gmail, a Shopify customer, a receipt) and saves the one you pick to a list. Marketing consent stays off unless you tick that they asked.
- Import this email: saves an email's "view in browser" page, or an app's email preview, as a saved email. Scripts and unsafe links are removed; merge tags are kept.
- Two new site API routes for it: `GET /api/v1/lists` and `POST /api/v1/templates`.

## 0.7.0 (2026-12-04)

**Reply YES before texts start**
- Someone who ticks "text me" on a sign-up form, or is sent through the site API, gets one text asking them to reply YES. Marketing texts start only after the YES arrives. Anyone can type anyone's number into a form, and this keeps texts going only to the person who owns the phone.
- A welcome text in an automation waits up to a day for the YES and goes the moment it arrives; without one it is dropped.
- One question per number per day and 60 an hour per brand. Only numbers in the brand's home country are asked.
- Imports, "They agreed…" on a person's page, and site API calls with `sms_confirmed: true` skip the question.
- A person's page shows "Asked by text, waiting for YES" while the answer is outstanding. A "Confirmed Texts" event is recorded when it arrives.

## 0.6.0 (2026-12-04)

**Bounce and spam circuit breaker**
- A brand's marketing email pauses when more than 2% of its emails go to addresses that do not exist (at least 3), or more than 0.1% are marked as spam (at least 2). It is judged over the last 30 days once there are at least 100 real emails to judge. Receipts, sign-up confirmations and test emails keep going.
- A live campaign that crosses either line stops partway and holds everyone not yet sent to. Its page offers Resume or Cancel the rest.
- A pause stays until someone presses Resume. The count then starts again from that moment. Automation emails held for more than a day are dropped instead of arriving late.
- A banner warns a live brand when bounce and spam reports are not connected, because the breaker cannot see anything without them.
- Temporary bounces (a full inbox) are now recorded apart from bounces to addresses that do not exist, and never count. Older records are sorted on upgrade.

## 0.5.5 (2026-12-04)

Fixes from a full audit (security, sending, data, ease of use). Nothing here changes what a subscriber sees in a normal email.

**Who gets email**
- An automation that started for someone while the brand was in test mode ends when the brand goes live. Before, step 2 of a welcome series could reach a real person whose step 1 was only a test copy.
- "Order and account" automations can no longer start from a list sign-up or a shopping event such as Started Checkout. Those emails skip the unsubscribe link, so they are for things a customer did, never marketing. An older automation set up that way is treated as marketing.
- A plain mail server (SMTP) that says a mailbox does not exist now marks that address bounced, and it is never tried again. Spam and policy refusals do not.
- One-click unsubscribes sent by Gmail and Yahoo are no longer turned away after 60 a minute.
- A paid Shopify checkout stops its cart reminder, even when the order itself arrives late, and a late update for a paid checkout does not start one.
- An email campaign can't be approved for real when no sending service is connected (before, it stayed "sending" forever).
- Mail held while an automation was paused, and due more than a day before it was turned back on, is dropped instead of all going out at once.

**Security**
- A public sign-up form can no longer rename someone already on the list.
- New forms ask people to confirm by email unless the owner turns that off, including forms brought in by brand import.
- Confirmation and test emails no longer count toward the bounce rate that pauses included sending, so made-up sign-ups can't get a brand paused.
- Shopify updates must carry their id, and a copied update is refused as a repeat whatever id it claims.
- The error log no longer records the link from a confirmation email, and failed sign-ins are logged without the email address.

**Data and running the app**
- Shopify customers are found by an index instead of reading every person: about 41 ms each at 45,000 people before, a direct lookup now.
- A Shopify import that fails part-way carries on from where it stopped at the next hourly check.
- If the secret key can't unlock the saved sending keys, the app says so at start and the health check reports it.
- The health check now really answers 503 when something is wrong. Before, it always answered 200.
- Deleting a brand also removes its history, and invitations stop listing it.

**Screens**
- Import on a phone: the column step fits the screen and the Import button can be reached. Column choosers stay readable on a computer too.
- Saving Resend without an API key is refused instead of marking that setup step done.
- Turning on an automation for an event that has never been recorded (such as Started Checkout before Shopify is connected) says so, with a link.
- A practice campaign's page says "Test run done", not "Sent". The Outbox says "Sent by", and names sign-up confirmations.
- Error messages clear once something works, and the same one does not stack. Back with a dialog open closes the dialog. Escape on the import dialog asks before dropping your column choices.
- Screen reader labels on the segment rule choosers; the brand letter is no longer read before its name.
- The Shopify tab warns when this copy runs on your own computer, and Go live is switched off there.

## 0.5.4 (2026-12-04)

- An automation stops the moment its "stops when" event arrives (for example "Placed Order" on a cart reminder), and anything it had waiting is skipped. Before, it stopped at its next step, so a person who had just ordered showed as still in the reminder for up to an hour. No email was sent either way.
- Roadmap: Shopify sync, with what was checked live on a development store.

## 0.5.3 (2026-12-04)

- Shopify cart reminders now always have a link. Shopify sends no recovery link while a checkout is open, so "Started Checkout" links to the store's cart, refilled with the same items (`/cart/<variant>:<quantity>,...`). Personalized or subscription items, or a link past 2,048 bytes, get the plain cart page. If Shopify's own recovery link ever arrives, it replaces this.
- The cart in a reminder (items, count, total and link) follows the newest Shopify update by its own timestamp, so a late, older delivery can't bring back an old cart, and an emptied cart shows as empty.

## 0.5.2 (2026-12-04)

- Works on phones: the bottom menu fits (More opens on its own row), tables become labeled cards, buttons and small controls are bigger to tap, long email addresses wrap, and nothing scrolls sideways down to 320px wide.
- The automation builder shows the steps first on narrow screens, in keyboard order too, and swaps back when the window is widened.
- Landing page: phone-sized screenshots on small screens, current status text. Sign-in and sign-up pages get bigger fields and full-width buttons on phones.

## 0.5.1 (2026-12-04)

**Fixed**
- Shopify checkouts: later updates now fill in what the first one lacked, such as the cart link, on "Started Checkout" and on any reminder already under way. A value already stored is never overwritten by an older update.
- A guest checkout's name can come from the shipping address, but only for someone with no name yet, so a gift's recipient never renames the buyer.
- The server log notes which fields each checkout update carried (yes or no only, never the values).

## 0.5.0 (2026-12-04)

**New**
- Shopify sync, under Settings, Shopify. The shop owner makes an app for their own store in Shopify's Dev Dashboard (custom distribution), pastes its Client ID and secret, and presses Connect. Access asked for: `read_customers`, `read_orders`.
- Existing customers come in once, onto a "Shopify customers" list, with Shopify's email consent: subscribed stays subscribed, unsubscribed stays unsubscribed, anything else gets no marketing. The import starts no automations and picks up where it stopped after a restart.
- New customers, orders and checkouts arrive as they happen. An order becomes "Placed Order" (with its total, items and order number); a checkout with an email becomes "Started Checkout" once, with `event.checkout_url` linking back to the cart. Repeat deliveries are recorded once.
- Shopify's hour-long access tokens are renewed on their own, and the connection is kept alive before its 90-day refresh limit. Removing the app in Shopify disconnects the brand.
- New starting points for automations: "Thank you after an order" and "Win-back after 60 days". The Abandoned checkout reminder's button now goes back to the person's own cart. With Shopify connected these show "Works right away".

**Changed**
- "Win-back" is now called "Win-back after cancelling".
- Database change: new tables for the Shopify connection. Applied on start; an older copy cannot open the database afterwards.

## 0.4.0 (2026-12-03)

**New**
- Included sending. When the person running a copy sets `MANAGED_RESEND_KEY`, each brand can pick "Own Your Email sends it for you (included)" under Settings, Sending. The brand types the address it wants to send from, adds the DNS records shown (each with a Copy button), and presses "Check again" until it says "Ready to send". No Resend account or key on the brand's side.
- Each brand sends only from its own verified domain. A domain already held by another sending account gets a plain message suggesting a different subdomain.
- A monthly allowance per brand, 10,000 by default (`MANAGED_MONTHLY_LIMIT`). When it is used up, sending pauses with "This month's 10,000 included emails are used up. Sending resumes on the 1st." and picks up again on the 1st (UTC). Home shows "x of 10,000 emails this month".
- Send right away from a shared address. With `MANAGED_SHARED_DOMAIN` set (for example send.ownyouremail.io), every new brand is ready to send at once from `<brand>@<shared domain>`, with replies going to the person who made it. No DNS on the brand's side. 1,000 emails a month by default (`MANAGED_SHARED_LIMIT`). A brand whose bounces pass 5% or spam reports pass 0.3% (after 50 sends in 30 days) is paused on its own until the owner resumes it. A brand can still move to its own domain under Settings, Sending.
- Deleting a person keeps a blank record of the emails already sent, so the month's count and the bounce figures stay right; their address, the email, its bounce text and clicked links are removed.
- One signed webhook for the whole copy, `/hooks/resend-managed` (`MANAGED_WEBHOOK_SECRET`), that routes bounces and spam reports to the right brand and ignores repeat deliveries.

**Unchanged**
- Without `MANAGED_RESEND_KEY` nothing changes: the option is hidden and self-hosted copies keep using their own Resend or SMTP account. No database change in this release.

## 0.3.2 (2026-12-02)

**Fixed**
- Invite and new-password links made before 0.3.0 opened the landing page instead of the join screen on a copy with the landing page switched on.
- A backup is refused, and older ones kept, when `secret.key` is missing or was changed. A backup also stops if the backup link cannot be removed from the copy.
- The backup download refuses a single file of 8 GB or more instead of writing an archive that cannot be unpacked.
- Settings tabs: the unsaved-changes check works again after switching tabs, and now covers the sending and text cards.

## 0.3.1 (2026-12-02)

**New**
- Backup link. The owner can create one secret, shown once, that downloads the newest backup without signing in, for a scheduled job on their own computer. The job sends it as an `Authorization: Bearer` header to `/backup/latest.tar.gz`, so it never appears in an address or a request log. Only its hash is stored, and backups never carry it.
- A Backups card on the Logins page (owner only): last backup, the list with sizes, the last error, "Back up now", "Download newest" and the backup link.

**Changed**
- The database gains a small `settings` table. As with every update, an older copy of the app will refuse to open the upgraded database.

## 0.3.0 (2026-12-02)

**New**
- Automatic backups. Once a day the app writes a complete, checked copy of the database, `secret.key` and the uploads into `backups/` in the data folder and keeps the newest 7 (`BACKUP_KEEP`, `BACKUP_DAILY=off`). An older copy is removed only after a new one passes its check. A failed backup is recorded and tried again an hour later; it never stops sending.
- The owner can download the newest backup as one `.tar.gz` file (`/api/admin/backups/latest.tar.gz`), see the list (`GET /api/admin/backups`) and take one on demand (`POST /api/admin/backups`). Team members cannot.
- `/api/health` reports `last_backup`.

**Changed**
- `node server/cli.js backup` uses the same routine. A copy that fails its check is now deleted instead of being left in place.

## 0.2.0 (2026-12-02)

Back up before updating. The database updates itself on first start and cannot be opened by 0.1 afterwards.

**New**
- The product is now called Own Your Email (it was Mailroom). Settings names, the data file and the repository address keep the old name, so nothing breaks.
- Text messages: text campaigns and automation steps through Twilio, separate consent per phone number, STOP and START handling, daytime-only marketing texts. See docs/TEXTING.md.
- Email editor: word-processor formatting (font, size, color per word), saved signatures, a From name and reply-to per email.
- Image upload for emails and the logo.
- Sign-up forms can ask people to confirm by email first (on by default for new forms), and take at most 300 sign-ups an hour each.
- `node server/cli.js backup` and `node server/cli.js reset-owner-password`.
- The review step lists everything that is missing at once, shows how long the send will take, and puts the chosen start time on the button.
- A finished practice run offers "Send this for real".

**Fixed**
- Picking a send time now selects "Start at". Before, the campaign could start right away.
- The welcome series starter could not be turned on in a brand with one list.
- Starter text in [brackets] can no longer go live.
- Escape or a click outside a dialog no longer throws away what was typed without asking.
- Rate limits could be dodged with a forged `X-Forwarded-For` header or a trailing slash. Sign-in is also limited per account now.
- Anyone could make the server read a 25 MB request. Public requests are capped at 256 KB.
- A mail server setting can no longer point at a private or local address.
- Stopping the app in the middle of a send marked a delivered email as failed. It now finishes that message first.
- The backup instructions named two files; copying only those could lose recent data. Back up the whole data folder, or use the backup command.
- The app refuses to start with a database but no `secret.key`, and refuses a database made by a newer version.
- Contrast of secondary text, the focus ring and form borders; keyboard focus after changing page; focus stays inside dialogs.

**Licence**
- From this version: Functional Source License 1.1 with MIT future licence. 0.1.0 stays MIT.

## 0.1.0 (2026-12-01)

First public version, under MIT.
