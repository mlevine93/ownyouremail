// Own Your Replies: pairing, the signed API, the offer page and double opt-in credit (server/replies.js).
// Fixed clock, in-memory database, a fake sending service that records instead of sending, synthetic .test addresses.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile, suppress, unsubscribe } from '../server/audience.js';
import { tickSender } from '../server/sender.js';
import { signRequest, bodyDigest, confirmAttempt } from '../server/replies.js';

const CONTRACT = JSON.parse(fs.readFileSync(new URL('../docs/contracts/replies-v1.json', import.meta.url), 'utf8'));

async function setup() {
  let clock = Date.UTC(2026, 11, 1, 15);
  const sent = [];
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', trustProxy: false, dataDir: '' };
  const inst = createApp(cfg, {
    db: openDb(':memory:'), now: () => clock, log: () => {},
    providers: { fake: { send: async (_c, m) => { sent.push(m); return { id: 'p' + sent.length }; } } },
  });
  const { app } = inst;
  // Two brands, both in test mode with a sending service set: nothing may ever reach `sent` from this feature.
  const brand = (slug, name) => {
    const id = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, created_at) VALUES(?,?,?,?, '1 Main St', 'fake', 0, ?, ?)`, slug, name, name, `hi@${slug}.test`, 'pk_' + slug, clock);
    const list = app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Club', ?)`, id, clock);
    return { id, list };
  };
  const jacks = brand('jacks', "Jack's Cookies");
  const pine = brand('pine', 'Pine Hill Pottery');
  const { port } = await inst.start();
  const base = `http://127.0.0.1:${port}`;
  let cookie = ''; let csrf = '';
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, redirect: 'manual', headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const text = await r.text(); let j = {}; try { j = JSON.parse(text); } catch { j = { text }; }
    if (j.csrf) csrf = j.csrf;
    return { status: r.status, body: j };
  };
  await call('POST', '/api/setup', { email: 'owner@example.test', password: 'a long password', setup_token: 'setup-code' });
  // Requests as Own Your Post makes them: no cookie, signed.
  const signedCall = async (grant, method, p, body, o = {}) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const ts = o.ts ?? clock; const nonce = o.nonce ?? crypto.randomBytes(12).toString('base64url');
    const sig = signRequest(o.secret ?? grant.secret, { method, path: p, timestamp: ts, nonce, digest: bodyDigest(Buffer.from(o.sendRaw ?? raw)) });
    const r = await fetch(base + p, { method, headers: { ...(raw ? { 'Content-Type': 'application/json' } : {}), 'x-oyr-key': grant.key_id, 'x-oyr-timestamp': String(ts), 'x-oyr-nonce': nonce, 'x-oyr-signature': sig }, body: raw || undefined });
    return { status: r.status, body: await r.json() };
  };
  const pair = async (b, peer = { origin: 'http://localhost:3111', workspace_id: '00000000-0000-4000-8000-000000000004', workspace_name: "Jack's Cookies" }, confirm = true) => {
    const code = (await call('POST', `/api/admin/b/${b.id}/replies/codes`, { list_id: b.list })).body.code;
    const g = (await fetch(base + '/api/replies/v1/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, peer }) }).then((r) => r.json())).grant;
    if (confirm) await signedCall(g, 'POST', '/api/replies/v1/grant/confirm', {});
    return { ...g, code };
  };
  let n = 0;
  const provision = (g, extra = {}) => signedCall(g, 'POST', '/api/replies/v1/campaigns', {
    destination_id: `tgt_${String(++n).padStart(8, '0')}`, revision: 1, idempotency_key: `idem-${n}-rev-1`, name: 'Cookie menu',
    offer: { title: "This week's cookie menu", body: 'Brown butter chocolate chip\nOatmeal raisin', signup_text: "Email me Jack's Cookies pickup dates." }, ...extra,
  });
  const form = (p, fields) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() }).then(async (r) => ({ status: r.status, html: await r.text() }));
  const page = (p) => fetch(base + p).then(async (r) => ({ status: r.status, html: await r.text() }));
  const tokenOf = (url) => new URL(url).pathname.split('/').pop();
  // The confirmation link from the newest "please confirm" email to this address, as written to the Outbox.
  const inbox = (email) => {
    const m = app.db.all(`SELECT * FROM messages WHERE kind = 'confirm' AND to_email = ? ORDER BY id DESC`, email)[0];
    return m ? /\/rc\/([A-Za-z0-9_-]+)/.exec(m.text)[1] : null;
  };
  const sum = async (g, ref) => (await signedCall(g, 'GET', `/api/replies/v1/campaigns/${ref}`)).body.summary;
  return { inst, app, base, call, signedCall, pair, provision, form, page, tokenOf, inbox, sum, sent, jacks, pine, advance: (ms) => { clock += ms; }, now: () => clock };
}

test('contract fixture: the signing test vector matches this implementation', () => {
  const v = CONTRACT.signing.vector;
  assert.equal(bodyDigest(Buffer.from(v.body)), v.body_sha256);
  assert.equal(signRequest(v.secret, { method: v.method, path: v.path, timestamp: v.timestamp, nonce: v.nonce, digest: v.body_sha256 }), v.signature);
});

test('pairing: one-time code, pending until Own Your Post confirms, brand and list from the grant only', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  const code = (await s.call('POST', `/api/admin/b/${s.jacks.id}/replies/codes`, { list_id: s.jacks.list })).body;
  assert.match(code.code, /^oyrp_/);
  assert.equal(code.brand.name, "Jack's Cookies");
  const peer = { origin: 'http://localhost:3111', workspace_id: '00000000-0000-4000-8000-000000000004', workspace_name: "Jack's Cookies" };
  const ex = (c) => fetch(s.base + '/api/replies/v1/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: c, peer }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const first = await ex(code.code);
  assert.equal(first.status, 200);
  assert.equal(first.body.grant.status, 'pending');
  assert.equal(first.body.grant.brand.name, "Jack's Cookies");
  // Used once: a second exchange, a made-up code and an expired code all answer alike.
  assert.equal((await ex(code.code)).status, 404);
  assert.equal((await ex('oyrp_' + 'x'.repeat(32))).status, 404);
  const late = (await s.call('POST', `/api/admin/b/${s.jacks.id}/replies/codes`, { list_id: s.jacks.list })).body.code;
  s.advance(16 * 60e3);
  assert.equal((await ex(late)).status, 404);
  // Pending: may read itself, may not make campaigns.
  const g = first.body.grant;
  assert.equal((await s.signedCall(g, 'GET', '/api/replies/v1/grant')).body.grant.status, 'pending');
  const early = await s.provision(g);
  assert.equal(early.status, 403);
  assert.equal(early.body.error.code, 'not_confirmed');
  assert.equal((await s.signedCall(g, 'POST', '/api/replies/v1/grant/confirm', {})).body.grant.status, 'active');
  // A list from another brand cannot be chosen.
  assert.equal((await s.call('POST', `/api/admin/b/${s.jacks.id}/replies/codes`, { list_id: s.pine.list })).status, 400);
  // The secret is stored sealed, never as given.
  const row = s.app.db.get('SELECT secret FROM reply_grants WHERE key_id = ?', g.key_id);
  assert.ok(!row.secret.includes(g.secret));
});

test('signed calls: a wrong key, a changed body, a stale time, a replayed nonce and a revoked grant are refused', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  const g = await s.pair(s.jacks);
  assert.equal((await s.signedCall(g, 'GET', '/api/replies/v1/grant', undefined, { secret: crypto.randomBytes(32).toString('base64url') })).status, 401);
  assert.equal((await s.signedCall(g, 'POST', '/api/replies/v1/campaigns', { a: 1 }, { sendRaw: '{"a":2}' })).status, 401);
  assert.equal((await s.signedCall(g, 'GET', '/api/replies/v1/grant', undefined, { ts: s.now() - 6 * 60e3 })).body.error.code, 'stale');
  const nonce = 'same-nonce-0000000001';
  assert.equal((await s.signedCall(g, 'GET', '/api/replies/v1/grant', undefined, { nonce })).status, 200);
  assert.equal((await s.signedCall(g, 'GET', '/api/replies/v1/grant', undefined, { nonce })).body.error.code, 'replayed');
  // Signed for one path, sent to another.
  const ts = s.now(); const n = crypto.randomBytes(12).toString('base64url');
  const sig = signRequest(g.secret, { method: 'GET', path: '/api/replies/v1/grant', timestamp: ts, nonce: n, digest: bodyDigest(Buffer.alloc(0)) });
  const moved = await fetch(s.base + '/api/replies/v1/campaigns/oyrc_xxxxxxxxxxxxxxxxxxxx', { headers: { 'x-oyr-key': g.key_id, 'x-oyr-timestamp': String(ts), 'x-oyr-nonce': n, 'x-oyr-signature': sig } });
  assert.equal(moved.status, 401);
  // No cookie session reaches the signed API, and the signed API reaches no admin route.
  assert.equal((await s.call('GET', '/api/replies/v1/grant')).status, 401);
  assert.equal((await s.signedCall(g, 'DELETE', '/api/replies/v1/grant')).body.grant.status, 'revoked');
  assert.equal((await s.signedCall(g, 'GET', '/api/replies/v1/grant')).body.error.code, 'revoked');
  assert.equal((await s.provision(g)).status, 403);
});

test('provisioning is idempotent, conflicting reuse fails safely, and concurrent creation makes one campaign', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  const g = await s.pair(s.jacks);
  const body = { destination_id: 'tgt_aaaaaaaa', revision: 1, idempotency_key: 'idem-aaaaaaaa-1', name: 'Menu', offer: { title: 'Menu', body: 'Cookies' } };
  const all = await Promise.all(Array.from({ length: 8 }, () => s.signedCall(g, 'POST', '/api/replies/v1/campaigns', body)));
  assert.ok(all.every((r) => r.status === 200));
  assert.equal(new Set(all.map((r) => r.body.campaign.ref)).size, 1);
  assert.equal(all.filter((r) => r.body.created).length, 1);
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM reply_campaigns').n, 1);
  const changed = await s.signedCall(g, 'POST', '/api/replies/v1/campaigns', { ...body, offer: { title: 'Other', body: 'x' } });
  assert.equal(changed.body.error.code, 'idempotency_conflict');
  const second = await s.signedCall(g, 'POST', '/api/replies/v1/campaigns', { ...body, idempotency_key: 'idem-aaaaaaaa-other' });
  assert.equal(second.body.error.code, 'revision_exists');
  const next = await s.signedCall(g, 'POST', '/api/replies/v1/campaigns', { ...body, revision: 2, idempotency_key: 'idem-aaaaaaaa-2' });
  assert.equal(next.status, 200);
  assert.notEqual(next.body.campaign.offer_url, all[0].body.campaign.offer_url, 'a new revision gets a fresh link');
  // The offer URL carries an opaque random token and nothing about the post or a person.
  assert.match(all[0].body.campaign.offer_url, /^https:\/\/mail\.example\.test\/r\/[A-Za-z0-9_-]{20,}$/);
  for (const bad of ['javascript:alert(1)', 'http://plain.example.test/menu', 'https://user:pw@example.test/x', 'ftp://x.test/a']) {
    const r = await s.signedCall(g, 'POST', '/api/replies/v1/campaigns', { ...body, revision: 9, idempotency_key: 'idem-bad-' + bad.length + bad[0], offer: { title: 'x', resource_url: bad } });
    assert.equal(r.status, 400, bad);
  }
});

test('tenants: a valid grant for one brand cannot read, change or count another brand\'s campaign', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  const gj = await s.pair(s.jacks);
  const gp = await s.pair(s.pine, { origin: 'http://localhost:3111', workspace_id: '00000000-0000-4000-8000-000000000001', workspace_name: 'Pine Hill Pottery' });
  const cj = (await s.provision(gj)).body.campaign;
  assert.equal((await s.signedCall(gp, 'GET', `/api/replies/v1/campaigns/${cj.ref}`)).status, 404);
  assert.equal((await s.signedCall(gp, 'POST', `/api/replies/v1/campaigns/${cj.ref}/status`, { status: 'paused' })).status, 404);
  assert.equal((await s.signedCall(gp, 'GET', '/api/replies/v1/campaigns/oyrc_guessedguessedguess')).status, 404);
  // Pine's key with Jack's key id: refused.
  assert.equal((await s.signedCall({ key_id: gj.key_id, secret: gp.secret }, 'GET', '/api/replies/v1/grant')).status, 401);
  // The campaign landed on Jack's brand and list, whatever the request said.
  const row = s.app.db.get('SELECT brand_id, list_id FROM reply_campaigns WHERE ref = ?', cj.ref);
  assert.deepEqual([row.brand_id, row.list_id], [s.jacks.id, s.jacks.list]);
  // The Email owner's view of Pine shows none of Jack's campaigns.
  const pineView = (await s.call('GET', `/api/admin/b/${s.pine.id}/replies`)).body;
  assert.equal(pineView.campaigns.length, 0);
});

test('acceptance 1: four addresses give exactly 1 new and 1 returning, with no automation and nothing sent', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  // A live automation on the list: joining it through this feature must not start it (automations are off by default).
  s.app.db.insert(`INSERT INTO flows(brand_id, name, status, trigger_def, steps, created_at, updated_at) VALUES(?, 'Welcome', 'live', ?, ?, ?, ?)`,
    s.jacks.id, JSON.stringify({ type: 'list_join', list_id: s.jacks.list }), JSON.stringify([{ id: 's1', type: 'email', subject: 'Hi', blocks: [{ type: 'text', text: 'Hi' }] }]), s.now(), s.now());
  const g = await s.pair(s.jacks);
  const c = (await s.provision(g)).body.campaign;
  const path = new URL(c.offer_url).pathname;
  // C subscribed before; D is suppressed.
  upsertProfile(s.app, s.jacks.id, { email: 'c@example.test' }, { consent: true, source: 'earlier form' });
  upsertProfile(s.app, s.jacks.id, { email: 'd@example.test' }, { consent: true, source: 'earlier form' });
  suppress(s.app, s.jacks.id, 'd@example.test', 'complaint');

  const offer = await s.page(path);
  assert.equal(offer.status, 200);
  assert.match(offer.html, /This week&#39;s cookie menu/);
  assert.match(offer.html, /Brown butter chocolate chip/);
  assert.doesNotMatch(offer.html, /type="checkbox"[^>]*checked/, 'no pre-ticked box');
  // The menu is shown before the optional sign-up.
  assert.ok(offer.html.indexOf('Brown butter') < offer.html.indexOf('Your email'));

  for (const e of ['a', 'b', 'c', 'd']) {
    const r = await s.form(path, { email: `${e}@example.test`, agree: 'yes' });
    assert.equal(r.status, 200);
    assert.match(r.html, /Check your inbox/, 'the same neutral answer for everyone');
  }
  // Without the tick: nothing happens. The honeypot: the neutral answer and nothing happens.
  assert.equal((await s.form(path, { email: 'e@example.test' })).status, 400);
  await s.form(path, { email: 'bot@example.test', agree: 'yes', website: 'spam' });
  assert.equal(s.app.db.get(`SELECT COUNT(*) AS n FROM profiles WHERE email IN ('e@example.test','bot@example.test')`).n, 0);
  assert.equal(s.inbox('d@example.test'), null, 'no confirmation email to a suppressed address');
  // A, B and C each got one confirmation email; nobody is subscribed by the form alone.
  for (const e of ['a', 'b']) assert.equal(s.app.db.get('SELECT status FROM profiles WHERE brand_id = ? AND email = ?', s.jacks.id, `${e}@example.test`).status, 'none');

  const ta = s.inbox('a@example.test');
  // A link scanner opening the link (GET only) changes nothing.
  for (let i = 0; i < 3; i++) assert.match((await s.page(`/rc/${ta}`)).html, /Yes, confirm/);
  assert.equal(s.app.db.get('SELECT status FROM profiles WHERE email = ?', 'a@example.test').status, 'none');
  assert.equal((await s.sum(g, c.ref)).new_confirmed, 0);
  // A confirms twice with one token; C confirms.
  assert.match((await s.form(`/rc/${ta}`, {})).html, /You are signed up/);
  assert.match((await s.form(`/rc/${ta}`, {})).html, /Already confirmed/);
  assert.match((await s.form(`/rc/${s.inbox('c@example.test')}`, {})).html, /already getting our email/);

  const report = await s.sum(g, c.ref);
  assert.equal(report.new_confirmed, 1);
  assert.equal(report.returning_confirmed, 1);
  assert.equal(report.new_still_subscribed, 1);
  assert.equal(report.waiting_for_confirmation, 1, 'B never confirmed');
  assert.equal(report.metric_version, 1);
  assert.equal(s.app.db.get('SELECT status FROM profiles WHERE email = ?', 'a@example.test').status, 'subscribed');
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?', s.jacks.list).n, 2);
  assert.equal(s.app.db.get('SELECT status FROM profiles WHERE email = ?', 'd@example.test').status, 'complained');
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM flow_runs').n, 0, 'no automation started');
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM reply_credits WHERE kind = ?', 'new').n, 1);
  // The worker writes the confirmation emails to the Outbox in test mode; nothing reaches the sending service.
  await tickSender(s.app);
  assert.equal(s.sent.length, 0);
  assert.ok(s.app.db.all(`SELECT status FROM messages WHERE kind = 'confirm'`).every((m) => m.status === 'dry'));
  // The consent record stays here, with the words the person agreed to.
  const ev = s.app.db.get(`SELECT props FROM events WHERE name = 'Confirmed Offer Sign-up'`);
  assert.match(ev.props, /pickup dates/);
});

test('acceptance 1b: an unsubscribed person is not resubscribed by an offer, and Pine Hill is untouched', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  const g = await s.pair(s.jacks);
  const c = (await s.provision(g)).body.campaign;
  const p = upsertProfile(s.app, s.jacks.id, { email: 'gone@example.test' }, { consent: true, source: 'old' }).profile;
  unsubscribe(s.app, p);
  await s.form(new URL(c.offer_url).pathname, { email: 'gone@example.test', agree: 'yes' });
  assert.equal(s.inbox('gone@example.test'), null);
  assert.equal(s.app.db.get('SELECT status FROM profiles WHERE id = ?', p.id).status, 'unsubscribed');
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM profiles WHERE brand_id = ?', s.pine.id).n, 0);
});

test('acceptance 2: two offers race for one new address; one new credit, no reassignment, failures are safe', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  const g = await s.pair(s.jacks);
  const ca = (await s.provision(g)).body.campaign;
  const cb = (await s.provision(g)).body.campaign;
  await s.form(new URL(ca.offer_url).pathname, { email: 'race@example.test', agree: 'yes' });
  const ta = s.inbox('race@example.test');
  s.advance(61 * 60e3); // the per-address cooldown
  await s.form(new URL(cb.offer_url).pathname, { email: 'race@example.test', agree: 'yes' });
  const tb = s.inbox('race@example.test');
  assert.notEqual(ta, tb);
  const [ra, rb] = await Promise.all([s.form(`/rc/${ta}`, {}), s.form(`/rc/${tb}`, {})]);
  assert.equal(ra.status, 200); assert.equal(rb.status, 200);
  const credits = s.app.db.all('SELECT campaign_id, kind FROM reply_credits ORDER BY id');
  assert.equal(credits.filter((x) => x.kind === 'new').length, 1);
  assert.equal(credits.length, 2, 'the other offer counts a verified returning sign-up');
  // Replays change nothing.
  await s.form(`/rc/${ta}`, {}); await s.form(`/rc/${tb}`, {});
  assert.deepEqual(s.app.db.all('SELECT campaign_id, kind FROM reply_credits ORDER BY id'), credits);
  const totals = [(await s.sum(g, ca.ref)), (await s.sum(g, cb.ref))];
  assert.equal(totals[0].new_confirmed + totals[1].new_confirmed, 1);

  // An unrelated brand counts its own, separately given consent.
  const gp = await s.pair(s.pine, { origin: 'http://localhost:3111', workspace_id: '00000000-0000-4000-8000-000000000001', workspace_name: 'Pine Hill Pottery' });
  const cp = (await s.provision(gp)).body.campaign;
  s.advance(61 * 60e3);
  await s.form(new URL(cp.offer_url).pathname, { email: 'race@example.test', agree: 'yes' });
  await s.form(`/rc/${s.inbox('race@example.test')}`, {});
  assert.equal((await s.sum(gp, cp.ref)).new_confirmed, 1);

  // Tampered token, expired token, revoked connection and suppression between sign-up and confirmation.
  const tamper = ta.slice(0, -2) + (ta.endsWith('A') ? 'BB' : 'AA');
  assert.equal((await s.form(`/rc/${tamper}`, {})).status, 404);
  const c2 = (await s.provision(g)).body.campaign;
  const path2 = new URL(c2.offer_url).pathname;
  await s.form(path2, { email: 'late@example.test', agree: 'yes' });
  const late = s.inbox('late@example.test');
  s.advance(49 * 3600e3);
  assert.match((await s.form(`/rc/${late}`, {})).html, /expired/);
  await s.form(path2, { email: 'supp@example.test', agree: 'yes' });
  const ts = s.inbox('supp@example.test');
  suppress(s.app, s.jacks.id, 'supp@example.test', 'bounce');
  assert.match((await s.form(`/rc/${ts}`, {})).html, /did not sign this address up/);
  s.advance(61 * 60e3);
  await s.form(path2, { email: 'rev@example.test', agree: 'yes' });
  const tr = s.inbox('rev@example.test');
  await s.signedCall(g, 'DELETE', '/api/replies/v1/grant');
  assert.match((await s.form(`/rc/${tr}`, {})).html, /closed/);
  assert.equal(s.app.db.get(`SELECT COUNT(*) AS n FROM reply_credits WHERE campaign_id = (SELECT id FROM reply_campaigns WHERE ref = ?)`, c2.ref).n, 0);
  assert.equal(s.app.db.get('SELECT status FROM profiles WHERE email = ? AND brand_id = ?', 'rev@example.test', s.jacks.id).status, 'none');
});

test('pause, archive and unpair: links already shared keep their promise, sign-ups stop, nothing unrelated is deleted', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  const formId = s.app.db.insert(`INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,'Old form','{}','oldformtoken',?)`, s.jacks.id, s.jacks.list, s.now());
  const g = await s.pair(s.jacks);
  const c = (await s.provision(g)).body.campaign;
  const path = new URL(c.offer_url).pathname;
  await s.signedCall(g, 'POST', `/api/replies/v1/campaigns/${c.ref}/status`, { status: 'paused' });
  let pg = await s.page(path);
  assert.match(pg.html, /Brown butter/);
  assert.match(pg.html, /Sign-up for this offer is closed/);
  assert.doesNotMatch(pg.html, /<form/);
  await s.form(path, { email: 'p@example.test', agree: 'yes' });
  assert.equal(s.inbox('p@example.test'), null);
  // Preview never has a working form.
  await s.signedCall(g, 'POST', `/api/replies/v1/campaigns/${c.ref}/status`, { status: 'active' });
  pg = await s.page(path + '?preview=1');
  assert.match(pg.html, /Preview/);
  assert.doesNotMatch(pg.html, /<form/);
  await s.signedCall(g, 'POST', `/api/replies/v1/campaigns/${c.ref}/status`, { status: 'archived' });
  assert.match((await s.page(path)).html, /This offer has ended/);
  assert.equal((await s.signedCall(g, 'POST', `/api/replies/v1/campaigns/${c.ref}/status`, { status: 'active' })).body.error.code, 'archived');
  // Unpairing pauses what is active and leaves forms, lists and people alone.
  const c3 = (await s.provision(g)).body.campaign;
  await s.signedCall(g, 'DELETE', '/api/replies/v1/grant');
  assert.equal(s.app.db.get('SELECT status FROM reply_campaigns WHERE ref = ?', c3.ref).status, 'paused');
  assert.ok(s.app.db.get('SELECT 1 AS x FROM forms WHERE id = ?', formId));
  assert.ok(s.app.db.get('SELECT 1 AS x FROM lists WHERE id = ?', s.jacks.list));
  assert.equal((await s.page('/f/oldformtoken')).status, 200, 'old forms still work');
});

test('the offer page escapes what Own Your Post sends and loads nothing from elsewhere', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  const g = await s.pair(s.jacks);
  const c = (await s.provision(g, { offer: { title: '<script>alert(1)</script>Menu', body: '<img src=x onerror=alert(1)>', resource_url: 'https://menu.example.test/week.pdf' } })).body.campaign;
  const r = await fetch(c.offer_url.replace('https://mail.example.test', s.base));
  const html = await r.text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /Opens menu\.example\.test/);
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(r.headers.get('set-cookie'), null);
});

test('confirmAttempt is safe to call twice in a row on one token (no double credit)', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  const g = await s.pair(s.jacks);
  const c = (await s.provision(g)).body.campaign;
  await s.form(new URL(c.offer_url).pathname, { email: 'twice@example.test', agree: 'yes' });
  const tok = s.inbox('twice@example.test');
  assert.equal(confirmAttempt(s.app, tok).outcome, 'new');
  assert.equal(confirmAttempt(s.app, tok).outcome, 'counted');
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM reply_credits').n, 1);
});

test('automations: off by default; when the brand owner switches them on, the list automation starts once per person', async (t) => {
  const s = await setup(); t.after(() => s.inst.stop());
  s.app.db.insert(`INSERT INTO flows(brand_id, name, status, trigger_def, steps, created_at, updated_at) VALUES(?, 'Welcome', 'live', ?, ?, ?, ?)`,
    s.jacks.id, JSON.stringify({ type: 'list_join', list_id: s.jacks.list }), JSON.stringify([{ id: 's1', type: 'email', subject: 'Hi', blocks: [{ type: 'text', text: 'Hi' }] }]), s.now(), s.now());
  const code = (await s.call('POST', `/api/admin/b/${s.jacks.id}/replies/codes`, { list_id: s.jacks.list, run_automations: true })).body.code;
  const g = (await fetch(s.base + '/api/replies/v1/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, peer: { origin: 'http://localhost:3111', workspace_id: '00000000-0000-4000-8000-000000000004', workspace_name: "Jack's Cookies" } }) }).then((r) => r.json())).grant;
  await s.signedCall(g, 'POST', '/api/replies/v1/grant/confirm', {});
  const c1 = (await s.provision(g)).body.campaign;
  const c2 = (await s.provision(g)).body.campaign;
  await s.form(new URL(c1.offer_url).pathname, { email: 'auto@example.test', agree: 'yes' });
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM flow_runs').n, 0, 'a sign-up alone starts nothing');
  await s.form(`/rc/${s.inbox('auto@example.test')}`, {});
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM flow_runs').n, 1);
  s.advance(61 * 60e3);
  await s.form(new URL(c2.offer_url).pathname, { email: 'auto@example.test', agree: 'yes' });
  await s.form(`/rc/${s.inbox('auto@example.test')}`, {});
  assert.equal(s.app.db.get('SELECT COUNT(*) AS n FROM flow_runs').n, 1, 'already on the list: no second start');
});
