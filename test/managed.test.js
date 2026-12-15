import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { openDb } from '../server/db.js';
import { createApp, loadConfig } from '../server/index.js';
import { upsertProfile } from '../server/audience.js';
import { enqueue, tickSender } from '../server/sender.js';
import { sendingDomain, managedConfig } from '../server/managed.js';

const WHSEC = 'whsec_' + Buffer.from('managed-webhook-secret-for-tests').toString('base64');

// A stand-in for Resend's API: domains and emails, nothing else.
async function fakeResend() {
  const domains = new Map();
  const emails = [];
  const auth = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      auth.push(req.headers.authorization);
      const body = raw ? JSON.parse(raw) : {};
      const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const m = /^\/domains(?:\/([^/]+))?(\/verify)?$/.exec(req.url);
      if (req.method === 'POST' && req.url === '/domains') {
        if (body.name === 'mail.taken.test') return send(403, { name: 'validation_error', message: 'The domain mail.taken.test is already registered on another team.' });
        const d = { id: 'dom_' + (++n), name: body.name, status: 'not_started', records: [
          { record: 'DKIM', name: 'resend._domainkey.' + body.name, type: 'TXT', value: 'p=MIGf', ttl: 'Auto', status: 'not_started' },
          { record: 'SPF', name: 'send.' + body.name, type: 'MX', value: 'feedback-smtp.us-east-1.amazonses.com', priority: 10, ttl: 'Auto', status: 'not_started' },
        ] };
        domains.set(d.id, d);
        return send(200, d);
      }
      if (req.method === 'GET' && req.url === '/domains') return send(200, { data: [...domains.values()].map((d) => ({ id: d.id, name: d.name, status: d.status })) });
      if (m && m[1] && req.method === 'GET') return domains.has(m[1]) ? send(200, domains.get(m[1])) : send(404, { message: 'not found' });
      if (m && m[1] && m[2] && req.method === 'POST') { const d = domains.get(m[1]); if (d.name !== 'mail.slow.test') { d.status = 'verified'; d.records.forEach((r) => { r.status = 'verified'; }); } return send(200, { object: 'domain', id: d.id }); }
      if (m && m[1] && req.method === 'DELETE') { domains.delete(m[1]); return send(200, { deleted: true }); }
      if (req.method === 'POST' && req.url === '/emails') { emails.push(body); return send(200, { id: 'em_' + emails.length }); }
      send(404, {});
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, domains, emails, auth, close: () => new Promise((r) => server.close(r)) };
}

async function setup({ managed = true, limit = 10000, shared = '', sharedLimit = 1000 } = {}) {
  const fake = await fakeResend();
  let clock = Date.UTC(2026, 0, 30, 15);
  const cfg = {
    port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', trustProxy: false,
    managed: managed ? { key: 're_install_key', webhookSecret: WHSEC, limit, sharedDomain: shared, sharedLimit, region: 'us-east-1', api: fake.url } : null,
  };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const { app } = inst;
  const brand = (slug) => app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES(?,?,?,?, '1 Main St', 'none', 0, ?, 600, ?)`, slug, slug, slug, `hi@${slug}.test`, 'pk_' + slug, clock);
  const a = brand('acme'); const b = brand('bolt');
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
  assert.equal((await call('POST', '/api/setup', { email: 'owner@example.com', password: 'a long password', setup_token: 'setup-code' })).status, 200);
  const hook = (payload, { secret = WHSEC, id = 'msg_' + crypto.randomUUID() } = {}) => {
    const raw = JSON.stringify(payload);
    const ts = String(Math.floor(clock / 1000));
    const sig = crypto.createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${ts}.${raw}`).digest('base64');
    return fetch(base + '/hooks/resend-managed', { method: 'POST', headers: { 'Content-Type': 'application/json', 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': 'v1,' + sig }, body: raw });
  };
  const close = async () => { await inst.stop().catch(() => {}); await fake.close(); };
  return { app, fake, call, hook, close, a, b, advance: (ms) => { clock += ms; }, now: () => clock };
}

const queueFor = (t, brandId, email, n = 1) => {
  const p = upsertProfile(t.app, brandId, { email }, { consent: true, source: 'test' }).profile;
  for (let i = 0; i < n; i++) enqueue(t.app, { brand_id: brandId, profile_id: p.id, kind: 'confirm', to_email: email, subject: 'Hi', html: '<p>Hi</p>', text: 'Hi' });
};

test('sendingDomain: an address or domain becomes the domain to send from; a bare domain gets a mail. subdomain', () => {
  assert.deepEqual(sendingDomain('hello@mail.shop.com'), { domain: 'mail.shop.com', from: 'hello@mail.shop.com' });
  assert.deepEqual(sendingDomain('Hello@Shop.com'), { domain: 'mail.shop.com', from: 'hello@mail.shop.com' });
  assert.deepEqual(sendingDomain('news.shop.com'), { domain: 'news.shop.com', from: '' });
  assert.equal(sendingDomain('not a domain'), null);
  assert.equal(sendingDomain('hello@localhost'), null);
});

test('with no install key, included sending does not exist anywhere', async () => {
  const t = await setup({ managed: false });
  try {
    const meta = (await t.call('GET', '/api/admin/brands')).body;
    assert.equal(meta.managed, null);
    assert.ok(!('managed' in meta.providers));
    assert.equal((await t.call('GET', `/api/admin/b/${t.a}/managed-domain`)).status, 404);
    assert.equal((await t.call('POST', `/api/admin/b/${t.a}/managed-domain`, { address: 'hi@mail.acme.test' })).status, 404);
    assert.equal((await t.call('PATCH', `/api/admin/b/${t.a}`, { provider: 'managed' })).status, 400);
    assert.equal((await t.hook({ type: 'email.bounced', data: { email_id: 'x' } })).status, 404);
    assert.equal(loadConfig({ PORT: '1', MAILROOM_DATA: process.cwd() + '/.tmp-none', APP_SECRET: 'x' }).managed, null);
  } finally { await t.close(); }
});

test('a brand sets up its own domain, sees the records, checks it, and can remove it; the install key never reaches the browser', async () => {
  const t = await setup();
  try {
    const meta = (await t.call('GET', '/api/admin/brands')).body;
    assert.deepEqual(meta.managed, { limit: 10000 });
    assert.ok(meta.providers.managed);
    assert.ok(!JSON.stringify(meta).includes('re_install_key'));
    assert.equal((await t.call('POST', `/api/admin/b/${t.a}/managed-domain`, { address: 'nonsense' })).status, 400);
    const made = await t.call('POST', `/api/admin/b/${t.a}/managed-domain`, { address: 'hello@acme.test' });
    assert.equal(made.status, 200);
    assert.equal(made.body.domain, 'mail.acme.test');
    assert.equal(made.body.from_email, 'hello@mail.acme.test');
    assert.equal(made.body.records.length, 2);
    assert.equal(t.fake.auth.at(-1), 'Bearer re_install_key', 'the install key is used toward Resend');
    let brand = (await t.call('GET', `/api/admin/b/${t.a}`)).body.brand || (await t.call('GET', '/api/admin/brands')).body.brands.find((x) => x.id === t.a);
    assert.equal(brand.provider, 'managed');
    assert.ok(!JSON.stringify(brand).includes('re_install_key'));
    // A second domain needs the first removed.
    assert.equal((await t.call('POST', `/api/admin/b/${t.a}/managed-domain`, { address: 'x@mail.other.test' })).status, 409);
    // Not verified yet: no going live, and the setup step is not done.
    assert.equal((await t.call('PATCH', `/api/admin/b/${t.a}`, { live: true })).status, 400);
    let dash = (await t.call('GET', `/api/admin/b/${t.a}/dashboard`)).body;
    assert.equal(dash.checklist.find((c) => c.key === 'provider').done, false);
    const checked = await t.call('POST', `/api/admin/b/${t.a}/managed-domain/verify`, {});
    assert.equal(checked.body.status, 'verified');
    dash = (await t.call('GET', `/api/admin/b/${t.a}/dashboard`)).body;
    assert.equal(dash.checklist.find((c) => c.key === 'provider').done, true);
    assert.equal((await t.call('PATCH', `/api/admin/b/${t.a}`, { live: true })).status, 200);
    // Switching away is refused until the domain is removed; removing it takes it out of Resend and the brand.
    assert.equal((await t.call('PATCH', `/api/admin/b/${t.a}`, { provider: 'none' })).status, 400);
    assert.equal((await t.call('DELETE', `/api/admin/b/${t.a}/managed-domain`)).status, 200);
    assert.equal(t.fake.domains.size, 0);
    brand = t.app.db.get('SELECT provider, live FROM brands WHERE id = ?', t.a);
    assert.deepEqual({ ...brand }, { provider: 'none', live: 0 });
  } finally { await t.close(); }
});

test('a domain already held by another sending account gets a plain answer', async () => {
  const t = await setup();
  try {
    const r = await t.call('POST', `/api/admin/b/${t.a}/managed-domain`, { address: 'hi@mail.taken.test' });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /already set up with another sending account/);
  } finally { await t.close(); }
});

test('sending: only from the brand\'s own verified domain, through the install key', async () => {
  const t = await setup();
  try {
    await t.call('POST', `/api/admin/b/${t.a}/managed-domain`, { address: 'hello@mail.acme.test' });
    await t.call('POST', `/api/admin/b/${t.a}/managed-domain/verify`, {});
    await t.call('PATCH', `/api/admin/b/${t.a}`, { live: true });
    // A From address on another domain is not sent; it waits with a plain reason.
    t.app.db.run(`UPDATE brands SET from_email = 'hi@elsewhere.test' WHERE id = ?`, t.a);
    queueFor(t, t.a, 'p1@x.test');
    await tickSender(t.app);
    assert.equal(t.fake.emails.length, 0);
    assert.match(t.app.db.get('SELECT reason FROM messages').reason, /must end in @mail\.acme\.test/);
    t.app.db.run(`UPDATE brands SET from_email = 'hello@mail.acme.test' WHERE id = ?`, t.a);
    t.advance(16 * 60e3);
    await tickSender(t.app);
    assert.equal(t.fake.emails.length, 1);
    assert.match(t.fake.emails[0].from, /hello@mail\.acme\.test/);
    assert.equal(t.fake.auth.at(-1), 'Bearer re_install_key');
    assert.deepEqual({ ...t.app.db.get('SELECT status, provider, provider_id FROM messages') }, { status: 'sent', provider: 'managed', provider_id: 'em_1' });
  } finally { await t.close(); }
});

test('the monthly allowance pauses sending at the limit and resumes on the 1st', async () => {
  const t = await setup({ limit: 2 });
  try {
    await t.call('POST', `/api/admin/b/${t.a}/managed-domain`, { address: 'hello@mail.acme.test' });
    await t.call('POST', `/api/admin/b/${t.a}/managed-domain/verify`, {});
    await t.call('PATCH', `/api/admin/b/${t.a}`, { live: true });
    queueFor(t, t.a, 'p1@x.test');
    queueFor(t, t.a, 'p2@x.test');
    queueFor(t, t.a, 'p3@x.test');
    await tickSender(t.app); await tickSender(t.app);
    assert.equal(t.fake.emails.length, 2);
    const waiting = t.app.db.get(`SELECT status, reason, send_after FROM messages WHERE to_email = 'p3@x.test'`);
    assert.equal(waiting.status, 'queued');
    assert.match(waiting.reason, /This month's 2 included emails \(shared by all your brands\) are used up\. Sending resumes on the 1st\./);
    assert.equal(waiting.send_after, Date.UTC(2026, 1, 1));
    const brand = (await t.call('GET', '/api/admin/brands')).body.brands.find((x) => x.id === t.a);
    assert.deepEqual(brand.managed_usage, { sent: 2, limit: 2 });
    // A test email at the limit fails at once instead of waiting a month.
    const tried = await t.call('POST', `/api/admin/b/${t.a}/test-send`, { to: 'owner@example.com', content: { subject: 'T', mode: 'blocks', blocks: [{ type: 'text', text: 'x' }] } });
    assert.match(tried.body.message.reason, /used up/);
    // February 1st: the count starts again and the waiting email goes.
    t.advance(Date.UTC(2026, 1, 1, 0, 1) - t.now());
    await tickSender(t.app);
    assert.equal(t.fake.emails.length, 3);
    assert.equal(t.app.db.get(`SELECT status FROM messages WHERE to_email = 'p3@x.test'`).status, 'sent');
  } finally { await t.close(); }
});

test('brands on one hosted account share the monthly allowance', async () => {
  const t = await setup({ limit: 2 });
  try {
    const acct = t.app.db.insert(`INSERT INTO hosted_accounts(session_id, status, created_at) VALUES('cs_test_1', 'active', ?)`, t.now());
    for (const id of [t.a, t.b]) t.app.db.run('INSERT INTO hosted_brands(brand_id, account_id) VALUES(?,?)', id, acct);
    for (const [id, slug] of [[t.a, 'acme'], [t.b, 'bolt']]) {
      await t.call('POST', `/api/admin/b/${id}/managed-domain`, { address: `hello@mail.${slug}.test` });
      await t.call('POST', `/api/admin/b/${id}/managed-domain/verify`, {});
      await t.call('PATCH', `/api/admin/b/${id}`, { live: true });
    }
    queueFor(t, t.a, 'a1@x.test');
    await tickSender(t.app);
    queueFor(t, t.b, 'b1@x.test');
    queueFor(t, t.b, 'b2@x.test');
    await tickSender(t.app); await tickSender(t.app);
    assert.equal(t.fake.emails.length, 2, 'one from each brand, then the shared allowance is used up');
    assert.match(t.app.db.get(`SELECT reason FROM messages WHERE status = 'queued'`).reason, /2 included emails \(shared by all your brands\) are used up/);
    const usage = (await t.call('GET', '/api/admin/brands')).body.brands.find((x) => x.id === t.b).managed_usage;
    assert.deepEqual(usage, { sent: 2, limit: 2 });
  } finally { await t.close(); }
});

test('the shared webhook: signature required, repeats ignored, and each event touches only the brand that sent the email', async () => {
  const t = await setup();
  try {
    for (const [id, addr] of [[t.a, 'hello@mail.acme.test'], [t.b, 'hello@mail.bolt.test']]) {
      await t.call('POST', `/api/admin/b/${id}/managed-domain`, { address: addr });
      await t.call('POST', `/api/admin/b/${id}/managed-domain/verify`, {});
      await t.call('PATCH', `/api/admin/b/${id}`, { live: true });
    }
    queueFor(t, t.a, 'same@x.test');
    queueFor(t, t.b, 'same@x.test');
    await tickSender(t.app);
    const sentA = t.app.db.get(`SELECT provider_id FROM messages WHERE brand_id = ?`, t.a).provider_id;
    const bounce = { type: 'email.bounced', data: { email_id: sentA, to: ['same@x.test'], bounce: { type: 'Permanent', message: 'no such user' } } };
    assert.equal((await t.hook(bounce, { secret: 'whsec_' + Buffer.from('wrong').toString('base64') })).status, 401);
    assert.equal((await t.hook(bounce, { id: 'msg_fixed' })).status, 200);
    assert.ok(t.app.db.get(`SELECT 1 AS x FROM suppressions WHERE brand_id = ? AND email = 'same@x.test'`, t.a), 'blocked for the brand that sent it');
    assert.ok(!t.app.db.get(`SELECT 1 AS x FROM suppressions WHERE brand_id = ? AND email = 'same@x.test'`, t.b), 'the other brand is untouched');
    const again = await (await t.hook(bounce, { id: 'msg_fixed' })).json();
    assert.equal(again.repeat, true);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM message_events WHERE type = 'bounce'`).n, 1);
    const unknown = await (await t.hook({ type: 'email.bounced', data: { email_id: 'em_404', to: ['same@x.test'] } })).json();
    assert.equal(unknown.ignored, true);
    // A brand's own per-brand webhook cannot reach an email sent through included sending.
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM suppressions WHERE brand_id = ?`, t.b).n, 0);
  } finally { await t.close(); }
});

// ---- the shared address: send the minute the brand exists, no DNS ----
const newBrand = async (t, name) => (await t.call('POST', '/api/admin/brands', { name, postal_address: '1 Main St' })).body.brand;

test('MANAGED_SHARED_DOMAIN: read and checked; off when missing or malformed', () => {
  assert.equal(managedConfig({ MANAGED_RESEND_KEY: 're_x', MANAGED_SHARED_DOMAIN: 'Send.OwnYourEmail.io.' }).sharedDomain, 'send.ownyouremail.io');
  assert.equal(managedConfig({ MANAGED_RESEND_KEY: 're_x', MANAGED_SHARED_DOMAIN: 'not a domain' }).sharedDomain, '');
  assert.equal(managedConfig({ MANAGED_RESEND_KEY: 're_x' }).sharedDomain, '');
  assert.equal(managedConfig({ MANAGED_RESEND_KEY: 're_x' }).sharedLimit, 1000);
});

test('a new brand is ready to send on the shared address: its own From, replies to its maker, live with no DNS', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const jc = await newBrand(t, "Jack's Cookies");
    assert.equal(jc.provider, 'managed');
    assert.equal(jc.from_email, `${jc.slug}@send.oye.test`);
    assert.equal(jc.reply_to, 'owner@example.com');
    const state = (await t.call('GET', `/api/admin/b/${jc.id}/managed-domain`)).body;
    assert.equal(state.shared, true);
    assert.equal(state.limit, 1000);
    assert.equal((await t.call('PATCH', `/api/admin/b/${jc.id}`, { live: true })).status, 200);
    queueFor(t, jc.id, 'fan@x.test');
    await tickSender(t.app);
    assert.equal(t.fake.emails.length, 1);
    assert.match(t.fake.emails[0].from, new RegExp(`${jc.slug}@send\\.oye\\.test`));
    assert.equal(t.fake.emails[0].reply_to, 'owner@example.com');
    assert.equal(t.fake.auth.at(-1), 'Bearer re_install_key');
    assert.equal(t.fake.domains.size, 0, 'no domain was created for the brand');
  } finally { await t.close(); }
});

test('without a shared domain a new brand starts with no sending, as before', async () => {
  const t = await setup();
  try {
    const x = await newBrand(t, 'Plain');
    assert.equal(x.provider, 'none');
    assert.equal((await t.call('POST', `/api/admin/b/${x.id}/managed-shared`, {})).status, 404);
  } finally { await t.close(); }
});

test("a brand cannot borrow another brand's shared address, nor send replies into the shared domain", async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const one = await newBrand(t, 'One'); const two = await newBrand(t, 'Two');
    assert.equal((await t.call('PATCH', `/api/admin/b/${two.id}`, { from_email: one.from_email })).status, 400);
    assert.equal((await t.call('PATCH', `/api/admin/b/${two.id}`, { reply_to: two.from_email })).status, 400);
    // Changed behind the app's back, the email waits instead of going out under the wrong name.
    t.app.db.run('UPDATE brands SET from_email = ?, live = 1 WHERE id = ?', one.from_email, two.id);
    queueFor(t, two.id, 'p@x.test');
    await tickSender(t.app);
    assert.equal(t.fake.emails.length, 0);
    assert.match(t.app.db.get('SELECT reason FROM messages').reason, new RegExp(`must be ${two.slug}@send`));
  } finally { await t.close(); }
});

test('going live on the shared address needs somewhere for replies to go', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Quiet');
    t.app.db.run(`UPDATE brands SET reply_to = '' WHERE id = ?`, x.id);
    const r = await t.call('PATCH', `/api/admin/b/${x.id}`, { live: true });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /where replies should go/);
  } finally { await t.close(); }
});

test('bouncing confirmation emails from made-up sign-ups do not pause a shared brand', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const b = await newBrand(t, 'Target');
    t.app.db.run('UPDATE brands SET live = 1 WHERE id = ?', b.id);
    for (let i = 0; i < 60; i++) {
      const id = t.app.db.insert(`INSERT INTO messages(brand_id, kind, to_email, status, provider, sent_at, send_after, created_at, token) VALUES(?, 'confirm', ?, 'sent', 'managed', ?, ?, ?, ?)`, b.id, `fake${i}@x.test`, t.now(), t.now(), t.now(), 'fk' + i);
      t.app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?, ?, 'bounce', ?)`, id, b.id, t.now());
    }
    queueFor(t, b.id, 'real@x.test');
    await tickSender(t.app);
    assert.deepEqual(t.fake.emails.map((e) => [].concat(e.to)[0]), ['real@x.test']);
  } finally { await t.close(); }
});

test('too many bounces pause one shared brand only; the owner can resume it', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const bad = await newBrand(t, 'Bad'); const good = await newBrand(t, 'Good');
    t.app.db.run('UPDATE brands SET live = 1 WHERE id IN (?, ?)', bad.id, good.id);
    for (let i = 0; i < 60; i++) {
      const id = t.app.db.insert(`INSERT INTO messages(brand_id, kind, to_email, status, provider, sent_at, send_after, created_at, token) VALUES(?, 'campaign', ?, 'sent', 'managed', ?, ?, ?, ?)`, bad.id, `old${i}@x.test`, t.now(), t.now(), t.now(), 'tok' + i);
      if (i < 6) t.app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?, ?, 'bounce', ?)`, id, bad.id, t.now());
    }
    queueFor(t, bad.id, 'new@x.test'); queueFor(t, good.id, 'new@y.test');
    await tickSender(t.app);
    assert.deepEqual(t.fake.emails.map((e) => [].concat(e.to)[0]), ['new@y.test']);
    assert.match(t.app.db.get(`SELECT reason FROM messages WHERE to_email = 'new@x.test'`).reason, /paused: 6 of your last 60 emails bounced/);
    assert.match((await t.call('GET', `/api/admin/b/${bad.id}/managed-domain`)).body.paused, /bounced/);
    // The pause sticks even after the bad mail ages out of the 30-day window.
    t.advance(31 * 86400e3);
    await tickSender(t.app);
    assert.equal(t.fake.emails.length, 1);
    assert.equal((await t.call('POST', '/api/login', { email: 'owner@example.com', password: 'a long password' })).status, 200);
    // The owner resumes, and the held email goes on the very next tick.
    assert.equal((await t.call('POST', `/api/admin/b/${bad.id}/managed-shared/resume`, {})).status, 200);
    await tickSender(t.app);
    assert.equal(t.fake.emails.length, 2);
    // A late report on mail sent before the resume does not pause it again.
    t.advance(60e3);
    for (let i = 0; i < 60; i++) t.app.db.insert(`INSERT INTO messages(brand_id, kind, to_email, status, provider, sent_at, send_after, created_at, token) VALUES(?, 'campaign', ?, 'sent', 'managed', ?, ?, ?, ?)`, bad.id, `new${i}@x.test`, t.now(), t.now(), t.now(), 'post' + i);
    const oldMsg = t.app.db.get(`SELECT id FROM messages WHERE brand_id = ? AND to_email = 'old10@x.test'`, bad.id).id;
    t.app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?, ?, 'complaint', ?)`, oldMsg, bad.id, t.now());
    t.app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?, ?, 'complaint', ?)`, t.app.db.get(`SELECT id FROM messages WHERE to_email = 'old11@x.test'`).id, bad.id, t.now());
    queueFor(t, bad.id, 'later@x.test');
    await tickSender(t.app);
    assert.equal(t.fake.emails.length, 3);
  } finally { await t.close(); }
});

test('the shared address has its own, smaller monthly allowance', async () => {
  const t = await setup({ shared: 'send.oye.test', sharedLimit: 1 });
  try {
    const x = await newBrand(t, 'Small');
    await t.call('PATCH', `/api/admin/b/${x.id}`, { live: true });
    queueFor(t, x.id, 'a@x.test'); queueFor(t, x.id, 'b@x.test');
    await tickSender(t.app); await tickSender(t.app);
    assert.equal(t.fake.emails.length, 1);
    assert.match(t.app.db.get(`SELECT reason FROM messages WHERE status = 'queued'`).reason, /1 included emails are used up/);
  } finally { await t.close(); }
});

test('a brand can move from the shared address to its own domain and back', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Mover');
    const own = await t.call('POST', `/api/admin/b/${x.id}/managed-domain`, { address: 'hi@mail.mover.test' });
    assert.equal(own.status, 200);
    assert.equal((await t.call('POST', `/api/admin/b/${x.id}/managed-shared`, {})).status, 409);
    await t.call('DELETE', `/api/admin/b/${x.id}/managed-domain`);
    assert.equal((await t.call('POST', `/api/admin/b/${x.id}/managed-shared`, {})).status, 200);
    const b = (await t.call('GET', `/api/admin/b/${x.id}`)).body.brand;
    assert.equal(b.from_email, `${x.slug}@send.oye.test`);
  } finally { await t.close(); }
});

test("the owner's one-time shared-domain setup: add, then check", async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    assert.equal((await t.call('GET', '/api/admin/shared-domain')).body.status, 'not_added');
    const added = (await t.call('POST', '/api/admin/shared-domain', {})).body;
    assert.equal(added.name, 'send.oye.test');
    assert.ok(added.records.length > 0);
    assert.equal((await t.call('POST', '/api/admin/shared-domain', {})).body.status, 'verified');
    assert.equal(t.fake.domains.size, 1);
  } finally { await t.close(); }
});

test('the shared domain cannot be claimed as a brand\'s own domain', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Sneaky');
    for (const address of ['a@send.oye.test', 'a@x.send.oye.test', 'oye.test']) {
      const r = await t.call('POST', `/api/admin/b/${x.id}/managed-domain`, { address });
      assert.equal(r.status, 400, address);
    }
    assert.equal(t.fake.domains.size, 0);
  } finally { await t.close(); }
});

test('replies on the shared address: never into the shared domain, never nowhere, and not cleared while live', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Replies'); const y = await newBrand(t, 'Other');
    await t.call('PATCH', `/api/admin/b/${x.id}`, { live: true });
    assert.equal((await t.call('PATCH', `/api/admin/b/${x.id}`, { reply_to: '' })).status, 400);
    // A test email asking for replies to another brand's shared address replies to the brand's own inbox instead.
    await t.call('POST', `/api/admin/b/${x.id}/test-send`, { to: 'owner@example.com', content: { subject: 'T', reply_to: y.from_email, mode: 'blocks', blocks: [{ type: 'text', text: 'x' }] } });
    assert.equal(t.fake.emails.at(-1).reply_to, 'owner@example.com');
    // With no reply address at all, mail waits with a plain reason.
    t.app.db.run(`UPDATE brands SET reply_to = '' WHERE id = ?`, x.id);
    queueFor(t, x.id, 'p@x.test');
    await tickSender(t.app);
    assert.match(t.app.db.get(`SELECT reason FROM messages WHERE to_email = 'p@x.test'`).reason, /where replies should go/);
  } finally { await t.close(); }
});

test('the shared address needs the webhook secret, and settings say so plainly when it is off', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Switch');
    t.app.cfg.managed.webhookSecret = '';
    const st = (await t.call('GET', `/api/admin/b/${x.id}/managed-domain`)).body;
    assert.match(st.paused, /switched off/);
    assert.equal(st.shared_offer, null);
    const y = await newBrand(t, 'After');
    assert.equal(y.provider, 'none');
  } finally { await t.close(); }
});

test('a paused brand cannot switch away and back to clear its pause; settings save a pause the moment they see it', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Escape');
    for (let i = 0; i < 60; i++) {
      const id = t.app.db.insert(`INSERT INTO messages(brand_id, kind, to_email, status, provider, sent_at, send_after, created_at, token) VALUES(?, 'campaign', ?, 'sent', 'managed', ?, ?, ?, ?)`, x.id, `o${i}@x.test`, t.now(), t.now(), t.now(), 'te' + i);
      if (i < 6) t.app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?, ?, 'bounce', ?)`, id, x.id, t.now());
    }
    assert.match((await t.call('GET', `/api/admin/b/${x.id}/managed-domain`)).body.paused, /bounced/);
    assert.equal((await t.call('POST', `/api/admin/b/${x.id}/managed-domain`, { address: 'hi@mail.escape.test' })).status, 400);
    assert.equal((await t.call('PATCH', `/api/admin/b/${x.id}`, { provider: 'none' })).status, 400);
    await t.call('POST', `/api/admin/b/${x.id}/managed-shared`, {});
    // Long after the bad mail aged out, still paused.
    t.advance(40 * 86400e3);
    assert.equal((await t.call('POST', '/api/login', { email: 'owner@example.com', password: 'a long password' })).status, 200);
    assert.match((await t.call('GET', `/api/admin/b/${x.id}/managed-domain`)).body.paused, /bounced/);
  } finally { await t.close(); }
});

test('a report that arrives before the email id is saved is asked for again, not lost', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Race');
    const id = t.app.db.insert(`INSERT INTO messages(brand_id, kind, to_email, status, provider, send_after, created_at, token) VALUES(?, 'confirm', 'r@x.test', 'sending', '', ?, ?, 'race1')`, x.id, t.now(), t.now());
    const payload = { type: 'email.bounced', data: { email_id: 'em_late', bounce: { type: 'Permanent' } } };
    const first = await t.hook(payload, { id: 'svix_race' });
    assert.equal(first.status, 503);
    t.app.db.run(`UPDATE messages SET status = 'sent', provider = 'managed', provider_id = 'em_late' WHERE id = ?`, id);
    const again = await t.hook(payload, { id: 'svix_race' });
    assert.equal(again.status, 200);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM message_events WHERE type = 'bounce'`).n, 1);
  } finally { await t.close(); }
});

test('only the shared domain and its parent are protected, not a whole public suffix', async () => {
  const t = await setup({ shared: 'send.oye.co.uk' });
  try {
    const x = await newBrand(t, 'Brit');
    assert.equal((await t.call('POST', `/api/admin/b/${x.id}/managed-domain`, { address: 'a@mail.oye.co.uk' })).status, 400);
    assert.equal((await t.call('POST', `/api/admin/b/${x.id}/managed-domain`, { address: 'hello@mail.shop.co.uk' })).status, 200);
  } finally { await t.close(); }
});

test('a brand that just crossed the line cannot switch away before any send notices', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Fresh');
    for (let i = 0; i < 60; i++) {
      const id = t.app.db.insert(`INSERT INTO messages(brand_id, kind, to_email, status, provider, sent_at, send_after, created_at, token) VALUES(?, 'campaign', ?, 'sent', 'managed', ?, ?, ?, ?)`, x.id, `f${i}@x.test`, t.now(), t.now(), t.now(), 'fr' + i);
      if (i < 6) t.app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?, ?, 'bounce', ?)`, id, x.id, t.now());
    }
    assert.equal((await t.call('POST', `/api/admin/b/${x.id}/managed-domain`, { address: 'hi@mail.fresh.test' })).status, 400);
    assert.equal((await t.call('PATCH', `/api/admin/b/${x.id}`, { provider: 'none' })).status, 400);
    assert.equal(t.fake.domains.size, 0);
  } finally { await t.close(); }
});

test('the same report delivered twice (a retry after a restart) is counted once', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Twice');
    t.app.db.insert(`INSERT INTO messages(brand_id, kind, to_email, status, provider, provider_id, sent_at, send_after, created_at, token) VALUES(?, 'campaign', 'q@x.test', 'sent', 'managed', 'em_twice', ?, ?, ?, 'tw1')`, x.id, t.now(), t.now(), t.now());
    const payload = { type: 'email.complained', data: { email_id: 'em_twice' } };
    await t.hook(payload, { id: 'svix_a' });
    t.app._svixSeen.clear();
    await t.hook(payload, { id: 'svix_a' });
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM message_events WHERE type = 'complaint'`).n, 1);
  } finally { await t.close(); }
});

test('erasing a person keeps the count and the bounce figures, but not their address or the email', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Eraser');
    t.app.db.run('UPDATE brands SET live = 1 WHERE id = ?', x.id);
    const p = upsertProfile(t.app, x.id, { email: 'bye@x.test' }, { consent: true, source: 'test' }).profile;
    for (let i = 0; i < 60; i++) {
      const id = t.app.db.insert(`INSERT INTO messages(brand_id, profile_id, kind, to_email, subject, status, provider, sent_at, send_after, created_at, token) VALUES(?, ?, 'campaign', 'bye@x.test', 'Hi', 'sent', 'managed', ?, ?, ?, ?)`, x.id, p.id, t.now(), t.now(), t.now(), 'er' + i);
      if (i < 6) t.app.db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?, ?, 'bounce', ?)`, id, x.id, t.now());
      if (i === 7) t.app.db.run(`INSERT INTO message_events(message_id, brand_id, type, url, ts) VALUES(?, ?, 'click', 'https://shop.test/?e=bye@x.test', ?)`, id, x.id, t.now());
    }
    // An SMS in flight is not email and does not use up the email allowance.
    t.app.db.insert(`INSERT INTO messages(brand_id, kind, channel, to_email, to_phone, status, send_after, created_at, token) VALUES(?, 'campaign', 'sms', '', '+15555550100', 'sending', ?, ?, 'sms1')`, x.id, t.now(), t.now());
    assert.equal((await t.call('GET', `/api/admin/b/${x.id}/managed-domain`)).body.sent_this_month, 60);
    assert.equal((await t.call('DELETE', `/api/admin/b/${x.id}/profiles/${p.id}`)).status, 200);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE to_email = 'bye@x.test'`).n, 0);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE brand_id = ? AND status = 'sent' AND subject = ''`, x.id).n, 60);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM message_events WHERE url LIKE '%bye@%'`).n, 0);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE token LIKE 'er%' AND token NOT LIKE 'erased:%'`).n, 0);
    const st = (await t.call('GET', `/api/admin/b/${x.id}/managed-domain`)).body;
    assert.equal(st.sent_this_month, 60);
    assert.match(st.paused, /bounced/);
  } finally { await t.close(); }
});

test("switching to the shared address keeps the brand's old report secret for mail already sent", async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Switcher');
    t.app.db.run('UPDATE brands SET provider = ?, provider_config = ? WHERE id = ?', 'resend', t.app.secrets.encrypt({ api_key: 're_own', webhook_secret: 'whsec_old' }), x.id);
    assert.equal((await t.call('POST', `/api/admin/b/${x.id}/managed-shared`, {})).status, 200);
    const cfg = t.app.secrets.decrypt(t.app.db.get('SELECT provider_config FROM brands WHERE id = ?', x.id).provider_config);
    assert.equal(cfg.shared, true);
    assert.equal(cfg.webhook_secret, 'whsec_old');
    assert.equal(cfg.api_key, undefined);
  } finally { await t.close(); }
});

test('a stale Remove does not disconnect a brand that has since moved to its own sending service', async () => {
  const t = await setup({ shared: 'send.oye.test' });
  try {
    const x = await newBrand(t, 'Stale');
    t.app.db.run(`UPDATE brands SET provider = 'resend', provider_config = ? WHERE id = ?`, t.app.secrets.encrypt({ api_key: 're_own' }), x.id);
    assert.equal((await t.call('DELETE', `/api/admin/b/${x.id}/managed-domain`)).status, 409);
    assert.equal(t.app.db.get('SELECT provider FROM brands WHERE id = ?', x.id).provider, 'resend');
  } finally { await t.close(); }
});
