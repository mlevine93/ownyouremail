// The campaign screen lists the actual people a selection reaches, not just a count.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile } from '../server/audience.js';

test('campaign audience lists who gets it: subscribed people only, matching the count', async () => {
  const clock = Date.UTC(2026, 0, 1, 15);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', trustProxy: false, dataDir: '' };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const { app } = inst;
  const brandId = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, created_at) VALUES('acme','Acme','Acme','hi@acme.test','1 Main St','none',0,'pk_test',?)`, clock);
  upsertProfile(app, brandId, { email: 'bea@x.test', first_name: 'Bea', last_name: 'Lee' }, { consent: true, source: 'test' });
  upsertProfile(app, brandId, { email: 'al@x.test' }, { consent: true, source: 'test' });
  upsertProfile(app, brandId, { email: 'no@x.test' }, { consent: false, source: 'test' });
  const cid = app.db.insert(`INSERT INTO campaigns(brand_id, name, subject, blocks, audience, created_at, updated_at) VALUES(?, 'C', 'Hi', '[]', '{"all":true}', ?, ?)`, brandId, clock, clock);
  const { port } = await inst.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const s = await fetch(base + '/api/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password: 'a long password', setup_token: 'setup-code' }) });
    const cookie = s.headers.get('set-cookie').split(';')[0];
    const r = await (await fetch(`${base}/api/admin/b/${brandId}/campaigns/${cid}`, { headers: { Cookie: cookie } })).json();
    assert.equal(r.audience.eligible, 2);
    assert.deepEqual(r.audience.who.map((p) => [p.name, p.email]), [['', 'al@x.test'], ['Bea Lee', 'bea@x.test']]);
  } finally { await inst.stop?.(); }
});
