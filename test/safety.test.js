// Regression tests for the ways an email tool can hurt people: duplicates, mail after opt-out, mail in the wrong mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile, addToList, trackEvent, unsubscribe } from '../server/audience.js';
import { tickFlows, cleanSteps } from '../server/flows.js';
import { tickCampaigns } from '../server/campaigns.js';
import { tickSender } from '../server/sender.js';
import { buildEmail, contextFor } from '../server/render.js';
import { importPeople } from '../server/csv.js';
import { sendSmtp } from '../server/providers/smtp.js';

const HOUR = 3600e3;

function setup({ live = true, send } = {}) {
  let clock = Date.UTC(2026, 0, 1);
  const sent = [];
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 's', isLocal: false, setupToken: 'code', tickMs: 1e9, dbFile: ':memory:' };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {},
    providers: { fake: { send: send || (async (_c, m) => { sent.push(m); return { id: 'p' + sent.length }; }) } } });
  const { app } = inst;
  const brandId = app.db.insert(`INSERT INTO brands(slug, name, from_email, postal_address, provider, live, rate_per_min, public_key, created_at) VALUES('a','Acme','hi@acme.test','1 Main St','fake',?,?,'pk',1)`, live ? 1 : 0, 600);
  const listId = app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Leads', 1)`, brandId);
  const flow = (o) => app.db.insert(`INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,'live',?,?,?,?,?,1,1)`,
    brandId, 'F', o.kind || 'marketing', JSON.stringify(o.trigger), o.reentry || 'once', o.exit_event || '', JSON.stringify(cleanSteps(o.steps)));
  const person = (email, consent = true) => upsertProfile(app, brandId, { email }, { consent }).profile;
  const campaign = (approvedLive) => app.db.insert(`INSERT INTO campaigns(brand_id, name, subject, blocks, audience, status, approved_at, approved_live, scheduled_at, created_at, updated_at) VALUES(?,?,?,?,?,'scheduled',1,?,1,1,1)`,
    brandId, 'C', 'News', JSON.stringify([{ type: 'text', text: 'Hi' }]), JSON.stringify({ all: true }), approvedLive ? 1 : 0);
  return { inst, app, brandId, listId, flow, person, campaign, sent, advance: (ms) => { clock += ms; },
    run: async () => { tickCampaigns(app); tickFlows(app); await tickSender(app); }, msgs: () => app.db.all('SELECT * FROM messages ORDER BY id') };
}
const mail = (subject) => ({ type: 'email', subject, blocks: [{ type: 'text', text: 'x' }] });

test('uncertain delivery is never retried', async () => {
  let calls = 0;
  const t = setup({ send: async () => { calls++; throw Object.assign(new Error('socket closed'), { ambiguous: true }); } });
  t.person('a@x.co'); t.campaign(true);
  await t.run(); t.advance(HOUR); await t.run(); t.advance(HOUR); await t.run();
  assert.equal(calls, 1);
  assert.equal(t.msgs()[0].status, 'failed');
  assert.match(t.msgs()[0].reason, /may or may not have arrived/);
});

test('smtp: a dropped connection after the message is handed over is flagged as uncertain', async () => {
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let inData = false;
    sock.write('220 x\r\n');
    sock.on('data', (d) => {
      const s = d.toString();
      if (inData) { if (s.includes('\r\n.\r\n')) sock.destroy(); return; }
      if (/^EHLO/.test(s)) sock.write('250 OK\r\n'); else if (/^DATA/.test(s)) { inData = true; sock.write('354 go\r\n'); } else sock.write('250 ok\r\n');
    });
  });
  const port = await new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
  try {
    await assert.rejects(sendSmtp({ allowPrivate: true, host: '127.0.0.1', port, secure: 'none' }, { from: 'a@b.co', to: 'c@d.co', subject: 's', html: 'h', text: 't' }), (e) => e.ambiguous === true);
  } finally { server.close(); }
});

test('smtp: will not sign in over an unencrypted connection to a remote host', async () => {
  // "localhost" resolves locally but is treated as local; use a name that is not on the loopback allow-list.
  const server = net.createServer((sock) => { sock.on('error', () => {}); sock.write('220 x\r\n'); sock.on('data', () => sock.write('250 AUTH PLAIN\r\n')); });
  const port = await new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
  try {
    await assert.rejects(sendSmtp({ allowPrivate: true, host: 'localhost.', port, secure: '', user: 'u', pass: 'p' }, { from: 'a@b.co', to: 'c@d.co', subject: 's', html: 'h', text: 't' }), /unencrypted/);
  } finally { server.close(); }
});

test('a campaign approved as a test run stays a test run after the brand goes live', async () => {
  const t = setup({ live: false });
  for (let i = 0; i < 3; i++) t.person(`p${i}@x.co`);
  const queued = t.campaign(false);
  tickCampaigns(t.app); // recipients are queued in test mode
  t.app.db.run('UPDATE brands SET live = 1 WHERE id = ?', t.brandId); // owner flips to live before the queue drains
  await t.run();
  assert.equal(t.sent.length, 0);
  assert.deepEqual(t.msgs().map((m) => m.status), ['dry', 'dry', 'dry']);
  // and one approved in test mode but not yet started goes back to draft for a fresh look
  const later = t.campaign(false);
  await t.run();
  assert.equal(t.app.db.get('SELECT status FROM campaigns WHERE id = ?', later).status, 'draft');
  assert.equal(t.app.db.get('SELECT status FROM campaigns WHERE id = ?', queued).status, 'sent');
});

test('cancelling a campaign stops mail that was waiting on a retry', async () => {
  let fail = true;
  const t = setup({ send: async (_c, m) => { if (fail) throw new Error('outage'); t.sent.push(m); return { id: '1' }; } });
  t.person('a@x.co'); const id = t.campaign(true);
  await t.run();
  assert.equal(t.msgs()[0].status, 'queued');
  t.app.db.run(`UPDATE campaigns SET status = 'cancelled' WHERE id = ?`, id);
  fail = false; t.advance(HOUR); await t.run();
  assert.equal(t.sent.length, 0);
  assert.equal(t.msgs()[0].reason, 'campaign was cancelled');
});

test('a paused automation holds queued mail; an exit event cancels it', async () => {
  const t = setup();
  const f = t.flow({ trigger: { type: 'event', event: 'Started Checkout' }, reentry: 'one_at_a_time', exit_event: 'Placed Order', steps: [mail('Come back')] });
  const p = t.person('a@x.co');
  trackEvent(t.app, t.brandId, p.id, { name: 'Started Checkout' });
  tickFlows(t.app);
  t.app.db.run(`UPDATE flows SET status = 'paused' WHERE id = ?`, f);
  await tickSender(t.app);
  assert.equal(t.sent.length, 0);
  assert.equal(t.msgs()[0].status, 'queued', 'held, not dropped');
  trackEvent(t.app, t.brandId, p.id, { name: 'Placed Order' }); // same millisecond as the start: still counts
  t.app.db.run(`UPDATE flows SET status = 'live' WHERE id = ?`, f);
  t.advance(HOUR); await t.run();
  assert.equal(t.sent.length, 0);
  assert.equal(t.msgs()[0].status, 'skipped');
});

test('re-entry: every shipment gets its own email; reminders do not overlap', async () => {
  const t = setup();
  t.flow({ kind: 'transactional', reentry: 'always', trigger: { type: 'event', event: 'Shipped' }, steps: [{ type: 'delay', amount: 1, unit: 'hours' }, mail('{{ event.item }} shipped')] });
  t.flow({ reentry: 'one_at_a_time', trigger: { type: 'event', event: 'Cart' }, steps: [{ type: 'delay', amount: 1, unit: 'hours' }, mail('Cart')] });
  const p = t.person('a@x.co');
  for (const item of ['Letter 1', 'Letter 2']) trackEvent(t.app, t.brandId, p.id, { name: 'Shipped', props: { item } });
  trackEvent(t.app, t.brandId, p.id, { name: 'Cart' }); trackEvent(t.app, t.brandId, p.id, { name: 'Cart' });
  await t.run();
  t.advance(HOUR); await t.run();
  assert.deepEqual(t.sent.map((m) => m.subject).sort(), ['Cart', 'Letter 1 shipped', 'Letter 2 shipped']);
  assert.throws(() => trackEvent(t.app, t.brandId, p.id, { name: 'Shipped', props: { big: 'x'.repeat(20000) } }), /too large/);
});

test('a public form cannot undo an unsubscribe', async () => {
  const t = setup();
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  try {
    const p = t.person('gone@x.co');
    unsubscribe(t.app, p);
    t.app.db.run(`INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,?,?,?,1)`, t.brandId, t.listId, 'F', '{}', 'tok123456789');
    const r = await fetch(`http://127.0.0.1:${addr.port}/api/v1/forms/tok123456789`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'gone@x.co' }) });
    assert.equal(r.status, 200, 'the form gives nothing away');
    assert.equal(t.app.db.get(`SELECT status FROM profiles WHERE email = 'gone@x.co'`).status, 'unsubscribed');
  } finally { await new Promise((res) => t.inst.server.close(res)); }
});

test('import: bounced and spam rows are blocked for every kind of mail', async () => {
  const t = setup();
  t.flow({ kind: 'transactional', reentry: 'always', trigger: { type: 'event', event: 'Shipped' }, steps: [mail('Shipped')] });
  const r = importPeople(t.app, t.brandId, 'Email,Status\nbad@x.co,BOUNCED\nspam@x.co,complained\nok@x.co,subscribed\n', {});
  assert.equal(r.blocked, 2);
  for (const e of ['bad@x.co', 'spam@x.co', 'ok@x.co']) trackEvent(t.app, t.brandId, t.app.db.get('SELECT id FROM profiles WHERE email = ?', e).id, { name: 'Shipped' });
  await t.run();
  assert.deepEqual(t.sent.map((m) => m.to), ['ok@x.co']);
});

test('pasted HTML: apostrophes cannot break out of attributes, script links are removed, the word "unsubscribe" alone is not enough', () => {
  const brand = { name: 'Acme', postal_address: '1 Main St', theme: '{}', logo_url: '', website: '' };
  const ctx = contextFor(brand, { email: 'a@b.co', first_name: "x' onmouseover='alert(1)", props: JSON.stringify({ url: 'javascript:alert(1)' }) }, { unsubscribe_url: 'https://m.test/u/t' });
  const out = buildEmail(brand, { subject: 's', mode: 'html', html: "<p title='{{ first_name }}'>Hi</p><a href=\"{{ props.url }}\">go</a><!-- how to unsubscribe: reply -->" }, ctx);
  assert.ok(!out.html.includes("onmouseover='alert"));
  assert.ok(!/href="javascript:/i.test(out.html));
  assert.match(out.html, /href="https:\/\/m\.test\/u\/t"/, 'a real unsubscribe link was added');
  assert.match(out.html, /1 Main St/);
  const own = buildEmail(brand, { subject: 's', mode: 'html', html: '<p>Hi</p><a href="{{ unsubscribe_url }}">Leave</a>' }, ctx);
  assert.match(own.html, /1 Main St/, 'the postal address is added even when the template brings its own unsubscribe link');
});

test('imported templates: if / elif / else, link tag, preview text, author comments removed, per-email From name', async () => {
  const { renderTags, applyConditionals } = await import('../server/render.js');
  const { fromHeader } = await import('../server/sender.js');
  const tpl = "{% if event.kind == 'in_between' %}Surprise from {{ event.crew|default:'the Crew' }}{% elif event.letter_no %}Letter {{ event.letter_no }}{% else %}Next letter{% endif %}";
  assert.equal(renderTags(tpl, { event: { kind: 'in_between', crew: 'Pip' } }), 'Surprise from Pip');
  assert.equal(renderTags(tpl, { event: { kind: 'letter', letter_no: 3 } }), 'Letter 3');
  assert.equal(renderTags(tpl, { event: {} }), 'Next letter');
  assert.equal(applyConditionals('{% if a and not b %}yes{% endif %}{% if a %}{% if c != "x" %}in{% endif %}{% endif %}', { a: 1, b: '', c: 'y' }), 'yesin');
  assert.equal(applyConditionals('broken {% endif %} tail', {}), 'broken {% endif %} tail', 'unbalanced tags are left as written');
  const brand = { name: 'Acme', from_name: 'Acme', from_email: 'hi@acme.test', postal_address: '1 Main St', theme: '{}', logo_url: '', website: '' };
  const ctx = contextFor(brand, { email: 'a@b.co', first_name: 'Ann', props: '{}' }, { unsubscribe_url: 'https://m.test/u/t?m=1' });
  const out = buildEmail(brand, { subject: 's', preheader: 'Peek & see', mode: 'html',
    html: '<!-- note: {% unsubscribe %} required --><html><body style="margin:0"><p>Hi</p><a href="{% unsubscribe_link %}">leave</a> {{ organization.full_address|default:\'x\' }}</body></html>' }, ctx);
  assert.match(out.html, /<body style="margin:0"><div style="display:none[^>]*>Peek &amp; see<\/div>/);
  assert.match(out.html, /<a href="https:\/\/m\.test\/u\/t\?m=1">leave<\/a> 1 Main St/);
  assert.ok(!out.html.includes('note:'));
  assert.equal(fromHeader(brand, 'Ana and the Team'), 'Ana and the Team <hi@acme.test>');
  assert.equal(fromHeader(brand, ''), 'Acme <hi@acme.test>');
});

test('template edge cases: hidden-branch unsubscribe, Outlook markers, quoted and/or, preview text merged once, punctuated From name', async () => {
  const { applyConditionals } = await import('../server/render.js');
  const { fromHeader } = await import('../server/sender.js');
  const brand = { name: 'Acme', from_name: 'Sam, Founder', from_email: 'hi@acme.test', postal_address: '1 Main St', theme: '{}', logo_url: '', website: '' };
  const ctx = contextFor(brand, { email: 'a@b.co', first_name: '{{ email }}', props: '{}' }, { unsubscribe_url: 'https://m.test/u/t?m=1' });
  const out = buildEmail(brand, { subject: 's', preheader: 'For {{ first_name }}', mode: 'html',
    html: '<html><body><!--[if mso]><table><![endif]--><p>Hi</p>{% if props.vip %}<a href="{% unsubscribe_link %}">leave</a>{% endif %}<!--[if !mso]><!--><b>x</b><!--<![endif]--></body></html>' }, ctx);
  assert.match(out.html, /href="https:\/\/m\.test\/u\/t\?m=1"/, 'the fallback footer was added because the only link was in a branch that is not shown');
  assert.ok(out.html.includes('<!--[if mso]><table><![endif]-->') && out.html.includes('<!--<![endif]-->'), 'Outlook markers survive');
  assert.match(out.html, /For \{\{ email \}\}<\/div>/, 'a value that looks like a tag is shown as text, not run');
  assert.equal(applyConditionals("{% if who == 'Ana and the Team' or n == 'x or y' %}ok{% endif %}", { who: 'Ana and the Team' }), 'ok');
  assert.equal(fromHeader(brand), '"Sam, Founder" <hi@acme.test>');
});

test('brand export / import: setup moves, people and keys do not, list links are remapped, automations arrive off', async () => {
  const { exportBrand, importBrand } = await import('../server/portable.js');
  const t = setup();
  const members = t.app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Members', 1)`, t.brandId);
  t.flow({ trigger: { type: 'list_join', list_id: t.listId }, steps: [mail('One'), { type: 'split', rules: { match: 'all', conditions: [{ type: 'list', op: 'in', list_id: members }] }, yes: [], no: [mail('Two')] }] });
  t.person('someone@x.co');
  t.app.db.run(`UPDATE brands SET provider_config = 'secret-blob' WHERE id = ?`, t.brandId);
  const file = JSON.parse(JSON.stringify(exportBrand(t.app, t.brandId)));
  assert.ok(!JSON.stringify(file).includes('someone@x.co') && !JSON.stringify(file).includes('secret-blob'));
  t.app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Padding so ids differ', 1)`, t.brandId);
  const r = importBrand(t.app, file);
  const lists = Object.fromEntries(t.app.db.all('SELECT name, id FROM lists WHERE brand_id = ?', r.id).map((l) => [l.name, l.id]));
  const f = t.app.db.get('SELECT * FROM flows WHERE brand_id = ?', r.id);
  assert.equal(f.status, 'draft');
  assert.equal(JSON.parse(f.trigger_def).list_id, lists.Leads);
  assert.equal(JSON.parse(f.steps)[1].rules.conditions[0].list_id, lists.Members);
  const b = t.app.db.get('SELECT * FROM brands WHERE id = ?', r.id);
  assert.deepEqual([b.live, b.provider, b.slug], [0, 'none', 'acme']);
  assert.equal(importBrand(t.app, file).id > r.id, true);
  assert.equal(t.app.db.get('SELECT slug FROM brands ORDER BY id DESC LIMIT 1').slug, 'acme-2', 'a second import gets its own short name');
  assert.throws(() => importBrand(t.app, { format: 'other' }), /not an Own Your Email brand file/);
});

test('railway settings: needs a disk, listens publicly, uses its address and proxy', async () => {
  const { loadConfig } = await import('../server/index.js');
  assert.throws(() => loadConfig({ RAILWAY_ENVIRONMENT_NAME: 'production', APP_SECRET: 'x' }), /No disk attached/);
  const c = loadConfig({ RAILWAY_ENVIRONMENT_NAME: 'production', RAILWAY_VOLUME_MOUNT_PATH: '/data', RAILWAY_PUBLIC_DOMAIN: 'mr.up.railway.app', APP_SECRET: 'x', PORT: '8080' });
  assert.deepEqual([c.host, c.publicUrl, c.trustProxy, c.isLocal, c.port], ['0.0.0.0', 'https://mr.up.railway.app', true, false, 8080]);
  assert.equal(c.dataDir.replace(/\\/g, '/').replace(/^[A-Z]:/i, ''), '/data');
});

test('brand file: personal rules stay behind, broken list links and oversize files are refused, Railway data must stay on the disk', async () => {
  const { exportBrand, importBrand } = await import('../server/portable.js');
  const { loadConfig } = await import('../server/index.js');
  const t = setup();
  t.app.db.run('INSERT INTO segments(brand_id, name, rules, created_at) VALUES(?,?,?,1)', t.brandId, 'VIP',
    JSON.stringify({ match: 'any', conditions: [{ type: 'prop', field: 'email', op: 'eq', value: 'vip@x.co' }, { type: 'prop', field: 'props.plan', op: 'eq', value: 'gold' }] }));
  const file = exportBrand(t.app, t.brandId);
  assert.ok(!JSON.stringify(file).includes('vip@x.co'));
  assert.equal(file.notes.length, 1);
  const bad = structuredClone(file);
  bad.segments.push({ name: 'Ghost', rules: { match: 'all', conditions: [{ type: 'list', op: 'not_in', list_id: 999 }] } });
  const before = t.app.db.get('SELECT COUNT(*) AS n FROM brands').n;
  assert.throws(() => importBrand(t.app, bad), /not in the file/);
  assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM brands').n, before, 'a refused import leaves nothing half-made');
  assert.throws(() => importBrand(t.app, { ...file, lists: new Array(201).fill({ id: 1, name: 'x' }) }), /more lists/);
  const env = { RAILWAY_ENVIRONMENT_NAME: 'production', RAILWAY_VOLUME_MOUNT_PATH: '/data', APP_SECRET: 'x' };
  assert.throws(() => loadConfig({ ...env, MAILROOM_DATA: '/tmp/mr' }), /must be on the attached disk/);
  assert.throws(() => loadConfig({ ...env, MAILROOM_DB: '/app/mailroom.db' }), /must be on the attached disk/);
  assert.throws(() => loadConfig({ RAILWAY_ENVIRONMENT_NAME: 'production', MAILROOM_DATA: '/data', APP_SECRET: 'x' }), /No disk attached/);
});

test('brand file: name and phone rules are neutralised, never widened; missing trigger and form lists are refused', async () => {
  const { exportBrand, importBrand } = await import('../server/portable.js');
  const { matchProfiles } = await import('../server/rules.js');
  const t = setup();
  t.person('a@x.co'); t.person('b@x.co');
  t.app.db.run('INSERT INTO segments(brand_id, name, rules, created_at) VALUES(?,?,?,1)', t.brandId, 'Just Ann', JSON.stringify({ match: 'all', conditions: [{ type: 'prop', field: 'first_name', op: 'eq', value: 'Ann' }] }));
  t.app.db.run('INSERT INTO segments(brand_id, name, rules, created_at) VALUES(?,?,?,1)', t.brandId, 'Phone', JSON.stringify({ match: 'all', conditions: [{ type: 'prop', field: 'props.phone', op: 'eq', value: '(908) 555-0100' }] }));
  const file = exportBrand(t.app, t.brandId);
  const text = JSON.stringify(file);
  assert.ok(!text.includes('"Ann"') && !text.includes('555-0100'));
  const r = importBrand(t.app, file);
  for (const s of t.app.db.all('SELECT rules FROM segments WHERE brand_id = ?', r.id)) assert.equal(matchProfiles(t.app, t.brandId, JSON.parse(s.rules)).length, 0, 'a scrubbed rule matches nobody');
  const noList = structuredClone(file);
  noList.flows = [{ name: 'F', kind: 'marketing', trigger: { type: 'list_join', list_id: 4242 }, reentry: 'once', steps: [] }];
  assert.throws(() => importBrand(t.app, noList), /starts from a list that is not in the file/);
  const noFormList = structuredClone(file);
  noFormList.forms = [{ name: 'Footer', list_id: 4242, config: {} }];
  assert.throws(() => importBrand(t.app, noFormList), /adds people to a list that is not in the file/);
});

test('logins: invite link makes a member who sees only their brands; owner-only actions; reset link signs them out; links work once', async () => {
  const t = setup();
  const other = t.app.db.insert(`INSERT INTO brands(slug, name, public_key, created_at) VALUES('beta','Beta Shop','pk_j',1)`);
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  const base = `http://127.0.0.1:${addr.port}`;
  const agent = () => {
    const a = { cookie: '', csrf: '' };
    a.call = async (method, path, body) => {
      const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(a.cookie ? { Cookie: a.cookie, 'X-CSRF': a.csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const set = r.headers.get('set-cookie'); if (set) a.cookie = set.split(';')[0];
      const json = await r.json().catch(() => null);
      if (json?.csrf) a.csrf = json.csrf;
      return { status: r.status, json };
    };
    return a;
  };
  try {
    const owner = agent();
    await owner.call('POST', '/api/setup', { email: 'own@x.co', password: 'owner password 1', setup_token: 'code' });
    const inv = await owner.call('POST', '/api/admin/invites', { name: 'Sam', all_brands: false, brands: [other] });
    const token = inv.json.link.split('/join/')[1];
    assert.equal((await agent().call('GET', '/api/invite/' + token)).json.name, 'Sam');
    const member = agent();
    assert.equal((await member.call('POST', '/api/invite/' + token, { email: 'own@x.co', password: 'member password 1' })).status, 409, 'cannot take an existing email');
    assert.equal((await member.call('POST', '/api/invite/' + token, { email: 'member@x.co', password: 'member password 1' })).status, 200);
    assert.equal((await agent().call('POST', '/api/invite/' + token, { email: 'again@x.co', password: 'another pass 1' })).status, 410, 'a link works once');
    const seen = (await member.call('GET', '/api/admin/brands')).json.brands.map((b) => b.name);
    assert.deepEqual(seen, ['Beta Shop']);
    assert.equal((await member.call('GET', `/api/admin/b/${t.brandId}/profiles`)).status, 404, 'other brands look like they do not exist');
    assert.equal((await member.call('GET', `/api/admin/b/${other}/profiles`)).status, 200);
    assert.equal((await member.call('GET', '/api/admin/users')).status, 403);
    assert.equal((await member.call('POST', '/api/admin/invites', { name: 'x', all_brands: true })).status, 403);
    assert.equal((await member.call('DELETE', `/api/admin/b/${other}`, { confirm: 'Beta Shop' })).status, 403, 'only the owner deletes a brand');
    // Each brand brings its own month of included emails, so only the owner adds brands.
    assert.equal((await member.call('POST', '/api/admin/brands', { name: 'Their Shop' })).status, 403, 'a member cannot add a brand');
    assert.equal((await member.call('POST', '/api/admin/brands/import', { format: 'x' })).status, 403, 'nor import one');
    const users = (await owner.call('GET', '/api/admin/users')).json.users;
    const memberId = users.find((u) => u.email === 'member@x.co').id;
    assert.equal((await owner.call('PATCH', `/api/admin/users/${users[0].id}`, { all_brands: false })).status, 400, 'the owner cannot be demoted');
    await owner.call('PATCH', `/api/admin/users/${memberId}`, { all_brands: true });
    assert.equal((await member.call('GET', '/api/admin/brands')).json.brands.length, 2);
    const reset = await owner.call('POST', `/api/admin/users/${memberId}/reset`, {});
    const r2 = agent();
    assert.equal((await r2.call('POST', '/api/invite/' + reset.json.link.split('/join/')[1], { password: 'brand new pass 1' })).status, 200);
    assert.equal((await member.call('GET', '/api/admin/brands')).status, 401, 'the old session is signed out');
    assert.equal((await r2.call('GET', '/api/admin/brands')).status, 200);
    await owner.call('DELETE', `/api/admin/users/${memberId}`);
    assert.equal((await r2.call('GET', '/api/admin/brands')).status, 401, 'a removed login is signed out at once');
  } finally { await new Promise((res) => t.inst.server.close(res)); }
});

test('logins: a database from before logins upgrades with its one user as owner', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { openDb, MIGRATIONS } = await import('../server/db.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-up-'));
  const file = path.join(dir, 'm.db');
  const raw = new DatabaseSync(file);
  raw.exec(MIGRATIONS[0]); raw.exec('PRAGMA user_version = 1');
  raw.exec("INSERT INTO users(email, pass_hash, created_at) VALUES('old@x.co','h',1)");
  raw.close();
  const db = openDb(file);
  assert.deepEqual({ ...db.get('SELECT role, all_brands FROM users') }, { role: 'owner', all_brands: 1 });
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('logins hardening: members cannot make site keys; changing the mail server needs the password again; password change cancels reset links', async () => {
  const t = setup();
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  const base = `http://127.0.0.1:${addr.port}`;
  const agent = () => {
    const a = { cookie: '', csrf: '' };
    a.call = async (method, path, body) => {
      const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(a.cookie ? { Cookie: a.cookie, 'X-CSRF': a.csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const set = r.headers.get('set-cookie'); if (set) a.cookie = set.split(';')[0];
      const json = await r.json().catch(() => null);
      if (json?.csrf) a.csrf = json.csrf;
      return { status: r.status, json };
    };
    return a;
  };
  try {
    const owner = agent();
    await owner.call('POST', '/api/setup', { email: 'own@x.co', password: 'owner password 1', setup_token: 'code' });
    const B = `/api/admin/b/${t.brandId}`;
    await owner.call('PATCH', B, { provider: 'smtp', provider_config: { host: 'smtp.good.test', port: '465', secure: 'tls', user: 'u', pass: 'real-secret' } });
    assert.equal((await owner.call('PATCH', B, { provider: 'smtp', provider_config: { host: 'smtp.evil.test' } })).status, 400, 'new server, old password: refused');
    assert.equal((await owner.call('PATCH', B, { provider: 'smtp', provider_config: { port: '465' } })).status, 200, 'same server keeps the saved password');
    assert.equal(t.app.secrets.decrypt(t.app.db.get('SELECT provider_config FROM brands WHERE id = ?', t.brandId).provider_config).pass, 'real-secret');
    const inv = await owner.call('POST', '/api/admin/invites', { name: 'M', all_brands: true });
    const m = agent();
    await m.call('POST', '/api/invite/' + inv.json.link.split('/join/')[1], { email: 'm@x.co', password: 'member pass 11' });
    assert.equal((await m.call('POST', B + '/keys', { name: 'x' })).status, 403);
    const id = (await owner.call('GET', '/api/admin/users')).json.users.find((u) => u.email === 'm@x.co').id;
    const reset = await owner.call('POST', `/api/admin/users/${id}/reset`, {});
    await m.call('POST', '/api/admin/password', { current: 'member pass 11', next: 'member pass 22' });
    assert.equal((await agent().call('GET', '/api/invite/' + reset.json.link.split('/join/')[1])).status, 410);
  } finally { await new Promise((res) => t.inst.server.close(res)); }
});

test('domain check: SPF on the send. subdomain and DMARC on the parent domain both count', async () => {
  const { checkDomain } = await import('../server/dns-check.js');
  const records = {
    'send.news.shop.test': ['v=spf1 include:amazonses.com ~all'],
    'resend._domainkey.news.shop.test': ['p=MIGf'],
    '_dmarc.shop.test': ['v=DMARC1; p=none;'],
  };
  const resolver = {
    resolveTxt: async (n) => { if (records[n]) return records[n].map((r) => [r]); throw Object.assign(new Error('no'), { code: 'ENOTFOUND' }); },
    resolveCname: async () => { throw new Error('no'); },
  };
  const r = await checkDomain('hello@news.shop.test', '', resolver);
  assert.deepEqual(r.checks.map((c) => c.status), ['pass', 'pass', 'pass']);
  assert.equal(r.ready, true);
  const none = await checkDomain('hello@other.test', '', resolver);
  assert.deepEqual(none.checks.map((c) => c.status), ['fail', 'unknown', 'fail']);
  assert.match(none.checks[2].help, /_dmarc.other.test/);
});

test('domain check: two DMARC records fail, an unreadable child is not covered by its parent', async () => {
  const { checkDomain } = await import('../server/dns-check.js');
  const make = (records, broken = []) => ({
    resolveTxt: async (n) => {
      if (broken.includes(n)) throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
      if (records[n]) return records[n].map((r) => [r]);
      throw Object.assign(new Error('no'), { code: 'ENOTFOUND' });
    },
    resolveCname: async () => { throw new Error('no'); },
  });
  const dup = await checkDomain('a@shop.test', '', make({ '_dmarc.shop.test': ['v=DMARC1; p=none;', 'v=DMARC1; p=reject;'] }));
  assert.equal(dup.checks[2].status, 'fail');
  assert.match(dup.checks[2].help, /two DMARC records/);
  const slow = await checkDomain('a@news.shop.test', '', make({ '_dmarc.shop.test': ['v=DMARC1; p=none;'] }, ['_dmarc.news.shop.test']));
  assert.equal(slow.checks[2].status, 'unknown');
});
