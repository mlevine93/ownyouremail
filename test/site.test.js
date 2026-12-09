import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile } from '../server/audience.js';
import { tickFlows, cleanSteps } from '../server/flows.js';
import { visitorCode, readVisitor, withVisitor, recordSiteEvent, siteScript, markScriptSeen, popupFor } from '../server/site.js';
import { RECIPES } from '../server/recipes.js';
import { buildEmail, contextFor } from '../server/render.js';

const HOUR = 3600e3;

function setup() {
  let clock = Date.UTC(2026, 0, 10, 12);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: ':memory:' };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const { app } = inst;
  const brandId = app.db.insert(`INSERT INTO brands(slug, name, website, public_key, created_at) VALUES('acme','Acme','https://www.acme.test','pk_site',?)`, clock);
  const other = app.db.insert(`INSERT INTO brands(slug, name, website, public_key, created_at) VALUES('zed','Zed','https://zed.test','pk_zed',?)`, clock);
  const brand = () => app.db.get('SELECT * FROM brands WHERE id = ?', brandId);
  const person = (e) => upsertProfile(app, brandId, { email: e }, { consent: true, source: 'test' }).profile.id;
  const views = () => app.db.all(`SELECT * FROM events WHERE name = 'Viewed Product' ORDER BY id`);
  return { inst, app, brandId, other, brand, person, views, advance: (ms) => { clock += ms; } };
}
const product = (over = {}) => ({ event: 'Viewed Product', props: { product_id: '42', name: 'Gift box', url: 'https://acme.test/products/gift-box', image: 'https://cdn.shop.test/box.jpg', price: '24.5', ...over } });

test('visitor code: works for its own brand and person only', () => {
  const s = setup();
  const p = s.person('ann@a.test');
  const code = visitorCode(s.app, s.brandId, p);
  assert.equal(readVisitor(s.app, s.brandId, code), p);
  assert.equal(readVisitor(s.app, s.other, code), 0);
  assert.equal(readVisitor(s.app, s.brandId, `${p + 1}.${code.split('.').slice(1).join('.')}`), 0);
  assert.equal(readVisitor(s.app, s.brandId, 'junk'), 0);
});

test('email links get the visitor code only when they go to the shop itself, once the shop has the script', () => {
  const s = setup();
  const p = s.person('bo@a.test');
  assert.equal(withVisitor(s.app, s.brand(), p, 'https://acme.test/'), 'https://acme.test/');
  // Loading the script from somewhere else does not count as the shop having it.
  assert.equal(markScriptSeen(s.app, s.brand(), 'https://elsewhere.test/'), false);
  assert.equal(markScriptSeen(s.app, s.brand(), ''), false);
  assert.equal(withVisitor(s.app, s.brand(), p, 'https://acme.test/'), 'https://acme.test/');
  assert.equal(markScriptSeen(s.app, s.brand(), 'https://acme.test/products/x'), true);
  // The script on acme.test says nothing about www.acme.test: it may be a different page without the script.
  assert.equal(withVisitor(s.app, s.brand(), p, 'https://www.acme.test/'), 'https://www.acme.test/');
  assert.equal(markScriptSeen(s.app, s.brand(), 'https://www.acme.test/products/x'), true);
  // The page address the script sends never keeps the code.
  const v = visitorCode(s.app, s.brandId, p);
  recordSiteEvent(s.app, s.brand(), { v, ...product({ url: `https://acme.test/products/gift-box?color=red&_oye=${v}` }) });
  assert.equal(JSON.parse(s.views()[0].props).url, 'https://acme.test/products/gift-box?color=red');
  assert.match(withVisitor(s.app, s.brand(), p, 'https://acme.test/products/x?ref=1'), /\?ref=1&_oye=\d+\./);
  assert.match(withVisitor(s.app, s.brand(), p, 'https://www.acme.test/'), /_oye=/);
  assert.equal(withVisitor(s.app, s.brand(), p, 'https://instagram.com/acme'), 'https://instagram.com/acme');
  assert.equal(withVisitor(s.app, s.brand(), 0, 'https://acme.test/'), 'https://acme.test/');
  // The script on one address says nothing about another: the Shopify store's links stay as written until it loads there.
  s.app.db.run(`INSERT INTO shopify_stores(brand_id, shop, status, updated_at) VALUES(?, 'acme.myshopify.com', 'connected', 0)`, s.brandId);
  assert.equal(withVisitor(s.app, s.brand(), p, 'https://acme.myshopify.com/'), 'https://acme.myshopify.com/');
  markScriptSeen(s.app, s.brand(), 'https://acme.myshopify.com/products/x');
  assert.match(withVisitor(s.app, s.brand(), p, 'https://acme.myshopify.com/'), /_oye=/);
  // A store that is not connected is not the shop's site.
  s.app.db.run(`UPDATE shopify_stores SET status = 'pending' WHERE brand_id = ?`, s.brandId);
  assert.equal(withVisitor(s.app, s.brand(), p, 'https://acme.myshopify.com/'), 'https://acme.myshopify.com/');
});

test('a product view is recorded once an hour per product, with cleaned details', () => {
  const s = setup();
  const p = s.person('cy@a.test');
  const v = visitorCode(s.app, s.brandId, p);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v, ...product() }).recorded, true);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v, ...product() }).recorded, false);
  s.advance(HOUR);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v, ...product() }).recorded, true);
  const e = s.views()[0];
  assert.equal(e.profile_id, p);
  assert.equal(e.value, 24.5);
  assert.deepEqual(JSON.parse(e.props), { product_id: '42', name: 'Gift box', url: 'https://acme.test/products/gift-box', image: 'https://cdn.shop.test/box.jpg', price: 24.5 });
});

test('the site endpoint refuses strangers, other events and pages off the shop', () => {
  const s = setup();
  const p = s.person('di@a.test');
  const v = visitorCode(s.app, s.brandId, p);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v: 'nope', ...product() }).ok, false);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v: visitorCode(s.app, s.other, p), ...product() }).ok, false);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v, event: 'Placed Order', props: { value: 1000 } }).ok, false);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v, ...product({ url: 'https://evil.test/x' }) }).ok, false);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v, ...product({ url: 'javascript:alert(1)' }) }).ok, false);
  assert.equal(s.views().length, 0);
  // A picture must be https; a bad one is dropped, the view is kept.
  recordSiteEvent(s.app, s.brand(), { v, ...product({ image: 'http://plain.test/a.jpg' }) });
  assert.equal(JSON.parse(s.views()[0].props).image, '');
});

test('two shoppers viewing the same product in the same hour are both recorded', () => {
  const s = setup();
  const a = visitorCode(s.app, s.brandId, s.person('i1@a.test'));
  const b = visitorCode(s.app, s.brandId, s.person('i2@a.test'));
  recordSiteEvent(s.app, s.brand(), { v: a, ...product() });
  recordSiteEvent(s.app, s.brand(), { v: b, ...product() });
  recordSiteEvent(s.app, s.brand(), { v: a, event: 'Active on Site', props: { url: 'https://acme.test/' } });
  recordSiteEvent(s.app, s.brand(), { v: b, event: 'Active on Site', props: { url: 'https://acme.test/' } });
  assert.equal(s.views().length, 2);
  assert.equal(s.app.db.get(`SELECT COUNT(*) AS n FROM events WHERE name = 'Active on Site'`).n, 2);
});

test('a visitor code stops working after 60 days', () => {
  const s = setup();
  const v = visitorCode(s.app, s.brandId, s.person('j@a.test'));
  s.advance(59 * 24 * HOUR);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v, ...product() }).ok, true);
  s.advance(2 * 24 * HOUR);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v, ...product({ product_id: '9' }) }).ok, false);
});

test('a brand with no website and no connected store records nothing', () => {
  const s = setup();
  const v = visitorCode(s.app, s.brandId, s.person('k@a.test'));
  s.app.db.run(`UPDATE brands SET website = '' WHERE id = ?`, s.brandId);
  assert.equal(recordSiteEvent(s.app, s.brand(), { v, ...product({ url: 'https://anywhere.test/p' }) }).ok, false);
});

test('"Active on Site" counts once a day', () => {
  const s = setup();
  const v = visitorCode(s.app, s.brandId, s.person('ed@a.test'));
  recordSiteEvent(s.app, s.brand(), { v, event: 'Active on Site', props: { url: 'https://acme.test/' } });
  recordSiteEvent(s.app, s.brand(), { v, event: 'Active on Site', props: { url: 'https://acme.test/about' } });
  assert.equal(s.app.db.get(`SELECT COUNT(*) AS n FROM events WHERE name = 'Active on Site'`).n, 1);
});

test('browse reminder: one email after 4 hours, none if they ordered, and quiet for a week after', () => {
  const s = setup();
  const def = RECIPES.find((r) => r.key === 'browse').build();
  const fid = s.app.db.insert(`INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    s.brandId, def.name, 'live', def.kind, JSON.stringify(def.trigger), def.reentry, def.exit_event || '', JSON.stringify(cleanSteps(def.steps)), 0, 0);
  const a = s.person('fa@a.test');
  const b = s.person('gu@a.test');
  recordSiteEvent(s.app, s.brand(), { v: visitorCode(s.app, s.brandId, a), ...product() });
  recordSiteEvent(s.app, s.brand(), { v: visitorCode(s.app, s.brandId, b), ...product() });
  s.app.db.run(`INSERT INTO events(brand_id, profile_id, name, props, value, ts) VALUES(?,?,'Started Checkout','{}',10,?)`, s.brandId, b, Date.UTC(2026, 0, 10, 13));
  const mails = () => s.app.db.all(`SELECT profile_id, subject FROM messages WHERE flow_id = ? ORDER BY id`, fid);
  tickFlows(s.app);
  assert.equal(mails().length, 0);
  s.advance(4 * HOUR + 1000);
  tickFlows(s.app);
  assert.deepEqual(mails().map((m) => m.profile_id), [a]);
  // Buying, then browsing again three days later (after the order has left the one-day check), sends nothing:
  // they are still in the week-long wait at the end.
  s.app.db.run(`INSERT INTO events(brand_id, profile_id, name, props, value, ts) VALUES(?,?,'Placed Order','{}',30,?)`, s.brandId, a, s.app.now());
  tickFlows(s.app);
  s.advance(3 * 24 * HOUR);
  recordSiteEvent(s.app, s.brand(), { v: visitorCode(s.app, s.brandId, a), ...product({ product_id: '7', name: 'Card' }) });
  tickFlows(s.app);
  s.advance(5 * HOUR);
  tickFlows(s.app);
  tickFlows(s.app);
  assert.equal(mails().length, 1);
  // Once the week is over, a new look gets a new reminder.
  s.advance(5 * 24 * HOUR);
  tickFlows(s.app);
  recordSiteEvent(s.app, s.brand(), { v: visitorCode(s.app, s.brandId, a), ...product({ product_id: '8', name: 'Pen' }) });
  tickFlows(s.app);
  s.advance(5 * HOUR);
  tickFlows(s.app);
  assert.deepEqual(mails().map((m) => m.profile_id), [a, a]);
});

test('a final wait keeps the person in until it is over', () => {
  const s = setup();
  const fid = s.app.db.insert(`INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    s.brandId, 'Ends with a wait', 'live', 'marketing', JSON.stringify({ type: 'event', event: 'Viewed Product' }), 'one_at_a_time', '',
    JSON.stringify(cleanSteps([{ type: 'email', name: 'Hi', subject: 'Hi', blocks: [{ type: 'text', text: 'Hi there' }] }, { type: 'delay', amount: 2, unit: 'days' }])), 0, 0);
  const p = s.person('wait@a.test');
  recordSiteEvent(s.app, s.brand(), { v: visitorCode(s.app, s.brandId, p), ...product() });
  tickFlows(s.app);
  const run = () => s.app.db.get('SELECT status FROM flow_runs WHERE flow_id = ? AND profile_id = ?', fid, p);
  assert.equal(run().status, 'active');
  s.advance(2 * 24 * HOUR + 1000);
  tickFlows(s.app);
  assert.equal(run().status, 'done');
});

test('reminder email: product picture and button come from the view; a missing picture is left out', () => {
  const brand = { name: 'Acme', postal_address: '1 Main St', theme: '{}', logo_url: '', website: 'https://acme.test' };
  const step = RECIPES.find((r) => r.key === 'browse').build().steps[1].yes[0];
  const ctx = (image) => contextFor(brand, { email: 'a@b.co', first_name: 'Ann', props: '{}' }, { unsubscribe_url: 'https://x/u', event: { name: 'Gift box', url: 'https://acme.test/products/gift-box', image } });
  const withPic = buildEmail(brand, step, ctx('https://cdn.shop.test/box.jpg'), { marketing: true }).html;
  assert.match(withPic, /<img src="https:\/\/cdn\.shop\.test\/box\.jpg" alt="Gift box"/);
  assert.match(withPic, /href="https:\/\/acme\.test\/products\/gift-box"/);
  const noPic = buildEmail(brand, step, ctx(''), { marketing: true }).html;
  assert.ok(!/<img src=""/.test(noPic) && !/<img src="https:\/\/"/.test(noPic));
  assert.match(noPic, /Take another look/);
});

test('site script and click redirect over HTTP', async (t) => {
  const s = setup();
  const p = s.person('ha@a.test');
  const mid = s.app.db.insert(`INSERT INTO messages(brand_id, profile_id, kind, to_email, status, token, created_at, send_after) VALUES(?,?,'campaign','ha@a.test','sent','tok1',0,0)`, s.brandId, p);
  const addr = await new Promise((res) => s.inst.server.listen(0, '127.0.0.1', () => res(s.inst.server.address())));
  t.after(() => s.inst.server.close());
  const base = `http://127.0.0.1:${addr.port}`;
  const js = await fetch(`${base}/s/pk_site.js`, { headers: { Referer: 'https://acme.test/products/gift-box' } });
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.match(await js.text(), /t\/v\/pk_site/);
  assert.equal((await fetch(`${base}/s/nope.js`)).status, 404);
  const link = (url) => `${base}/t/c/tok1?u=${Buffer.from(url).toString('base64url')}&s=${s.app.secrets.sign('tok1|' + url)}`;
  const shop = await fetch(link('https://acme.test/products/gift-box'), { redirect: 'manual' });
  const to = new URL(shop.headers.get('location'));
  assert.equal(readVisitor(s.app, s.brandId, to.searchParams.get('_oye')), p);
  const away = await fetch(link('https://instagram.com/acme'), { redirect: 'manual' });
  assert.equal(away.headers.get('location'), 'https://instagram.com/acme');
  // The script posts plain text so the browser sends it without asking first.
  const r = await fetch(`${base}/t/v/pk_site`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ v: to.searchParams.get('_oye'), ...product() }) });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal(s.views().length, 1);
  assert.ok(mid);
});

test('site script is valid JavaScript', () => {
  assert.doesNotThrow(() => new Function(siteScript('https://mail.example.test', 'pk')));
});

// ---- pop-up sign-up form ----
const addForm = (s, config, token) => {
  const list = s.app.db.get('SELECT id FROM lists WHERE brand_id = ?', s.brandId)?.id
    || s.app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Newsletter', 0)`, s.brandId);
  return s.app.db.insert('INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,?,?,?,0)', s.brandId, list, token, JSON.stringify(config), token);
};

test('pop-up: the newest form with it on is used, and the thank-you code never reaches the page', () => {
  const s = setup();
  assert.equal(popupFor(s.app, s.brand()), null);
  addForm(s, { headline: 'Old', popup: { on: true, show: 'exit' }, discount_code: 'SECRET10' }, 'f_old');
  addForm(s, { headline: 'Off', popup: { on: false } }, 'f_off');
  let pop = popupFor(s.app, s.brand());
  assert.equal(pop.token, 'f_old');
  assert.equal(pop.show, 'exit');
  addForm(s, { headline: 'Get 10% off </script><b>', popup: { on: true, show: 'nonsense', delay: 5, teaser: 'Get 10%' }, discount_code: 'SECRET10' }, 'f_new');
  pop = popupFor(s.app, s.brand());
  assert.equal(pop.token, 'f_new');
  assert.equal(pop.show, 'delay');
  assert.equal(pop.delay, 5);
  const js = siteScript('https://mail.example.test', 'pk_site', pop);
  assert.doesNotThrow(() => new Function(js));
  assert.ok(!js.includes('SECRET10'));
  assert.match(js, /api\/v1\/forms\/f_new/);
  // Text goes in as text: the headline is never written into the page as HTML.
  assert.ok(!/innerHTML/.test(js));
  // Without a pop-up the script is the same as before.
  assert.ok(!siteScript('https://mail.example.test', 'pk_site', null).includes('oye_popup'));
});

test('pop-up: the thank-you code comes back only after a real sign-up', async (t) => {
  const s = setup();
  addForm(s, { popup: { on: true }, discount_code: 'WELCOME10', double_optin: false }, 'f_now');
  addForm(s, { discount_code: 'LATER10', double_optin: true }, 'f_confirm');
  const addr = await new Promise((res) => s.inst.server.listen(0, '127.0.0.1', () => res(s.inst.server.address())));
  t.after(() => s.inst.server.close());
  const base = `http://127.0.0.1:${addr.port}`;
  const post = (token, body) => fetch(`${base}/api/v1/forms/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  assert.equal((await post('f_now', { email: 'new@a.test' })).discount_code, 'WELCOME10');
  // The hidden trap field is filled only by bots: they get the usual answer and no code.
  assert.equal((await post('f_now', { email: 'bot@a.test', website: 'x' })).discount_code, undefined);
  // With confirming on, the code waits for the confirm page.
  const pending = await post('f_confirm', { email: 'slow@a.test' });
  assert.equal(pending.discount_code, undefined);
  assert.match(pending.message, /code is on the page/);
  assert.equal((await post('f_confirm', { email: 'bot2@a.test', website: 'x' })).discount_code, undefined);
  const p = s.app.db.get(`SELECT * FROM profiles WHERE email = 'slow@a.test'`);
  const f = s.app.db.get(`SELECT id FROM forms WHERE token = 'f_confirm'`);
  const done = await fetch(`${base}/c/${p.token}/${f.id}?s=${s.app.secrets.sign(`confirm|${p.id}|${f.id}`)}`, { method: 'POST' });
  assert.match(await done.text(), /LATER10/);
  // Someone already on the list still gets the email that leads to the code (after the one-an-hour limit).
  const confirms = () => s.app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE profile_id = ? AND kind = 'confirm'`, p.id).n;
  const before = confirms();
  s.advance(2 * HOUR);
  await post('f_confirm', { email: 'slow@a.test' });
  assert.equal(confirms(), before + 1);
  // The site script carries the pop-up but not the code.
  const js = await (await fetch(`${base}/s/pk_site.js`)).text();
  assert.match(js, /f_now/);
  assert.ok(!js.includes('WELCOME10'));
});
