import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile } from '../server/audience.js';
import { tickFlows, cleanSteps } from '../server/flows.js';
import { tickCampaigns, audienceProfiles } from '../server/campaigns.js';
import { tickSender, askSmsConfirm } from '../server/sender.js';
import { importPeople } from '../server/csv.js';

const HOUR = 3600e3;
const TOKEN = 'd'.repeat(32);
// 2026-01-01 15:00 UTC is 10:00 in New York: inside the default texting window.
async function setup({ live = true } = {}) {
  let clock = Date.UTC(2026, 0, 1, 15);
  const texts = [];
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:' };
  const inst = createApp(cfg, {
    db: openDb(':memory:'), now: () => clock, log: () => {},
    providers: { fake: { send: async () => ({ id: 'e1' }) } },
    smsProviders: { twilio: { send: async (_c, m) => { texts.push(m); return { id: 'SM' + texts.length }; } } },
  });
  const { app } = inst;
  const brandId = app.db.insert(
    `INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, sms_provider, sms_config, live, public_key, created_at) VALUES('acme','Acme','Acme','hi@acme.test','1 Main St','fake','twilio',?,?,'pk_test',?)`,
    app.secrets.encrypt({ account_sid: 'AC' + '0'.repeat(32), auth_token: TOKEN, from: '+12125550100' }), live ? 1 : 0, clock);
  const listId = app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Club', ?)`, brandId, clock);
  app.db.run(`INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,?,?,?,?)`, brandId, listId, 'Footer', JSON.stringify({ ask_phone: true, double_optin: false }), 'ftok', 1);
  const { port } = await inst.start();
  const base = `http://127.0.0.1:${port}`;
  const url = 'https://mail.example.test/hooks/twilio/pk_test';
  const form = async (body) => (await fetch(`${base}/api/v1/forms/ftok`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const reply = (from, text, sid) => {
    const fields = { From: from, Body: text, MessageSid: sid };
    const sig = crypto.createHmac('sha1', TOKEN).update(url + Object.keys(fields).sort().map((k) => k + fields[k]).join('')).digest('base64');
    return fetch(`${base}/hooks/twilio/pk_test`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(fields) });
  };
  const run = async () => { tickCampaigns(app); tickFlows(app); await tickSender(app); };
  const who = (email) => app.db.get('SELECT * FROM profiles WHERE email = ?', email);
  const brand = () => app.db.get('SELECT * FROM brands WHERE id = ?', brandId);
  return { inst, app, brandId, listId, base, form, reply, run, texts, who, brand, advance: (ms) => { clock += ms; } };
}

test('a form sign-up asks by text first; only a YES turns texts on', async () => {
  const t = await setup();
  try {
    const r = await t.form({ email: 'a@x.test', phone: '212-555-0101', sms_ok: 'on' });
    assert.match(r.message, /reply YES to the text we send you/);
    assert.equal(t.who('a@x.test').sms_status, 'pending');
    assert.equal(t.who('a@x.test').sms_consent_source, 'form: Footer');
    await t.run();
    assert.equal(t.texts.length, 1);
    assert.equal(t.texts[0].to, '+12125550101');
    assert.match(t.texts[0].body, /^Acme: Reply YES to get our marketing texts\..*STOP to opt out\.$/);
    // Waiting for YES: left out of text campaigns, and a second sign-up the same day sends no second question.
    assert.equal(audienceProfiles(t.app, t.brandId, { all: true }, 'sms').eligible.length, 0);
    await t.form({ email: 'a@x.test', phone: '212-555-0101', sms_ok: 'on' });
    await t.run();
    assert.equal(t.texts.length, 1);
    // A plain reply is not a YES.
    await t.reply('+12125550101', 'who is this?', 'SMa');
    assert.equal(t.who('a@x.test').sms_status, 'pending');
    await t.reply('+12125550101', 'Yes!', 'SMb');
    const p = t.who('a@x.test');
    assert.equal(p.sms_status, 'subscribed');
    assert.equal(p.sms_consent_source, 'form: Footer, confirmed by text');
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM events WHERE name = 'Confirmed Texts'`).n, 1);
    assert.equal(audienceProfiles(t.app, t.brandId, { all: true }, 'sms').eligible.length, 1);
    // No box ticked: no question, no consent.
    const r2 = await t.form({ email: 'b@x.test', phone: '212-555-0102' });
    assert.doesNotMatch(r2.message, /YES/);
    assert.equal(t.who('b@x.test').sms_status, 'none');
  } finally { await t.inst.stop(); }
});

test('a welcome text waits for the YES, goes once it arrives, and is dropped after a day without one', async () => {
  const t = await setup();
  t.app.db.insert(`INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,'live','marketing',?,?,?,?,?,?)`,
    t.brandId, 'Welcome', JSON.stringify({ type: 'list_join', list_id: t.listId }), 'once', '', JSON.stringify(cleanSteps([{ type: 'sms', body: 'Welcome to the club' }])), 1, 1);
  try {
    await t.form({ email: 'a@x.test', phone: '212-555-0101', sms_ok: 'on' });
    await t.form({ email: 'b@x.test', phone: '212-555-0102', sms_ok: 'on' });
    await t.run(); await t.run();
    assert.deepEqual(t.texts.map((m) => m.body.slice(0, 20)), ['Acme: Reply YES to g', 'Acme: Reply YES to g']);
    t.advance(HOUR);
    await t.reply('+12125550101', 'YES', 'SM1');
    await t.run();
    assert.equal(t.texts.length, 3);
    assert.equal(t.texts[2].to, '+12125550101');
    assert.match(t.texts[2].body, /Welcome to the club/);
    t.advance(25 * HOUR);
    await t.run();
    const held = t.app.db.get(`SELECT status, reason FROM messages WHERE kind = 'flow' AND to_phone = '+12125550102'`);
    assert.deepEqual({ ...held }, { status: 'skipped', reason: 'did not reply YES to the confirmation text' });
    assert.equal(t.texts.length, 3);
  } finally { await t.inst.stop(); }
});

test('site API: asks by text unless the site already confirmed the number', async () => {
  const t = await setup();
  const key = 'sk_test_' + 'a'.repeat(24);
  t.app.db.run(`INSERT INTO api_keys(brand_id, name, prefix, key_hash, created_at) VALUES(?, 'site', 'sk_test', ?, 1)`, t.brandId, crypto.createHash('sha256').update(key).digest('hex'));
  const identify = async (body) => (await fetch(`${t.base}/api/v1/identify`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).json();
  try {
    const a = await identify({ email: 'a@x.test', phone: '212-555-0101', sms_consent: true });
    const b = await identify({ email: 'b@x.test', phone: '212-555-0102', sms_consent: true, sms_confirmed: true });
    assert.equal(a.sms_status, 'pending');
    assert.equal(b.sms_status, 'subscribed');
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE kind = 'confirm' AND channel = 'sms'`).n, 1);
  } finally { await t.inst.stop(); }
});

test('no question to numbers abroad, a cap per hour, STOP and import "no" end the wait, test mode sends nothing', async () => {
  const t = await setup({ live: false });
  try {
    await t.form({ email: 'uk@x.test', phone: '+44 7700 900123', sms_ok: 'on' });
    assert.equal(t.who('uk@x.test').sms_status, 'none');
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE kind = 'confirm'`).n, 0);
    // Test mode: the question is written to the outbox, not sent.
    await t.form({ email: 'a@x.test', phone: '212-555-0101', sms_ok: 'on' });
    await t.run();
    assert.equal(t.texts.length, 0);
    assert.equal(t.app.db.get(`SELECT status FROM messages WHERE kind = 'confirm'`).status, 'dry');
    // A STOP before the question goes out cancels it.
    upsertProfile(t.app, t.brandId, { email: 'c@x.test', phone: '212-555-0103' }, { sms_consent: true, sms_confirm: true });
    askSmsConfirm(t.app, t.brand(), t.who('c@x.test'));
    await t.reply('+12125550103', 'STOP', 'SMc');
    await t.run();
    assert.equal(t.app.db.get(`SELECT status FROM messages WHERE kind = 'confirm' AND to_phone = '+12125550103'`).status, 'skipped');
    assert.equal(t.who('c@x.test').sms_status, 'unsubscribed');
    // An import saying "no" ends the wait; one saying "yes" (the owner vouching) turns texts on.
    upsertProfile(t.app, t.brandId, { email: 'd@x.test', phone: '212-555-0104' }, { sms_consent: true, sms_confirm: true });
    upsertProfile(t.app, t.brandId, { email: 'e@x.test', phone: '212-555-0105' }, { sms_consent: true, sms_confirm: true });
    importPeople(t.app, t.brandId, 'Email,Phone,SMS Consent\nd@x.test,212-555-0104,no\ne@x.test,212-555-0105,yes\n', {});
    assert.equal(t.who('d@x.test').sms_status, 'none');
    assert.equal(t.who('e@x.test').sms_status, 'subscribed');
    // No more than 60 questions an hour per brand.
    let asked = 0;
    for (let i = 0; i < 70; i++) {
      const email = `n${i}@x.test`;
      upsertProfile(t.app, t.brandId, { email, phone: `212-555-${String(2000 + i)}` }, { sms_consent: true, sms_confirm: true });
      if (askSmsConfirm(t.app, t.brand(), t.who(email))) asked++;
    }
    assert.equal(asked, 58); // two were already asked this hour
    // Past the cap nobody is left waiting for a question that never went.
    assert.equal(t.who('n69@x.test').sms_status, 'none');
  } finally { await t.inst.stop(); }
});

test('review fixes: confirm-by-email forms ask by text too, Caribbean +1 numbers are not home, a late YES does not revive expired texts', async () => {
  const t = await setup();
  t.app.db.run(`INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,?,?,?,?)`, t.brandId, t.listId, 'Double', JSON.stringify({ ask_phone: true, double_optin: true }), 'dtok', 1);
  const flowId = t.app.db.insert(`INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,'live','marketing',?,?,?,?,?,?)`,
    t.brandId, 'Welcome', JSON.stringify({ type: 'list_join', list_id: t.listId }), 'once', '', JSON.stringify(cleanSteps([{ type: 'sms', body: 'Welcome' }])), 1, 1);
  try {
    await fetch(`${t.base}/api/v1/forms/dtok`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'd@x.test', phone: '212-555-0101', sms_ok: 'on' }) });
    assert.equal(t.who('d@x.test').sms_status, 'pending');
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE kind = 'confirm' AND channel = 'email'`).n, 1);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE kind = 'confirm' AND channel = 'sms'`).n, 1);
    await t.form({ email: 'jm@x.test', phone: '+1 876 555 0101', sms_ok: 'on' });
    assert.equal(t.who('jm@x.test').sms_status, 'none');
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE to_phone = '+18765550101'`).n, 0);
    // The answer never reveals whether an email was already on file.
    const known = await t.form({ email: 'd@x.test', phone: '212-555-0109', sms_ok: 'on' });
    const fresh = await t.form({ email: 'brand-new@x.test', phone: '212-555-0108', sms_ok: 'on' });
    assert.equal(known.message, fresh.message);
    // A late YES: the welcome text held past its day is dropped, not sent.
    await t.form({ email: 'late@x.test', phone: '212-555-0102', sms_ok: 'on' });
    await t.run();
    const before = t.texts.length;
    t.advance(25 * HOUR);
    await t.reply('+12125550102', 'YES', 'SMlate');
    await t.run();
    assert.equal(t.texts.length, before);
    assert.equal(t.app.db.get(`SELECT status FROM messages WHERE kind = 'flow' AND flow_id = ? AND to_phone = '+12125550102'`, flowId).status, 'skipped');
    // A YES never pulls forward a text that is due later.
    await t.form({ email: 'later@x.test', phone: '212-555-0103', sms_ok: 'on' });
    const p = t.who('later@x.test');
    const due = t.app.db.insert(`INSERT INTO messages(brand_id, profile_id, kind, channel, flow_id, to_email, to_phone, status, token, created_at, send_after) VALUES(?,?,'flow','sms',?,?,?,'queued','tok-later',?,?)`,
      t.brandId, p.id, flowId, p.email, p.phone, Date.UTC(2026, 0, 2, 16), Date.UTC(2026, 0, 5, 16));
    await t.reply('+12125550103', 'YES', 'SMlater');
    assert.equal(t.app.db.get('SELECT send_after FROM messages WHERE id = ?', due).send_after, Date.UTC(2026, 0, 5, 16));
  } finally { await t.inst.stop(); }
});

test('each brand words its own texting frequency, in the first text and on its forms', async () => {
  const t = await setup();
  try {
    t.app.db.run('UPDATE brands SET sms_settings = ? WHERE id = ?', JSON.stringify({ frequency: '  Up to 4 msgs/month.  ' }), t.brandId);
    await t.form({ email: 'f@x.test', phone: '212-555-0109', sms_ok: 'on' });
    await t.run();
    assert.equal(t.texts.at(-1).body, 'Acme: Reply YES to get our marketing texts. Up to 4 msgs/month. Msg & data rates may apply. Reply HELP for help, STOP to opt out.');
    const page = await (await fetch(`${t.base}/f/ftok`)).text();
    assert.match(page, /Message and data rates may apply\. Up to 4 msgs\/month\. Reply STOP/);
  } finally { await t.inst.stop(); }
});
