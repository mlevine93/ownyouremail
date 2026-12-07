import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile, addToList, trackEvent, unsubscribe, smsUnsubscribe } from '../server/audience.js';
import { tickFlows, cleanSteps } from '../server/flows.js';
import { tickCampaigns, audienceProfiles } from '../server/campaigns.js';
import { tickSender, sendTestSms } from '../server/sender.js';
import { normPhone, smsSegments, renderSms, quietUntil, recipientZones, twilioSignatureOk, isStop, isStart, smsSettings, smsConfirmText } from '../server/sms.js';
import { AREA_CODE_ZONES } from '../server/area-codes.js';
import { importPeople } from '../server/csv.js';

const HOUR = 3600e3;
// 2026-01-01 15:00 UTC is 10:00 in New York: inside the default 9am to 8pm texting window.
function setup({ live = true, at = Date.UTC(2026, 0, 1, 15) } = {}) {
  let clock = at;
  const texts = []; const mails = [];
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:' };
  const inst = createApp(cfg, {
    db: openDb(':memory:'), now: () => clock, log: () => {},
    providers: { fake: { send: async (_c, m) => { mails.push(m); return { id: 'e' + mails.length }; } } },
    smsProviders: { fake: { send: async (_c, m) => {
      if (m.to === '+12125550199') throw Object.assign(new Error('Twilio said no (400, code 21610)'), { code: 21610, permanent: true });
      texts.push(m); return { id: 'SM' + texts.length };
    } } },
  });
  const { app } = inst;
  const brandId = app.db.insert(
    `INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, sms_provider, sms_config, live, public_key, created_at) VALUES('acme','Acme','Acme','hi@acme.test','1 Main St','fake',?,?,?,?,?)`,
    live ? 'fake' : 'none', '', live ? 1 : 0, 'pk_test', clock);
  const listId = app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Club', ?)`, brandId, clock);
  const flow = (o) => app.db.insert(
    `INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,'live',?,?,?,?,?,?,?)`,
    brandId, 'Flow', o.kind || 'marketing', JSON.stringify(o.trigger), o.reentry || 'once', '', JSON.stringify(cleanSteps(o.steps)), clock, clock);
  const person = (email, phone, opts = {}) => upsertProfile(app, brandId, { email, first_name: opts.name || '', phone }, { consent: opts.email !== false, sms_consent: opts.sms !== false, source: 'test' }).profile;
  const campaign = (body, audience = { all: true }) => {
    const id = app.db.insert(`INSERT INTO campaigns(brand_id, name, channel, sms_body, audience, status, approved_at, approved_live, scheduled_at, created_at, updated_at) VALUES(?, 'Text', 'sms', ?, ?, 'scheduled', ?, ?, ?, ?, ?)`,
      brandId, body, JSON.stringify(audience), clock, live ? 1 : 0, clock, clock, clock);
    return id;
  };
  const run = async () => { tickCampaigns(app); tickFlows(app); await tickSender(app); };
  return { inst, app, brandId, listId, flow, person, campaign, run, texts, mails, advance: (ms) => { clock += ms; }, msgs: () => app.db.all('SELECT * FROM messages ORDER BY id'), get: (id) => app.db.get('SELECT * FROM profiles WHERE id = ?', id) };
}

test('phone numbers: accepted shapes, rejected junk', () => {
  assert.equal(normPhone('(212) 555-0142'), '+12125550142');
  assert.equal(normPhone('1-212-555-0142'), '+12125550142');
  assert.equal(normPhone('+44 7700 900123'), '+447700900123');
  assert.equal(normPhone('07700 900123', '44'), '+447700900123');
  for (const bad of ['', '555-0142', '123', 'abc', '+1 111 555 0142', '2125550142999999999']) assert.equal(normPhone(bad), '', bad);
});

test('segments: plain text, long text and emoji are counted the way carriers bill', () => {
  assert.deepEqual(smsSegments('a'.repeat(160)), { chars: 160, unicode: false, segments: 1 });
  assert.equal(smsSegments('a'.repeat(161)).segments, 2);
  assert.equal(smsSegments('Hi 🎉').unicode, true);
  assert.equal(smsSegments('é'.repeat(70) + '🎉').segments, 2);
  assert.equal(smsSegments('').segments, 0);
});

test('a marketing text names the brand and says how to stop; a transactional one is left alone', () => {
  const ctx = { first_name: 'Ann', props: {}, event: {}, brand: { name: 'Acme' } };
  assert.equal(renderSms({ name: 'Acme' }, 'Hi {{ first_name|default:"there" }}, 20% off today', ctx), 'Acme: Hi Ann, 20% off today\nReply STOP to opt out');
  assert.equal(renderSms({ name: 'Acme' }, 'Acme here. Reply STOP to end.', ctx), 'Acme here. Reply STOP to end.');
  assert.equal(renderSms({ name: 'Acme' }, 'Your order shipped <3 & more', ctx, { marketing: false }), 'Your order shipped <3 & more');
  assert.equal(renderSms({ name: 'Acme' }, '   ', ctx), '');
});

test('quiet hours follow the brand time zone', () => {
  const brand = { sms_settings: '{}' };
  assert.equal(quietUntil(brand, Date.UTC(2026, 0, 1, 15)), 0); // 10:00 in New York
  assert.equal(quietUntil(brand, Date.UTC(2026, 0, 2, 3)), Date.UTC(2026, 0, 2, 14)); // 22:00 waits for 09:00
  assert.equal(quietUntil(brand, Date.UTC(2026, 0, 1, 13, 30)), Date.UTC(2026, 0, 1, 14)); // 08:30 waits half an hour
  assert.equal(quietUntil({ sms_settings: JSON.stringify({ timezone: 'America/Los_Angeles' }) }, Date.UTC(2026, 0, 1, 15)), Date.UTC(2026, 0, 1, 17));
});

test('quiet hours follow the recipient area code', () => {
  const ny = { sms_settings: '{}' };
  const la = { sms_settings: JSON.stringify({ timezone: 'America/Los_Angeles' }) };
  // A New York brand texting a San Francisco number at 10:00 New York (07:00 there) waits for 09:00 there.
  assert.equal(quietUntil(ny, Date.UTC(2026, 0, 1, 15), '+14155550123'), Date.UTC(2026, 0, 1, 17));
  // A Los Angeles brand texting a New York number at 06:00 Los Angeles (09:00 there) sends now.
  assert.equal(quietUntil(la, Date.UTC(2026, 0, 1, 14), '+12125550123'), 0);
  // 850 covers Eastern and Central Florida: 09:00 Eastern is 08:00 Central, so it waits an hour.
  assert.equal(quietUntil(ny, Date.UTC(2026, 0, 1, 14), '+18505550123'), Date.UTC(2026, 0, 1, 15));
  // 20:30 Eastern: closed in New York, so the next time both are open is 09:00 Central.
  assert.equal(quietUntil(ny, Date.UTC(2026, 0, 2, 1, 30), '+18505550123'), Date.UTC(2026, 0, 2, 15));
  // Arizona skips daylight saving: in July, 15:30 UTC is 08:30 in Phoenix though Denver is at 09:30.
  assert.equal(quietUntil(ny, Date.UTC(2026, 6, 1, 15, 30), '+16025550123'), Date.UTC(2026, 6, 1, 16));
  // 928 also covers the Navajo Nation, which keeps daylight saving: daytime in both from 16:00 UTC too.
  assert.equal(quietUntil(ny, Date.UTC(2026, 6, 1, 15, 30), '+19285550123'), Date.UTC(2026, 6, 1, 16));
  assert.equal(quietUntil(ny, Date.UTC(2026, 6, 2, 2, 30), '+19285550123'), Date.UTC(2026, 6, 2, 16)); // 19:30 Phoenix, 20:30 Navajo
  // Hawaii: 08:00 waits an hour.
  assert.equal(quietUntil(ny, Date.UTC(2026, 0, 1, 18), '+18085550123'), Date.UTC(2026, 0, 1, 19));
  // Toll-free style, other countries and junk fall back to the brand's time zone.
  for (const p of ['+18005550100', '+447700900123', '', '5551234']) assert.equal(quietUntil(ny, Date.UTC(2026, 0, 1, 15), p), 0);
  // Hours too short to be open in every zone at once: it waits for the start hour in the westernmost zone,
  // never the brand's clock. 09:30 Eastern is 08:30 Central, so an 850 number waits for 09:00 Central.
  const narrow = { sms_settings: JSON.stringify({ start: 9, end: 10 }) };
  assert.equal(quietUntil(narrow, Date.UTC(2026, 0, 1, 14, 30), '+18505550123'), Date.UTC(2026, 0, 1, 15));
  assert.equal(quietUntil(narrow, Date.UTC(2026, 0, 1, 15, 30), '+18505550123'), 0);
  assert.equal(quietUntil(narrow, Date.UTC(2026, 0, 1, 14, 30), '+18675550100'), Date.UTC(2026, 0, 1, 16)); // Yukon is UTC-7
  // Overlays share their parent's zones: 930 sits on top of 812 (Eastern and Central Indiana).
  assert.equal(quietUntil(ny, Date.UTC(2026, 0, 1, 14), '+19305550123'), Date.UTC(2026, 0, 1, 15));
});

test('quiet hours open on the hour on the days clocks change', () => {
  const ny = { sms_settings: '{}' };
  const narrow = { sms_settings: JSON.stringify({ start: 9, end: 10 }) };
  // Clocks go forward at 02:00 on March 8, 2026: midnight waits for 09:00 daylight time (13:00 UTC), not 10:00.
  assert.equal(quietUntil(ny, Date.UTC(2026, 2, 8, 5), '+12125550123'), Date.UTC(2026, 2, 8, 13));
  assert.equal(quietUntil(narrow, Date.UTC(2026, 2, 8, 5), '+12125550123'), Date.UTC(2026, 2, 8, 13));
  assert.equal(quietUntil(narrow, Date.UTC(2026, 2, 8, 5)), Date.UTC(2026, 2, 8, 13)); // brand clock too
  // Clocks go back at 02:00 on November 1, 2026: midnight waits for 09:00 standard time (14:00 UTC), not 08:00.
  assert.equal(quietUntil(ny, Date.UTC(2026, 10, 1, 4), '+12125550123'), Date.UTC(2026, 10, 1, 14));
  // A start hour that does not exist that day (02:00 on March 8) opens at the first real minute, 03:00 daylight time.
  const night = { sms_settings: JSON.stringify({ start: 2, end: 4 }) };
  assert.equal(quietUntil(night, Date.UTC(2026, 2, 8, 6), '+12125550123'), Date.UTC(2026, 2, 8, 7));
  // Seconds are not carried into the opening time.
  assert.equal(quietUntil(ny, Date.UTC(2026, 0, 1, 12, 34, 56, 789), '+12125550123'), Date.UTC(2026, 0, 1, 14));
});

test('area code map: every zone is real and the list is complete', () => {
  assert.ok(AREA_CODE_ZONES.size > 400);
  for (const zones of AREA_CODE_ZONES.values()) for (const z of zones) assert.doesNotThrow(() => new Intl.DateTimeFormat('en-US', { timeZone: z }), z);
  assert.deepEqual(recipientZones('+12125550123'), ['America/New_York']);
  // Lloydminster keeps Alberta time and Creighton Manitoba's; the overlay 639 shares them.
  assert.deepEqual(recipientZones('+13065550123'), ['America/Regina', 'America/Edmonton', 'America/Winnipeg']);
  assert.deepEqual(recipientZones('+16395550123'), ['America/Regina', 'America/Edmonton', 'America/Winnipeg']);
  assert.ok(recipientZones('+15815550123').includes('America/Halifax')); // Magdalen Islands
  assert.deepEqual(recipientZones('+17875550123'), ['America/Puerto_Rico']);
  assert.deepEqual(recipientZones('+16715550123'), ['Pacific/Guam']);
  assert.equal(recipientZones('+18885550123'), null);
});

test('text campaign: only people who agreed to texts, one each, email consent does not count', async () => {
  const t = setup();
  t.person('yes@x.test', '212-555-0101', { name: 'Ann' });
  t.person('emailonly@x.test', '212-555-0102', { sms: false });
  t.person('nophone@x.test', '', {});
  const out = t.person('out@x.test', '212-555-0103');
  smsUnsubscribe(t.app, out);
  assert.equal(audienceProfiles(t.app, t.brandId, { all: true }, 'sms').eligible.length, 1);
  assert.equal(audienceProfiles(t.app, t.brandId, { all: true }, 'email').eligible.length, 4);
  t.campaign('Hi {{ first_name }}, new letters are in');
  await t.run(); await t.run();
  assert.equal(t.texts.length, 1);
  assert.deepEqual({ to: t.texts[0].to, body: t.texts[0].body }, { to: '+12125550101', body: 'Acme: Hi Ann, new letters are in\nReply STOP to opt out' });
  assert.equal(t.texts[0].statusCallback, 'https://mail.example.test/hooks/twilio/pk_test');
  assert.equal(t.mails.length, 0);
  const m = t.msgs();
  assert.deepEqual(m.map((x) => [x.channel, x.status, x.to_phone]), [['sms', 'sent', '+12125550101']]);
  assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM events WHERE name = 'Received Text'`).n, 1);
});

test('test mode writes texts to the outbox and never calls the texting service', async () => {
  const t = setup({ live: false });
  t.person('a@x.test', '212-555-0101');
  t.campaign('Hello');
  await t.run(); await t.run();
  assert.equal(t.texts.length, 0);
  assert.deepEqual(t.msgs().map((m) => [m.status, m.text]), [['dry', 'Acme: Hello\nReply STOP to opt out']]);
});

test('a marketing text that comes due at night waits for morning; a transactional one does not', async () => {
  const t = setup({ at: Date.UTC(2026, 0, 2, 3) }); // 22:00 in New York
  const p = t.person('a@x.test', '212-555-0101');
  t.flow({ trigger: { type: 'event', event: 'Promo' }, reentry: 'always', steps: [{ type: 'sms', body: 'Sale' }] });
  t.flow({ kind: 'transactional', trigger: { type: 'event', event: 'Shipped' }, reentry: 'always', steps: [{ type: 'sms', body: 'Your order shipped' }] });
  trackEvent(t.app, t.brandId, p.id, { name: 'Promo' });
  trackEvent(t.app, t.brandId, p.id, { name: 'Shipped' });
  await t.run();
  assert.deepEqual(t.texts.map((x) => x.body), ['Your order shipped']);
  assert.equal(t.msgs().find((m) => m.status === 'queued').send_after, Date.UTC(2026, 0, 2, 14));
  t.advance(11 * HOUR + 60e3);
  await t.run();
  assert.equal(t.texts.length, 2);
});

test('automation mixing email and text: each step obeys its own consent', async () => {
  const t = setup();
  const steps = [{ type: 'email', subject: 'Welcome', blocks: [{ type: 'text', text: 'Hi' }] }, { type: 'sms', body: 'Welcome by text' }];
  t.flow({ trigger: { type: 'list_join', list_id: t.listId }, steps });
  const both = t.person('both@x.test', '212-555-0101');
  const textOnly = t.person('text@x.test', '212-555-0102', { email: false });
  const emailOnly = t.person('mail@x.test', '', {});
  const neither = t.person('none@x.test', '', { email: false, sms: false });
  for (const p of [both, textOnly, emailOnly, neither]) addToList(t.app, t.brandId, t.listId, p.id);
  await t.run(); await t.run();
  assert.deepEqual(t.mails.map((m) => m.to).sort(), ['both@x.test', 'mail@x.test']);
  assert.deepEqual(t.texts.map((m) => m.to).sort(), ['+12125550101', '+12125550102']);
  assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM flow_runs').n, 3); // "neither" never enters
});

test('opting out of email leaves texts alone, and the reverse', async () => {
  const t = setup();
  t.flow({ trigger: { type: 'list_join', list_id: t.listId }, steps: [{ type: 'delay', amount: 1, unit: 'hours' }, { type: 'email', subject: 'S', blocks: [] }, { type: 'sms', body: 'T' }] });
  const a = t.person('a@x.test', '212-555-0101');
  const b = t.person('b@x.test', '212-555-0102');
  addToList(t.app, t.brandId, t.listId, a.id); addToList(t.app, t.brandId, t.listId, b.id);
  await t.run();
  unsubscribe(t.app, t.get(a.id));
  smsUnsubscribe(t.app, t.get(b.id));
  assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM flow_runs WHERE status = 'active'`).n, 2);
  t.advance(HOUR + 1); await t.run(); await t.run();
  assert.deepEqual(t.texts.map((m) => m.to), ['+12125550101']);
  assert.deepEqual(t.mails.map((m) => m.to), ['b@x.test']);
  // Opting out of both ends the run for good.
  const c = t.person('c@x.test', '212-555-0103');
  addToList(t.app, t.brandId, t.listId, c.id); await t.run();
  unsubscribe(t.app, t.get(c.id)); smsUnsubscribe(t.app, t.get(c.id));
  assert.equal(t.app.db.get('SELECT status FROM flow_runs WHERE profile_id = ?', c.id).status, 'exited');
});

test('consent belongs to a number: a new number starts without it, and STOP cannot be undone by a form', () => {
  const t = setup();
  const p = t.person('a@x.test', '212-555-0101');
  assert.equal(p.sms_status, 'subscribed');
  assert.equal(upsertProfile(t.app, t.brandId, { email: 'a@x.test', phone: '212-555-0177' }).profile.sms_status, 'none');
  const q = t.person('b@x.test', '212-555-0102');
  smsUnsubscribe(t.app, q);
  assert.equal(upsertProfile(t.app, t.brandId, { email: 'b@x.test', phone: '212-555-0102' }, { sms_consent: true }).profile.sms_status, 'unsubscribed');
  assert.throws(() => upsertProfile(t.app, t.brandId, { email: 'c@x.test', phone: '12' }), /mobile number/);
  const r = importPeople(t.app, t.brandId, 'Email,Phone,SMS Consent\nd@x.test,(212) 555-0104,yes\ne@x.test,212-555-0105,no\nf@x.test,nope,yes\n', {});
  assert.equal(r.bad_phones, 1);
  assert.deepEqual(t.app.db.all(`SELECT email, phone, sms_status FROM profiles WHERE email IN ('d@x.test','e@x.test','f@x.test') ORDER BY email`).map((x) => [x.phone, x.sms_status]),
    [['+12125550104', 'subscribed'], ['+12125550105', 'none'], ['', 'none']]);
});

test('a number the carrier refuses is opted out so it is never tried again', async () => {
  const t = setup();
  const p = t.person('a@x.test', '212-555-0199');
  t.campaign('Hello');
  await t.run(); await t.run();
  assert.equal(t.msgs()[0].status, 'failed');
  assert.equal(t.get(p.id).sms_status, 'unsubscribed');
});

test('test text: sends to a typed number with sample details, refuses junk', async () => {
  const t = setup();
  const brand = t.app.db.get('SELECT * FROM brands WHERE id = ?', t.brandId);
  const r = await sendTestSms(t.app, brand, 'Hi {{ first_name }}', '(212) 555-0142');
  assert.equal(r.result, 'sent');
  assert.equal(t.texts[0].body, 'Acme: Hi Sam\nReply STOP to opt out');
  await assert.rejects(() => sendTestSms(t.app, brand, 'Hi', '12'), /mobile number/);
  await assert.rejects(() => sendTestSms(t.app, brand, ' ', '212-555-0142'), /Write the text/);
});

test('twilio webhook: signature required; STOP, START, replies and delivery reports', async () => {
  const t = setup();
  const token = 'a'.repeat(32);
  t.app.db.run(`UPDATE brands SET sms_provider = 'twilio', sms_config = ? WHERE id = ?`, t.app.secrets.encrypt({ account_sid: 'AC' + '0'.repeat(32), auth_token: token, from: '+12125550100' }), t.brandId);
  const p = t.person('a@x.test', '212-555-0101');
  t.flow({ kind: 'transactional', trigger: { type: 'event', event: 'Replied by Text' }, reentry: 'always', steps: [{ type: 'sms', body: 'Got it' }] });
  const { port } = await t.inst.start();
  const url = 'https://mail.example.test/hooks/twilio/pk_test';
  const post = (fields, sign = true) => {
    const data = url + Object.keys(fields).sort().map((k) => k + fields[k]).join('');
    const sig = crypto.createHmac('sha1', token).update(data).digest('base64');
    return fetch(`http://127.0.0.1:${port}/hooks/twilio/pk_test`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(sign ? { 'X-Twilio-Signature': sig } : {}) }, body: new URLSearchParams(fields) });
  };
  try {
    assert.equal((await post({ From: '+12125550101', Body: 'STOP' }, false)).status, 401);
    assert.equal(t.get(p.id).sms_status, 'subscribed');
    const ok = await post({ From: '+12125550101', Body: ' Stop. ', MessageSid: 'SMin1' });
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /<Response><\/Response>/);
    assert.equal(t.get(p.id).sms_status, 'unsubscribed');
    await post({ From: '+12125550101', Body: 'start', MessageSid: 'SMin2' });
    assert.equal(t.get(p.id).sms_status, 'subscribed');
    await post({ From: '+12125550101', Body: 'Can I change my address?', MessageSid: 'SMin3' });
    await post({ From: '+12125550101', Body: 'Can I change my address?', MessageSid: 'SMin3' });
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM events WHERE name = 'Replied by Text'`).n, 1);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM flow_runs').n, 1);
    // delivery report
    const mid = t.app.db.insert(`INSERT INTO messages(brand_id, profile_id, kind, channel, to_email, to_phone, status, provider_id, token, created_at, send_after) VALUES(?,?,'campaign','sms','','+12125550101','sent','SMout1','tok1',1,1)`, t.brandId, p.id);
    await post({ MessageSid: 'SMout1', MessageStatus: 'undelivered', ErrorCode: '30006' });
    assert.equal(t.app.db.get('SELECT status FROM messages WHERE id = ?', mid).status, 'failed');
    assert.equal(t.get(p.id).sms_status, 'unsubscribed');
    assert.ok(twilioSignatureOk(token, url, { a: '1' }, crypto.createHmac('sha1', token).update(url + 'a1').digest('base64')));
    assert.ok(isStop('STOP!') && isStart('Unstop') && !isStop('please stop sending so many'));
  } finally { await t.inst.stop(); }
});

test('review fixes: a STOP belongs to the number; shared numbers get one text; a form cannot replace a number', async () => {
  const t = setup();
  // STOP survives the number moving to another record, an import and a form.
  const a = t.person('a@x.test', '212-555-0101');
  smsUnsubscribe(t.app, a);
  t.app.db.run(`UPDATE profiles SET phone = '' WHERE id = ?`, a.id);
  assert.equal(upsertProfile(t.app, t.brandId, { email: 'other@x.test', phone: '(212) 555-0101' }, { sms_consent: true }).profile.sms_status, 'unsubscribed');
  importPeople(t.app, t.brandId, 'Email,Phone,SMS Consent\nthird@x.test,212-555-0101,yes\n', {});
  assert.equal(t.app.db.get(`SELECT sms_status FROM profiles WHERE email = 'third@x.test'`).sms_status, 'unsubscribed');
  const brand = t.app.db.get('SELECT * FROM brands WHERE id = ?', t.brandId);
  assert.equal((await sendTestSms(t.app, brand, 'Hi', '212-555-0101')).message.status, 'skipped');
  // Agreement with no number in the same request never attaches to the number on file.
  const b = t.person('b@x.test', '212-555-0102', { sms: false });
  assert.equal(upsertProfile(t.app, t.brandId, { email: 'b@x.test' }, { sms_consent: true }).profile.sms_status, 'none');
  // An import row that says "unsubscribed" opts an existing subscriber out; a bad number never carries consent.
  const c = t.person('c@x.test', '212-555-0103');
  importPeople(t.app, t.brandId, 'Email,Phone,SMS Consent\nc@x.test,212-555-0103,unsubscribed\nb@x.test,junk,yes\n', {});
  assert.equal(t.get(c.id).sms_status, 'unsubscribed');
  assert.equal(t.get(b.id).sms_status, 'none');
  // Two records with one number: one text.
  t.person('d1@x.test', '212-555-0110'); t.person('d2@x.test', '212-555-0110');
  assert.equal(audienceProfiles(t.app, t.brandId, { all: true }, 'sms').eligible.length, 1);
  t.campaign('Hello');
  await t.run(); await t.run();
  assert.deepEqual(t.texts.map((m) => m.to), ['+12125550110']);
});

test('review fixes: a form never changes a number on file; a repeated START cannot undo a newer STOP', async () => {
  const t = setup();
  const token = 'b'.repeat(32);
  t.app.db.run(`UPDATE brands SET sms_provider = 'twilio', sms_config = ? WHERE id = ?`, t.app.secrets.encrypt({ account_sid: 'AC' + '0'.repeat(32), auth_token: token, from: '+12125550100' }), t.brandId);
  t.app.db.run(`INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,?,?,?,?)`, t.brandId, t.listId, 'F', JSON.stringify({ ask_phone: true }), 'ftok', 1);
  t.app.db.run(`INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,?,?,?,?)`, t.brandId, t.listId, 'G', JSON.stringify({ double_optin: true }), 'gtok', 1);
  const p = t.person('victim@x.test', '212-555-0101');
  const { port } = await t.inst.start();
  const base = `http://127.0.0.1:${port}`;
  const url = 'https://mail.example.test/hooks/twilio/pk_test';
  const hook = (fields) => fetch(`${base}/hooks/twilio/pk_test`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': crypto.createHmac('sha1', token).update(url + Object.keys(fields).sort().map((k) => k + fields[k]).join('')).digest('base64') }, body: new URLSearchParams(fields) });
  const form = (tok, body) => fetch(`${base}/api/v1/forms/${tok}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await form('ftok', { email: 'victim@x.test', phone: '212-555-0999', sms_ok: 'on' });
    assert.deepEqual([t.get(p.id).phone, t.get(p.id).sms_status], ['+12125550101', 'subscribed']);
    await form('ftok', { email: 'new@x.test', phone: '212-555-0120' });
    assert.deepEqual({ ...t.app.db.get(`SELECT phone, sms_status FROM profiles WHERE email = 'new@x.test'`) }, { phone: '+12125550120', sms_status: 'none' });
    await hook({ From: '+12125550101', Body: 'START', MessageSid: 'SM1' });
    await hook({ From: '+12125550101', Body: 'STOP', MessageSid: 'SM2' });
    await hook({ From: '+12125550101', Body: 'START', MessageSid: 'SM1' }); // Twilio delivers the old START again
    assert.equal(t.get(p.id).sms_status, 'unsubscribed');
    // A subscribed person is not added to a confirm-first form's list until they confirm.
    t.app.db.run('DELETE FROM list_members');
    await form('gtok', { email: 'victim@x.test' });
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM list_members').n, 0);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE kind = 'confirm'`).n, 1);
  } finally { await t.inst.stop(); }
});

test('second review: blank-number takeover, repeated import rows, Twilio opt-out type, confirm after unsubscribe', async () => {
  const t = setup();
  const token = 'c'.repeat(32);
  t.app.db.run(`UPDATE brands SET sms_provider = 'twilio', sms_config = ? WHERE id = ?`, t.app.secrets.encrypt({ account_sid: 'AC' + '0'.repeat(32), auth_token: token, from: '+12125550100' }), t.brandId);
  t.app.db.run(`INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,?,?,?,?)`, t.brandId, t.listId, 'F', JSON.stringify({ ask_phone: true }), 'ftok', 1);
  const blank = t.person('blank@x.test', '', {});
  const p = t.person('es@x.test', '212-555-0130');
  // Repeated row: the later STOP wins. A plain "no" ends an agreement already on file.
  const q = t.person('q@x.test', '212-555-0131');
  importPeople(t.app, t.brandId, 'Email,Phone,SMS Consent\nr@x.test,212-555-0132,yes\nr@x.test,212-555-0132,STOP\nq@x.test,212-555-0131,no\n', {});
  assert.equal(t.app.db.get(`SELECT sms_status FROM profiles WHERE email = 'r@x.test'`).sms_status, 'unsubscribed');
  assert.equal(t.get(q.id).sms_status, 'none');
  const { port } = await t.inst.start();
  const base = `http://127.0.0.1:${port}`;
  const url = 'https://mail.example.test/hooks/twilio/pk_test';
  const hook = (fields) => fetch(`${base}/hooks/twilio/pk_test`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': crypto.createHmac('sha1', token).update(url + Object.keys(fields).sort().map((k) => k + fields[k]).join('')).digest('base64') }, body: new URLSearchParams(fields) });
  try {
    await fetch(`${base}/api/v1/forms/ftok`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'blank@x.test', phone: '212-555-0666', sms_ok: 'on' }) });
    assert.equal(t.get(blank.id).phone, '');
    await hook({ From: '+12125550130', Body: 'BAJA', OptOutType: 'STOP', MessageSid: 'SMes' });
    assert.equal(t.get(p.id).sms_status, 'unsubscribed');
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM events WHERE name = 'Replied by Text'`).n, 0);
  } finally { await t.inst.stop(); }
});

test('texting frequency line: cleaned, capped, defaulted, and the first text stays one text', () => {
  assert.equal(smsSettings({}).frequency, 'Msg frequency varies');
  assert.equal(smsSettings({ sms_settings: { frequency: '   ' } }).frequency, 'Msg frequency varies');
  assert.equal(smsSettings({ sms_settings: { frequency: 'Up to 4\n msgs/month...' } }).frequency, 'Up to 4 msgs/month');
  assert.equal(smsSettings({ sms_settings: JSON.stringify({ frequency: 'x'.repeat(80) }) }).frequency.length, 40);
  const text = smsConfirmText({ name: "Zip's Mailbox Club", sms_settings: { frequency: 'Up to 4 msgs/month' } });
  assert.equal(text, "Zip's Mailbox Club: Reply YES to get our marketing texts. Up to 4 msgs/month. Msg & data rates may apply. Reply HELP for help, STOP to opt out.");
  assert.equal(smsSegments(text).segments, 1);
  const cut = smsSettings({ sms_settings: { frequency: 'a'.repeat(39) + '\u{1F600}\u{1F600}' } }).frequency;
  assert.equal(Array.from(cut).length, 40);
  assert.equal(cut.endsWith('\u{1F600}'), true);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), false);
});