import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { cleanShop, queryHmacOk, tickShopify } from '../server/shopify.js';
import { RECIPES } from '../server/recipes.js';
import { cleanSteps, tickFlows } from '../server/flows.js';
import { upsertProfile } from '../server/audience.js';

const SHOP = 'candle-shop.myshopify.com';
const CLIENT_ID = 'client_abc12345';
const SECRET = 'shpss_test_secret_value';

// A stand-in for one Shopify store: OAuth token endpoint and the Admin GraphQL API.
async function fakeShopify() {
  const s = { access: '', refresh: '', grants: [], subs: [], gqlCalls: 0, customers: [], refreshes: 0 };
  let n = 0;
  const issue = () => { n++; s.access = 'shpat_' + n; s.refresh = 'shprt_' + n; return { access_token: s.access, scope: s.scope || 'read_customers,read_orders', expires_in: 3600, refresh_token: s.refresh, refresh_token_expires_in: 7776000 }; };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.method === 'POST' && req.url === '/admin/oauth/access_token') {
        const f = Object.fromEntries(new URLSearchParams(raw));
        s.grants.push(f);
        if (f.client_id !== CLIENT_ID || f.client_secret !== SECRET) return send(400, { error: 'invalid_client' });
        if (f.grant_type === 'refresh_token') { if (f.refresh_token !== s.refresh) return send(401, { error: 'invalid_request' }); s.refreshes++; return send(200, issue()); }
        if (f.code !== 'good-code') return send(400, { error: 'invalid_request' });
        return send(200, issue());
      }
      if (req.method === 'POST' && req.url === '/admin/api/2026-10/graphql.json') {
        if (req.headers['x-shopify-access-token'] !== s.access) return send(401, { errors: 'Invalid API key or access token' });
        s.gqlCalls++;
        const { query, variables } = JSON.parse(raw);
        if (query.includes('webhookSubscriptionCreate') && s.failCreate) return send(200, { data: { webhookSubscriptionCreate: { userErrors: [{ field: ['topic'], message: 'Access denied' }], webhookSubscription: null } } });
        if (query.includes('webhookSubscriptionCreate')) { s.subs.push({ topic: variables.topic, uri: variables.sub.uri }); return send(200, { data: { webhookSubscriptionCreate: { userErrors: [], webhookSubscription: { id: 'gid://x/' + s.subs.length } } } }); }
        if (query.includes('webhookSubscriptions(')) return send(200, { data: { webhookSubscriptions: { nodes: s.subs.map((x, i) => ({ id: 'gid://x/' + i, ...x })) } } });
        if (query.includes('products(')) {
          const start = variables.after ? Number(variables.after) : 0;
          const nodes = (s.products || []).slice(start, start + 2);
          const end = start + nodes.length;
          return send(200, { data: { products: { nodes, pageInfo: { hasNextPage: end < (s.products || []).length, endCursor: String(end) } } } });
        }
        if (query.includes('orders(')) {
          s.orderQuery = variables.q;
          return send(200, { data: { orders: { nodes: s.orders || [], pageInfo: { hasNextPage: false, endCursor: null } } } });
        }
        if (query.includes('customers(')) {
          const start = variables.after ? Number(variables.after) : 0;
          if (s.failAt != null && start === s.failAt) { s.failAt = null; return send(500, { errors: 'Internal error' }); }
          const nodes = s.customers.slice(start, start + 2);
          const end = start + nodes.length;
          return send(200, { data: { customers: { nodes, pageInfo: { hasNextPage: end < s.customers.length, endCursor: String(end) } } } });
        }
      }
      send(404, {});
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { ...s, state: s, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

async function setup() {
  const fake = await fakeShopify();
  let clock = Date.UTC(2026, 11, 4, 15);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', trustProxy: false, managed: null, shopifyBase: fake.url, shopifyWaitMs: 1 };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const { app } = inst;
  const brand = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('candle','Candle','Candle','hi@candle.test','1 Main St','none',0,'pk_candle',600,?)`, clock);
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
  const signQuery = (params, secret = SECRET) => {
    const q = new URLSearchParams(params);
    const msg = [...q.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
    q.set('hmac', crypto.createHmac('sha256', secret).update(msg).digest('hex'));
    return q.toString();
  };
  const hook = (topic, payload, { secret = SECRET, shop = SHOP, id = crypto.randomUUID() } = {}) => {
    const raw = JSON.stringify(payload);
    const sig = crypto.createHmac('sha256', secret).update(raw).digest('base64');
    return fetch(base + '/hooks/shopify/pk_candle', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Hmac-Sha256': sig, 'X-Shopify-Topic': topic, 'X-Shopify-Shop-Domain': shop, 'X-Shopify-Webhook-Id': id }, body: raw });
  };
  const B = `/api/admin/b/${brand}`;
  const waitFor = async (fn) => { for (let i = 0; i < 200; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error('timed out'); };
  // Save the keys, then come back from Shopify as if the owner approved.
  const connect = async () => {
    const saved = await call('POST', `${B}/shopify`, { shop: 'candle-shop', client_id: CLIENT_ID, client_secret: SECRET });
    assert.equal(saved.status, 200);
    const state = new URL(saved.body.authorize_url).searchParams.get('state');
    const r = await fetch(`${base}/shopify/callback?${signQuery({ code: 'good-code', shop: SHOP, state, timestamp: String(Math.floor(clock / 1000)) })}`, { redirect: 'manual' });
    return { saved, res: r, state };
  };
  const close = async () => { await inst.stop().catch(() => {}); await fake.close(); };
  return { app, fake: fake.state, call, hook, connect, signQuery, waitFor, close, brand, B, base, advance: (ms) => { clock += ms; } };
}

const customer = (i, state = 'SUBSCRIBED') => ({ id: `gid://shopify/Customer/${i}`, firstName: 'C' + i, lastName: 'L', tags: ['vip'], numberOfOrders: String(i), amountSpent: { amount: '12.50' }, defaultEmailAddress: { emailAddress: `c${i}@example.com`, marketingState: state } });

test('cleanShop accepts the ways people write a store address and nothing else', () => {
  assert.equal(cleanShop('candle-shop'), SHOP);
  assert.equal(cleanShop('https://Candle-Shop.myshopify.com/admin'), SHOP);
  assert.equal(cleanShop('admin.shopify.com/store/candle-shop/orders'), SHOP);
  assert.equal(cleanShop('evil.com'), '');
  assert.equal(cleanShop('candle-shop.myshopify.com.evil.com'), '');
  assert.equal(cleanShop(''), '');
});

test('queryHmacOk checks Shopify\'s signed query string', () => {
  const q = new URLSearchParams({ shop: SHOP, timestamp: '1', code: 'x' });
  const msg = 'code=x&shop=' + SHOP + '&timestamp=1';
  q.set('hmac', crypto.createHmac('sha256', SECRET).update(msg).digest('hex'));
  assert.equal(queryHmacOk(q, SECRET), true);
  assert.equal(queryHmacOk(q, 'other'), false);
  q.set('shop', 'x.myshopify.com');
  assert.equal(queryHmacOk(q, SECRET), false);
});

test('connecting: tokens are asked for as expiring, updates are subscribed, customers come in without starting automations', async () => {
  const t = await setup();
  try {
    t.fake.customers = [customer(1), customer(2, 'UNSUBSCRIBED'), customer(3, 'NOT_SUBSCRIBED'), { ...customer(4), defaultEmailAddress: null }, customer(5)];
    // A welcome series on the Shopify list must not fire for people who were already customers.
    const { res, saved } = await t.connect();
    const u = new URL(saved.body.authorize_url);
    assert.equal(u.host, SHOP);
    assert.equal(u.searchParams.get('redirect_uri'), 'https://mail.example.test/shopify/callback');
    assert.equal(u.searchParams.get('scope'), 'read_customers,read_orders,read_products');
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /#\/b\/\d+\/settings\/shopify$/);
    assert.equal(t.fake.grants[0].expiring, '1');
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    assert.deepEqual(t.fake.subs.map((s) => s.topic).sort(), ['APP_UNINSTALLED', 'CHECKOUTS_CREATE', 'CHECKOUTS_UPDATE', 'CUSTOMERS_CREATE', 'CUSTOMERS_EMAIL_MARKETING_CONSENT_UPDATE', 'CUSTOMERS_UPDATE', 'ORDERS_CREATE']);
    assert.ok(t.fake.subs.every((s) => s.uri === 'https://mail.example.test/hooks/shopify/pk_candle'));
    const people = Object.fromEntries(t.app.db.all('SELECT email, status, props FROM profiles').map((p) => [p.email, p]));
    assert.equal(Object.keys(people).length, 4);
    assert.equal(people['c1@example.com'].status, 'subscribed');
    assert.equal(people['c2@example.com'].status, 'unsubscribed');
    assert.equal(people['c3@example.com'].status, 'none');
    assert.deepEqual(JSON.parse(people['c1@example.com'].props), { shopify_customer_id: '1', orders_count: 1, total_spent: 12.5, shopify_tags: 'vip' });
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM flow_runs').n, 0);
    const out = (await t.call('GET', `${t.B}/shopify`)).body;
    assert.equal(out.store.status, 'connected');
    assert.equal(out.store.people, 4);
    assert.ok(!JSON.stringify(out).includes(SECRET) && !JSON.stringify(out).includes('shpat_') && !JSON.stringify(out).includes('shprt_'));
    // Connecting again does not subscribe twice.
    await t.call('POST', `${t.B}/shopify/sync`);
    await t.waitFor(() => !JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).running);
    const again = await t.connect();
    assert.equal(again.res.status, 302);
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    assert.equal(t.fake.subs.length, 7);
    // The recipe picker knows orders and carts now arrive on their own.
    const recipes = (await t.call('GET', `${t.B}/flows`)).body.recipes;
    assert.equal(recipes.find((r) => r.key === 'abandoned').needs_site, false);
    assert.equal(recipes.find((r) => r.key === 'winback').needs_site, true);
  } finally { await t.close(); }
});

test('a callback that is unsigned, forged, replayed or for another store is turned away', async () => {
  const t = await setup();
  try {
    const saved = await t.call('POST', `${t.B}/shopify`, { shop: SHOP, client_id: CLIENT_ID, client_secret: SECRET });
    const state = new URL(saved.body.authorize_url).searchParams.get('state');
    const p = { code: 'good-code', shop: SHOP, state, timestamp: '1' };
    assert.equal((await fetch(`${t.base}/shopify/callback?${t.signQuery(p, 'wrong-secret')}`, { redirect: 'manual' })).status, 400);
    assert.equal((await fetch(`${t.base}/shopify/callback?${t.signQuery({ ...p, state: 'guess' })}`, { redirect: 'manual' })).status, 400);
    assert.equal((await fetch(`${t.base}/shopify/callback?${t.signQuery({ ...p, shop: 'other.myshopify.com' })}`, { redirect: 'manual' })).status, 400);
    assert.equal(t.fake.grants.length, 0);
    assert.equal((await fetch(`${t.base}/shopify/callback?${t.signQuery(p)}`, { redirect: 'manual' })).status, 302);
    // The state is used up.
    assert.equal((await fetch(`${t.base}/shopify/callback?${t.signQuery(p)}`, { redirect: 'manual' })).status, 400);
    // An expired state is refused.
    const s2 = new URL((await t.call('POST', `${t.B}/shopify`, { shop: SHOP, client_id: CLIENT_ID, client_secret: '' })).body.authorize_url).searchParams.get('state');
    t.advance(16 * 60e3);
    assert.equal((await fetch(`${t.base}/shopify/callback?${t.signQuery({ ...p, state: s2 })}`, { redirect: 'manual' })).status, 400);
    // Another brand cannot claim the same store.
    const other = t.app.db.insert(`INSERT INTO brands(slug, name, public_key, created_at) VALUES('o','O','pk_o',1)`);
    assert.equal((await t.call('POST', `/api/admin/b/${other}/shopify`, { shop: SHOP, client_id: CLIENT_ID, client_secret: SECRET })).status, 409);
    assert.equal((await t.call('POST', `${t.B}/shopify`, { shop: 'evil.com', client_id: CLIENT_ID, client_secret: SECRET })).status, 400);
  } finally { await t.close(); }
});

test('the App URL checks Shopify\'s signature, then sends the owner on to approve', async () => {
  const t = await setup();
  try {
    await t.call('POST', `${t.B}/shopify`, { shop: SHOP, client_id: CLIENT_ID, client_secret: SECRET });
    const ok = await fetch(`${t.base}/shopify/start?${t.signQuery({ shop: SHOP, timestamp: '1', host: 'abc' })}`, { redirect: 'manual' });
    assert.equal(ok.status, 302);
    assert.match(ok.headers.get('location'), /^https:\/\/candle-shop\.myshopify\.com\/admin\/oauth\/authorize\?/);
    assert.equal((await fetch(`${t.base}/shopify/start?${t.signQuery({ shop: SHOP, timestamp: '1' }, 'nope')}`, { redirect: 'manual' })).status, 400);
    assert.equal((await fetch(`${t.base}/shopify/start?shop=unknown.myshopify.com`, { redirect: 'manual' })).status, 404);
  } finally { await t.close(); }
});

test('checkouts and orders become events: the abandoned checkout reminder starts, then stops when they order', async () => {
  const t = await setup();
  try {
    await t.connect();
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    const r = RECIPES.find((x) => x.key === 'abandoned').build();
    const flowId = t.app.db.insert(`INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?, 'live', ?,?,?,?,?,1,1)`,
      t.brand, r.name, r.kind, JSON.stringify(r.trigger), r.reentry, r.exit_event, JSON.stringify(cleanSteps(r.steps)));

    assert.equal((await t.hook('checkouts/create', { token: 'ck1', email: 'buyer@example.com' }, { secret: 'wrong' })).status, 401);
    assert.equal((await t.hook('checkouts/create', { token: 'ck1', email: 'buyer@example.com' }, { shop: 'other.myshopify.com' })).status, 401);
    // Shopify always sends an id; a signed body with none is a copy someone is replaying.
    assert.equal((await t.hook('checkouts/create', { token: 'ck1', email: 'buyer@example.com' }, { id: '' })).status, 400);
    // No email yet: nothing to do. Then the email arrives on an update.
    assert.equal((await (await t.hook('checkouts/create', { token: 'ck1', line_items: [] })).json()).did, 'no email yet');
    const checkout = { token: 'ck1', email: 'Buyer@Example.com', abandoned_checkout_url: 'https://candle-shop.myshopify.com/checkouts/ck1/recover', total_price: '42.00', currency: 'USD', buyer_accepts_marketing: true,
      customer: { id: 77, first_name: 'Bea', email: 'buyer@example.com', email_marketing_consent: { state: 'subscribed' } }, line_items: [{ title: 'Fig candle', quantity: 2 }, { title: 'Wick trimmer', quantity: 1 }] };
    assert.equal((await t.hook('checkouts/update', checkout, { id: 'w1' })).status, 200);
    assert.equal((await (await t.hook('checkouts/update', checkout, { id: 'w1' })).json()).repeat, true);
    await t.hook('checkouts/update', checkout, { id: 'w2' });
    const ev = t.app.db.all(`SELECT * FROM events WHERE name = 'Started Checkout'`);
    assert.equal(ev.length, 1);
    assert.deepEqual(JSON.parse(ev[0].props), { checkout_url: checkout.abandoned_checkout_url, total: 42, currency: 'USD', items: '2 x Fig candle, Wick trimmer', item_count: 3,
      lines: [{ product_id: '', variant_id: '', title: 'Fig candle', quantity: 2, price: null }, { product_id: '', variant_id: '', title: 'Wick trimmer', quantity: 1, price: null }], source: 'shopify', cart_at: 0 });
    const p = t.app.db.get(`SELECT * FROM profiles WHERE email = 'buyer@example.com'`);
    assert.equal(p.status, 'subscribed');
    assert.equal(p.first_name, 'Bea');
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM flow_runs WHERE flow_id = ?', flowId).n, 1);

    // A completed checkout is not a new cart.
    assert.equal((await (await t.hook('checkouts/update', { ...checkout, token: 'ck2', completed_at: '2026-12-04T15:00:00Z' })).json()).did, 'completed');

    // They order ten minutes later: the reminder never goes.
    t.advance(10 * 60e3);
    const order = { id: 9001, name: '#1001', email: 'buyer@example.com', total_price: '42.00', currency: 'USD', created_at: new Date(Date.UTC(2026, 11, 4, 15, 10)).toISOString(), customer: checkout.customer, line_items: checkout.line_items };
    assert.equal((await t.hook('orders/create', order)).status, 200);
    await t.hook('orders/create', order);
    const orders = t.app.db.all(`SELECT * FROM events WHERE name = 'Placed Order'`);
    assert.equal(orders.length, 1);
    assert.equal(orders[0].value, 42);
    t.advance(61 * 60e3);
    tickFlows(t.app);
    const run = t.app.db.get('SELECT * FROM flow_runs WHERE flow_id = ?', flowId);
    assert.equal(run.status, 'exited');
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM messages').n, 0);

    // Someone who never agreed to marketing gets their event recorded, but no reminder.
    await t.hook('checkouts/update', { token: 'ck3', email: 'quiet@example.com', buyer_accepts_marketing: false });
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'quiet@example.com'`).status, 'none');
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM flow_runs WHERE flow_id = ?', flowId).n, 1);

    // A guest checkout fills in over several updates: the email first, then the cart link and a shipping name.
    // The one event and the reminder already under way both pick up the link; the name comes from the shipping address.
    await t.hook('checkouts/update', { token: 'ck4', email: 'guest@example.com', buyer_accepts_marketing: true, total_price: '9.00', currency: 'USD', line_items: [{ title: 'Cart candle', quantity: 1 }] });
    const started = t.app.db.get(`SELECT * FROM events WHERE name = 'Started Checkout' AND dedupe_key = 'shopify:checkout:ck4'`);
    // No recovery link yet, and a line without a variant id: the plain store cart page stands in.
    assert.equal(JSON.parse(started.props).checkout_url, 'https://candle-shop.myshopify.com/cart');
    const later = { token: 'ck4', email: 'guest@example.com', buyer_accepts_marketing: true, abandoned_checkout_url: 'https://candle-shop.myshopify.com/checkouts/ck4/recover',
      total_price: '9.00', currency: 'USD', shipping_address: { first_name: 'Gil', last_name: 'Guest' }, line_items: [{ title: 'Cart candle', quantity: 1 }] };
    assert.equal((await (await t.hook('checkouts/update', later)).json()).did, 'checkout updated');
    // The same body again under a new id is a replay (the signature covers only the body), so it is dropped.
    assert.equal((await (await t.hook('checkouts/update', later)).json()).repeat, true);
    assert.equal((await (await t.hook('checkouts/update', { ...later, note: 'resent' })).json()).did, 'checkout seen');
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM events WHERE dedupe_key = 'shopify:checkout:ck4'`).n, 1);
    assert.equal(JSON.parse(t.app.db.get('SELECT props FROM events WHERE id = ?', started.id).props).checkout_url, later.abandoned_checkout_url);
    const guest = t.app.db.get(`SELECT * FROM profiles WHERE email = 'guest@example.com'`);
    assert.equal(guest.first_name, 'Gil');
    assert.equal(guest.last_name, 'Guest');
    assert.equal(guest.status, 'subscribed');
    const guestRun = t.app.db.get('SELECT * FROM flow_runs WHERE flow_id = ? AND profile_id = ?', flowId, guest.id);
    assert.equal(JSON.parse(guestRun.context).event.checkout_url, later.abandoned_checkout_url);
    // A gift shipped to someone else does not rename a buyer we already know.
    await t.hook('checkouts/update', { token: 'ck5', email: 'guest@example.com', shipping_address: { first_name: 'Rita', last_name: 'Recipient' } });
    assert.equal(t.app.db.get(`SELECT first_name FROM profiles WHERE email = 'guest@example.com'`).first_name, 'Gil');
    // An update with less in it does not wipe what is already there.
    await t.hook('checkouts/update', { token: 'ck4', email: 'guest@example.com' });
    assert.equal(JSON.parse(t.app.db.get('SELECT props FROM events WHERE id = ?', started.id).props).checkout_url, later.abandoned_checkout_url);
    // With variant ids, the stand-in refills the cart with the same items; a stray quantity falls back to the plain cart.
    await t.hook('checkouts/update', { token: 'ck6', email: 'refill@example.com', line_items: [{ title: 'Fig candle', variant_id: 4411, quantity: 2 }, { title: 'Wick trimmer', variant_id: 4412, quantity: 1 }] });
    assert.equal(JSON.parse(t.app.db.get(`SELECT props FROM events WHERE dedupe_key = 'shopify:checkout:ck6'`).props).checkout_url, 'https://candle-shop.myshopify.com/cart/4411:2,4412:1');
    await t.hook('checkouts/update', { token: 'ck7', email: 'refill@example.com', line_items: [{ title: 'Fig candle', variant_id: 4411, quantity: 0 }] });
    assert.equal(JSON.parse(t.app.db.get(`SELECT props FROM events WHERE dedupe_key = 'shopify:checkout:ck7'`).props).checkout_url, 'https://candle-shop.myshopify.com/cart');
    // A later update with the full item list, or changed quantities, refreshes the stand-in.
    const ck6 = () => JSON.parse(t.app.db.get(`SELECT props FROM events WHERE dedupe_key = 'shopify:checkout:ck6'`).props);
    await t.hook('checkouts/update', { token: 'ck6', email: 'refill@example.com', updated_at: '2026-12-04T10:05:00Z', line_items: [{ title: 'Fig candle', variant_id: 4411, quantity: 3 }] });
    assert.equal(ck6().checkout_url, 'https://candle-shop.myshopify.com/cart/4411:3');
    assert.equal(ck6().items, '3 x Fig candle');
    assert.equal(ck6().item_count, 3);
    // An older update delivered late does not put the old cart back.
    await t.hook('checkouts/update', { token: 'ck6', email: 'refill@example.com', updated_at: '2026-12-04T10:01:00Z', line_items: [{ title: 'Fig candle', variant_id: 4411, quantity: 1 }] });
    assert.equal(ck6().checkout_url, 'https://candle-shop.myshopify.com/cart/4411:3');
    // An update with no items keeps the link it has.
    await t.hook('checkouts/update', { token: 'ck6', email: 'refill@example.com' });
    assert.equal(ck6().checkout_url, 'https://candle-shop.myshopify.com/cart/4411:3');
    // An emptied cart links to the plain cart page and lists nothing.
    await t.hook('checkouts/update', { token: 'ck6', email: 'refill@example.com', updated_at: '2026-12-04T10:09:00Z', line_items: [] });
    assert.equal(ck6().checkout_url, 'https://candle-shop.myshopify.com/cart');
    assert.equal(ck6().item_count, 0);
    // Personalized or subscription items can't ride in the link, so the plain cart page is used.
    await t.hook('checkouts/update', { token: 'ck8', email: 'refill@example.com', line_items: [{ title: 'Name candle', variant_id: 4413, quantity: 1, properties: [{ name: 'Engraving', value: 'Mo' }] }] });
    assert.equal(JSON.parse(t.app.db.get(`SELECT props FROM events WHERE dedupe_key = 'shopify:checkout:ck8'`).props).checkout_url, 'https://candle-shop.myshopify.com/cart');
    await t.hook('checkouts/update', { token: 'ck9', email: 'refill@example.com', line_items: [{ title: 'Candle club', variant_id: 4414, quantity: 1, selling_plan_allocation: { selling_plan: { id: 7 } } }] });
    assert.equal(JSON.parse(t.app.db.get(`SELECT props FROM events WHERE dedupe_key = 'shopify:checkout:ck9'`).props).checkout_url, 'https://candle-shop.myshopify.com/cart');
  } finally { await t.close(); }
});

test('an hour-old token is renewed before use, and the new refresh token replaces the old one', async () => {
  const t = await setup();
  try {
    await t.connect();
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    const first = t.fake.refresh;
    t.advance(2 * 3600e3);
    assert.equal((await t.call('POST', `${t.B}/shopify/sync`)).status, 200);
    await t.waitFor(() => t.fake.refreshes === 1);
    await t.waitFor(() => t.app.secrets.decrypt(t.app.db.get('SELECT config FROM shopify_stores').config).refresh_token === t.fake.refresh);
    assert.equal(t.fake.grants.at(-1).refresh_token, first);
    const saved = t.app.secrets.decrypt(t.app.db.get('SELECT config FROM shopify_stores').config);
    assert.equal(saved.refresh_token, t.fake.refresh);
    assert.notEqual(saved.refresh_token, first);
  } finally { await t.close(); }
});

test('removing the app in Shopify disconnects; later updates are ignored', async () => {
  const t = await setup();
  try {
    await t.connect();
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    await t.hook('app/uninstalled', { id: 1 });
    const r = t.app.db.get('SELECT * FROM shopify_stores');
    assert.equal(r.status, 'disconnected');
    assert.equal(t.app.secrets.decrypt(r.config).access_token, '');
    assert.equal((await (await t.hook('customers/create', { id: 5, email: 'late@example.com' })).json()).ignored, true);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM profiles WHERE email = 'late@example.com'`).n, 0);
    assert.equal((await t.call('DELETE', `${t.B}/shopify`)).status, 200);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM shopify_stores').n, 0);
  } finally { await t.close(); }
});

test('consent: Shopify opt-outs arrive on their own topic, pending is not a yes, and an email change does not leave the old address subscribed', async () => {
  const t = await setup();
  try {
    t.fake.customers = [customer(1)];
    await t.connect();
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    assert.ok(t.fake.subs.some((s) => s.topic === 'CUSTOMERS_EMAIL_MARKETING_CONSENT_UPDATE'));
    await t.hook('customers_email_marketing_consent/update', { customer_id: 1, email_address: 'c1@example.com', email_marketing_consent: { state: 'unsubscribed' } });
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'c1@example.com'`).status, 'unsubscribed');
    // Ticked the box, but double opt-in is not finished.
    // Checkout payloads carry only the tick box; Shopify's own "pending" arrives after and takes that yes back.
    await t.hook('checkouts/update', { token: 'p1', email: 'pending@example.com', buyer_accepts_marketing: true, customer: { id: 50, email: 'pending@example.com' } });
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'pending@example.com'`).status, 'subscribed');
    await t.hook('customers_email_marketing_consent/update', { customer_id: 50, email_address: 'pending@example.com', email_marketing_consent: { state: 'pending' } });
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'pending@example.com'`).status, 'none');
    // A yes from a signup form is not undone that way.
    upsertProfile(t.app, t.brand, { email: 'form@example.com' }, { consent: true, source: 'Signup form' });
    await t.hook('customers_email_marketing_consent/update', { customer_id: 51, email_address: 'form@example.com', email_marketing_consent: { state: 'not_subscribed' } });
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'form@example.com'`).status, 'subscribed');
    // Same customer, new address: the record moves instead of leaving a subscribed copy behind.
    await t.hook('customers/create', { id: 60, email: 'old@example.com', email_marketing_consent: { state: 'subscribed' } });
    await t.hook('customers/update', { id: 60, email: 'new@example.com', email_marketing_consent: { state: 'subscribed' } });
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM profiles WHERE email = 'old@example.com'`).n, 0);
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'new@example.com'`).status, 'subscribed');
    // Moving onto an address that already has a record: the customer id ends up on one record only.
    await t.hook('customers/create', { id: 63, email: 'first@example.com', email_marketing_consent: { state: 'subscribed' } });
    await t.hook('customers/update', { id: 63, email: 'new@example.com', email_marketing_consent: { state: 'subscribed' } });
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM profiles WHERE json_extract(props, '$.shopify_customer_id') = '63'`).n, 1);
    // A move to an address whose opt-in is still pending does not carry the old yes over.
    await t.hook('customers/create', { id: 61, email: 'was@example.com', email_marketing_consent: { state: 'subscribed' } });
    await t.hook('customers/update', { id: 61, email: 'now@example.com', email_marketing_consent: { state: 'pending' } });
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'now@example.com'`).status, 'none');
    // An order under a different email than the customer's: the customer's yes and id stay with the customer.
    await t.hook('customers/create', { id: 62, email: 'owner@example.com', email_marketing_consent: { state: 'subscribed' } });
    await t.hook('orders/create', { id: 70, email: 'gift@example.com', total_price: '5', customer: { id: 62, email: 'owner@example.com', email_marketing_consent: { state: 'subscribed' } } });
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'gift@example.com'`).status, 'none');
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'owner@example.com'`).status, 'subscribed');
  } finally { await t.close(); }
});

test('a checkout that arrives after its order does not start a reminder; a big order is accepted and counted in full', async () => {
  const t = await setup();
  try {
    await t.connect();
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    const r = RECIPES.find((x) => x.key === 'abandoned').build();
    t.app.db.insert(`INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?, 'live', ?,?,?,?,?,1,1)`,
      t.brand, r.name, r.kind, JSON.stringify(r.trigger), r.reentry, r.exit_event, JSON.stringify(cleanSteps(r.steps)));
    const lines = Array.from({ length: 1700 }, (_, i) => ({ title: 'Candle number ' + i + ' '.repeat(600), quantity: 1 }));
    assert.ok(JSON.stringify(lines).length > 1024 * 1024);
    const res = await t.hook('orders/create', { id: 5, checkout_token: 'late1', email: 'fast@example.com', total_price: '10', customer: { id: 9, email: 'fast@example.com', email_marketing_consent: { state: 'subscribed' } }, line_items: lines });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(t.app.db.get(`SELECT props FROM events WHERE name = 'Placed Order'`).props).item_count, 1700);
    assert.equal((await (await t.hook('checkouts/create', { token: 'late1', email: 'fast@example.com', customer: { id: 9, email: 'fast@example.com', email_marketing_consent: { state: 'subscribed' } } })).json()).did, 'already ordered');
    // Checkout under one email, order under another: the reminder for the checkout still stops.
    await t.hook('checkouts/update', { token: 'swap1', email: 'carta@example.com', buyer_accepts_marketing: true });
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM flow_runs WHERE status = 'active'`).n, 1);
    await t.hook('orders/create', { id: 7, checkout_token: 'swap1', email: 'orderb@example.com', total_price: '8' });
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM flow_runs WHERE status = 'active'`).n, 0);
    // The order went in under another email: its checkout token still matches.
    await t.hook('orders/create', { id: 6, checkout_token: 'other1', email: 'billing@example.com', total_price: '3' });
    assert.equal((await (await t.hook('checkouts/update', { token: 'other1', email: 'cart@example.com', created_at: new Date(Date.now() - 864e5).toISOString() })).json()).did, 'already ordered');
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM flow_runs WHERE status = 'active'`).n, 0);
    // A paid checkout stops its reminder even when the order itself is late (Shopify retries for two days).
    await t.hook('checkouts/update', { token: 'paid1', email: 'payer@example.com', buyer_accepts_marketing: true });
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM flow_runs WHERE status = 'active'`).n, 1);
    assert.equal((await (await t.hook('checkouts/update', { token: 'paid1', email: 'payer@example.com', completed_at: new Date().toISOString() })).json()).did, 'completed');
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM flow_runs WHERE status = 'active'`).n, 0);
    // A late "paid" for an old checkout does not stop the reminder for a newer cart.
    await t.hook('checkouts/update', { token: 'old1', email: 'two@example.com', buyer_accepts_marketing: true });
    t.app.db.run(`UPDATE flow_runs SET status = 'exited' WHERE status = 'active'`);
    t.advance(3600e3);
    await t.hook('checkouts/update', { token: 'new1', email: 'two@example.com', buyer_accepts_marketing: true });
    await t.hook('checkouts/update', { token: 'old1', email: 'two@example.com', completed_at: new Date().toISOString() });
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM flow_runs WHERE status = 'active'`).n, 1);
    t.app.db.run(`UPDATE flow_runs SET status = 'exited' WHERE status = 'active'`);
    // Paid before the checkout's first email-bearing update arrived: no reminder starts later.
    await t.hook('checkouts/update', { token: 'early1', email: 'early@example.com', completed_at: new Date().toISOString() });
    assert.equal((await (await t.hook('checkouts/update', { token: 'early1', email: 'early@example.com', buyer_accepts_marketing: true })).json()).did, 'already ordered');
  } finally { await t.close(); }
});

test('an import that fails part-way picks up from where it stopped on the next hourly check', async () => {
  const t = await setup();
  try {
    t.fake.customers = [1, 2, 3, 4, 5, 6].map((i) => customer(i));
    t.fake.failAt = 4;
    await t.connect();
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).error);
    const s = JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync);
    assert.equal(s.running, true); assert.equal(s.done, 4); assert.equal(s.cursor, '4');
    t.advance(3600e3 + 1); tickShopify(t.app);
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    assert.equal(JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).done, 6);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM profiles').n, 6);
  } finally { await t.close(); }
});

test('if Shopify refuses the update subscriptions, the store says so and the hourly check sets them up later', async () => {
  const t = await setup();
  try {
    t.fake.customers = [customer(1)];
    t.fake.failCreate = true;
    await t.connect();
    await t.waitFor(() => t.app.db.get('SELECT error FROM shopify_stores').error.startsWith('Updates from Shopify are not set up yet'));
    assert.equal(JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).hooks_ok, false);
    // No import yet either: it waits until updates are flowing.
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM profiles').n, 0);
    t.fake.failCreate = false;
    tickShopify(t.app);
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    assert.equal(JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).hooks_ok, true);
    assert.equal(t.fake.subs.length, 7);
    assert.equal(t.app.db.get('SELECT error FROM shopify_stores').error, '');
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM profiles').n, 1);
  } finally { await t.close(); }
});

test('updates keep being recorded while the connection waits to be renewed', async () => {
  const t = await setup();
  try {
    await t.connect();
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    t.app.db.run(`UPDATE shopify_stores SET status = 'error'`);
    await t.hook('orders/create', { id: 77, email: 'during@example.com', total_price: '5' });
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM events WHERE name = 'Placed Order'`).n, 1);
  } finally { await t.close(); }
});

// ---- products ----
const product = (i, over = {}) => ({ id: `gid://shopify/Product/${i}`, title: 'Candle ' + i, handle: 'candle-' + i, status: 'ACTIVE', onlineStoreUrl: `https://candle.test/products/candle-${i}`, publishedAt: '2026-01-01T00:00:00Z',
  featuredMedia: { preview: { image: { url: `https://cdn.shopify.test/c${i}.jpg` } } }, priceRangeV2: { minVariantPrice: { amount: String(10 + i), currencyCode: 'USD' } }, ...over });

test('products: a store with the products scope brings in its catalog and last month\'s best sellers', async () => {
  const t = await setup();
  try {
    t.fake.scope = 'read_customers,read_orders,read_products';
    t.fake.products = [product(1), product(2), product(3, { status: 'DRAFT' })];
    t.fake.orders = [{ lineItems: { nodes: [{ quantity: 1, product: { id: 'gid://shopify/Product/1' } }, { quantity: 3, product: { id: 'gid://shopify/Product/2' } }] } }];
    await t.connect();
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).products_at);
    // Product updates are subscribed too, and "variant back in stock".
    assert.equal(t.fake.subs.length, 11);
    assert.ok(t.fake.subs.some((x) => (x.topic || x) === 'VARIANTS_IN_STOCK' || JSON.stringify(x).includes('VARIANTS_IN_STOCK')));
    const rows = t.app.db.all('SELECT * FROM products ORDER BY product_id');
    assert.deepEqual(rows.map((r) => [r.product_id, r.status, r.sold_30d]), [['1', 'active', 1], ['2', 'active', 3], ['3', 'hidden', 0]]);
    assert.equal(rows[0].image, 'https://cdn.shopify.test/c1.jpg');
    assert.equal(rows[0].currency, 'USD');
    assert.match(t.fake.orderQuery, /^created_at:>=2026-11-04$/);
    // Live updates: a change, then a delete.
    await t.hook('products/update', { id: 2, title: 'Big candle', handle: 'big-candle', status: 'active', published_at: '2026-01-01', updated_at: '2026-12-04T15:00:00Z', image: { src: 'https://cdn.shopify.test/big.jpg' }, variants: [{ price: '30.00' }, { price: '25.00' }] });
    const big = t.app.db.get(`SELECT * FROM products WHERE product_id = '2'`);
    assert.equal(big.title, 'Big candle'); assert.equal(big.price, 25); assert.equal(big.image, 'https://cdn.shopify.test/big.jpg'); assert.equal(big.currency, 'USD');
    // An update that arrives late (older than what is stored) changes nothing.
    await t.hook('products/update', { id: 2, title: 'Old name', handle: 'big-candle', status: 'draft', updated_at: '2020-01-01T00:00:00Z', variants: [{ price: '1.00' }] });
    assert.equal(t.app.db.get(`SELECT title FROM products WHERE product_id = '2'`).title, 'Big candle');
    await t.hook('products/delete', { id: 1 });
    assert.equal(t.app.db.get(`SELECT status FROM products WHERE product_id = '1'`).status, 'deleted');
    // A late update cannot bring a deleted product back.
    await t.hook('products/update', { id: 1, title: 'Back', handle: 'c1', status: 'active', published_at: '2026-01-01', updated_at: '2030-01-01T00:00:00Z' });
    assert.equal(t.app.db.get(`SELECT status FROM products WHERE product_id = '1'`).status, 'deleted');
    const out = (await t.call('GET', `${t.B}/shopify`)).body.store;
    assert.equal(out.products_ok, true);
    assert.equal(out.products, 1);
  } finally { await t.close(); }
});

test('products: a store connected without the products scope keeps working and is asked to allow it', async () => {
  const t = await setup();
  try {
    await t.connect();
    await t.waitFor(() => JSON.parse(t.app.db.get('SELECT sync FROM shopify_stores').sync).finished_at);
    assert.equal(t.fake.subs.length, 7);
    assert.ok(!t.fake.subs.some((s) => s.topic.startsWith('PRODUCTS')));
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM products').n, 0);
    assert.equal((await t.call('GET', `${t.B}/shopify`)).body.store.products_ok, false);
    // Orders keep their lines for product blocks.
    await t.hook('orders/create', { id: 91, email: 'lines@example.com', total_price: '30', line_items: [{ product_id: 2, variant_id: 20, title: 'Candle 2', quantity: 2, price: '15.00' }] });
    const ev = JSON.parse(t.app.db.get(`SELECT props FROM events WHERE name = 'Placed Order'`).props);
    assert.deepEqual(ev.lines, [{ product_id: '2', variant_id: '20', title: 'Candle 2', quantity: 2, price: 15 }]);
  } finally { await t.close(); }
});
