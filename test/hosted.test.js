import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { hostedConfig, tickHosted } from '../server/hosted.js';

const SID = 'cs_test_' + 'a1B2c3D4e5F6g7H8i9J0';
const SID2 = 'cs_test_' + 'zzzzzzzzzzzzzzzzzzzz';

// A stand-in for Stripe: checkout sessions and subscriptions, nothing else.
async function fakeStripe() {
  const sessions = new Map(); const calls = [];
  const subs = new Map([['sub_1', { id: 'sub_1', status: 'active' }], ['sub_2', { id: 'sub_2', status: 'active' }]]);
  let down = false;
  const server = http.createServer((req, res) => {
    calls.push(`${req.headers.authorization} ${req.url}`);
    const send = (s, d) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
    if (down) return send(503, { error: { message: 'down' } });
    let m = /^\/v1\/checkout\/sessions\/(.+)$/.exec(req.url);
    if (m) return sessions.has(m[1]) ? send(200, sessions.get(m[1])) : send(404, { error: { message: 'No such session' } });
    m = /^\/v1\/subscriptions\/(.+)$/.exec(req.url);
    if (m) return subs.has(m[1]) ? send(200, subs.get(m[1])) : send(404, { error: {} });
    send(404, {});
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { sessions, subs, calls, setDown: (v) => { down = v; }, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((ok) => server.close(ok)) };
}

async function start({ hosted = true, max = 2, brandLimit = 2 } = {}) {
  const stripe = await fakeStripe();
  let now = Date.UTC(2026, 0, 1);
  const cfg = {
    port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', trustProxy: false, dataDir: '', landing: 'on',
    hosted: hosted ? { ...hostedConfig({ STRIPE_SECRET_KEY: 'rk_test_x', HOSTED_LINK_MONTH: 'https://buy.stripe.com/month123', HOSTED_PLINK_IDS: 'plink_ours', HOSTED_MAX_ACCOUNTS: String(max), HOSTED_BRAND_LIMIT: String(brandLimit) }), api: stripe.url } : null,
  };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => now, log: () => {} });
  const { port } = await inst.start();
  const base = `http://127.0.0.1:${port}`;
  // A tiny browser: keeps one login's cookie and token.
  const client = () => {
    let cookie = ''; let csrf = '';
    const call = async (method, p, body) => {
      const res = await fetch(base + p, { method, redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF': csrf } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
      const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* a page */ }
      if (json?.csrf) csrf = json.csrf;
      return { status: res.status, json, text, location: res.headers.get('location') };
    };
    return { call, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b || {}) };
  };
  const owner = client();
  await owner.post('/api/setup', { setup_token: 'setup-code', email: 'owner@example.test', password: 'owner-password-1' });
  return { inst, app: inst.app, stripe, client, owner, tick: (ms) => { now += ms; }, stop: async () => { await inst.stop(); await stripe.close(); } };
}

const paid = (over = {}) => ({ id: SID, status: 'complete', payment_status: 'paid', payment_link: 'plink_ours', subscription: 'sub_1', customer: 'cus_1', customer_details: { name: 'Pat Shopkeeper', email: 'pat@example.test' }, ...over });

// Pays, follows the link back, and makes the login. Returns that customer's browser.
async function signUp(t, sid = SID, email = 'pat@example.test') {
  const c = t.client();
  const back = await c.get(`/start/done?session_id=${sid}`);
  assert.equal(back.status, 302);
  const token = /#\/join\/([\w-]+)$/.exec(back.location)?.[1];
  assert.ok(token, 'sent to the make-your-login page');
  const joined = await c.post(`/api/invite/${token}`, { email, password: 'a-long-password' });
  assert.equal(joined.status, 200);
  return c;
}

test('hosted sign-up does not exist unless it is switched on', async () => {
  const t = await start({ hosted: false });
  try {
    assert.deepEqual((await t.client().get('/api/hosted')).json, { on: false });
    assert.equal((await t.client().get('/start?plan=month')).status, 404);
    assert.equal((await t.client().get(`/start/done?session_id=${SID}`)).status, 404);
    const s = (await t.owner.get('/api/session')).json;
    assert.equal(s.can_add_brand, true, 'the owner still adds brands');
    assert.equal(s.customer, false);
  } finally { await t.stop(); }
});

test('a payment through our link becomes a login that runs its own brands', async () => {
  const t = await start();
  try {
    assert.equal((await t.client().get('/start?plan=month')).location, 'https://buy.stripe.com/month123');
    t.stripe.sessions.set(SID, paid());
    const c = await signUp(t);
    assert.match(t.stripe.calls[0], /^Bearer rk_test_x \/v1\/checkout\/sessions\//);
    const s = (await c.get('/api/session')).json;
    assert.equal(s.role, 'member'); assert.equal(s.customer, true); assert.equal(s.can_add_brand, true);

    // Their own brand, and a key for their website; nothing of anyone else's.
    const ownerBrand = (await t.owner.post('/api/admin/brands', { name: 'Owner Shop' })).json.brand;
    const mine = await c.post('/api/admin/brands', { name: 'Pat Shop' });
    assert.equal(mine.status, 200);
    assert.equal((await c.post(`/api/admin/b/${mine.json.brand.id}/keys`, { name: 'Site' })).status, 200);
    assert.deepEqual((await c.get('/api/admin/brands')).json.brands.map((b) => b.name), ['Pat Shop']);
    assert.equal((await c.get(`/api/admin/b/${ownerBrand.id}`)).status, 404);
    assert.equal((await c.post(`/api/admin/b/${ownerBrand.id}/keys`, { name: 'x' })).status, 404);
    // Still not the owner.
    assert.equal((await c.get('/api/admin/users')).status, 403);
    assert.equal((await c.get('/api/admin/backups')).status, 403);
    assert.equal((await c.get('/api/admin/hosted')).status, 403);
    assert.equal((await c.post('/api/admin/brands/import', {})).status, 403);

    // The plan's number of brands, and no more.
    assert.equal((await c.post('/api/admin/brands', { name: 'Pat Two' })).status, 200);
    const third = await c.post('/api/admin/brands', { name: 'Pat Three' });
    assert.equal(third.status, 403); assert.match(third.json.error, /covers 2 brands/);

    // The same payment cannot make a second login.
    const again = await t.client().get(`/start/done?session_id=${SID}`);
    assert.equal(again.location, '/?signin');
    const seen = (await t.owner.get('/api/admin/hosted')).json;
    assert.deepEqual(seen.seats, { taken: 1, max: 2 });
    assert.equal(seen.accounts[0].email, 'pat@example.test'); assert.equal(seen.accounts[0].brands, 2);
  } finally { await t.stop(); }
});

test('only a finished payment through our own link opens an account', async () => {
  const t = await start();
  try {
    const c = t.client();
    assert.equal((await c.get('/start/done?session_id=nope')).status, 400);
    assert.equal((await c.get(`/start/done?session_id=${SID}`)).status, 404, 'unknown to Stripe');
    t.stripe.sessions.set(SID, paid({ payment_status: 'unpaid', status: 'open' }));
    assert.equal((await c.get(`/start/done?session_id=${SID}`)).status, 402);
    t.stripe.sessions.set(SID, paid({ payment_link: 'plink_someone_elses_product' }));
    assert.equal((await c.get(`/start/done?session_id=${SID}`)).status, 402);
    t.stripe.sessions.set(SID, paid({ payment_link: null }));
    assert.equal((await c.get(`/start/done?session_id=${SID}`)).status, 402);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM hosted_accounts').n, 0);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM invites').n, 0);
  } finally { await t.stop(); }
});

test('coming back before making the login gives a fresh link and retires the old one', async () => {
  const t = await start();
  try {
    t.stripe.sessions.set(SID, paid());
    const first = /join\/([\w-]+)$/.exec((await t.client().get(`/start/done?session_id=${SID}`)).location)[1];
    const second = /join\/([\w-]+)$/.exec((await t.client().get(`/start/done?session_id=${SID}`)).location)[1];
    assert.notEqual(first, second);
    assert.equal((await t.client().post(`/api/invite/${first}`, { email: 'pat@example.test', password: 'a-long-password' })).status, 410);
    assert.equal((await t.client().post(`/api/invite/${second}`, { email: 'pat@example.test', password: 'a-long-password' })).status, 200);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM hosted_accounts').n, 1);
  } finally { await t.stop(); }
});

test('when every seat is taken, the start link shows a waiting page instead of taking money', async () => {
  const t = await start({ max: 1 });
  try {
    t.stripe.sessions.set(SID, paid());
    await signUp(t);
    const full = await t.client().get('/start?plan=month');
    assert.equal(full.status, 200); assert.equal(full.location, null);
    assert.match(full.text, /Every seat is taken/); assert.match(full.text, /not been charged/);
    assert.deepEqual((await t.client().get('/api/hosted')).json, { on: true, open: false, plans: { month: false, year: false } });
    // Someone who had already paid still gets in.
    t.stripe.sessions.set(SID2, paid({ id: SID2, subscription: 'sub_2', customer: 'cus_2' }));
    await signUp(t, SID2, 'sam@example.test');
  } finally { await t.stop(); }
});

test('a cancelled plan is signed out and stops sending; paying again brings it back', async () => {
  const t = await start();
  try {
    t.stripe.sessions.set(SID, paid());
    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'active' });
    const c = await signUp(t);
    const brand = (await c.post('/api/admin/brands', { name: 'Pat Shop' })).json.brand;
    t.app.db.run('UPDATE brands SET live = 1 WHERE id = ?', brand.id);
    const ownerBrand = (await t.owner.post('/api/admin/brands', { name: 'Owner Shop' })).json.brand;
    t.app.db.run('UPDATE brands SET live = 1 WHERE id = ?', ownerBrand.id);

    await tickHosted(t.app);
    assert.equal((await c.get('/api/session')).json.signed_in, true, 'an active plan is left alone');

    // The payment service being down never suspends anyone.
    t.tick(7 * 3600e3); t.stripe.setDown(true);
    await tickHosted(t.app);
    assert.equal((await c.get('/api/session')).json.signed_in, true);
    t.stripe.setDown(false);

    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'canceled' });
    t.tick(3600e3);
    await tickHosted(t.app);
    assert.equal((await c.get('/api/session')).json.signed_in, false);
    const login = await t.client().post('/api/login', { email: 'pat@example.test', password: 'a-long-password' });
    assert.equal(login.status, 402); assert.match(login.json.error, /plan has ended/);
    assert.equal(t.app.db.get('SELECT live FROM brands WHERE id = ?', brand.id).live, 0, 'their brand stops sending');
    assert.equal(t.app.db.get('SELECT live FROM brands WHERE id = ?', ownerBrand.id).live, 1, 'nobody else is touched');
    assert.equal((await t.owner.get('/api/session')).json.signed_in, true);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM brands').n, 2, 'nothing is deleted');

    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'active' });
    t.tick(7 * 3600e3);
    await tickHosted(t.app);
    assert.equal((await t.client().post('/api/login', { email: 'pat@example.test', password: 'a-long-password' })).status, 200);
  } finally { await t.stop(); }
});

test('an ordinary team member still cannot add brands or keys', async () => {
  const t = await start();
  try {
    const brand = (await t.owner.post('/api/admin/brands', { name: 'Owner Shop' })).json.brand;
    const link = (await t.owner.post('/api/admin/invites', { name: 'Helper', brands: [brand.id] })).json.link;
    const m = t.client();
    assert.equal((await m.post(`/api/invite/${/join\/([\w-]+)$/.exec(link)[1]}`, { email: 'helper@example.test', password: 'a-long-password' })).status, 200);
    const s = (await m.get('/api/session')).json;
    assert.equal(s.can_add_brand, false); assert.equal(s.customer, false);
    assert.equal((await m.post('/api/admin/brands', { name: 'Sneaky' })).status, 403);
    assert.equal((await m.post(`/api/admin/b/${brand.id}/keys`, { name: 'x' })).status, 403);
  } finally { await t.stop(); }
});

test('a used payment stays used, even after its login is removed', async () => {
  const t = await start();
  try {
    t.stripe.sessions.set(SID, paid());
    await signUp(t);
    const id = t.app.db.get(`SELECT id FROM users WHERE email = 'pat@example.test'`).id;
    assert.equal((await t.owner.call('DELETE', `/api/admin/users/${id}`)).status, 200);
    const back = await t.client().get(`/start/done?session_id=${SID}`);
    assert.equal(back.location, '/?signin', 'no new invite');
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL').n, 0);
  } finally { await t.stop(); }
});

test('a plan that ended before the buyer made a login cannot be claimed', async () => {
  const t = await start();
  try {
    t.stripe.sessions.set(SID, paid());
    const token = /join\/([\w-]+)$/.exec((await t.client().get(`/start/done?session_id=${SID}`)).location)[1];
    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'canceled' });
    await tickHosted(t.app);
    assert.equal((await t.client().post(`/api/invite/${token}`, { email: 'pat@example.test', password: 'a-long-password' })).status, 410, 'the invite went with the plan');
    assert.equal((await t.client().get(`/start/done?session_id=${SID}`)).status, 402);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM users WHERE role != 'owner'`).n, 0);
  } finally { await t.stop(); }
});

test('a customer has no extra rights on a brand the owner shared with them', async () => {
  const t = await start();
  try {
    t.stripe.sessions.set(SID, paid());
    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'active' });
    const c = await signUp(t);
    const mine = (await c.post('/api/admin/brands', { name: 'Pat Shop' })).json.brand;
    const shared = (await t.owner.post('/api/admin/brands', { name: 'Owner Shop' })).json.brand;
    const uid = t.app.db.get(`SELECT id FROM users WHERE email = 'pat@example.test'`).id;
    assert.equal((await t.owner.call('PATCH', `/api/admin/users/${uid}`, { brands: [mine.id, shared.id] })).status, 200);
    assert.equal((await c.get(`/api/admin/b/${shared.id}`)).status, 200, 'they can open it');
    assert.equal((await c.post(`/api/admin/b/${shared.id}/keys`, { name: 'x' })).status, 403, 'but not make its keys');
    assert.equal((await c.post(`/api/admin/b/${mine.id}/keys`, { name: 'x' })).status, 200);
    // Sharing the customer's own brand with a helper does not shield it from suspension, and the shared brand is untouched.
    t.app.db.run('UPDATE brands SET live = 1');
    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'unpaid' });
    await tickHosted(t.app);
    assert.equal(t.app.db.get('SELECT live FROM brands WHERE id = ?', mine.id).live, 0);
    assert.equal(t.app.db.get('SELECT live FROM brands WHERE id = ?', shared.id).live, 1);
  } finally { await t.stop(); }
});

test('website keys stop working when the plan ends and work again when it is back', async () => {
  const t = await start();
  try {
    t.stripe.sessions.set(SID, paid());
    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'active' });
    const c = await signUp(t);
    const mine = (await c.post('/api/admin/brands', { name: 'Pat Shop' })).json.brand;
    const key = (await c.post(`/api/admin/b/${mine.id}/keys`, { name: 'Site' })).json.key;
    const use = () => fetch(`http://127.0.0.1:${t.inst.server.address().port}/api/v1/identify`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'shopper@example.test' }) });
    const before = (await use()).status;
    assert.ok(before < 400, `the key works (${before})`);
    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'canceled' });
    await tickHosted(t.app);
    assert.equal((await use()).status, 402);
    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'active' });
    t.tick(7 * 3600e3);
    await tickHosted(t.app);
    assert.equal((await use()).status, before);
  } finally { await t.stop(); }
});

test('one subscription the payment service cannot find does not hold up the others', async () => {
  const t = await start({ max: 5 });
  try {
    t.stripe.sessions.set(SID, paid());
    t.stripe.sessions.set(SID2, paid({ id: SID2, subscription: 'sub_2', customer: 'cus_2' }));
    await signUp(t);
    const sam = await signUp(t, SID2, 'sam@example.test');
    // sub_1 is unknown to Stripe (an error every time); sub_2 was cancelled.
    t.stripe.subs.set('sub_2', { id: 'sub_2', status: 'canceled' });
    await tickHosted(t.app);
    assert.equal((await sam.get('/api/session')).json.signed_in, false, 'the second account was still checked');
    assert.equal(t.app.db.get(`SELECT status FROM hosted_accounts WHERE subscription_id = 'sub_1'`).status, 'active', 'an error suspends nobody');
  } finally { await t.stop(); }
});

test('a one-time payment or an install with no owner opens no account', async () => {
  const t = await start();
  try {
    t.stripe.sessions.set(SID, paid({ subscription: null }));
    assert.equal((await t.client().get(`/start/done?session_id=${SID}`)).status, 402);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM hosted_accounts').n, 0);
    t.app.db.run('DELETE FROM users');
    t.stripe.sessions.set(SID, paid());
    assert.equal((await t.client().get(`/start/done?session_id=${SID}`)).status, 404);
    assert.equal((await t.client().get('/start?plan=month')).status, 404);
    assert.equal((await t.client().get('/api/hosted')).json.open, false);
  } finally { await t.stop(); }
});

test('a plan cancelled before the buyer first comes back opens no account', async () => {
  const t = await start();
  try {
    t.stripe.sessions.set(SID, paid());
    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'canceled' });
    assert.equal((await t.client().get(`/start/done?session_id=${SID}`)).status, 402);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM hosted_accounts').n, 0);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM invites').n, 0);
  } finally { await t.stop(); }
});

test('a suspended brand cannot be switched back to live by anyone', async () => {
  const t = await start();
  try {
    t.stripe.sessions.set(SID, paid());
    const c = await signUp(t);
    const mine = (await c.post('/api/admin/brands', { name: 'Pat Shop' })).json.brand;
    t.stripe.subs.set('sub_1', { id: 'sub_1', status: 'canceled' });
    await tickHosted(t.app);
    const tryLive = await t.owner.call('PATCH', `/api/admin/b/${mine.id}`, { live: true });
    assert.equal(tryLive.status, 402); assert.match(tryLive.json.error, /stays in test mode/);
    assert.equal(t.app.db.get('SELECT live FROM brands WHERE id = ?', mine.id).live, 0);
  } finally { await t.stop(); }
});
