// The warning when email stops: what the public health page says, and when.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile } from '../server/audience.js';
import { tickCampaigns } from '../server/campaigns.js';
import { tickSender } from '../server/sender.js';

const MIN = 60e3;
async function setup(cfg = {}) {
  let clock = Date.UTC(2026, 0, 10, 15);
  const s = { error: null };
  const inst = createApp({ port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 's', isLocal: false, tickMs: 1e9, dbFile: ':memory:', dataDir: '', ...cfg }, {
    db: openDb(':memory:'), now: () => clock, log: () => {}, providers: { fake: { send: async () => { if (s.error) throw s.error; return { id: 'x' }; } } },
  });
  const { app } = inst;
  const b = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('secretshop','Secret Shop','S','hi@secret.test','1 Main St','fake',1,'pk',600,?)`, clock);
  for (let i = 0; i < 4; i++) upsertProfile(app, b, { email: `p${i}@x.test` }, { consent: true, source: 'test' });
  const campaign = () => app.db.insert(`INSERT INTO campaigns(brand_id, name, subject, blocks, audience, status, approved_at, approved_live, scheduled_at, created_at, updated_at) VALUES(?, 'C', 'Hello', '[{"type":"text","text":"Hi"}]', '{"all":true}', 'scheduled', ?, 1, ?, ?, ?)`, b, clock, clock, clock, clock);
  const { port } = await inst.start();
  const look = async () => {
    const [h, a] = await Promise.all(['', '/alerts'].map((p) => fetch(`http://127.0.0.1:${port}/api/health${p}`)));
    const body = await h.json(); const alert = await a.json();
    assert.deepEqual(alert.problems, body.problems);
    assert.doesNotMatch(JSON.stringify(alert), /secret|x\.test|quota/i, 'the public page names nobody');
    return { health: h.status, alerts: a.status, ok: alert.ok, codes: alert.problems.map((p) => p.code) };
  };
  const run = async (min = 0) => { clock += min * MIN; tickCampaigns(app); await tickSender(app); };
  return { inst, app, b, s, campaign, look, run };
}
const fine = { health: 200, alerts: 200, ok: true, codes: [] };
const bad = (code) => ({ health: 200, alerts: 503, ok: false, codes: [code] });

test('alerts: a refused account warns after 15 minutes and clears when mail flows again', async () => {
  const t = await setup();
  try {
    assert.deepEqual(await t.look(), fine);
    t.s.error = Object.assign(new Error('Resend said no (429): quota'), { account: true });
    const c = t.campaign();
    await t.run(); assert.deepEqual(await t.look(), fine, 'a short refusal is not an alarm');
    await t.run(16); assert.deepEqual(await t.look(), bad('sending_stuck'));
    t.s.error = null;
    await t.run(16); assert.deepEqual(await t.look(), fine);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ? AND status = 'sent'`, c).n, 4);
  } finally { await t.inst.stop(); }
});

test('alerts: a service that is down warns, and cancelling what waits clears it', async () => {
  const t = await setup();
  try {
    t.s.error = new Error('could not connect');
    t.campaign(); await t.run(); await t.run(16);
    assert.deepEqual(await t.look(), bad('sending_stuck'));
    t.app.db.run(`UPDATE messages SET status = 'skipped' WHERE status = 'queued'`);
    assert.deepEqual(await t.look(), fine);
  } finally { await t.inst.stop(); }
});

test('alerts: emails that fail for good warn at once', async () => {
  const t = await setup();
  try {
    t.s.error = Object.assign(new Error('bad request'), { permanent: true });
    t.campaign(); await t.run();
    assert.deepEqual(await t.look(), bad('sending_failing'));
    t.s.error = null; t.campaign(); await t.run(1);
    assert.deepEqual(await t.look(), fine);
  } finally { await t.inst.stop(); }
});

test('alerts: marketing paused, a stopped campaign, and a brand in test mode', async () => {
  const t = await setup();
  try {
    t.app.db.run(`UPDATE brands SET send_paused = 'Secret Shop bounced'`);
    assert.deepEqual(await t.look(), bad('marketing_paused'));
    t.app.db.run(`UPDATE brands SET send_paused = ''`);
    t.app.db.run(`UPDATE campaigns SET status = 'paused' WHERE id = ?`, t.campaign());
    assert.deepEqual(await t.look(), bad('campaign_stopped'));
    t.app.db.run('UPDATE brands SET live = 0');
    assert.deepEqual(await t.look(), fine);
  } finally { await t.inst.stop(); }
});

test('alerts: a failed or late backup, and sending on hold', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oye-alerts-'));
  const t = await setup({ dataDir, backupDaily: true });
  const held = await setup({ holdSending: true });
  try {
    assert.deepEqual(await t.look(), fine);
    const dir = path.join(dataDir, 'backups', 'backup-2026-01-09-15-00-00');
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'backup-complete'), 'x');
    assert.deepEqual(await t.look(), fine, 'a day old is on time');
    await t.run(13 * 60);
    assert.deepEqual(await t.look(), bad('backup_failed'));
    assert.deepEqual(await held.look(), bad('held'));
  } finally { await t.inst.stop(); await held.inst.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
