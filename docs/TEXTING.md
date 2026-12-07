# Text messages

Own Your Email can send texts (SMS) in campaigns and as steps in automations, next to email. It uses your own [Twilio](https://www.twilio.com) account: Twilio delivers the texts and bills you for each one.

**Status:** new in 0.2. The tests run against a stand-in for Twilio. It has not yet sent a text through a real Twilio account, so send yourself a test before trusting it with customers.

## Before you start: the rules

Texting has stricter rules than email, and breaking them is expensive. This is a plain summary, not legal advice.

- **Written consent first.** In the US, the TCPA requires a person's written agreement before you send them marketing texts. Having their number, or their email consent, is not enough.
- **Say who you are and how to stop.** The app adds your brand name and "Reply STOP to opt out" to marketing texts that do not already say them.
- **Daytime only, in their time zone.** Marketing texts go out only inside the hours you set (9 am to 8 pm by default), in each person's own time zone. The app reads it from the area code: a 415 number waits for 9 am in California even if your brand is in New York. Where an area code covers two time zones (850 in Florida, 541 in Oregon), the text waits until it is daytime in both. Numbers whose area code does not say (other countries, 800-style numbers) use the brand's time zone. The area code list comes from the North American Numbering Plan Administrator's database (see `server/area-codes.js` for the file date).
- **Register your number.** US carriers block business texts from unregistered numbers. In Twilio this is called A2P 10DLC registration (or toll-free verification). Twilio charges for it and approval takes days to weeks.

## Set it up

1. Make a Twilio account, buy a phone number, and complete the registration Twilio asks for.
2. In Own Your Email: **Settings → Text messages**. Choose **Twilio** and paste the **Account SID**, **Auth Token** and the number texts are sent from (or a Messaging Service SID starting with `MG`).
3. Copy the address shown under **Replies and STOP requests**. In Twilio, open the phone number (or Messaging Service) and paste it under **A message comes in**, as a webhook, method POST. This is required: it is how opt-outs reach the app.
4. Set the hours, time zone and pace. Save.
5. Write a text campaign and use **Send a test** to text your own phone.

The app must be online at a public address for step 3 to work.

## Collecting consent

Each person has two separate permissions: one for email, one for texts. A person only gets marketing texts when their text status is **Agreed to texts**.

- **Sign-up forms:** edit a form and tick **Also offer text messages**. The form gains an optional mobile number and an unticked box with the wording carriers expect. Only people who tick it are opted in.
- **Your website:** send `phone`, `sms_consent: true` and `sms_consent_source` to `/api/v1/identify` (see [API.md](API.md)) when someone ticks your own box.
- **Import:** map a column to **Mobile number**. Tick the consent box only if every person in the file gave written agreement to marketing texts; an "agreed to texts" column decides row by row.
- **By hand:** on a person's page, add the number, then **They agreed…** if they did.

Consent belongs to one number. If a person's number changes, the new number starts with no consent.

### Reply YES to confirm

Anyone can type anyone's number into a sign-up form, so a number that comes from a form or the site API is not opted in straight away. It gets one text:

> Acme: Reply YES to get our marketing texts. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.

"Msg frequency varies" is the default. Set your own line under **Settings > Text messages > How often you text** (for example "Up to 4 msgs/month"), using the same words you registered with the carriers. It replaces the default in this text and in the standard texting wording on your sign-up forms; a form with its own texting wording keeps it.

Until they reply YES (or START), their text status is **Asked by text, waiting for YES** and they get no marketing texts. An automation text waits up to a day for the answer, then is dropped. Text campaigns leave them out.

- One question per number per day, and at most 60 an hour per brand, so a form cannot be used to flood a phone or run up your texting bill.
- Only numbers in your brand's home country are asked. A number from abroad is saved without text consent.
- Imports and **They agreed…** on a person's page skip the question: you are vouching that you have their written agreement.
- Your own site can skip it with `sms_confirmed: true` if it already confirmed the number itself.

## Opt-outs

- A reply of STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPTOUT or REVOKE opts the person out of all texts from that brand, and cancels any that are waiting.
- START, UNSTOP, YES or SUBSCRIBE opts them back in, but only if they had opted out, and answers the reply-YES question above. Nobody else can undo a STOP: not a form, not an import, not you.
- If a carrier refuses a number (opted out at the carrier, a landline, not a real number), the app opts it out so it is never tried again.
- Opting out of texts does not unsubscribe someone from email, or the reverse.
- Twilio answers HELP itself.

Any other reply is recorded on the person's page as **Replied by Text**. You can start an automation from that event.

## What it costs

Twilio bills per part. A text of up to 160 plain characters is one part; longer texts are split into parts of 153. One emoji or special character drops the limits to 70 and 67. The editor shows the count as you type. Check Twilio's current prices; the app does not know them.

## Limits today

- Every person needs an email address. A contact with only a phone number cannot be added yet.
- Links in texts are not shortened or tracked.
- No pictures (MMS).
- Quiet hours follow the area code, not where the person lives now. Someone who kept a New York number after moving to Los Angeles is texted on New York hours (never earlier than 6 am their time with the default hours).
- The area code list is a snapshot. Regenerate it with `python tools/area-codes-from-nanpa.py npa_report.csv server/area-codes.js` when NANPA opens new codes; a new code falls back to the brand's time zone until then.
- Twilio is the only texting service.
