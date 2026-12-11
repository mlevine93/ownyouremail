import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile, unsubscribe, trackEvent } from '../server/audience.js';
import { tickFlows, cleanSteps, cleanTrigger } from '../server/flows.js';
import { tickSender } from '../server/sender.js';
import { saveProduct } from '../server/products.js';
import { applyWebhook } from '../server/shopify.js';
import { restockOn, askRestock, restockFor } from '../server/restock.js';
import { siteScript } from '../server/site.js';
import { RECIPES } from '../server/recipes.js';

async function setup() {
  let clock = Date.UTC(2026, 11, 11, 15);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 's', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: ':memory:', trustProxy: false, managed: null };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const { app } = inst;
  const id = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, website, created_at) VALUES('candle','Candle','Candle','hi@candle.test','1 Main St','none',0,'pk_candle',600,'https://candle.test',?)`, clock);
  const brand = () => app.db.get('SELECT * FROM brands WHERE id = ?', id);
  app.db.run(`INSERT INTO shopify_stores(brand_id, shop, status, sync, updated_at) VALUES(?, 'candle-shop.myshopify.com', 'connected', '{"hooks_ok":true,"instock_hook":true}', ?)`, id, clock);
  saveProduct(app, id, { product_id: '7', title: 'Fig candle', url: 'https://candle.test/products/fig', image: 'https://cdn.test/fig.jpg', price: 30, source: 'shopify' });
  const r = RECIPES.find((x) => x.key === 'back-in-stock').build();
  const flowId = app.db.insert('INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, steps, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    id, r.name, 'draft', r.kind, JSON.stringify(cleanTrigger(r.trigger)), r.reentry, JSON.stringify(cleanSteps(r.steps)), clock, clock);
  const goLive = () => app.db.run(`UPDATE flows SET status = 'live' WHERE id = ?`, flowId);
  const { port } = await inst.start();
  const post = async (body) => { const res = await fetch(`http://127.0.0.1:${port}/api/v1/restock/pk_candle`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  const run = async () => { tickFlows(app); await tickSender(app); };
  const mail = () => app.db.all(`SELECT to_email, status, reason, subject FROM messages WHERE kind = 'flow' ORDER BY id`);
  return { app, id, brand, goLive, post, run, mail, advance: (ms) => { clock += ms; }, close: () => inst.stop?.() };
}

test('back in stock: off until the automation is live, then the button and the request work', async () => {
  const s = await setup();
  try {
    assert.equal(restockOn(s.app, s.brand()), false);
    // Not until Shopify has agreed to send "back in stock" updates, either.
    s.app.db.run(`UPDATE shopify_stores SET sync = '{}'`); s.goLive();
    assert.equal(restockOn(s.app, s.brand()), false);
    s.app.db.run(`UPDATE shopify_stores SET sync = '{"instock_hook":true}'`); s.app.db.run(`UPDATE flows SET status = 'draft'`);
    assert.ok(!siteScript('https://mail.example.test', 'pk_candle', null, restockFor(s.app, s.brand())).includes('/api/v1/restock/'));
    assert.equal((await s.post({ email: 'ann@a.test', product_id: '7' })).status, 404);
    s.goLive();
    assert.equal(restockOn(s.app, s.brand()), true);
    assert.match(siteScript('https://mail.example.test', 'pk_candle', null, restockFor(s.app, s.brand())), /\/api\/v1\/restock\/pk_candle/);
    // A product the shop does not have is refused.
    assert.equal((await s.post({ email: 'ann@a.test', product_id: '999' })).status, 400);
    const ok = await s.post({ email: 'ann@a.test', product_id: 'gid://shopify/Product/7', variant_id: '70' });
    assert.equal(ok.status, 200);
    // Asking does not subscribe anyone.
    assert.equal(s.app.db.get(`SELECT status FROM profiles WHERE email = 'ann@a.test'`).status, 'none');
    assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM restock_waits').n, 1);
  } finally { await s.close(); }
});

test('back in stock: the right people get one email when Shopify says it is back', async () => {
  const s = await setup();
  try {
    s.goLive();
    const app = s.app;
    askRestock(app, s.brand(), { email: 'any@a.test', product_id: '7' });                 // any variant
    askRestock(app, s.brand(), { email: 'any@a.test', product_id: '7', variant_id: '70' }); // and this one too: still one email
    askRestock(app, s.brand(), { email: 'small@a.test', product_id: '7', variant_id: '70' }); // this variant
    askRestock(app, s.brand(), { email: 'large@a.test', product_id: '7', variant_id: '71' }); // another variant
    upsertProfile(app, s.id, { email: 'sub@a.test' }, { consent: true, source: 'test' });
    askRestock(app, s.brand(), { email: 'sub@a.test', product_id: '7' });
    const gone = upsertProfile(app, s.id, { email: 'gone@a.test' }, { consent: true, source: 'test' }).profile;
    askRestock(app, s.brand(), { email: 'gone@a.test', product_id: '7' });
    unsubscribe(app, gone, 'test');

    assert.match(applyWebhook(app, s.id, 'variants/in_stock', { id: 70, product_id: 7 }), /back in stock: 3 told/);
    await s.run();
    const sent = s.mail();
    assert.deepEqual(sent.map((m) => [m.to_email, m.status]).sort(), [['any@a.test', 'dry'], ['small@a.test', 'dry'], ['sub@a.test', 'dry']]);
    assert.equal(sent[0].subject, 'Fig candle is back in stock');
    // Told once: the same alert again sends nothing new.
    applyWebhook(app, s.id, 'variants/in_stock', { id: 70, product_id: 7 });
    await s.run();
    assert.equal(s.mail().length, 3);
    // The other variant's person is told when theirs is back.
    applyWebhook(app, s.id, 'variants/in_stock', { id: 71, product_id: 7 });
    await s.run();
    assert.deepEqual(s.mail().map((m) => m.to_email).filter((e) => e === 'large@a.test'), ['large@a.test']);
  } finally { await s.close(); }
});

test('back in stock: a paused automation keeps the list; an event sent by hand never reaches people without consent', async () => {
  const s = await setup();
  try {
    const app = s.app;
    s.goLive();
    askRestock(app, s.brand(), { email: 'ann@a.test', product_id: '7' });
    app.db.run(`UPDATE flows SET status = 'paused'`);
    assert.match(applyWebhook(app, s.id, 'variants/in_stock', { id: 70, product_id: 7 }), /0 told/);
    assert.equal(app.db.get('SELECT notified_at FROM restock_waits').notified_at, null);
    s.goLive();
    // The same event name from the API or the admin screen is not a request: nobody without consent is emailed.
    const bo = upsertProfile(app, s.id, { email: 'bo@a.test' }).profile;
    trackEvent(app, s.id, bo.id, { name: 'Back in Stock', props: { name: 'Fig candle' } });
    await s.run();
    assert.equal(s.mail().length, 0);
    applyWebhook(app, s.id, 'variants/in_stock', { id: 70, product_id: 7 });
    await s.run();
    assert.deepEqual(s.mail().map((m) => m.to_email), ['ann@a.test']);
    // One person cannot pile up endless requests.
    for (let i = 0; i < 20; i++) saveProduct(app, s.id, { product_id: `p${i}`, title: `P${i}`, source: 'shopify' });
    for (let i = 0; i < 20; i++) askRestock(app, s.brand(), { email: 'cy@a.test', product_id: `p${i}` });
    assert.throws(() => askRestock(app, s.brand(), { email: 'cy@a.test', product_id: '7' }), /a lot of items/);
  } finally { await s.close(); }
});

test('back in stock: someone without consent gets only the first email, a hidden product waits', async () => {
  const s = await setup();
  try {
    const app = s.app;
    // The owner adds a second email a day later: a person who only asked for the alert never gets it.
    const steps = JSON.parse(app.db.get('SELECT steps FROM flows').steps);
    const again = cleanSteps([...steps, { type: 'delay', amount: 1, unit: 'days' }, { type: 'email', name: 'Again', subject: 'Still here', blocks: [{ type: 'text', text: 'x' }] }]);
    app.db.run('UPDATE flows SET steps = ?', JSON.stringify(again));
    s.goLive();
    // A second live "Back in stock" automation does not mean a second email to someone who only asked once.
    app.db.run(`INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, steps, created_at, updated_at) SELECT brand_id, 'Copy', 'live', kind, trigger_def, reentry, steps, created_at, updated_at FROM flows`);
    askRestock(app, s.brand(), { email: 'ann@a.test', product_id: '7' });
    saveProduct(app, s.id, { product_id: '7', status: 'draft' });
    assert.match(applyWebhook(app, s.id, 'variants/in_stock', { id: 70, product_id: 7 }), /0 told/);
    saveProduct(app, s.id, { product_id: '7', title: 'Fig candle', url: 'https://candle.test/products/fig', price: 30, source: 'shopify' });
    applyWebhook(app, s.id, 'variants/in_stock', { id: 70, product_id: 7 });
    await s.run();
    s.advance(86400e3 + 1000);
    await s.run();
    assert.deepEqual(s.mail().map((m) => [m.status, m.reason]), [
      ['dry', 'brand is in test mode, nothing was emailed'],
      ['skipped', 'no marketing consent on record'],
    ]);
  } finally { await s.close(); }
});
