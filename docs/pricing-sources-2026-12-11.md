# Competitor prices, read 2026-12-11

Used for the "What a month costs" table on /welcome (`site/landing.html`).
All prices are US list prices, billed monthly, before promos or taxes. Recheck before any change to the table.

| Contacts | Klaviyo Email | Mailchimp Standard | Omnisend Standard | Shopify Email (one campaign) |
|---|---|---|---|---|
| 1,000 | $30 | $45 (501-1,500 tier) | $20 (501-1,000) | $0 |
| 5,000 | $100 | $100 | $81 (4,501-5,000) | $0 |
| 10,000 | $150 | $135 | $132 (9,001-10,000) | $0 |
| 25,000 (not published) | $400 | $310 | $282 | $15 |

## Primary sources
- Klaviyo: https://www.klaviyo.com/pricing. The prices are in the page's embedded data for the product "Email" (1000→30, 5000→100, 10000→150, 25000→400). The slider shows sends of 10× profiles. Klaviyo bills on active profiles.
- Mailchimp: https://mailchimp.com/pricing/marketing/, read in a browser with the contact dropdown changed. The cards say "Then, starts at $45 /month" etc. Standard is the cheapest plan with full journeys; Essentials allows only "Up to 4 flow steps". Promo: 15% off for 12 months at 10,000+ contacts.
- Omnisend: https://www.omnisend.com/pricing/ and the slider script `pricing-new.min.js` (standard 501:20, 4501:81, 9001:132, 23501:282). The page headline of $11.20 is a 30% off deal for paying 3 months upfront, not the list price.
- Shopify Email: https://help.shopify.com/en/manual/promoting-marketing/create-marketing/shopify-messaging/email/pricing. 10,000 free emails a month, then $1 per 1,000. Abandoned-checkout emails are free. It needs a paid Shopify plan, whose price was not checked.

## Second sources
- Klaviyo: emailsoftwareinsights.com/reviews/klaviyo/pricing (2026-11-03) and sendx.io klaviyo-pricing 2026 (2026-06-25). Both match.
- Mailchimp: emailvendorselection.com/mailchimp-pricing (2026-12-09) and benchmarkemail.com/blog/mailchimp-pricing (Nov 2026). Both match on Standard.
- Omnisend: sequenzy.com/pricing/omnisend (2026-10-08) matches all four sizes. enrichlabs.ai (2026-11-30) matches at 10,000.
- Shopify: apps.shopify.com/shopify-email, aitrillion.com (2026-06-22) and lilachbullock.com (Oct 2026). All match.

## Mismatches
- Retainful (2026-02-16) shows Omnisend at $70 for 5,000 and $130 for 10,000. Its own FAQ says $132. It is older than the live script, so the script figures are used.
- Benchmark shows Mailchimp Essentials at 1,500 contacts as $26, not $26.50. Essentials is not in the table.
- emailvendorselection shows the Mailchimp free plan as 500 contacts. Mailchimp's own page says 250. The free plan is not in the table.

## Billing rules used on /mailchimp-alternative and /omnisend-alternative (read 2026-12-11)
- Mailchimp counts subscribed, unsubscribed and non-subscribed contacts; archived, cleaned and pending don't. mailchimp.com/help/about-your-contacts/. Second: benchmarkemail.com/blog/mailchimp-pricing/ (updated Nov 2026). Match.
- Mailchimp sends: Standard 12x contacts, Essentials 10x. mailchimp.com/pricing/marketing/. Second: emailvendorselection.com (2026-12-09), which also says 10x for Standard in one place. Mostly a match.
- Mailchimp Essentials: "4 journey points" (Mailchimp's wording). Second: emailvendorselection.com, mailmodo.com. Match.
- Mailchimp Standard billed monthly; annual only for Premium and Standard 10,000+ through sales. Pricing page; benchmarkemail.com. Match.
- Mailchimp merge tag *|FNAME|*: mailchimp.com/help/all-the-merge-tags-cheat-sheet/. No second source checked.
- Omnisend bills subscribed and non-subscribed; unsubscribed not billed. support.omnisend.com/en/articles/2283169 and omnisend.com/pricing/. Second: retainful.com (2026-02-16). Match.
- Omnisend Standard: 12x sends; no SMS on Standard since 2026-05-04 except legacy. support.omnisend.com/en/articles/3533018. Second: retainful.com (12x; predates the SMS change). Match on sends.
- Omnisend $11.20 = "Pay 3 months upfront (save 30%)", once, on a first upgrade. omnisend.com/pricing/ and article 3533018. A Lilach Bullock review reads it differently; Omnisend's own pages agree.

## Why the 25,000 column was cut
Own Your Email's $9 plan includes 10,000 emails a month, so one campaign to 25,000 people goes over it. Mack approved cutting the column on 2026-12-11.
