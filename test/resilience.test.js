import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile, unsubscribe } from '../server/audience.js';
import { tickFlows } from '../server/flows.js';
import { tickCampaigns } from '../server/campaigns.js';
import { tickSender } from '../server/sender.js';

function setup({ fail = () => null, rate = 600, hold = false } = {}) {
  let clock = Date.UTC(2026, 0, 1, 15);
  const sent = [];
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', trustProxy: false, dataDir: '', holdSending: hold };
  const inst = createApp(cfg, {
    db: openDb(':memory:'), now: () => clock, log: () => {},
    providers: { fake: { send: async (_c, m) => { const e = fail(m, sent.length); if (e) throw e; sent.push(m); return { id: 'p' + sent.length }; } } },
  });
  const { app } = inst;
  const brandId = app.db.insert(
    `INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('acme','Acme','Acme','hi@acme.test','1 Main St','fake',1,'pk_test',?,?)`, rate, clock);
  const person = (email) => upsertProfile(app, brandId, { email }, { consent: true, source: 'test' }).profile;
  const campaign = () => app.db.insert(
    `INSERT INTO campaigns(brand_id, name, subject, blocks, audience, status, approved_at, approved_live, scheduled_at, created_at, updated_at) VALUES(?, 'C', 'Hello', ?, '{"all":true}', 'scheduled', ?, 1, ?, ?, ?)`,
    brandId, JSON.stringify([{ type: 'text', text: 'Hi' }]), clock, clock, clock, clock);
  const run = async () => { tickCampaigns(app); tickFlows(app); await tickSender(app); };
  const http = async () => {
    const { port } = await inst.start();
    const base = `http://127.0.0.1:${port}`;
    let cookie = ''; let csrf = '';
    const call = async (method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
      const j = await r.json().catch(() => ({}));
      if (j.csrf) csrf = j.csrf;
      return { status: r.status, body: j };
    };
    const signIn = () => call('POST', '/api/setup', { email: 'owner@example.com', password: 'a long password', setup_token: 'setup-code' });
    return { call, signIn };
  };
  return { inst, app, brandId, person, campaign, run, sent, http, advance: (ms) => { clock += ms; }, msgs: () => app.db.all('SELECT * FROM messages ORDER BY id') };
}

test('a sending service that is down for hours loses no mail: it goes out when the service is back', async () => {
  let down = true;
  const t = setup({ fail: () => (down ? new Error('Resend said no (503): service unavailable') : null) });
  t.person('a@x.co'); t.campaign();
  await t.run();
  // Six hours of "not sent" answers, tried every half hour at most.
  for (let i = 0; i < 24; i++) { t.advance(31 * 60e3); await t.run(); }
  const m = t.msgs()[0];
  assert.equal(m.status, 'queued', 'still waiting, not failed');
  assert.match(m.reason, /will retry/);
  assert.ok(m.attempts > 4 && m.attempts <= 26, `tried ${m.attempts} times`);
  down = false;
  t.advance(31 * 60e3); await t.run();
  assert.equal(t.msgs()[0].status, 'sent');
  assert.equal(t.sent.length, 1, 'exactly one copy');
});

test('an email the service keeps refusing is given up on in the end, and a clear "never" still fails at once', async () => {
  const t = setup({ fail: (m) => (m.to === 'never@x.co' ? Object.assign(new Error('bad request'), { permanent: true }) : new Error('503')) });
  t.person('a@x.co'); t.person('never@x.co'); t.campaign();
  await t.run();
  assert.equal(t.msgs().find((m) => m.to_email === 'never@x.co').status, 'failed');
  for (let i = 0; i < 110; i++) { t.advance(31 * 60e3); await t.run(); }
  const m = t.msgs().find((x) => x.to_email === 'a@x.co');
  assert.equal(m.status, 'failed');
  assert.equal(m.attempts, 100);
});

test('a welcome or receipt goes out ahead of campaign mail that was waiting first', async () => {
  const t = setup({ rate: 1 }); // one email per run
  for (const e of ['a@x.co', 'b@x.co', 'c@x.co']) t.person(e);
  t.campaign();
  await t.run();
  assert.equal(t.sent.length, 1);
  // The newest waiting email stops being campaign mail: it stands in for a receipt that arrived after the campaign began.
  const waiting = t.msgs().filter((m) => m.status === 'queued');
  assert.equal(waiting.length, 2);
  const receipt = waiting[1];
  t.app.db.run(`UPDATE messages SET campaign_id = NULL, kind = 'test', subject = 'Receipt', html = '<p>Thanks</p>', text = 'Thanks', send_after = send_after + 1000 WHERE id = ?`, receipt.id);
  t.advance(61e3); await t.run();
  assert.equal(t.sent.length, 2, JSON.stringify(t.msgs().map((m) => [m.id, m.status, m.reason, m.kind])));
  assert.equal(t.sent[1].to, receipt.to_email, 'the receipt went first');
  assert.equal(t.msgs().find((m) => m.id === waiting[0].id).status, 'queued', 'the campaign email waits its turn');
});

test('HOLD_SENDING keeps everything in the queue, and health says so', async () => {
  const t = setup({ hold: true });
  t.person('a@x.co'); t.campaign();
  await t.run(); t.advance(3600e3); await t.run();
  assert.equal(t.sent.length, 0);
  assert.equal(t.msgs()[0].status, 'queued');
  const h = await t.http();
  try {
    const health = await h.call('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.match(health.body.sending, /held/);
  } finally { await t.inst.stop(); }
});

test('health turns red when one worker job keeps failing, while the other jobs still run', async () => {
  const t = setup({ rate: 1 }); // one email per run
  t.person('a@x.co'); t.person('b@x.co'); t.campaign();
  const h = await t.http();
  try {
    await t.inst.tick();
    assert.equal(t.sent.length, 1, 'a normal run sends');
    assert.equal((await h.call('GET', '/api/health')).body.ok, true);
    // Break the campaigns job only: it can read its table but any change to it is refused.
    t.app.db.run(`CREATE TRIGGER boom BEFORE UPDATE ON campaigns BEGIN SELECT RAISE(ABORT, 'boom-secret-detail'); END`);
    t.campaign();
    t.advance(61e3); await t.inst.tick();
    assert.ok(t.app.jobTrouble.campaigns, 'the campaigns job failed');
    assert.equal(t.sent.length, 2, 'and the sending job after it still ran in the same tick');
    assert.equal((await h.call('GET', '/api/health')).status, 200, 'one bad run is not an alarm');
    t.advance(6 * 60e3); await t.inst.tick();
    const bad = await h.call('GET', '/api/health');
    assert.equal(bad.status, 503);
    assert.equal(bad.body.ok, false);
    assert.equal(bad.body.worker, 'failing: campaigns');
    assert.ok(!JSON.stringify(bad.body).includes('boom-secret-detail'), 'the reason stays in the server log');
    t.app.db.run('DROP TRIGGER boom');
    await t.inst.tick();
    assert.equal((await h.call('GET', '/api/health')).body.ok, true, 'green again once it works');
  } finally { await t.inst.stop(); }
});

test('only the person can undo their own unsubscribe; the owner can still confirm someone new', async () => {
  const t = setup();
  const gone = t.person('gone@x.co');
  unsubscribe(t.app, gone, 'test');
  const fresh = upsertProfile(t.app, t.brandId, { email: 'new@x.co' }, {}).profile;
  const h = await t.http();
  try {
    await h.signIn();
    const no = await h.call('PATCH', `/api/admin/b/${t.brandId}/profiles/${gone.id}`, { status: 'subscribed' });
    assert.equal(no.status, 400);
    assert.match(no.body.error, /Only they can sign back up/);
    assert.equal(t.app.db.get('SELECT status FROM profiles WHERE id = ?', gone.id).status, 'unsubscribed');
    assert.equal((await h.call('PATCH', `/api/admin/b/${t.brandId}/profiles/${fresh.id}`, { status: 'subscribed' })).status, 200);
    assert.equal(t.app.db.get('SELECT status FROM profiles WHERE id = ?', fresh.id).status, 'subscribed');
  } finally { await t.inst.stop(); }
});
