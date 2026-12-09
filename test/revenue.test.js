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
import { brandRevenue } from '../server/revenue.js';

const DAY = 86400e3;

function setup() {
  let clock = Date.UTC(2026, 0, 10);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: ':memory:' };
  const { app } = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const brandId = app.db.insert(`INSERT INTO brands(slug, name, public_key, created_at) VALUES('acme','Acme','pk_t',?)`, clock);
  const campaignId = app.db.insert(`INSERT INTO campaigns(brand_id, name, status, created_at, updated_at) VALUES(?, 'News', 'sent', ?, ?)`, brandId, clock, clock);
  const campaign2 = app.db.insert(`INSERT INTO campaigns(brand_id, name, status, created_at, updated_at) VALUES(?, 'Sale', 'sent', ?, ?)`, brandId, clock, clock);
  const flowId = app.db.insert(`INSERT INTO flows(brand_id, name, status, created_at, updated_at) VALUES(?, 'Cart', 'live', ?, ?)`, brandId, clock, clock);
  let n = 0;
  // An email sent to someone, plus what they did with it and when.
  const email = (profileId, { campaign = null, flow = null, step = null, status = 'sent', kind, touch = null, at = clock }) => {
    const id = app.db.insert(`INSERT INTO messages(brand_id, profile_id, kind, campaign_id, flow_id, step_id, to_email, status, token, created_at, send_after, sent_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, brandId, profileId, kind || (flow ? 'flow' : 'campaign'), campaign, flow, step, 'x@y.test', status, 'tok' + ++n, at, at, at);
    if (touch) app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,?,?)`, id, brandId, touch, at);
    return id;
  };
  const person = (e) => upsertProfile(app, brandId, { email: e }).profile.id;
  const order = (profileId, value, at, extra = {}) => trackEvent(app, brandId, profileId, { name: 'Placed Order', value, ts: at, props: { currency: 'USD', ...extra } }, { trigger: false });
  return { app, brandId, campaignId, campaign2, flowId, email, person, order, now: () => clock, advance: (ms) => { clock += ms; } };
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
  s.order(p, 10, s.now() + 5 * DAY + 1000); // too late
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
  s.order(p, 12, s.now() + 5 * DAY);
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
