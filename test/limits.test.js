// The campaign limit: a big send stops for the day and leaves room for everyday email and other apps on the account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile } from '../server/audience.js';
import { tickCampaigns } from '../server/campaigns.js';
import { tickSender, enqueue } from '../server/sender.js';
import { sendResend } from '../server/providers/resend.js';
import { campaignDays, campaignWait, emailsUsed, noteUsage, saveCampaignLimits } from '../server/limits.js';

const HOUR = 3600e3;
function setup(send) {
  let clock = Date.UTC(2026, 0, 10, 15);
  const sent = [];
  const inst = createApp({ port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 's', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', dataDir: '', lintDns: false }, {
    db: openDb(':memory:'), now: () => clock, log: () => {},
    providers: { fake: { send: send || (async (_c, m) => { sent.push(m); return { id: 'p' + sent.length }; }) } },
  });
  const { app } = inst;
  const brand = (slug) => app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES(?, 'Acme','Acme','hi@acme.test','1 Main St','fake',1,?,600,?)`, slug, 'pk_' + slug, clock);
  const people = (b, n) => { for (let i = 0; i < n; i++) upsertProfile(app, b, { email: `p${i}@x.test` }, { consent: true, source: 'test' }); };
  const campaign = (b, status = 'scheduled') => app.db.insert(
    `INSERT INTO campaigns(brand_id, name, subject, blocks, audience, status, approved_at, approved_live, scheduled_at, created_at, updated_at) VALUES(?, 'C', 'Hello', '[{"type":"text","text":"Hi"}]', '{"all":true}', ?, ?, 1, ?, ?, ?)`, b, status, clock, clock, clock, clock);
  const run = async (n = 1) => { for (let i = 0; i < n; i++) { tickCampaigns(app); await tickSender(app); clock += 60e3; } };
  return { inst, app, brand, people, campaign, run, sent, at: (ms) => { clock = ms; }, now: () => clock };
}

test('limit: off unless set, so nothing changes for a copy that never sets it', async () => {
  const t = setup();
  const b = t.brand('a'); t.people(b, 120); t.campaign(b);
  await t.run(3);
  assert.equal(t.sent.length, 120);
  assert.equal(campaignDays(t.app, 1e6), 1);
});

test('limit: a campaign stops for the day, everyday email still goes, and the rest continue after midnight UTC, once each', async () => {
  const t = setup();
  saveCampaignLimits(t.app, { daily: 50, monthly: 0 });
  const b = t.brand('a'); t.people(b, 120); const c = t.campaign(b);
  await t.run(5);
  assert.equal(t.sent.length, 50);
  assert.equal(campaignWait(t.app).until, Date.UTC(2026, 0, 11));
  enqueue(t.app, { brand_id: b, kind: 'test', to_email: 'receipt@x.test', subject: 'Receipt', html: 'x', text: 'x' });
  await t.run(3);
  assert.equal(t.sent.length, 51);
  assert.equal(t.sent.at(-1).to, 'receipt@x.test');
  t.at(Date.UTC(2026, 0, 11, 0, 1)); await t.run(5);
  assert.equal(t.sent.length, 101);
  t.at(Date.UTC(2026, 0, 12, 0, 1)); await t.run(5);
  assert.equal(t.sent.length, 121);
  assert.equal(new Set(t.sent.map((m) => m.to)).size, 121, 'nobody got it twice');
  assert.equal(t.app.db.get('SELECT status FROM campaigns WHERE id = ?', c).status, 'sent');
});

test('limit: all brands share it, and the month has its own', async () => {
  const t = setup();
  saveCampaignLimits(t.app, { daily: 50, monthly: 70 });
  for (const s of ['a', 'b']) { const b = t.brand(s); t.people(b, 60); t.campaign(b); }
  await t.run(5);
  assert.equal(t.sent.length, 50);
  t.at(Date.UTC(2026, 0, 11, 1)); await t.run(5);
  assert.equal(t.sent.length, 70);
  assert.equal(campaignWait(t.app).until, Date.UTC(2026, 1, 1));
  t.at(Date.UTC(2026, 1, 1, 0, 1)); await t.run(5);
  assert.equal(t.sent.length, 120);
});

test("limit: Resend's own count includes other apps, until the day turns", async () => {
  const t = setup();
  saveCampaignLimits(t.app, { daily: 50, monthly: 0 });
  const b = t.brand('a'); t.people(b, 20); t.campaign(b);
  noteUsage(t.app, { day: 60, month: null });
  await t.run(2);
  assert.equal(t.sent.length, 0);
  t.at(t.now() + 10 * HOUR); await t.run(2);
  assert.equal(t.sent.length, 20);
});

test('limit: the Resend adapter reads the account usage, and a used-up day holds campaigns', async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('{"id":"x"}', { status: 200, headers: { 'x-resend-daily-quota': '49', 'x-resend-monthly-quota': '812' } });
    assert.deepEqual(await sendResend({ api_key: 'k' }, {}), { id: 'x', usage: { day: 49, month: 812 } });
    globalThis.fetch = async () => new Response('{"id":"x"}', { status: 200 });
    assert.deepEqual((await sendResend({ api_key: 'k' }, {})).usage, { day: null, month: null });
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('{"name":"daily_quota_exceeded","message":"used up"}', { status: 429 }); };
    const t = setup((_c, m) => sendResend({ api_key: 'k' }, m));
    saveCampaignLimits(t.app, { daily: 50, monthly: 0 });
    const b = t.brand('a'); t.people(b, 20); t.campaign(b);
    await t.run(30);
    assert.equal(calls, 1, 'one refusal is enough; it does not keep trying');
    assert.equal(emailsUsed(t.app).day, Infinity);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE status = 'queued'`).n, 20);
  } finally { globalThis.fetch = real; }
});

test('limit: how many days a send needs', () => {
  const t = setup();
  saveCampaignLimits(t.app, { daily: 50, monthly: 0 });
  assert.equal(campaignDays(t.app, 50), 1);
  assert.equal(campaignDays(t.app, 51), 2);
  assert.equal(campaignDays(t.app, 250), 5);
  saveCampaignLimits(t.app, { daily: 50, monthly: 100 });
  assert.equal(campaignDays(t.app, 101), 23, 'Jan 10 and 11, then nothing until Feb 1');
  noteUsage(t.app, { day: Infinity, month: null });
  assert.equal(campaignDays(t.app, 50), 2);
});

test('limit http: only the owner sets it; the review and the campaign page tell the truth', async () => {
  const t = setup();
  const { port } = await t.inst.start();
  let cookie = ''; let csrf = '';
  const call = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const j = await r.json().catch(() => ({})); if (j.csrf) csrf = j.csrf;
    return { status: r.status, body: j };
  };
  try {
    assert.equal((await call('GET', '/api/admin/campaign-limits')).status, 401);
    await call('POST', '/api/setup', { email: 'owner@example.com', password: 'a long password', setup_token: 'setup-code' });
    assert.equal((await call('POST', '/api/admin/campaign-limits', { daily: -1, monthly: 0 })).status, 400);
    assert.deepEqual((await call('POST', '/api/admin/campaign-limits', { daily: 50, monthly: 2000 })).body, { daily: 50, monthly: 2000, used_today: 0, used_this_month: 0 });
    const b = t.brand('a'); t.people(b, 250); const c = t.campaign(b, 'draft');
    const check = (await call('GET', `/api/admin/b/${b}/campaigns/${c}/check`)).body;
    assert.match(check.warns.find((w) => w.code === 'send_limit').text, /at least 5 days.*50 emails a day and 2,000 a month/);
    t.app.db.run(`UPDATE campaigns SET status = 'scheduled' WHERE id = ?`, c);
    await t.run(2);
    const page = (await call('GET', `/api/admin/b/${b}/campaigns/${c}`)).body;
    assert.equal(page.stats.sent, 50);
    assert.equal(page.limit_wait.until, Date.UTC(2026, 0, 11));
    t.app.db.run(`UPDATE users SET role = 'member'`);
    assert.equal((await call('POST', '/api/admin/campaign-limits', { daily: 0, monthly: 0 })).status, 403);
  } finally { await t.inst.stop(); }
});
