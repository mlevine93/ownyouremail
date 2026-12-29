# Connect a sending service

Own Your Email decides who gets which email and when. A sending service carries each email to the inbox. You need one because Gmail, Yahoo and Outlook judge mail partly by the sending server's track record, and a new server has none, so its mail goes to spam. Most hosts also block mail ports to stop spammers.

Each brand has its own sending settings. Give each business its own sending domain (and ideally its own account), so a problem at one cannot drag down the other's delivery.

## Pick one

Free plans as of December 2026. They change, so check each provider's own page before you rely on these numbers.

| Service | Free plan | How Own Your Email connects | Works on Railway Hobby? |
|---|---|---|---|
| **[Resend](https://resend.com)** (recommended) | 3,000 emails a month, 100 a day ([limits](https://resend.com/docs/knowledge-base/resend-sending-limits)) | Built-in Resend option (HTTPS) | Yes |
| [Brevo](https://www.brevo.com/free-smtp-server/) | 300 emails a day; free-plan emails carry a "Sent with Brevo" footer ([limits](https://help.brevo.com/hc/en-us/articles/208580669)) | SMTP | No |
| [SMTP2GO](https://www.smtp2go.com) | 1,000 emails a month, 200 a day ([limits](https://support.smtp2go.com/hc/en-gb/articles/223087947)) | SMTP | No |
| Your own mailbox (Google Workspace, Fastmail) | Your mailbox's daily cap | SMTP | No |

**Why the "Railway" column:** Railway blocks outgoing SMTP connections on its Free, Trial and Hobby plans ([Railway docs](https://docs.railway.com/networking/outbound-networking)). On those plans only Resend works, because it connects over HTTPS. On a VPS or on Railway Pro, any of them works.

**Outgrowing a free plan** happens when your list passes a few hundred people and you send to all of them at once. Paid plans at these services start at roughly $10 to $20 a month; check each one's pricing page.

**Leaving room for everyday email:** one campaign can use up a whole day of a free plan, and then welcome emails, receipts and any other app on the same account are refused until the next day. In Settings, Sending, the owner can set how many emails a day (and a month) campaigns stop at. It counts every email from every brand on this copy, or Resend's own count for the account when that is higher. Days end at midnight UTC, as Resend counts them. On Resend's free plan, 50 a day keeps half free. If your brands use separate sending accounts, they still share this one limit.

Avoid your everyday mailbox for anything but tiny lists. Bulk mail from it can get the mailbox flagged, and then your normal email suffers too.

## Included sending (hosted copies)

On a copy where the person running it has turned on included sending, you can skip everything below. In Settings, Sending, pick **Own Your Email sends it for you (included)**:

1. Type the address your emails should come from, such as `hello@mail.yourbusiness.com`. If you type a plain domain (`yourbusiness.com`), we use `mail.yourbusiness.com`, so marketing mail stays apart from your everyday email.
2. Add the records shown at the company where you bought your domain. Each value has a Copy button. It usually takes a few minutes, sometimes a few hours.
3. Press **Check again** until it says **Ready to send**, then go live.

Each brand sends only from its own domain. The hosted plan includes 20,000 emails a month, shared by all the brands on the account; if they run out, sending pauses and picks up again on the 1st.

**For the person running the copy:** set `MANAGED_RESEND_KEY` to a full-access Resend key, then add one webhook in Resend pointing at `https://<your address>/hooks/resend-managed` with the events `email.bounced` and `email.complained`, and put its signing secret in `MANAGED_WEBHOOK_SECRET`. `MANAGED_MONTHLY_LIMIT` (default 20000, shared by every brand on one hosted account) and `MANAGED_REGION` (default `us-east-1`) are optional. A domain can belong to only one Resend account at a time, so a customer whose domain is already set up elsewhere has to use a different subdomain. Without `MANAGED_RESEND_KEY` the option does not appear. See [INSTALL.md](INSTALL.md#settings-reference).

**The shared address (no DNS for customers, ever):** also set `MANAGED_SHARED_DOMAIN` to a subdomain you own, for example `send.ownyouremail.io`. Add it once to the same Resend account (`GET`/`POST /api/admin/shared-domain` as the owner shows and checks the records) and put those records in your own DNS. From then on every new brand is created ready to send from `<brand>@send.ownyouremail.io`, showing the brand's name, with replies going to the person who made it. Brands share that domain's reputation, so each gets `MANAGED_SHARED_LIMIT` emails a month (default 1000) and is paused automatically if its bounces or spam reports run high. A brand that wants its own address later can still add its own domain under Sending.

## Resend, step by step

### 1. Account and domain

1. Sign up at [resend.com](https://resend.com).
2. **Domains** → **Add Domain**. Use a subdomain such as `mail.yourbusiness.com`. Your main domain's existing email setup stays untouched.
3. Resend shows DNS records (an MX, a TXT for SPF, and a TXT for DKIM). Add each one where your domain's DNS lives (GoDaddy, Namecheap, Cloudflare, Squarespace, Google Domains and so on). Copy the values exactly.
4. Click **Verify** in Resend. It can take from a few minutes to a few hours.

### 2. DMARC (once per domain)

Gmail and Yahoo require a DMARC record from bulk senders. Add one TXT record on your main domain:

| Type | Name | Value |
|---|---|---|
| TXT | `_dmarc` | `v=DMARC1; p=none;` |

If `_dmarc` already exists, leave it alone.

### 3. Key into Own Your Email

1. In Resend: **API Keys** → **Create API Key**, permission **Sending access**, limited to your domain. Copy it; it starts with `re_`.
2. In Own Your Email: open the brand → **Settings** → **Sending service**. Service **Resend**, paste the key, save.
3. Set the brand's From address to an address on the verified domain, such as `hello@mail.yourbusiness.com`.
4. Click **Check my domain**. All three should show **Found**: SPF (Own Your Email also looks on the `send.` subdomain where Resend puts it), DKIM (selector `resend`), and DMARC (the record on your main domain covers the subdomain).

### 4. Bounces and spam reports (strongly recommended)

Without this, Own Your Email keeps emailing addresses that bounce or people who marked you as spam, and the provider may suspend you.

1. In Own Your Email → Settings → Sending service → **Bounces and spam reports**, copy the webhook address.
2. In Resend: **Webhooks** → **Add Webhook**, paste the address, tick `email.bounced`, `email.complained` and `email.delivered`.
3. Copy Resend's signing secret (`whsec_…`) into Own Your Email and save.

## SMTP services (Brevo, SMTP2GO, your mailbox)

In Own Your Email → Settings → Sending service, choose **SMTP** and enter what the provider gives you:

| | Host | Port | Security | User / password |
|---|---|---|---|---|
| Brevo | `smtp-relay.brevo.com` | 587 | STARTTLS | Your Brevo SMTP login and SMTP key |
| SMTP2GO | `mail.smtp2go.com` | 465 or 587 | TLS or STARTTLS | An SMTP user you create in SMTP2GO |
| Google Workspace | `smtp.gmail.com` | 465 | TLS | Your address and an [app password](https://support.google.com/accounts/answer/185833) |

Then verify your domain in the provider's dashboard (its own SPF and DKIM records), add DMARC as above, and run **Check my domain**.

SMTP has no bounce webhook in Own Your Email yet. Watch the provider's dashboard for bounces and add those addresses under Settings → Never email these.

## Before you go live

- [ ] Domain verified at the provider, and **Check my domain** shows SPF, DKIM and DMARC found
- [ ] From address is on the verified domain
- [ ] Postal address filled in (required in marketing email)
- [ ] Bounce webhook connected (Resend)
- [ ] Every automation triggered with a test person and read in the Outbox
- [ ] Sent a real test to yourself in Gmail and Outlook, and checked it is not in spam
- [ ] Old tool's automations ready to switch off right after, so nobody gets everything twice

Then: Settings → Sending → **Go live**.

## Tips for reaching the inbox

- Only email people who signed up. Never import a bought list.
- Start small on a new domain: a few dozen emails a day for the first week or two, then more.
- Keep the unsubscribe link easy to find. Own Your Email adds a one-click unsubscribe header for Gmail and Yahoo on its own.
- Remove people who have not opened anything in six months or more.
