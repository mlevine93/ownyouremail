import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { tickFlows } from '../server/flows.js';
import { tickSender } from '../server/sender.js';

test('demo shop: made-up data, numbers on the dashboard, and it can never go live', async () => {
  const clock = Date.UTC(2026, 11, 11, 15);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 's', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', trustProxy: false, managed: null };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const { app } = inst;
  const { port } = await inst.start();
  let cookie = ''; let csrf = '';
  const call = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const j = await r.json().catch(() => ({}));
    if (j.csrf) csrf = j.csrf;
    return { status: r.status, body: j };
  };
  try {
    assert.equal((await call('POST', '/api/setup', { email: 'owner@example.com', password: 'a long password', setup_token: 'setup-code' })).status, 200);
    const made = await call('POST', '/api/admin/brands/demo', {});
    assert.equal(made.status, 200);
    const id = made.body.id;
    const db = app.db;
    // Every address is on example.com, a domain that never receives mail.
    assert.equal(db.get(`SELECT COUNT(*) AS n FROM profiles WHERE brand_id = ? AND email NOT LIKE '%@example.com'`, id).n, 0);
    assert.ok(db.get('SELECT COUNT(*) AS n FROM profiles WHERE brand_id = ?', id).n >= 400);

    const d = (await call('GET', `/api/admin/b/${id}/dashboard`)).body;
    assert.ok(d.messages.sent > 500 && d.messages.opened > 0 && d.messages.clicked > 0);
    assert.ok(d.money.email.revenue > 0 && d.money.email.revenue < d.money.all.revenue, 'email earns part of the money, not all of it');
    assert.ok(d.money_daily.length > 0 && d.join_daily.length > 0 && d.top.length > 0);
    assert.ok(d.top.every((t) => t.name), 'each top earner has a name');

    // Stays in test mode, and nothing waits to send.
    const live = await call('PATCH', `/api/admin/b/${id}`, { live: true });
    assert.equal(live.status, 400);
    assert.match(live.body.error, /demo shop/);
    tickFlows(app); await tickSender(app);
    assert.equal(db.get(`SELECT COUNT(*) AS n FROM messages WHERE brand_id = ? AND status NOT IN ('sent', 'dry')`, id).n, 0);
    assert.equal(db.get('SELECT live FROM brands WHERE id = ?', id).live, 0);
  } finally { await inst.stop().catch(() => {}); }
});
