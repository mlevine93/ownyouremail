// Connected apps: OAuth sign-in (registration, allow screen, PKCE, refresh), the MCP endpoint, and what it may not do.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile } from '../server/audience.js';
import { okRedirect } from '../server/connector.js';

async function setup() {
  let clock = Date.UTC(2026, 0, 1, 15);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', trustProxy: false, dataDir: '' };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const { app } = inst;
  const brandId = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, created_at) VALUES('acme','Acme','Acme','hi@acme.test','1 Main St','none',0,'pk_test',?)`, clock);
  const hidden = app.db.insert(`INSERT INTO brands(slug, name, public_key, created_at) VALUES('other','Other','pk_o',?)`, clock);
  for (let i = 0; i < 5; i++) upsertProfile(app, brandId, { email: `p${i}@x.test` }, { consent: true });
  const { port } = await inst.start();
  const base = `http://127.0.0.1:${port}`;
  let cookie = ''; let csrf = '';
  const web = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const j = await r.json().catch(() => ({})); if (j.csrf) csrf = j.csrf;
    return { status: r.status, body: j };
  };
  await web('POST', '/api/setup', { email: 'owner@example.com', password: 'a long password', setup_token: 'setup-code' });
  // A member who sees only the hidden brand, to prove a token is limited to its own login's brands.
  return { inst, app, base, brandId, hidden, web, cookie: () => cookie, csrf: () => csrf, advance: (ms) => { clock += ms; } };
}

const form = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });

async function connect(t, scope = 'read draft', extra = {}) {
  const reg = await (await fetch(t.base + '/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const q = { response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'xyz', scope, resource: 'https://mail.example.test/mcp' };
  const allow = await fetch(t.base + '/oauth/authorize', { ...form({ ...q, ...extra, csrf: t.csrf(), decision: 'allow' }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: t.cookie(), Origin: t.base }, redirect: 'manual' });
  const back = new URL(allow.headers.get('location'));
  return { reg, verifier, q, back };
}
async function tokens(t, c) {
  const r = await fetch(t.base + '/oauth/token', form({ grant_type: 'authorization_code', code: c.back.searchParams.get('code'), redirect_uri: c.q.redirect_uri, client_id: c.reg.client_id, code_verifier: c.verifier }));
  return { status: r.status, body: await r.json() };
}
const rpc = (t, token) => async (method, params = {}, id = 1) => {
  const r = await fetch(t.base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  return { status: r.status, headers: r.headers, body: r.status === 202 ? null : await r.json() };
};
const tool = async (call, name, args) => { const r = await call('tools/call', { name, arguments: args }); return r.body.result; };

test('redirect addresses: https, or http on this computer only', () => {
  assert.ok(okRedirect('https://claude.ai/api/mcp/auth_callback'));
  assert.ok(okRedirect('http://localhost:6274/callback'));
  for (const bad of ['http://evil.test/cb', 'javascript:alert(1)', 'https://u:p@x.test/', 'https://x.test/#frag', 'not a url']) assert.ok(!okRedirect(bad), bad);
});

test('connector: discovery, sign-in with PKCE, tools, refresh, disconnect', async () => {
  const t = await setup();
  try {
    // Without a token, /mcp points the app at the sign-in details.
    const none = await fetch(t.base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    assert.equal(none.status, 401);
    assert.match(none.headers.get('www-authenticate'), /resource_metadata="https:\/\/mail\.example\.test\/\.well-known\/oauth-protected-resource"/);
    const meta = await (await fetch(t.base + '/.well-known/oauth-authorization-server')).json();
    assert.deepEqual([meta.token_endpoint, meta.code_challenge_methods_supported], ['https://mail.example.test/oauth/token', ['S256']]);

    // The allow screen: a bad return address is refused on the page, never redirected to.
    const c = await connect(t);
    const bad = await fetch(t.base + `/oauth/authorize?${new URLSearchParams({ ...c.q, redirect_uri: 'https://evil.test/cb' })}`, { headers: { Cookie: t.cookie() }, redirect: 'manual' });
    assert.equal(bad.status, 200); assert.match(await bad.text(), /does not match/);
    // Any other bad request is shown here too, never bounced to the registered address (no open redirect).
    for (const wrong of [{ response_type: 'token' }, { code_challenge_method: 'plain' }, { scope: 'admin' }, { resource: 'https://other.test/mcp' }]) {
      const r = await fetch(t.base + `/oauth/authorize?${new URLSearchParams({ ...c.q, ...wrong })}`, { headers: { Cookie: t.cookie() }, redirect: 'manual' });
      assert.equal(r.status, 200, JSON.stringify(wrong)); assert.match(await r.text(), /does not work/);
    }
    const shown = await (await fetch(t.base + `/oauth/authorize?${new URLSearchParams(c.q)}`, { headers: { Cookie: t.cookie() } })).text();
    assert.match(shown, /Connect Claude\?/); assert.match(shown, /never be able to/); assert.match(shown, /claude\.ai/);
    // No sign-in cookie: one reload, then the sign-in link that comes back here.
    const cold = await (await fetch(t.base + `/oauth/authorize?${new URLSearchParams(c.q)}`)).text();
    assert.match(cold, /http-equiv="refresh"/);
    const cold2 = await (await fetch(t.base + `/oauth/authorize?${new URLSearchParams({ ...c.q, _again: '1' })}`)).text();
    assert.match(cold2, /\/\?signin&amp;back=%2Foauth%2Fauthorize%3F/);

    // A wrong CSRF value does not make a code.
    const forged = await fetch(t.base + '/oauth/authorize', { ...form({ ...c.q, csrf: 'nope', decision: 'allow' }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: t.cookie(), Origin: t.base }, redirect: 'manual' });
    assert.equal(forged.status, 200);

    assert.equal(c.back.origin + c.back.pathname, 'https://claude.ai/api/mcp/auth_callback');
    assert.equal(c.back.searchParams.get('state'), 'xyz');
    // A wrong verifier fails, and the code cannot be tried twice.
    const wrong = await fetch(t.base + '/oauth/token', form({ grant_type: 'authorization_code', code: c.back.searchParams.get('code'), redirect_uri: c.q.redirect_uri, client_id: c.reg.client_id, code_verifier: 'x'.repeat(43) }));
    assert.equal(wrong.status, 400);
    assert.equal((await tokens(t, c)).status, 400, 'a code is good for one try only');

    const c2 = await connect(t);
    const tk = await tokens(t, c2);
    assert.equal(tk.status, 200);
    const call = rpc(t, tk.body.access_token);
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.body.result.protocolVersion, '2025-06-18');
    assert.equal((await call('notifications/initialized', {}, null)).status, 202);
    const names = (await call('tools/list')).body.result.tools.map((x) => x.name);
    assert.ok(names.includes('draft_campaign') && !names.some((n) => /approve|send_campaign|delete/.test(n)));

    const brands = (await tool(call, 'list_brands', {})).structuredContent.brands;
    assert.deepEqual(brands.map((b) => b.name), ['Acme', 'Other'], 'the owner sees every brand');
    assert.ok(!JSON.stringify(brands).includes('provider_config'));

    const d = (await tool(call, 'draft_campaign', { brand_id: t.brandId, name: 'Friday', subject: 'Fresh batch Friday', blocks: [{ type: 'text', text: 'Hi {{ first_name|default:"there" }}' }], audience: { all: true } })).structuredContent;
    assert.equal(d.status, 'draft'); assert.equal(d.audience_size, 5);
    assert.match(d.review_link, /^https:\/\/mail\.example\.test\/\?signin#\/b\/\d+\/campaigns\/\d+$/);
    const row = t.app.db.get('SELECT * FROM campaigns WHERE id = ?', d.campaign_id);
    assert.deepEqual([row.status, row.approved_at], ['draft', null], 'drafted, never approved');
    await tool(call, 'edit_campaign', { brand_id: t.brandId, campaign_id: d.campaign_id, second_subject: 'Your Friday box', test_percent: 20 });
    assert.equal(t.app.db.get('SELECT subject_b FROM campaigns WHERE id = ?', d.campaign_id).subject_b, 'Your Friday box');
    const check = (await tool(call, 'check_campaign', { brand_id: t.brandId, campaign_id: d.campaign_id })).structuredContent;
    assert.ok(Array.isArray(check.must_fix));
    const test1 = (await tool(call, 'send_test', { brand_id: t.brandId, campaign_id: d.campaign_id })).structuredContent;
    assert.equal(test1.sent_to, 'owner@example.com');
    const bad2 = await tool(call, 'campaign_report', { brand_id: 999, campaign_id: 1 });
    assert.equal(bad2.isError, true);

    // A tool the connection was not allowed is refused, and a read-only connection cannot draft.
    const ro = await tokens(t, await connect(t, 'read'));
    const roCall = rpc(t, ro.body.access_token);
    assert.equal((await tool(roCall, 'draft_campaign', { brand_id: t.brandId, subject: 'x', blocks: [] })).isError, true);
    assert.equal((await tool(roCall, 'list_campaigns', { brand_id: t.brandId })).structuredContent.campaigns.length, 1);

    // A draft-only connection cannot read.
    const dOnly = rpc(t, (await tokens(t, await connect(t, 'draft'))).body.access_token);
    assert.equal((await tool(dOnly, 'list_brands', {})).isError, true);

    // A refresh may not widen the connection, or be for another server.
    const ro2 = await tokens(t, await connect(t, 'read'));
    assert.equal((await fetch(t.base + '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: ro2.body.refresh_token, scope: 'read draft' }))).status, 400);
    assert.equal((await fetch(t.base + '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: ro2.body.refresh_token, resource: 'https://other.test/mcp' }))).status, 400);
    assert.equal((await tool(call, 'draft_campaign', { brand_id: t.brandId })).isError, true, 'missing subject and blocks');
    // Refresh: a refresh token works once. Seen a second time, the whole connection ends (one copy was stolen).
    const r1 = await fetch(t.base + '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tk.body.refresh_token, client_id: c2.reg.client_id }));
    assert.equal(r1.status, 200);
    const fresh = (await r1.json()).access_token;
    assert.equal((await rpc(t, fresh)('ping')).status, 200);
    const r2 = await fetch(t.base + '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tk.body.refresh_token, client_id: c2.reg.client_id }));
    assert.equal(r2.status, 400);
    assert.equal((await rpc(t, fresh)('ping')).status, 401, 'the replay ended the connection');

    // Settings lists the connections, with the return address actually used; disconnecting one stops it at once.
    const list = await t.web('GET', '/api/admin/connections');
    assert.deepEqual(list.body.connections.map((g) => g.scope).sort(), ['draft', 'read', 'read']);
    assert.equal(list.body.connections[0].returns_to, 'claude.ai');
    assert.equal(list.body.mcp_url, 'https://mail.example.test/mcp');
    assert.equal((await roCall('ping')).status, 200);
    const gid = list.body.connections.filter((g) => g.scope === 'read').at(-1).id;
    assert.equal((await t.web('DELETE', '/api/admin/connections/' + gid)).status, 200);
    assert.equal((await roCall('ping')).status, 401);
    // Access tokens run out after an hour.
    t.advance(3601e3);
    assert.equal((await dOnly('ping')).status, 401);
  } finally { await t.inst.stop(); }
});

test('connector: a member\'s token reaches only that member\'s brands', async () => {
  const t = await setup();
  try {
    // Make a member who sees only "Other", and sign in as them.
    const inv = await t.web('POST', '/api/admin/invites', { name: 'Member', all_brands: false, brands: [t.hidden] });
    const token = /#\/join\/([\w-]+)/.exec(inv.body.link)[1];
    await t.web('POST', '/api/logout', {});
    assert.equal((await t.web('POST', `/api/invite/${token}`, { email: 'm@example.com', password: 'another long password' })).status, 200);
    const call = rpc(t, (await tokens(t, await connect(t))).body.access_token);
    const brands = (await tool(call, 'list_brands', {})).structuredContent.brands;
    assert.deepEqual(brands.map((b) => b.name), ['Other']);
    assert.equal((await tool(call, 'list_campaigns', { brand_id: t.brandId })).isError, true);
  } finally { await t.inst.stop(); }
});

test('connector: sending only with the person\'s tick, 30 minutes out, with a cancel email', async () => {
  const t = await setup();
  try {
    // Asking for "send" is not enough: without the tick the connection gets read and draft only.
    const asked = await tokens(t, await connect(t, 'read draft send'));
    assert.equal(asked.body.scope, 'read draft');
    const noSend = rpc(t, asked.body.access_token);
    const d = (await tool(noSend, 'draft_campaign', { brand_id: t.brandId, name: 'Friday', subject: 'Fresh batch Friday', blocks: [{ type: 'text', text: 'Hi there, the Friday batch is ready.' }], audience: { all: true } })).structuredContent;
    const refused = await tool(noSend, 'schedule_campaign', { brand_id: t.brandId, campaign_id: d.campaign_id });
    assert.equal(refused.isError, true); assert.match(refused.content[0].text, /schedule campaigns to send/);
    assert.equal(t.app.db.get('SELECT status FROM campaigns WHERE id = ?', d.campaign_id).status, 'draft');

    // Asking for sending alone gets drafts, not reading too.
    assert.equal((await tokens(t, await connect(t, 'send'))).body.scope, 'draft');
    // The Allow screen offers the box, unticked.
    const c = await connect(t, 'read draft', { allow_send: '1' });
    const shown = await (await fetch(t.base + `/oauth/authorize?${new URLSearchParams(c.q)}`, { headers: { Cookie: t.cookie() } })).text();
    assert.match(shown, /name="allow_send" value="1" form="allow"/); assert.doesNotMatch(shown, /checked/);
    const tk = await tokens(t, c);
    assert.equal(tk.body.scope, 'read draft send');
    const call = rpc(t, tk.body.access_token);

    // The audience it was told about must still be the audience.
    const moved = await tool(call, 'schedule_campaign', { brand_id: t.brandId, campaign_id: d.campaign_id, expected_recipients: 4 });
    assert.equal(moved.isError, true); assert.match(moved.content[0].text, /audience changed/);
    // Asked for now: it still waits 30 minutes, and the login is emailed a cancel link.
    const before = t.app.now();
    const s = (await tool(call, 'schedule_campaign', { brand_id: t.brandId, campaign_id: d.campaign_id, expected_recipients: 5, send_at: new Date(before).toISOString() })).structuredContent;
    assert.equal(s.status, 'scheduled'); assert.equal(s.recipients, 5);
    const row = t.app.db.get('SELECT status, scheduled_at FROM campaigns WHERE id = ?', d.campaign_id);
    assert.equal(row.status, 'scheduled'); assert.equal(row.scheduled_at, before + 30 * 60e3);
    const notice = t.app.db.get(`SELECT * FROM messages WHERE kind = 'test' ORDER BY id DESC LIMIT 1`);
    assert.equal(notice.to_email, 'owner@example.com');
    assert.match(notice.text, /Claude scheduled "Friday" for Acme/); assert.match(notice.text, /#\/b\/\d+\/campaigns\/\d+/);
    assert.ok(t.app.db.get(`SELECT 1 AS x FROM audit WHERE action = 'connector.scheduled'`));
    // A later time is kept as asked.
    await tool(call, 'cancel_campaign', { brand_id: t.brandId, campaign_id: d.campaign_id });
    assert.equal(t.app.db.get('SELECT status FROM campaigns WHERE id = ?', d.campaign_id).status, 'draft');
    const later = before + 5 * 3600e3;
    await tool(call, 'schedule_campaign', { brand_id: t.brandId, campaign_id: d.campaign_id, expected_recipients: 5, send_at: new Date(later).toISOString() });
    assert.equal(t.app.db.get('SELECT scheduled_at FROM campaigns WHERE id = ?', d.campaign_id).scheduled_at, later);
    // The pre-send rules still apply: placeholder text cannot be scheduled.
    const bad = (await tool(call, 'draft_campaign', { brand_id: t.brandId, subject: 'Hi', blocks: [{ type: 'text', text: 'Hello. [Write your news here]' }] })).structuredContent;
    assert.equal((await tool(call, 'schedule_campaign', { brand_id: t.brandId, campaign_id: bad.campaign_id, expected_recipients: 5 })).isError, true);
    // Settings shows which connections can send.
    const list = await t.web('GET', '/api/admin/connections');
    assert.ok(list.body.connections.some((g) => g.scope === 'read draft send'));
  } finally { await t.inst.stop(); }
});
