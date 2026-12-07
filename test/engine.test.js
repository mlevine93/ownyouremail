import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile, addToList, trackEvent, unsubscribe, suppress } from '../server/audience.js';
import { tickFlows, cleanSteps } from '../server/flows.js';
import { tickCampaigns, audienceProfiles, cleanAudience } from '../server/campaigns.js';
import { tickSender } from '../server/sender.js';
import { renderTags, buildEmail, applyTracking, contextFor, markdown } from '../server/render.js';
import { evaluate, matchProfiles } from '../server/rules.js';
import { importPeople, parseCsv, toCsv } from '../server/csv.js';
import { sendSmtp, buildMime, badMailbox } from '../server/providers/smtp.js';

const HOUR = 3600e3;
const DAY = 86400e3;

function setup({ live = false } = {}) {
  let clock = Date.UTC(2026, 0, 1);
  const sent = [];
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:' };
  const inst = createApp(cfg, {
    db: openDb(':memory:'), now: () => clock, log: () => {},
    providers: { fake: { send: async (_cfg, mail) => { if (mail.to.startsWith('boom')) throw new Error('temporary outage'); sent.push(mail); return { id: 'p' + sent.length }; } } },
  });
  const { app } = inst;
  const brandId = app.db.insert(
    `INSERT INTO brands(slug, name, from_name, from_email, postal_address, website, provider, live, public_key, created_at) VALUES('acme','Acme','Acme','hi@acme.test','1 Main St, Town','https://acme.test',?,?,?,?)`,
    live ? 'fake' : 'none', live ? 1 : 0, 'pk_test', clock);
  const listId = app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Leads', ?)`, brandId, clock);
  const flow = (o) => app.db.insert(
    `INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    brandId, o.name || 'Flow', o.status || 'live', o.kind || 'marketing', JSON.stringify(o.trigger), o.reentry || 'once', o.exit_event || '', JSON.stringify(cleanSteps(o.steps)), clock, clock);
  const run = async () => { tickCampaigns(app); tickFlows(app); await tickSender(app); };
  return { inst, app, brandId, listId, flow, run, sent, advance: (ms) => { clock += ms; }, msgs: () => app.db.all('SELECT * FROM messages ORDER BY id') };
}
const mail = (subject, text = 'Hello {{ first_name|default:"friend" }}') => ({ type: 'email', subject, blocks: [{ type: 'text', text }] });

test('merge tags: defaults, filters, escaping, imported tag names', () => {
  const ctx = { first_name: '', email: 'a@b.co', props: { kid: '<Max>' }, event: { item: 'Stamp' }, brand: { name: 'Acme' }, unsubscribe_url: 'https://x/u/1' };
  assert.equal(renderTags('Hi {{ first_name|default:"friend" }}!', ctx), 'Hi friend!');
  assert.equal(renderTags("Hi {{ person.first_name|default:'there' }}", ctx), 'Hi there');
  assert.equal(renderTags('{{ props.kid }} / {{ kid }}', ctx), '&lt;Max&gt; / &lt;Max&gt;');
  assert.equal(renderTags('{{ event.item|upper }} from {{ organization.name }}', ctx), 'STAMP from Acme');
  assert.equal(renderTags('{{ nope.deep.er }}{{ constructor }}', ctx), '');
  assert.match(renderTags('{% unsubscribe %}', ctx), /<a href="https:\/\/x\/u\/1">Unsubscribe<\/a>/);
});

test('markdown keeps tags intact and blocks script links', () => {
  const html = markdown('**Hi** {{ first_name|default:"you" }} [go](javascript:alert(1)) [out]({{ unsubscribe_url }}) <b>x</b>', '#000');
  assert.match(html, /<strong>Hi<\/strong>/);
  assert.match(html, /\{\{ first_name\|default:"you" \}\}/);
  assert.ok(!/href="javascript:/.test(html));
  assert.match(html, /href="\{\{ unsubscribe_url \}\}"/);
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
});

test('built email has footer, address, unsubscribe; tracking rewrites links but not unsubscribe', () => {
  const brand = { name: 'Acme', postal_address: '1 Main St', theme: '{}', logo_url: '', website: 'https://acme.test' };
  const ctx = contextFor(brand, { email: 'a@b.co', first_name: 'Ann', props: '{}' }, { unsubscribe_url: 'https://mail.example.test/u/tok?m=1' });
  const out = buildEmail(brand, { subject: 'Hi {{ first_name }}', blocks: [{ type: 'button', label: 'Shop', url: 'https://acme.test/a?b=1&c=2' }] }, ctx);
  assert.equal(out.subject, 'Hi Ann');
  assert.match(out.html, /1 Main St/);
  assert.match(out.text, /Unsubscribe: https:\/\/mail\.example\.test\/u\/tok/);
  const tracked = applyTracking(out.html, { base: 'https://mail.example.test', token: 'T', sign: (s) => 'sig', opens: true, clicks: true });
  assert.match(tracked, /href="https:\/\/mail\.example\.test\/t\/c\/T\?u=/);
  assert.match(tracked, /href="https:\/\/mail\.example\.test\/u\/tok\?m=1"/);
  assert.match(tracked, /\/t\/o\/T\.gif/);
  const plain = buildEmail(brand, { subject: 's', mode: 'html', html: '<p>Hello</p>' }, ctx);
  assert.match(plain.html, /Unsubscribe/, 'pasted HTML without an unsubscribe link gets a footer');
});

test('welcome series: day 0, 3, 5 with a split that skips members', async () => {
  const t = setup();
  const members = t.app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Members', 1)`, t.brandId);
  t.flow({
    trigger: { type: 'list_join', list_id: t.listId },
    steps: [mail('One'), { type: 'delay', amount: 3, unit: 'days' },
      { type: 'split', rules: { match: 'all', conditions: [{ type: 'list', op: 'in', list_id: members }] }, yes: [], no: [mail('Two'), { type: 'delay', amount: 2, unit: 'days' }, mail('Three')] }],
  });
  const a = upsertProfile(t.app, t.brandId, { email: 'a@x.co', first_name: 'Ann' }, { consent: true }).profile;
  const b = upsertProfile(t.app, t.brandId, { email: 'b@x.co' }, { consent: true }).profile;
  addToList(t.app, t.brandId, t.listId, a.id);
  addToList(t.app, t.brandId, t.listId, b.id);
  assert.equal(addToList(t.app, t.brandId, t.listId, a.id), false, 'joining twice does nothing');
  await t.run();
  assert.deepEqual(t.msgs().map((m) => [m.to_email, m.subject, m.status]), [['a@x.co', 'One', 'dry'], ['b@x.co', 'One', 'dry']]);
  assert.match(t.msgs()[0].html, /Hello Ann/);
  assert.match(t.msgs()[1].html, /Hello friend/);
  addToList(t.app, t.brandId, members, b.id); // b becomes a member before day 3
  t.advance(3 * DAY - HOUR); await t.run();
  assert.equal(t.msgs().length, 2, 'nothing early');
  t.advance(HOUR); await t.run();
  assert.deepEqual(t.msgs().slice(2).map((m) => [m.to_email, m.subject]), [['a@x.co', 'Two']]);
  t.advance(2 * DAY); await t.run(); await t.run();
  assert.deepEqual(t.msgs().slice(3).map((m) => [m.to_email, m.subject]), [['a@x.co', 'Three']]);
  assert.deepEqual(t.app.db.all('SELECT status FROM flow_runs ORDER BY id').map((r) => r.status), ['done', 'done']);
  assert.equal(t.sent.length, 0, 'a brand in test mode never calls the sending service');
});

test('event flow: filter, context tags, re-entry, exit event, dedupe', async () => {
  const t = setup({ live: true });
  t.flow({
    kind: 'transactional', reentry: 'always', exit_event: 'Cancelled',
    trigger: { type: 'event', event: 'Package Shipped', filter: { match: 'all', conditions: [{ type: 'prop', field: 'event.kind', op: 'neq', value: 'test' }] } },
    steps: [{ type: 'delay', amount: 1, unit: 'hours' }, mail('{{ event.child }} has mail on the way', 'Item: {{ event.item }}')],
  });
  const p = upsertProfile(t.app, t.brandId, { email: 'p@x.co' }, {}).profile; // no marketing consent: transactional still sends
  assert.equal(trackEvent(t.app, t.brandId, p.id, { name: 'Package Shipped', props: { child: 'Max', item: 'Letter 3' }, dedupe_key: 'ship-1' }).recorded, true);
  assert.equal(trackEvent(t.app, t.brandId, p.id, { name: 'Package Shipped', props: { child: 'Max' }, dedupe_key: 'ship-1' }).recorded, false, 'same key is stored once');
  trackEvent(t.app, t.brandId, p.id, { name: 'Package Shipped', props: { kind: 'test' } });
  assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM flow_runs').n, 1);
  await t.run(); assert.equal(t.sent.length, 0);
  t.advance(HOUR); await t.run();
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].subject, 'Max has mail on the way');
  assert.match(t.sent[0].text, /Item: Letter 3/);
  assert.equal(t.sent[0].headers['List-Unsubscribe'], undefined, 'transactional mail has no marketing unsubscribe header');
  // second shipment re-enters; a Cancelled event before the delay ends stops it
  t.advance(DAY);
  trackEvent(t.app, t.brandId, p.id, { name: 'Package Shipped', props: { child: 'Max' } });
  t.advance(60e3); trackEvent(t.app, t.brandId, p.id, { name: 'Cancelled' });
  // It ends the moment the event arrives, not an hour later when its next step comes due.
  assert.deepEqual({ ...t.app.db.get('SELECT status, exit_reason, next_at FROM flow_runs ORDER BY id DESC') }, { status: 'exited', exit_reason: 'did "Cancelled"', next_at: null });
  t.advance(HOUR); await t.run();
  assert.equal(t.sent.length, 1);
  assert.equal(t.app.db.get('SELECT status, exit_reason FROM flow_runs ORDER BY id DESC').status, 'exited');
  // A "Cancelled" from before a run began does not end it: a new shipment runs as normal.
  t.advance(DAY);
  trackEvent(t.app, t.brandId, p.id, { name: 'Package Shipped', props: { child: 'Max', item: 'Letter 4' } });
  assert.equal(t.app.db.get('SELECT status FROM flow_runs ORDER BY id DESC').status, 'active');
  await t.run(); t.advance(HOUR); await t.run();
  assert.equal(t.sent.length, 2);
});

test('consent: no-consent and unsubscribed people never get marketing; unsubscribe cancels what is queued', async () => {
  const t = setup({ live: true });
  t.flow({ trigger: { type: 'list_join', list_id: t.listId }, steps: [mail('A'), { type: 'delay', amount: 1, unit: 'days' }, mail('B')] });
  const none = upsertProfile(t.app, t.brandId, { email: 'none@x.co' }, {}).profile;
  const yes = upsertProfile(t.app, t.brandId, { email: 'yes@x.co' }, { consent: true }).profile;
  addToList(t.app, t.brandId, t.listId, none.id);
  addToList(t.app, t.brandId, t.listId, yes.id);
  await t.run();
  assert.deepEqual(t.sent.map((m) => m.to), ['yes@x.co']);
  assert.match(t.sent[0].headers['List-Unsubscribe'], /^<https:\/\/mail\.example\.test\/u\//);
  assert.equal(t.msgs().find((m) => m.to_email === 'none@x.co'), undefined, 'someone without consent never enters a marketing automation');
  unsubscribe(t.app, t.app.db.get('SELECT * FROM profiles WHERE id = ?', yes.id));
  t.advance(DAY); await t.run();
  assert.equal(t.sent.length, 1, 'no second email after unsubscribing');
  // consent from an API call does not undo an unsubscribe; only the person can, and never after a bounce
  assert.equal(upsertProfile(t.app, t.brandId, { email: 'yes@x.co' }, { consent: true }).profile.status, 'unsubscribed');
  assert.equal(upsertProfile(t.app, t.brandId, { email: 'yes@x.co' }, { consent: true, resubscribe: true }).profile.status, 'subscribed');
  suppress(t.app, t.brandId, 'yes@x.co', 'bounce');
  assert.equal(upsertProfile(t.app, t.brandId, { email: 'yes@x.co' }, { consent: true, resubscribe: true }).profile.status, 'bounced');
});

test('campaign: approved audience only, one email each, retry on outage, brands stay separate', async () => {
  const t = setup({ live: true });
  const other = t.app.db.insert(`INSERT INTO brands(slug, name, public_key, created_at) VALUES('other','Other','pk_o',1)`);
  upsertProfile(t.app, other, { email: 'stranger@x.co' }, { consent: true });
  for (const e of ['a@x.co', 'b@x.co', 'boom@x.co']) addToList(t.app, t.brandId, t.listId, upsertProfile(t.app, t.brandId, { email: e }, { consent: true }).profile.id);
  addToList(t.app, t.brandId, t.listId, upsertProfile(t.app, t.brandId, { email: 'quiet@x.co' }, {}).profile.id);
  const id = t.app.db.insert(
    `INSERT INTO campaigns(brand_id, name, subject, blocks, audience, status, created_at, updated_at) VALUES(?,?,?,?,?,'draft',1,1)`,
    t.brandId, 'News', 'January news', JSON.stringify([{ type: 'text', text: 'Hi' }]), JSON.stringify({ all: true }));
  await t.run();
  assert.equal(t.sent.length, 0, 'a draft never sends');
  t.app.db.run(`UPDATE campaigns SET status = 'scheduled', approved_at = 1, approved_live = 1, scheduled_at = 1 WHERE id = ?`, id);
  await t.run(); await t.run();
  assert.deepEqual(t.sent.map((m) => m.to).sort(), ['a@x.co', 'b@x.co']);
  assert.equal(t.msgs().length, 3, 'quiet@ (no consent) and the other brand are not in the audience');
  const boom = t.msgs().find((m) => m.to_email === 'boom@x.co');
  assert.equal(boom.status, 'queued'); assert.match(boom.reason, /will retry/);
  assert.equal(t.app.db.get('SELECT status FROM campaigns WHERE id = ?', id).status, 'sending');
  t.app.db.run(`UPDATE messages SET to_email = 'fixed@x.co' WHERE id = ?`, boom.id);
  t.advance(10 * 60e3); await t.run(); await t.run();
  assert.equal(t.sent.length, 3);
  assert.equal(t.app.db.get('SELECT status FROM campaigns WHERE id = ?', id).status, 'sent');
});

test('segments and rules', () => {
  const t = setup();
  const a = upsertProfile(t.app, t.brandId, { email: 'a@gmail.com', props: { plan: 'monthly', kids: 2 } }, { consent: true }).profile;
  const b = upsertProfile(t.app, t.brandId, { email: 'b@yahoo.com', props: { plan: 'annual' } }, {}).profile;
  trackEvent(t.app, t.brandId, a.id, { name: 'Placed Order' });
  t.advance(40 * DAY);
  trackEvent(t.app, t.brandId, b.id, { name: 'Placed Order' });
  const ids = (rules) => matchProfiles(t.app, t.brandId, rules).map((p) => p.email);
  assert.deepEqual(ids({ match: 'all', conditions: [{ type: 'prop', field: 'props.plan', op: 'eq', value: 'Monthly' }] }), ['a@gmail.com']);
  assert.deepEqual(ids({ match: 'all', conditions: [{ type: 'event', name: 'Placed Order', op: 'at_least', count: 1, days: 30 }] }), ['b@yahoo.com']);
  assert.deepEqual(ids({ match: 'all', conditions: [{ type: 'event', name: 'Placed Order', op: 'never', days: 30 }] }), ['a@gmail.com']);
  assert.deepEqual(ids({ match: 'any', conditions: [{ type: 'prop', field: 'email', op: 'ends', value: '@yahoo.com' }, { type: 'prop', field: 'props.kids', op: 'gte', value: '2' }] }), ['a@gmail.com', 'b@yahoo.com']);
  assert.equal(evaluate(t.app, a, { match: 'all', conditions: [{ type: 'prop', field: 'status', op: 'eq', value: 'subscribed' }] }), true);
});

test('import keeps unsubscribes, does not fire flows, drops bad rows; export neutralises formulas', async () => {
  const t = setup();
  t.flow({ trigger: { type: 'list_join', list_id: t.listId }, steps: [mail('Welcome')] });
  upsertProfile(t.app, t.brandId, { email: 'gone@x.co' }, { status: 'unsubscribed' });
  const csv = 'Email,First Name,Email Marketing Consent,Plan\r\nA@x.co,"Ann, Jr",SUBSCRIBED,monthly\nbad-email,,,\ngone@x.co,G,SUBSCRIBED,\nnever@x.co,N,NEVER_SUBSCRIBED,\na@x.co,dupe,,\nout@x.co,O,UNSUBSCRIBED,\n';
  const r = importPeople(t.app, t.brandId, csv, { list_id: t.listId, consent: false });
  assert.deepEqual([r.created, r.updated, r.invalid, r.duplicates], [3, 1, 1, 1]);
  const status = (e) => t.app.db.get('SELECT status FROM profiles WHERE email = ?', e).status;
  assert.deepEqual(['a@x.co', 'gone@x.co', 'never@x.co', 'out@x.co'].map(status), ['subscribed', 'unsubscribed', 'none', 'unsubscribed']);
  assert.equal(t.app.db.get(`SELECT first_name, props FROM profiles WHERE email = 'a@x.co'`).first_name, 'Ann, Jr');
  await t.run();
  assert.equal(t.msgs().length, 0, 'importing existing people must not start the welcome series');
  assert.deepEqual(parseCsv(toCsv([['=SUM(A1)', 'a,b', 'q"x']])), [["'=SUM(A1)", 'a,b', 'q"x']]);
});

test('http: setup, sign-in, CSRF, site API, form, tracking, unsubscribe, brand isolation', async () => {
  const t = setup({ live: true });
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  const base = `http://127.0.0.1:${addr.port}`;
  let cookie = ''; let csrf = '';
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  try {
    assert.equal((await call('GET', '/api/admin/brands')).status, 401);
    assert.equal((await call('POST', '/api/setup', { email: 'me@x.co', password: 'a long password' })).status, 403, 'no setup code, no owner account');
    assert.equal((await call('POST', '/api/setup', { email: 'me@x.co', password: 'a long password', setup_token: 'guess' })).status, 403);
    assert.equal((await call('POST', '/api/setup', { email: 'me@x.co', password: 'short', setup_token: 'setup-code' })).status, 400);
    const s = await call('POST', '/api/setup', { email: 'me@x.co', password: 'a long password', setup_token: 'setup-code' }); csrf = s.json.csrf;
    assert.equal((await call('POST', '/api/setup', { email: 'evil@x.co', password: 'another long one', setup_token: 'setup-code' })).status, 403);
    const forged = await fetch(base + '/api/admin/brands', { method: 'POST', headers: { Cookie: cookie, 'X-CSRF': csrf, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=Forged' });
    assert.equal(forged.status, 415, 'the API only accepts JSON');
    assert.equal((await call('POST', '/api/admin/brands', { name: 'X' }, { 'X-CSRF': 'wrong' })).status, 403);
    const made = await call('POST', '/api/admin/brands', { name: 'Second Brand', from_email: 'hi@second.test' });
    const b2 = made.json.brand.id;
    assert.equal((await call('GET', `/api/admin/b/${b2}/profiles`)).json.total, 0);

    const key = (await call('POST', `/api/admin/b/${t.brandId}/keys`, { name: 'site' })).json.key;
    const auth = { Authorization: `Bearer ${key}` };
    cookie = ''; // the site API uses the key, not the session
    assert.equal((await call('POST', '/api/v1/track', { email: 'x@x.co', event: 'E' })).status, 401);
    assert.equal((await call('POST', '/api/v1/identify', { email: 'kid@x.co', first_name: 'Kit', lists: ['leads'], consent: true }, auth)).json.status, 'subscribed');
    assert.equal((await call('POST', '/api/v1/identify', { email: 'kid@x.co', lists: ['nope'] }, auth)).status, 400);
    assert.equal((await call('POST', '/api/v1/track', { email: 'kid@x.co', event: 'Placed Order', value: 12.5, dedupe_key: 'o1' }, auth)).json.recorded, true);
    assert.equal((await call('POST', '/api/v1/track', { email: 'kid@x.co', event: 'Placed Order', value: 12.5, dedupe_key: 'o1' }, auth)).json.recorded, false);
    assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM profiles WHERE brand_id = ?', b2).n, 0, 'a key only ever writes to its own brand');

    // form + flow + real send through the fake provider
    t.flow({ trigger: { type: 'list_join', list_id: t.listId }, steps: [{ type: 'email', subject: 'Welcome', blocks: [{ type: 'button', label: 'Go', url: 'https://acme.test/start' }] }] });
    const formTok = 'formtok12345';
    t.app.db.run(`INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,?,?,?,1)`, t.brandId, t.listId, 'Footer', '{}', formTok);
    assert.match((await call('GET', `/f/${formTok}`)).text, /<form id="f"/);
    assert.equal((await call('POST', `/api/v1/forms/${formTok}`, { email: 'not an email' })).status, 400);
    assert.equal((await call('POST', `/api/v1/forms/${formTok}`, { email: 'bot@x.co', website: 'spam' })).json.ok, true);
    assert.equal((await call('POST', `/api/v1/forms/${formTok}`, { email: 'new@x.co' })).json.ok, true);
    assert.equal(t.app.db.get(`SELECT COUNT(*) AS n FROM profiles WHERE email = 'bot@x.co'`).n, 0);
    await t.run();
    const m = t.sent.find((x) => x.to === 'new@x.co');
    assert.ok(m, 'form sign-up got the welcome email');
    const click = /href="(http[^"]*\/t\/c\/[^"]+)"/.exec(m.html)[1].replace(/&amp;/g, '&').replace('https://mail.example.test', '');
    const rc = await call('GET', click);
    assert.equal(rc.status, 302); assert.equal(rc.headers.get('location'), 'https://acme.test/start');
    assert.equal((await call('GET', click.replace(/u=[^&]+/, 'u=' + Buffer.from('https://evil.test').toString('base64url')))).status, 400, 'tampered redirect is refused');
    const pixel = /src="[^"]*(\/t\/o\/[^"]+\.gif)"/.exec(m.html)[1];
    assert.equal((await call('GET', pixel)).headers.get('content-type'), 'image/gif');
    const row = t.app.db.get(`SELECT * FROM messages WHERE to_email = 'new@x.co'`);
    assert.ok(row.clicked_at && row.opened_at);
    const unsub = /<(https?:[^>]+)>/.exec(m.headers['List-Unsubscribe'])[1].replace('https://mail.example.test', '');
    assert.match((await call('GET', unsub)).text, /Yes, unsubscribe me/);
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'new@x.co'`).status, 'subscribed', 'opening the link alone does not unsubscribe');
    const one = await fetch(base + unsub, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    assert.equal(one.status, 200);
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'new@x.co'`).status, 'unsubscribed');
    assert.equal((await call('GET', '/../server/index.js')).status, 404);
  } finally {
    await new Promise((res) => t.inst.server.close(res));
  }
});

test('smtp client talks to a real socket and builds valid MIME', async () => {
  const lines = [];
  let data = '';
  const server = net.createServer((sock) => {
    let inData = false; let buf = '';
    sock.on('error', () => {});
    sock.write('220 test ESMTP\r\n');
    sock.on('data', (d) => {
      buf += d.toString();
      for (;;) {
        if (inData) { const end = buf.indexOf('\r\n.\r\n'); if (end < 0) return; data = buf.slice(0, end); buf = buf.slice(end + 5); inData = false; sock.write('250 queued\r\n'); continue; }
        const i = buf.indexOf('\r\n'); if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2); lines.push(line);
        if (/^EHLO/.test(line)) sock.write('250-test\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
        else if (/^AUTH PLAIN/.test(line)) sock.write('235 ok\r\n');
        else if (/^DATA/.test(line)) { inData = true; sock.write('354 go\r\n'); }
        else if (/^QUIT/.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  const port = await new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
  try {
    const r = await sendSmtp({ allowPrivate: true, host: '127.0.0.1', port, secure: 'none', user: 'u', pass: 'p' },
      { from: 'Zoë Shop <hi@acme.test>', to: 'a@x.co', subject: 'Héllo\r\nBcc: evil@x.co', html: '<p>Hi</p>', text: 'Hi', headers: { 'List-Unsubscribe': '<https://x/u/1>' } });
    assert.match(r.id, /@acme\.test>$/);
    assert.ok(lines.includes('MAIL FROM:<hi@acme.test>') && lines.includes('RCPT TO:<a@x.co>'));
    assert.equal(Buffer.from(lines.find((l) => l.startsWith('AUTH PLAIN')).split(' ')[2], 'base64').toString(), '\u0000u\u0000p');
    assert.ok(!/^Bcc:/m.test(data), 'a line break in the subject cannot add headers');
    assert.match(data, /^From: =\?UTF-8\?B\?.+\?= <hi@acme\.test>$/m);
    assert.match(data, /^List-Unsubscribe: <https:\/\/x\/u\/1>$/m);
    assert.ok(data.includes(Buffer.from('<p>Hi</p>').toString('base64')));
  } finally { server.close(); }
  assert.match(buildMime({ from: 'a@b.co', to: 'c@d.co', subject: 's', html: 'h', text: 't' }).data, /multipart\/alternative/);
});

test('a campaign can go to hand-picked people and to everyone who joined recently, and still only to subscribed people', () => {
  const t = setup();
  const p = (email, consent = true) => upsertProfile(t.app, t.brandId, { email }, { consent, source: 'test' }).profile;
  const a = p('a@x.test'); const b = p('b@x.test'); const off = p('off@x.test', false);
  t.advance(40 * DAY);
  const fresh = p('fresh@x.test');
  const names = (aud) => audienceProfiles(t.app, t.brandId, aud).eligible.map((x) => x.email).sort();
  assert.deepEqual(names({ people: [a.id, b.id] }), ['a@x.test', 'b@x.test']);
  assert.deepEqual(names({ people: [a.id, off.id] }), ['a@x.test'], 'someone not subscribed is still left out');
  assert.deepEqual(names({ joined_days: 30 }), ['fresh@x.test']);
  assert.deepEqual(names({ people: [a.id], joined_days: 30 }), ['a@x.test', 'fresh@x.test']);
  // A person picked by name stays in even when a "leave out" rule would remove them.
  const club = t.app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Club', 1)`, t.brandId);
  addToList(t.app, t.brandId, club, a.id, { source: 'test', trigger: false });
  assert.deepEqual(names({ all: true, exclude_lists: [club] }).includes('a@x.test'), false);
  assert.deepEqual(names({ all: true, exclude_lists: [club], people: [a.id] }).includes('a@x.test'), true);
  // Another brand's person cannot be added by id.
  const other = t.app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, created_at) VALUES('o','O','O','o@o.test','x','none',0,'pk_o',1)`);
  const stranger = upsertProfile(t.app, other, { email: 's@x.test' }, { consent: true, source: 'test' }).profile;
  assert.deepEqual(names({ people: [stranger.id] }), []);
  assert.equal(cleanAudience({ joined_days: 9999 }).joined_days, 0);
  assert.equal(cleanAudience({ people: Array.from({ length: 900 }, (_, i) => i + 1) }).people.length, 500);
});

test('a mail server refusing the recipient: a missing mailbox is a hard bounce, a policy or spam block is not', async () => {
  assert.equal(badMailbox(550, '550 5.1.1 <a@x.co>: Recipient address rejected: User unknown'), true);
  assert.equal(badMailbox(550, '550 5.7.1 Message rejected as spam'), false);
  assert.equal(badMailbox(550, '550 No such user here'), true);
  assert.equal(badMailbox(552, '552 Mailbox full'), false);
  assert.equal(badMailbox(550, '550 5.1.8 Bad sender address domain'), false);
  assert.equal(badMailbox(450, '450 4.1.1 try later'), false);
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('error', () => {});
    sock.write('220 test ESMTP\r\n');
    sock.on('data', (d) => {
      buf += d.toString();
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^EHLO/.test(line)) sock.write('250 OK\r\n');
        else if (/^RCPT TO:<dead@/.test(line)) sock.write('550 5.1.1 <dead@x.co>: Recipient address rejected: User unknown\r\n');
        else if (/^QUIT/.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  const port = await new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
  try {
    const err = await sendSmtp({ allowPrivate: true, host: '127.0.0.1', port, secure: 'none' }, { from: 'hi@acme.test', to: 'dead@x.co', subject: 's', html: 'h', text: 't' }).catch((e) => e);
    assert.equal(err.permanent, true);
    assert.equal(err.badAddress, true);
  } finally { server.close(); }
});

test('0.7.5: a send cut off by a restart goes again only through the same Resend account', async () => {
  const { recoverInterrupted, accountMark } = await import('../server/sender.js');
  const t = setup();
  const now = t.app.now();
  const key = (k) => t.app.secrets.encrypt({ api_key: k });
  const resend = t.app.db.insert(`INSERT INTO brands(slug, name, from_email, provider, provider_config, live, public_key, created_at) VALUES('r','R','a@r.test','resend',?,1,'pk_r',?)`, key('re_one'), now);
  const smtp = t.app.db.insert(`INSERT INTO brands(slug, name, from_email, provider, live, public_key, created_at) VALUES('s','S','a@s.test','smtp',1,'pk_s',?)`, now);
  const brand = (id) => t.app.db.get('SELECT * FROM brands WHERE id = ?', id);
  const msg = (b, extra = {}) => t.app.db.insert(`INSERT INTO messages(brand_id, kind, to_email, to_phone, status, claim_mark, retry_until, token, created_at, send_after, channel) VALUES(?,?,?,?,'sending',?,?,?,?,?,?)`,
    b, 'campaign', extra.phone ? '' : 'x@y.test', extra.phone || '', extra.mark ?? accountMark(t.app, brand(b)), extra.until ?? null, 'tok' + Math.random(), now, extra.after ?? now - 3600e3, extra.phone ? 'sms' : 'email');
  const fresh = msg(resend), old = msg(resend, { after: now - 30 * 3600e3 }), own = msg(smtp), text = msg(resend, { phone: '+17325550100' });
  // Claimed through the mail server before the brand switched to Resend; claimed with a key since replaced; from before 0.7.5.
  const switched = msg(resend, { mark: accountMark(t.app, { ...brand(resend), provider: 'smtp' }) });
  const rekeyed = msg(resend, { mark: accountMark(t.app, { ...brand(resend), provider_config: key('re_two') }) });
  const unmarked = msg(resend, { mark: '' });
  // A second restart keeps the first deadline, even when it has passed.
  const again = msg(resend, { until: now - 1 });
  // The same key saved again (sealed differently) is still the same account.
  t.app.db.run('UPDATE brands SET provider_config = ? WHERE id = ?', key('re_one'), resend);
  assert.deepEqual(recoverInterrupted(t.app), { retried: 1, failed: 7 });
  const row = (id) => t.app.db.get('SELECT status, retry_until, provider_id FROM messages WHERE id = ?', id);
  assert.equal(row(fresh).status, 'queued', 'Resend email inside the 24-hour window is sent again');
  assert.equal(row(fresh).retry_until, now - 3600e3 + 23 * 3600e3, 'with a deadline from when it first came due');
  assert.equal(row(fresh).provider_id, '', 'the delivery id stays empty for early delivery reports');
  for (const [id, why] of [[old, 'too old for the repeat check'], [own, 'own mail server has no repeat check'], [text, 'Twilio has no repeat check'], [switched, 'it was going through another service'], [rekeyed, 'another Resend key'], [unmarked, 'no record of where it went'], [again, 'past the first deadline']]) assert.equal(row(id).status, 'failed', why);
});

test('0.7.5: a resent email is failed, not sent, when held past its deadline or when the account changed', async () => {
  const { accountMark } = await import('../server/sender.js');
  const t = setup({ live: true });
  const now = t.app.now();
  const mark = accountMark(t.app, t.app.db.get('SELECT * FROM brands WHERE id = ?', t.brandId));
  const add = (to, until, m = mark) => t.app.db.insert(`INSERT INTO messages(brand_id, kind, to_email, subject, html, text, status, claim_mark, retry_until, token, created_at, send_after) VALUES(?, 'test', ?, 'Hi', '<p>Hi</p>', 'Hi', 'queued', ?, ?, ?, ?, ?)`, t.brandId, to, m, until, 't' + to, now, now - 1);
  const late = add('late@x.test', now - 1), moved = add('moved@x.test', now + 3600e3, 'another-account'), ok = add('ok@x.test', now + 3600e3);
  await t.run();
  const st = (id) => t.app.db.get('SELECT status FROM messages WHERE id = ?', id).status;
  assert.equal(st(late), 'failed');
  assert.equal(st(moved), 'failed');
  assert.equal(st(ok), 'sent');
  assert.deepEqual(t.sent.map((m) => m.to), ['ok@x.test']);
});
