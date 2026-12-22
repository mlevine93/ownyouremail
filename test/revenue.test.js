import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, MIGRATIONS } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile, trackEvent } from '../server/audience.js';
import { campaignStats } from '../server/campaigns.js';
import { flowStats } from '../server/flows.js';
import { brandRevenue, SCANNER_MS } from '../server/revenue.js';

const DAY = 86400e3;
const MIN = 60e3;

function setup() {
  let clock = Date.UTC(2026, 0, 10);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: ':memory:' };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const { app } = inst;
  const brandId = app.db.insert(`INSERT INTO brands(slug, name, public_key, created_at) VALUES('acme','Acme','pk_t',?)`, clock);
  const campaignId = app.db.insert(`INSERT INTO campaigns(brand_id, name, status, created_at, updated_at) VALUES(?, 'News', 'sent', ?, ?)`, brandId, clock, clock);
  const campaign2 = app.db.insert(`INSERT INTO campaigns(brand_id, name, status, created_at, updated_at) VALUES(?, 'Sale', 'sent', ?, ?)`, brandId, clock, clock);
  const flowId = app.db.insert(`INSERT INTO flows(brand_id, name, status, created_at, updated_at) VALUES(?, 'Cart', 'live', ?, ?)`, brandId, clock, clock);
  let n = 0;
  // An email sent to someone, plus what they did with it and when (by default 10 minutes after it went out).
  const email = (profileId, { campaign = null, flow = null, step = null, status = 'sent', kind, touch = null, at = clock, after = 10 * MIN }) => {
    const id = app.db.insert(`INSERT INTO messages(brand_id, profile_id, kind, campaign_id, flow_id, step_id, to_email, status, token, created_at, send_after, sent_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, brandId, profileId, kind || (flow ? 'flow' : 'campaign'), campaign, flow, step, 'x@y.test', status, 'tok' + ++n, at, at, at);
    if (touch) app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,?,?)`, id, brandId, touch, at + after);
    return id;
  };
  const person = (e) => upsertProfile(app, brandId, { email: e }).profile.id;
  const order = (profileId, value, at, extra = {}) => trackEvent(app, brandId, profileId, { name: 'Placed Order', value, ts: at, props: { currency: 'USD', ...extra } }, { trigger: false });
  return { inst, app, brandId, campaignId, campaign2, flowId, email, person, order, now: () => clock, advance: (ms) => { clock += ms; } };
}

const pid = (r) => (typeof r === 'number' ? r : r?.id ?? r?.profile?.id);

test('an order within 5 days of a click is credited to that email', () => {
  const s = setup();
  const p = pid(s.person('ann@a.test'));
  s.email(p, { campaign: s.campaignId, touch: 'click', at: s.now() });
  s.order(p, 40, s.now() + 2 * DAY);
  const st = campaignStats(s.app, s.campaignId);
  assert.equal(st.money.revenue, 40);
  assert.equal(st.money.orders, 1);
  assert.equal(st.money.currency, 'USD');
});

test('the last email touched before the order wins, and each order counts once', () => {
  const s = setup();
  const p = pid(s.person('bo@a.test'));
  s.email(p, { campaign: s.campaignId, touch: 'open', at: s.now() });
  s.email(p, { flow: s.flowId, step: 'e1', touch: 'click', at: s.now() + DAY });
  s.order(p, 25.5, s.now() + 2 * DAY);
  assert.equal(campaignStats(s.app, s.campaignId).money.revenue, 0);
  const f = flowStats(s.app, { id: s.flowId, brand_id: s.brandId }).money;
  assert.equal(f.revenue, 25.5);
  assert.equal(f.steps.e1.revenue, 25.5);
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM order_credits').n, 1);
});

test('no credit after 5 days, before the email, for practice runs, or for zero-value orders', () => {
  const s = setup();
  const p = pid(s.person('cy@a.test'));
  s.email(p, { campaign: s.campaignId, touch: 'click', at: s.now() });
  s.order(p, 10, s.now() + 10 * MIN + 5 * DAY + 1000); // too late
  s.order(p, 10, s.now() - 1000); // before the email
  s.order(p, 0, s.now() + DAY); // nothing paid
  const q = pid(s.person('di@a.test'));
  s.email(q, { campaign: s.campaign2, status: 'dry', touch: 'click', at: s.now() }); // test mode
  s.order(q, 99, s.now() + DAY);
  const r = pid(s.person('ed@a.test'));
  s.email(r, { campaign: s.campaign2, touch: null, at: s.now() }); // sent, never opened
  s.order(r, 99, s.now() + DAY);
  assert.equal(campaignStats(s.app, s.campaignId).money.revenue, 0);
  assert.equal(campaignStats(s.app, s.campaign2).money.revenue, 0);
});

test('an order exactly 5 days after the click still counts', () => {
  const s = setup();
  const p = s.person('ex@a.test');
  s.email(p, { campaign: s.campaignId, touch: 'click', at: s.now() });
  s.order(p, 12, s.now() + 10 * MIN + 5 * DAY);
  assert.equal(campaignStats(s.app, s.campaignId).money.revenue, 12);
});

test('orders in two currencies are labeled mixed, never with one wrong symbol', () => {
  const s = setup();
  const p = s.person('mx@a.test');
  const q = s.person('my@a.test');
  s.email(p, { campaign: s.campaignId, touch: 'click', at: s.now() });
  s.order(p, 10, s.now() + DAY);
  assert.equal(campaignStats(s.app, s.campaignId).money.currency, 'USD');
  s.order(q, 50, s.now() + DAY, { currency: 'CAD' }); // a CAD order elsewhere leaves this campaign's label alone
  assert.equal(campaignStats(s.app, s.campaignId).money.currency, 'USD');
  s.email(q, { campaign: s.campaignId, touch: 'click', at: s.now() + 2 * DAY });
  s.order(q, 20, s.now() + 3 * DAY, { currency: 'CAD' });
  assert.equal(campaignStats(s.app, s.campaignId).money.currency, 'mixed');
  assert.equal(brandRevenue(s.app, s.brandId, s.now() - DAY).currency, 'mixed');
});

test('the same order recorded twice is credited once', () => {
  const s = setup();
  const p = pid(s.person('fa@a.test'));
  s.email(p, { campaign: s.campaignId, touch: 'click', at: s.now() });
  const o = { name: 'Placed Order', value: 30, ts: s.now() + DAY, dedupe_key: 'shopify:order:1', props: { currency: 'USD' } };
  trackEvent(s.app, s.brandId, p, o, { trigger: false });
  trackEvent(s.app, s.brandId, p, o, { trigger: false });
  assert.equal(campaignStats(s.app, s.campaignId).money.revenue, 30);
});

test('the dashboard splits email money from all orders', () => {
  const s = setup();
  const p = pid(s.person('gu@a.test'));
  const q = pid(s.person('ha@a.test'));
  s.email(p, { campaign: s.campaignId, touch: 'open', at: s.now() });
  s.order(p, 60, s.now() + DAY);
  s.order(q, 40, s.now() + DAY); // never emailed
  const m = brandRevenue(s.app, s.brandId, s.now() - 30 * DAY);
  assert.deepEqual(m.email, { revenue: 60, orders: 1, currency: 'USD' });
  assert.deepEqual(m.all, { revenue: 100, orders: 2, currency: 'USD' });
});

test('orders recorded before this release are credited by the upgrade', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oye-rev-')), 'db.sqlite');
  let db = openDb(file);
  // Rewind to the version before money tracking, add old data, then upgrade again.
  db.raw.exec('DROP TABLE order_credits');
  // Only that one step is replayed: later steps that add columns cannot run twice.
  const step = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE order_credits'));
  db.raw.exec(`PRAGMA user_version = ${step}`);
  const later = MIGRATIONS.slice(step + 1);
  MIGRATIONS.splice(step + 1);
  const t = Date.UTC(2026, 0, 10);
  const b = db.insert(`INSERT INTO brands(slug, name, public_key, created_at) VALUES('z','Z','pk_z',?)`, t);
  const p = db.insert(`INSERT INTO profiles(brand_id, email, token, created_at, updated_at) VALUES(?, 'a@z.test', 'pt', ?, ?)`, b, t, t);
  const c = db.insert(`INSERT INTO campaigns(brand_id, name, created_at, updated_at) VALUES(?, 'C', ?, ?)`, b, t, t);
  const m = db.insert(`INSERT INTO messages(brand_id, profile_id, kind, campaign_id, to_email, status, token, created_at, send_after) VALUES(?,?,'campaign',?,'a@z.test','sent','mt',?,?)`, b, p, c, t, t);
  db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,'click',?)`, m, b, t);
  db.run(`INSERT INTO events(brand_id, profile_id, name, props, value, ts) VALUES(?,?,'Placed Order','{"currency":"CAD"}',15,?)`, b, p, t + DAY);
  db.close();
  try { db = openDb(file); } finally { MIGRATIONS.push(...later); }
  const row = db.get('SELECT campaign_id, value, currency, touch FROM order_credits');
  db.close();
  assert.deepEqual({ ...row }, { campaign_id: c, value: 15, currency: 'CAD', touch: 'click' });
});

// ---- mail scanners and robot opens ----

test('a scanner click seconds after sending earns no credit, but still shows in the click count', () => {
  const s = setup();
  const p = s.person('sc@a.test');
  s.email(p, { campaign: s.campaignId, touch: 'click', after: 3000 });
  s.order(p, 50, s.now() + DAY);
  const st = campaignStats(s.app, s.campaignId);
  assert.equal(st.money.revenue, 0);
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM order_credits').n, 0);
  assert.deepEqual(brandRevenue(s.app, s.brandId, s.now() - DAY).all, { revenue: 50, orders: 1, currency: 'USD' }, 'the order itself is still counted');
  assert.equal(s.app.db.get(`SELECT COUNT(*) AS n FROM message_events WHERE type = 'click'`).n, 1, 'the click record is kept');
});

test('a robot open at delivery earns no credit either', () => {
  const s = setup();
  const p = s.person('ap@a.test');
  s.email(p, { flow: s.flowId, step: 'e1', touch: 'open', after: 1000 });
  s.order(p, 20, s.now() + DAY);
  assert.equal(flowStats(s.app, { id: s.flowId, brand_id: s.brandId }).money.revenue, 0);
});

test('a scanner click and then the real person clicking later: the email gets the credit', () => {
  const s = setup();
  const p = s.person('re@a.test');
  const m = s.email(p, { campaign: s.campaignId, touch: 'click', after: 2000 });
  s.app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,'click',?)`, m, s.brandId, s.now() + 3 * 3600e3);
  s.order(p, 35, s.now() + DAY);
  assert.equal(campaignStats(s.app, s.campaignId).money.revenue, 35);
});

test('the 2-minute line: 1:59 after sending earns nothing, 2:00 earns credit', () => {
  const s = setup();
  const p = s.person('ln1@a.test');
  const q = s.person('ln2@a.test');
  s.email(p, { campaign: s.campaignId, touch: 'click', after: SCANNER_MS - 1000 });
  s.email(q, { campaign: s.campaign2, touch: 'click', after: SCANNER_MS });
  s.order(p, 10, s.now() + DAY);
  s.order(q, 10, s.now() + DAY);
  assert.equal(campaignStats(s.app, s.campaignId).money.revenue, 0);
  assert.equal(campaignStats(s.app, s.campaign2).money.revenue, 10);
});

test('known cost: a real person who clicks within 2 minutes and never touches the email again earns it no credit', () => {
  const s = setup();
  const p = s.person('fast@a.test');
  s.email(p, { flow: s.flowId, step: 'welcome', touch: 'click', after: 45000 }); // a welcome email clicked right away
  s.order(p, 30, s.now() + 3600e3);
  assert.equal(flowStats(s.app, { id: s.flowId, brand_id: s.brandId }).money.revenue, 0);
});

test('a scanner click on a newer email does not steal credit from the email the person really clicked', () => {
  const s = setup();
  const p = s.person('st@a.test');
  s.email(p, { campaign: s.campaignId, touch: 'click', at: s.now(), after: 30 * MIN }); // real click on Monday's email
  s.email(p, { campaign: s.campaign2, touch: 'click', at: s.now() + DAY, after: 4000 }); // scanner on Tuesday's
  s.order(p, 80, s.now() + 2 * DAY);
  assert.equal(campaignStats(s.app, s.campaignId).money.revenue, 80);
  assert.equal(campaignStats(s.app, s.campaign2).money.revenue, 0);
});

test('credit already given is left alone: only new orders use the scanner rule', () => {
  const s = setup();
  const p = s.person('old@a.test');
  const m = s.email(p, { campaign: s.campaignId, touch: 'click', after: 3000 });
  const ev = s.app.db.insert(`INSERT INTO events(brand_id, profile_id, name, props, value, ts) VALUES(?,?,'Placed Order','{"currency":"USD"}',40,?)`, s.brandId, p, s.now() + DAY);
  // A credit made before this change (from a fast click), as it would sit in the database today.
  s.app.db.run(`INSERT INTO order_credits(event_id, brand_id, message_id, campaign_id, value, currency, touch, ts) VALUES(?,?,?,?,40,'USD','click',?)`, ev, s.brandId, m, s.campaignId, s.now() + DAY);
  s.order(p, 15, s.now() + 2 * DAY); // a new order after the same fast click
  assert.equal(campaignStats(s.app, s.campaignId).money.revenue, 40);
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM order_credits').n, 1);
});

test('over HTTP: a scanner hitting the link and pixel on arrival earns nothing; the person clicking later earns the credit', async (t) => {
  const s = setup();
  const p = s.person('http@a.test');
  const sent = s.now();
  s.app.db.insert(`INSERT INTO messages(brand_id, profile_id, kind, campaign_id, to_email, status, token, created_at, send_after, sent_at)
    VALUES(?,?,'campaign',?,'http@a.test','sent','tokH',?,?,?)`, s.brandId, p, s.campaignId, sent, sent, sent);
  const addr = await new Promise((res) => s.inst.server.listen(0, '127.0.0.1', () => res(s.inst.server.address())));
  t.after(() => s.inst.server.close());
  const base = `http://127.0.0.1:${addr.port}`;
  const url = 'https://acme.test/sale';
  const link = `${base}/t/c/tokH?u=${Buffer.from(url).toString('base64url')}&s=${s.app.secrets.sign('tokH|' + url)}`;
  s.advance(5000); // the scanner: pixel and link within seconds
  assert.equal((await fetch(`${base}/t/o/tokH.gif`)).status, 200);
  assert.equal((await fetch(link, { redirect: 'manual' })).status, 302);
  s.advance(3600e3);
  s.order(p, 22, s.now());
  assert.equal(campaignStats(s.app, s.campaignId).money.revenue, 0, 'only robot touches so far');
  s.advance(3600e3); // the person clicks for real
  assert.equal((await fetch(link, { redirect: 'manual' })).status, 302);
  s.advance(3600e3);
  s.order(p, 18, s.now());
  const st = campaignStats(s.app, s.campaignId);
  assert.equal(st.money.revenue, 18);
  assert.equal(st.money.orders, 1);
  assert.equal(s.app.db.get('SELECT clicks FROM messages WHERE token = ?', 'tokH').clicks, 2, 'both clicks still counted');
});
