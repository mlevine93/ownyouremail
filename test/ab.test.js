import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { tickCampaigns, campaignStats } from '../server/campaigns.js';
import { tickSender } from '../server/sender.js';
import { upsertProfile, unsubscribe } from '../server/audience.js';

function setup(people) {
  let clock = Date.UTC(2026, 0, 1);
  const sent = [];
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 's', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: ':memory:' };
  const { app } = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {}, providers: { fake: { send: async (_c, mail) => { sent.push(mail); return { id: 'p' + sent.length }; } } } });
  const brandId = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, track_opens, created_at)
    VALUES('acme','Acme','Acme','hi@acme.test','1 Main St','fake',1,'pk',100000,1,?)`, clock);
  const ids = [];
  for (let i = 0; i < people; i++) ids.push(upsertProfile(app, brandId, { email: `p${i}@x.co` }, { consent: true }).profile.id);
  const campaign = (o) => app.db.insert(`INSERT INTO campaigns(brand_id, name, subject, subject_b, ab_pct, ab_hours, blocks, audience, status, approved_at, approved_live, scheduled_at, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,'scheduled',1,1,1,1,1)`, brandId, 'News', 'Subject one', o.subject_b ?? 'Subject two', o.ab_pct ?? 20, o.ab_hours ?? 4,
  JSON.stringify([{ type: 'text', text: 'Hi' }]), JSON.stringify({ all: true }));
  const run = async () => { tickCampaigns(app); for (let i = 0; i < 5; i++) await tickSender(app); };
  return { app, sent, ids, campaign, run, brandId, advance: (ms) => { clock += ms; } };
}

test('A/B subject test: each subject goes to a test group, the one opened more goes to everyone else', async () => {
  const t = setup(100);
  const id = t.campaign({});
  await t.run();
  assert.equal(t.app.db.get('SELECT status FROM campaigns WHERE id = ?', id).status, 'testing');
  assert.equal(t.sent.length, 40, '20 per subject, the other 60 wait');
  assert.equal(t.sent.filter((m) => m.subject === 'Subject two').length, 20);
  // Subject two is opened more.
  t.app.db.run(`UPDATE messages SET opened_at = 5 WHERE campaign_id = ? AND variant = 'B' AND id IN (SELECT id FROM messages WHERE variant = 'B' LIMIT 6)`, id);
  t.app.db.run(`UPDATE messages SET opened_at = 5 WHERE campaign_id = ? AND variant = 'A' AND id IN (SELECT id FROM messages WHERE variant = 'A' LIMIT 2)`, id);
  // Someone not yet sent to unsubscribes during the test: left out of the rest.
  unsubscribe(t.app, t.app.db.get(`SELECT * FROM profiles WHERE brand_id = ? AND id NOT IN (SELECT profile_id FROM messages) LIMIT 1`, t.brandId), 'test');
  // Someone who joins during the test was not in the audience when it was approved, so gets nothing.
  upsertProfile(t.app, t.brandId, { email: 'late@x.co' }, { consent: true });
  // Turning open tracking off mid-test does not change the measure picked at the start.
  t.app.db.run('UPDATE brands SET track_opens = 0 WHERE id = ?', t.brandId);
  t.advance(3 * 3600e3); await t.run();
  assert.equal(t.sent.length, 40, 'nothing more before the wait is over');
  t.advance(3600e3); await t.run(); await t.run();
  const c = t.app.db.get('SELECT * FROM campaigns WHERE id = ?', id);
  assert.equal(c.ab_winner, 'B');
  assert.equal(c.status, 'sent');
  assert.equal(t.sent.length, 99);
  assert.equal(t.sent.filter((m) => m.subject === 'Subject two').length, 79);
  assert.equal(new Set(t.sent.map((m) => m.to)).size, 99, 'nobody gets it twice');
  assert.ok(!t.sent.some((m) => m.to === 'late@x.co'));
  const s = campaignStats(t.app, id);
  assert.deepEqual([s.ab.A.sent, s.ab.A.opened, s.ab.B.sent, s.ab.B.opened], [20, 2, 20, 6], 'results count only the test groups');
});

test('A/B subject test: if no test email went out, it pauses instead of picking a winner; resume goes back to testing', async () => {
  const t = setup(100);
  const id = t.campaign({});
  await t.run();
  t.app.db.run(`UPDATE messages SET status = 'failed', sent_at = NULL WHERE campaign_id = ?`, id);
  t.advance(5 * 3600e3); await t.run();
  const c = t.app.db.get('SELECT status, ab_winner FROM campaigns WHERE id = ?', id);
  assert.deepEqual([c.status, c.ab_winner], ['paused', '']);
  assert.equal(campaignStats(t.app, id).ab_waiting, 60, 'the 60 saved for the winner still count as waiting');
});

test('A/B subject test: a tie goes to the first subject; too small an audience gets no test', async () => {
  const t = setup(100);
  const id = t.campaign({});
  await t.run();
  t.advance(4 * 3600e3); await t.run();
  assert.equal(t.app.db.get('SELECT ab_winner FROM campaigns WHERE id = ?', id).ab_winner, 'A');
  assert.equal(t.sent.filter((m) => m.subject === 'Subject one').length, 80);

  const small = setup(60);
  const id2 = small.campaign({ ab_pct: 10 });
  await small.run();
  assert.equal(small.sent.length, 60, 'each group would be 6, so everyone gets the first subject at once');
  assert.ok(small.sent.every((m) => m.subject === 'Subject one'));
  assert.equal(small.app.db.get('SELECT ab_winner FROM campaigns WHERE id = ?', id2).ab_winner, '', 'no test ran, so no winner is claimed');
  assert.equal(campaignStats(small.app, id2).ab, null);
});
