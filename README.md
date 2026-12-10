# Own Your Email

Open-source email marketing for Shopify shops and small businesses: abandoned checkout emails, welcome series, segments and campaigns, without a bill that grows with every contact. Run several brands (as many as you like when you host it yourself), each fully separate: its own subscribers, look, From address and sending service.

Use the hosted version at [ownyouremail.io](https://ownyouremail.io) for $9 a month, or run it yourself for free. Either way there is no per-contact pricing, and you can export your whole list at any time. Run it yourself and nobody can raise the price or close the account.

It is one Node program with no dependencies to install. The database is a single SQLite file. It runs for about $5 a month on Railway, and the sending services it uses have free plans.

**In use since December 3, 2026,** when Zip's Mailbox Club moved its list and all four of its automations off Klaviyo onto it. Texting is built but not yet offered. See [docs/ROADMAP.md](docs/ROADMAP.md) and [CHANGELOG.md](CHANGELOG.md).

**License:** open source, [AGPL-3.0](#license). If you like it, a star on GitHub helps other shop owners find it.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/akZG9w?referralCode=7CpDFq)

**Start here:** click the button above (about 3 minutes, [what happens next](docs/INSTALL.md#one-click-railway)) → [connect a sending service](docs/SENDING.md) → go live.

![Home screen for a sample brand: setup checklist, emails sent, subscribers and latest activity](docs/screenshots/home.jpg)

<table>
<tr>
<td><img src="docs/screenshots/automation.jpg" alt="Automation builder: a welcome series with emails, waits and a yes/no split"></td>
<td><img src="docs/screenshots/email-editor.jpg" alt="Email editor with blocks on the left and a live preview on the right"></td>
</tr>
<tr>
<td><img src="docs/screenshots/outbox.jpg" alt="Outbox listing every email written in test mode"></td>
<td><img src="docs/screenshots/brands.jpg" alt="All brands: three businesses side by side, each in test mode"></td>
</tr>
</table>

<sub>Screenshots use made-up sample businesses and example.com addresses.</sub>

## What it does

- **Brands.** Add as many as you like. Nothing is shared between them.
- **Logins.** The owner invites people by a one-time link. Each person sees every brand or only the ones they are given; only the owner manages logins, site keys and deleting a brand.
- **People.** Profiles with custom details and a full history of what each person did and received. CSV import that keeps unsubscribes and never fires welcome emails at people who are already on your list.
- **Lists and segments.** Lists are groups people join. Segments are rules ("subscribed, on Leads, no order in 60 days") that update on their own.
- **Automations.** Start when someone joins a list or when your site reports an event. Steps are emails, waits and yes/no splits. Runs survive restarts.
- **Campaigns.** One-off emails or texts to lists and segments. Nothing sends until you review the recipient count and approve.
- **Text messages.** Campaigns and automation steps by SMS through your own Twilio account, with separate consent per phone number, STOP and START handled for you, daytime-only sending for marketing texts, and a per-text cost estimate as you write. See [docs/TEXTING.md](docs/TEXTING.md).
- **Email editor.** Blocks (heading, text, button, image, signature) with word-processor formatting, image upload and a live preview, or paste finished HTML. Personal details such as `{{ first_name|default:"there" }}`.
- **Consent built in.** Marketing email only goes to people who opted in. Unsubscribe link and one-click unsubscribe header on every marketing email. With Resend's webhook connected, hard bounces and spam reports block the address for good. Sign-up forms can ask people to confirm by email first.
- **Test mode.** Every brand starts in test mode: the whole system runs, but emails are written to an Outbox instead of being sent. Going live is a deliberate switch.
- **Sign-up forms** you can link to or embed, and a small **API** for your website.
- **Sending** through [Resend](https://resend.com) or any SMTP service (Brevo, SMTP2GO, your own mailbox). Own Your Email decides what to send and when; the service delivers it. See [docs/SENDING.md](docs/SENDING.md) for free options and setup.

## Run it

**Try it on your computer** (Node 22.13 or newer):

```
git clone https://github.com/mlevine93/ownyouremail.git
cd ownyouremail
node server/index.js
```

Open http://localhost:4455, create the owner account, add a brand. Everything works in test mode: emails land in the Outbox instead of being sent.

**Run it for real:** it has to be online at a public address, because the unsubscribe and tracking links inside each email point back at it. The **Deploy on Railway** button above does it in one click. [docs/INSTALL.md](docs/INSTALL.md) also covers setting up Railway by hand and Docker on your own server.

Run the tests with `npm test`.

## Connect your website

Create a key under Settings → Connect your website, then call the API **from your server, never from code that runs in the browser**: the key is a secret, and these endpoints do not accept browser calls. For a sign-up box on a web page, use a Sign-up form instead.

```js
// Something happened. Starts any automation tied to this event.
await fetch("https://mail.example.com/api/v1/track", {
  method: "POST",
  headers: { Authorization: "Bearer YOUR_KEY", "Content-Type": "application/json" },
  body: JSON.stringify({
    email: "ann@example.com",
    event: "Package Shipped",
    props: { item: "Letter 3" },
    dedupe_key: "shipment-1042", // the same key twice is ignored, so retries are safe
  }),
});

// Add or update a person and put them on a list.
await fetch("https://mail.example.com/api/v1/identify", {
  method: "POST",
  headers: { Authorization: "Bearer YOUR_KEY", "Content-Type": "application/json" },
  body: JSON.stringify({
    email: "ann@example.com", first_name: "Ann", lists: ["Newsletter"],
    consent: true, consent_source: "website footer form",
  }),
});
```

`POST /api/v1/unsubscribe` with `{ "email": "…" }` records an opt-out that reached you some other way.

`consent` must be the JSON value `true`. Without it the person is saved with no consent and gets no marketing email. Every field, limit and error is in [docs/API.md](docs/API.md).

## Use it from Claude or ChatGPT

A connected assistant can list your lists, add or update a subscriber, draft a campaign, and tell you how the last one did. Drafts are the default. Sending only happens when you have allowed it and you clearly ask to send; it still waits 30 minutes, and you get an email with a link to cancel it.

The connector address is on your install, not a shared one. In the app: open a brand, then **Settings**, then **Blocked and account**, then **Connected apps**, and copy **Connector address**. It looks like `https://your-address/mcp`. Everyone on a hosted install uses that same address and signs in as themselves. A login only sees the brands it is allowed to see.

You do not paste a website key into Claude or ChatGPT. A website key (Settings, then Your website) is only for your site. If a screen asks for an API key, make an **assistant key** on the Connected apps card. It is shown once. Leave "Also let this key schedule campaigns to send" unticked unless you want that.

### Claude (the desktop app, or claude.ai)

1. Open **Customize**, then **Connectors**. (If the sidebar says Plugins, open that.)
2. Click **Add**, then **Add custom connector**.
3. Paste the connector address. Click **Continue**.
4. Leave the sign-in method on **OAuth** (it should say Detected). Do not switch it to an API key, and do not paste a website key.
5. Click **Add**. If it then says **Connect**, click that, sign in to Own Your Email, and press **Allow**.

Claude reaches the address from the internet, on port 443. A copy running only on your computer (`http://localhost:4455`) cannot be added this way. Use the local command further down, or put the app online first.

### Claude Code

In PowerShell or Command Prompt (the address is the one you copied):

```
claude mcp add --transport http ownyouremail https://your-address/mcp
```

Open Claude Code, type `/mcp`, choose **ownyouremail**, and sign in in the browser.

To skip the browser and use an assistant key instead:

```
claude mcp add --transport http ownyouremail https://your-address/mcp --header "Authorization: Bearer oyek_your_key"
```

### ChatGPT

On the web (chatgpt.com), not the phone app:

1. Open **Plugins**.
2. Click the **+** button, then **Add custom MCP server**.
3. Name it Own Your Email. Under Connection, paste the connector address.
4. Choose **OAuth**. Tick that you understand, then **Create**.
5. When it asks you to sign in, sign in to Own Your Email and press **Allow**.

Custom servers on ChatGPT are offered on Business and Enterprise plans, and what a Pro plan can do is more limited. If the menu is not there, the plan does not include it yet. Listing it in the ChatGPT directory is a separate submission to OpenAI; the address works before that.

### On your own computer (stdio)

Some apps can only start a program. This one forwards to an Own Your Email that is already running. From the project folder, in PowerShell:

```
claude mcp add --transport stdio --env OYE_URL=https://your-address --env OYE_TOKEN=oyek_your_key ownyouremail -- node server\mcp-stdio.js
```

If you are not in the project folder, use the full path to `server\mcp-stdio.js` after `node`. The hosted site does not need this. Use the connector address instead.

### What you can say

- "Draft a campaign to my Zip's list about the January box."
- "How did my last campaign do?"
- "Add this subscriber."

Adding someone subscribes them only when they actually opted in. An unsubscribed person stays unsubscribed. Putting them on a list does not start a welcome series unless you ask it to.

Getting into the Claude connector directory or the ChatGPT plugin directory is a submission you make to Anthropic or OpenAI. Nothing extra has to be set in the environment. The address is your public address plus `/mcp`, so the address the app already uses for links in emails has to be the https address people visit.

## Moving from another tool

1. Export your subscribers as CSV, including the consent column, and import them. Leave "Start automations" off.
2. Export your suppression list (unsubscribes, bounces, complaints) and add it under Settings → Never email these.
3. Rebuild each automation. Pasted HTML works as is, and common tag names from other tools (`{{ person.first_name }}`, `{{ event.x }}`, `{% unsubscribe %}`) are understood.
4. Keep the brand in test mode, trigger each automation with a test person, and read the result in the Outbox.
5. Point your site's calls at Own Your Email, switch the brand to live, then turn the old tool's automations off. Do not run both live at once or people get every email twice.

## How it is put together

| Path | What it holds |
|---|---|
| `server/index.js` | HTTP server, sign-in, background worker |
| `server/mcp.js` | Assistant protocol (Model Context Protocol). No email details, so a sibling product can copy it |
| `server/mcp-stdio.js` | Local command that forwards to a running copy |
| `server/connector.js` | Sign-in for connected apps, and the tools they can call |
| `server/db.js` | Schema and migrations |
| `server/audience.js` | People, lists, events, consent, suppression |
| `server/flows.js` | Automation engine |
| `server/campaigns.js` | Campaign audiences and scheduling |
| `server/sender.js` | Outbox, pacing, retries, test mode |
| `server/render.js` | Merge tags, block layout, tracking links |
| `server/rules.js` | Rule engine for segments, triggers and splits |
| `server/providers/` | Resend and SMTP |
| `server/sms.js` | Text messages: phone numbers, consent words, quiet hours, Twilio |
| `server/cli.js` | Backup and owner password reset commands |
| `web/` | The interface. Plain JavaScript modules, no build step |

## Things to know

- Open counts are approximate everywhere. Apple Mail and some security scanners load images on their own.
- You are responsible for only emailing people who agreed to it, and for the laws where your subscribers live (CAN-SPAM, GDPR, CASL and others). Own Your Email gives you the mechanics; it is not legal advice.
- One process, one SQLite file. That is plenty for small and mid-sized lists and it is the whole point: nothing else to run. It has been exercised with 12,000 people in one brand; segments are evaluated person by person, so very large lists will be slow.
- Texting needs your own Twilio account and a number registered with the carriers. US law (the TCPA) requires written consent before marketing texts; the app keeps that consent separate from email consent, but collecting it properly is on you.
- Every sent email's HTML is kept in the database. There is no automatic clean-up yet.
- The "Deploy on Railway" button carries the author's Railway referral code.

## Help and contributing

- Something broken? [Open an issue](../../issues).
- Want to help? Read [CONTRIBUTING.md](CONTRIBUTING.md).
- Security problem? Report it privately: [SECURITY.md](SECURITY.md).

## License

[GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only). In plain terms:

- **Free to use, self-host and change**, for your own businesses or for clients.
- **If you change it and let other people use your changed version over a network**, you must offer them your changed source code under the same license.

Earlier versions keep the license they were released under: 0.1.0 (commit `057b561` and earlier) is MIT, and 0.2.0 through 0.7.7 are FSL-1.1-MIT. Versions from 0.8.0 are AGPL-3.0.

Made by Mack Levine.
