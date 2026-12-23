// The pre-send check: stops that block approval, warnings that are advice, and leaving out people who never open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile } from '../server/audience.js';
import { audienceProfiles } from '../server/campaigns.js';
import { lintCampaign, mergeTagProblems, readCampaign } from '../server/linter.js';
import { RECIPES } from '../server/recipes.js';
import http from 'node:http';

const DAY = 86400e3;
function setup() {
  let clock = Date.UTC(2026, 0, 1, 15);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:' };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {}, providers: { fake: { send: async () => ({ id: 'p' }) } } });
  const { app } = inst;
  const brandId = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('acme','Acme','Acme','hi@acme.test','1 Main St','fake',1,'pk_test',600,?)`, clock);
  const brand = () => app.db.get('SELECT * FROM brands WHERE id = ?', brandId);
  const person = (email, props) => upsertProfile(app, brandId, { email, props }, { consent: true, source: 'test' }).profile;
  const campaign = (fields = {}) => {
    const f = { subject: 'Fall sale starts Friday', preheader: 'Twenty percent off', mode: 'blocks', blocks: JSON.stringify([{ type: 'text', text: 'Hi {{ first_name }}, the fall sale starts Friday.' }]), html: '', audience: '{"all":true}', ...fields };
    const id = app.db.insert(`INSERT INTO campaigns(brand_id, name, subject, preheader, mode, blocks, html, audience, status, created_at, updated_at) VALUES(?, 'C', ?, ?, ?, ?, ?, ?, 'draft', 1, 1)`, brandId, f.subject, f.preheader, f.mode, f.blocks, f.html, f.audience);
    return app.db.get('SELECT * FROM campaigns WHERE id = ?', id);
  };
  let n = 0;
  const sentTo = (p, { opened = false, ago = 10 } = {}) => app.db.insert(`INSERT INTO messages(brand_id, profile_id, kind, to_email, status, token, created_at, send_after, sent_at, opened_at, channel) VALUES(?,?,'campaign',?,'sent',?,?,?,?,?,'email')`,
    brandId, p.id, p.email, 't' + ++n, clock - ago * DAY, clock - ago * DAY, clock - ago * DAY, opened ? clock - ago * DAY : null);
  const codes = (c) => { const r = lintCampaign(app, brand(), c); return { stops: r.stops.map((x) => x.code), warns: r.warns.map((x) => x.code), r }; };
  return { inst, app, brandId, brand, person, campaign, sentTo, codes, advance: (ms) => { clock += ms; } };
}

test('merge tags: our own and Klaviyo\'s pass; Mailchimp\'s and other services\' are caught with a fix', () => {
  const ok = mergeTagProblems('{{ first_name|default:"there" }} {{ person.first_name }} {{ organization.name }} {{ brand.website }} {% if first_name %}x{% endif %} {% unsubscribe %} {{ event.item }}');
  assert.deepEqual(ok, { foreign: [], unknown: [] });
  const bad = mergeTagProblems('Hi *|FNAME|*, {{ subscriber.first_name }} {% web_view %} {{ plan }} &#123;&#123; contact.email &#125;&#125;');
  assert.deepEqual(bad.foreign.map((f) => [f.tag, f.fix]), [['*|FNAME|*', '{{ first_name }}'], ['{{ subscriber.first_name }}', '{{ first_name }}'], ['{{ contact.email }}', '{{ email }}'], ['{% web_view %}', '']]);
  assert.deepEqual(bad.unknown, ['{{ plan }}']);
  // A bare name someone in the brand has saved is fine.
  assert.deepEqual(mergeTagProblems('{{ plan }}', (k) => k === 'plan').unknown, []);
});

test('a clean campaign has nothing to report', () => {
  const t = setup();
  try {
    t.person('ann@shop.test');
    const { stops, warns, r } = t.codes(t.campaign());
    assert.deepEqual(stops, []);
    assert.deepEqual(warns, [], JSON.stringify(r.warns));
  } finally { t.inst.stop(); }
});

test('content problems: foreign tags stop it; links, pictures, size and subject are warnings', () => {
  const t = setup();
  try {
    t.person('ann@shop.test', { plan: 'gold' });
    const html = `<html><body><img src="http://localhost:4467/hero.png"><a href="#">Shop</a><a href="http://shop.test/sale">Sale</a> {{ plan }} {{ tier }} {{ event.item }}</body></html>`;
    const { stops, warns } = t.codes(t.campaign({ mode: 'html', html, subject: 'HUGE SALE TODAY!! ACT NOW', preheader: '' }));
    assert.deepEqual(stops, []);
    for (const w of ['dead_links', 'local_links', 'http_links', 'no_alt', 'no_preheader', 'unknown_tags', 'event_tags']) assert.ok(warns.includes(w), w + ' in ' + warns);
    assert.ok(!warns.includes('size'));
    const big = t.codes(t.campaign({ mode: 'html', html: '<p>' + 'Lots of words here. '.repeat(6000) + '</p>' }));
    assert.ok(big.warns.includes('size'));
    const foreign = t.codes(t.campaign({ subject: 'Hi *|FNAME|*' }));
    assert.deepEqual(foreign.stops, ['foreign_tags']);
    assert.match(foreign.r.stops[0].text, /\*\|FNAME\|\* \(use \{\{ first_name \}\}\)/);
    assert.deepEqual(t.codes(t.campaign({ subject: 'Hi [[contact.first_name | default: "there"]]' })).stops, ['leftover_tags']);
    assert.deepEqual(t.codes(t.campaign({ subject: 'Our [[big]] sale' })).stops, []);
    // A text campaign is not checked here.
    assert.deepEqual(lintCampaign(t.app, t.brand(), { ...t.campaign({ subject: '*|FNAME|*' }), channel: 'sms' }), { stops: [], warns: [] });
  } finally { t.inst.stop(); }
});

test('audience: mistyped and shared addresses are flagged', () => {
  const t = setup();
  try {
    t.person('pat@gmial.com'); t.person('info@shop.test'); t.person('ann@gmail.com');
    const { warns, r } = t.codes(t.campaign());
    assert.ok(warns.includes('typo_domains') && warns.includes('role_addresses'));
    assert.match(r.warns.find((w) => w.code === 'typo_domains').text, /pat@gmial\.com/);
    assert.doesNotMatch(r.warns.find((w) => w.code === 'typo_domains').text, /ann@gmail/);
  } finally { t.inst.stop(); }
});

test('people who never open are flagged, and can be left out; picked-by-name people stay', () => {
  const t = setup();
  try {
    const quiet = t.person('quiet@shop.test'); const reader = t.person('reader@shop.test'); const fresh = t.person('fresh@shop.test');
    t.advance(100 * DAY);
    const late = t.person('new@shop.test');
    for (let i = 0; i < 5; i++) { t.sentTo(quiet); t.sentTo(reader, { opened: i === 3 }); t.sentTo(late); }
    for (let i = 0; i < 4; i++) t.sentTo(fresh);
    // quiet: 5 sent, none opened, joined 100 days ago. reader opened one. fresh got only 4. late joined just now.
    let { warns, r } = t.codes(t.campaign());
    assert.ok(warns.includes('unengaged'));
    assert.match(r.warns.find((w) => w.code === 'unengaged').text, /^1 person /);
    const skip = t.campaign({ audience: JSON.stringify({ all: true, skip_unengaged: true }) });
    let aud = audienceProfiles(t.app, t.brandId, skip.audience);
    assert.deepEqual(aud.eligible.map((p) => p.email).sort(), ['fresh@shop.test', 'new@shop.test', 'reader@shop.test']);
    assert.equal(aud.unengaged, 1);
    assert.ok(!t.codes(skip).warns.includes('unengaged'));
    // Picking someone by name keeps them.
    aud = audienceProfiles(t.app, t.brandId, JSON.stringify({ all: true, skip_unengaged: true, people: [quiet.id] }));
    assert.ok(aud.eligible.some((p) => p.id === quiet.id));
    // Opens older than 120 days do not count as engagement either way: the old sends are simply out of the window.
    t.advance(200 * DAY);
    assert.equal(audienceProfiles(t.app, t.brandId, skip.audience).unengaged, 0);
    // With open and click tracking off, nobody can be judged, so nobody is left out or flagged.
    t.advance(-200 * DAY);
    t.app.db.run('UPDATE brands SET track_opens = 0, track_clicks = 0 WHERE id = ?', t.brandId);
    assert.equal(audienceProfiles(t.app, t.brandId, skip.audience).unengaged, 0);
    ({ warns } = t.codes(t.campaign()));
    assert.ok(!warns.includes('unengaged'));
  } finally { t.inst.stop(); }
});

test('author notes, fallbacks, signature blocks and untracked emails are judged the way they are sent', () => {
  const t = setup();
  try {
    t.person('ann@shop.test');
    // A note in a comment never reaches the inbox; a tag with a fallback never prints blank.
    let c = t.codes(t.campaign({ mode: 'html', html: '<!-- swap *|FNAME|* later --><p>Hi {{ nickname|default:"friend" }}, the sale starts Friday with twenty percent off everything.</p>' }));
    assert.deepEqual(c.stops, []);
    assert.ok(!c.warns.includes('unknown_tags'));
    // A signature block whose saved signature uses another service's tag.
    const sig = t.app.db.insert(`INSERT INTO signatures(brand_id, name, html, is_default, created_at, updated_at) VALUES(?, 'Team', '<p>From {{ contact.first_name }}</p>', 0, 1, 1)`, t.brandId);
    c = t.codes(t.campaign({ blocks: JSON.stringify([{ type: 'text', text: 'The fall sale starts Friday.' }, { type: 'signature', signature_id: sig }]) }));
    assert.deepEqual(c.stops, ['foreign_tags']);
    // An unused signature is not checked.
    c = t.codes(t.campaign());
    assert.deepEqual(c.stops, []);
    // Confirmation emails carry no tracking, so they never count toward "never opens".
    const p = t.person('quiet@shop.test');
    t.advance(100 * DAY);
    for (let i = 0; i < 4; i++) t.sentTo(p);
    t.app.db.run(`UPDATE messages SET kind = 'confirm' WHERE id = ?`, t.sentTo(p));
    assert.equal(audienceProfiles(t.app, t.brandId, JSON.stringify({ all: true, skip_unengaged: true })).unengaged, 0);
  } finally { t.inst.stop(); }
});

test('signatures, tag spellings the renderer cannot read, and saved details with dots', () => {
  const t = setup();
  try {
    t.person('ann@shop.test', { 'plan.name': 'Gold' });
    const sig = t.app.db.insert(`INSERT INTO signatures(brand_id, name, html, is_default, created_at, updated_at) VALUES(?, 'Mack', '<p>Thanks, Mack</p>', 1, 1, 1)`, t.brandId);
    // Our own signature tag and a saved detail with a dot in its name are fine.
    let c = t.codes(t.campaign({ mode: 'html', html: '<p>Hello {{ plan.name }}, the sale starts Friday with twenty percent off everything in the shop.</p>{% signature %}{% signature "Mack" %}', preheader: 'x' }));
    assert.deepEqual(c.stops, [], JSON.stringify(c.r.stops));
    // A signature holding another service's tag is caught in the finished email.
    t.app.db.run(`UPDATE signatures SET html = '<p>Thanks *|FNAME|*</p>' WHERE id = ?`, sig);
    c = t.codes(t.campaign({ mode: 'html', html: '<p>Hello, the sale starts Friday.</p>{% signature %}' }));
    assert.deepEqual(c.stops, ['foreign_tags']);
    assert.match(c.r.stops[0].text, /\*\|FNAME\|\*/);
    // {%- if -%} is not something the renderer reads, so it would print as written.
    t.app.db.run(`UPDATE signatures SET html = '<p>Thanks</p>' WHERE id = ?`, sig);
    c = t.codes(t.campaign({ mode: 'html', html: '<p>{%- if first_name -%}Hi{%- endif -%}</p>' }));
    assert.deepEqual(c.stops, ['leftover_tags']);
  } finally { t.inst.stop(); }
});

test('emails sent while tracking was off do not count toward never opening', () => {
  const t = setup();
  try {
    const p = t.person('quiet@shop.test');
    t.advance(100 * DAY);
    for (let i = 0; i < 5; i++) t.sentTo(p);
    const skip = JSON.stringify({ all: true, skip_unengaged: true });
    assert.equal(audienceProfiles(t.app, t.brandId, skip).unengaged, 1);
    t.app.db.run('UPDATE brands SET tracking_since = ? WHERE id = ?', t.app.now() - DAY, t.brandId);
    assert.equal(audienceProfiles(t.app, t.brandId, skip).unengaged, 0);
  } finally { t.inst.stop(); }
});

test('approve refuses a campaign with foreign merge tags; the check shows missing domain records', async () => {
  const t = setup();
  t.app.dnsResolver = { resolveTxt: async () => [], resolveCname: async () => [] };
  const { port } = await t.inst.start();
  const base = `http://127.0.0.1:${port}`;
  let cookie = ''; let csrf = '';
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const j = await r.json().catch(() => ({})); if (j.csrf) csrf = j.csrf;
    return { status: r.status, body: j };
  };
  try {
    await call('POST', '/api/setup', { email: 'owner@example.com', password: 'a long password', setup_token: 'setup-code' });
    t.person('ann@shop.test');
    const c = t.campaign({ subject: 'Hi *|FNAME|*' });
    const check = await call('GET', `/api/admin/b/${t.brandId}/campaigns/${c.id}/check`);
    assert.equal(check.status, 200);
    assert.deepEqual(check.body.stops.map((s) => s.code), ['foreign_tags']);
    assert.ok(check.body.warns.some((w) => w.code === 'dns_spf') && check.body.warns.some((w) => w.code === 'dns_dmarc'));
    let r = await call('POST', `/api/admin/b/${t.brandId}/campaigns/${c.id}/approve`, { expected: 1, when: 'now' });
    assert.equal(r.status, 400); assert.match(r.body.error, /merge tags from another service/);
    await call('PATCH', `/api/admin/b/${t.brandId}/campaigns/${c.id}`, { subject: 'Hi {{ first_name }}' });
    // Warnings never block.
    r = await call('POST', `/api/admin/b/${t.brandId}/campaigns/${c.id}/approve`, { expected: 1, when: 'now' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    // Switching tracking back on starts the never-open count from that moment.
    await call('PATCH', `/api/admin/b/${t.brandId}`, { track_opens: false, track_clicks: false });
    assert.equal(t.brand().tracking_since, 0);
    await call('PATCH', `/api/admin/b/${t.brandId}`, { track_opens: true });
    assert.equal(t.brand().tracking_since, t.app.now());
  } finally { await t.inst.stop(); }
});

test('Claude reads the email as sent: off without a key, silent when it fails, never told who gets it', async (tc) => {
  let reply = () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ problems: ['It says both 20% and 30% off.'] }) }] });
  const asked = [];
  const srv = http.createServer(async (req, res) => { let raw = ''; for await (const c of req) raw += c; asked.push(raw); res.end(JSON.stringify(reply())); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok)); tc.after(() => srv.close());
  const t = setup();
  try {
    t.person('ann@shop.test');
    const c = t.campaign({ blocks: JSON.stringify([{ type: 'text', text: 'Hi {{ first_name }}, 20% off. Yes, 30% off.' }]) });
    assert.equal(await readCampaign(t.app, t.brand(), c), null); assert.equal(asked.length, 0);
    Object.assign(t.app.cfg, { anthropicKey: 'k', anthropicUrl: `http://127.0.0.1:${srv.address().port}/` });
    assert.deepEqual(await readCampaign(t.app, t.brand(), c), ['It says both 20% and 30% off.']);
    assert.match(asked[0], /Hi Sam, 20% off/); assert.doesNotMatch(asked[0], /ann@shop/);
    assert.equal(await readCampaign(t.app, t.brand(), { ...c, channel: 'sms' }), null);
    reply = () => ({ stop_reason: 'refusal', content: [] });
    assert.equal(await readCampaign(t.app, t.brand(), c), null);
  } finally { t.inst.stop(); }
});

test('no starter automation can go live with one of its blanks left in', async () => {
  const t = setup();
  const { port } = await t.inst.start();
  let headers = { 'Content-Type': 'application/json' };
  const call = async (method, p, body) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body && JSON.stringify(body) }); const j = await r.json(); if (r.headers.get('set-cookie')) headers = { ...headers, Cookie: r.headers.get('set-cookie').split(';')[0], 'X-CSRF': j.csrf }; return j; };
  try {
    await call('POST', '/api/setup', { email: 'owner@example.com', password: 'a long password', setup_token: 'setup-code' });
    const blanks = new Set(JSON.stringify(RECIPES.map((x) => x.build())).match(/\[[A-Z][^\]"{}]*\]/g));
    assert.ok(blanks.has('[Subject]') && blanks.size > 10);
    for (const blank of blanks) {
      const { id } = await call('POST', `/api/admin/b/${t.brandId}/flows`, { name: 'x', trigger: { type: 'event', event: 'E' }, steps: [{ type: 'email', subject: blank, blocks: [{ type: 'text', text: 'Hi' }] }] });
      assert.match((await call('GET', `/api/admin/b/${t.brandId}/flows/${id}`)).problems.join(), /placeholder/, blank);
    }
  } finally { await t.inst.stop(); }
});
