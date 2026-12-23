// Connected apps: Claude, ChatGPT and other assistants reach a login's brands through one MCP endpoint (/mcp).
// They sign in with OAuth 2.1 (dynamic client registration, PKCE S256, no client secrets), or with an assistant
// key made in Settings. A key is that login's own: it cannot see another login's brands.
// What a connected app can do is fixed here: read results and people, add or update a person, write DRAFT campaigns,
// send one test to the login's own address. Scheduling a campaign needs the 'send' permission (the Allow-screen tick,
// or the same tick when the key was made) AND confirm: true on that call. It then goes out no sooner than 30 minutes
// later and the login is emailed a link to cancel it.
// It can never delete anything or touch settings. The approve route's own checks (pre-send check, audience, placeholders)
// and the bounce/complaint breaker still apply to anything it schedules.
// Every tool goes through the same admin route a person would use, so the same checks and brand access apply.
// The protocol itself (JSON-RPC, Streamable HTTP) lives in mcp.js so a sibling product can copy that file.
import crypto from 'node:crypto';
import { fail, createLimiter } from './http.js';
import { rand, sha } from './crypto.js';
import { canSeeBrand } from './accounts.js';
import { isSuspended } from './hosted.js';
import { enqueue } from './sender.js';
import { isSuppressed } from './audience.js';
import { originOk, responseMode, protocolHeaderOk, handleMcp, writeMcp } from './mcp.js';

const CODE_MS = 10 * 60e3;
const ACCESS_MS = 3600e3;
const REFRESH_MS = 60 * 86400e3;
const SCOPES = ['read', 'draft']; // what an app gets by default
const ALL_SCOPES = [...SCOPES, 'send']; // 'send' only when the person ticks it on the Allow screen
const SEND_DELAY_MS = 30 * 60e3;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const str = (v, max = 300) => String(v ?? '').slice(0, max);
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Expose-Headers': 'WWW-Authenticate' };
const cors = (res) => { for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v); };

// Where an app may send people back after they allow it: a web address over https, or this computer (desktop apps).
export function okRedirect(uri) {
  try {
    const u = new URL(uri);
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch { return false; }
}
// No scope asked for means read and draft; a scope asked for that we do not know is refused, never widened.
const cleanScope = (s) => { const ask = String(s || '').split(/\s+/).filter(Boolean); if (!ask.length) return SCOPES.join(' '); return ask.every((x) => ALL_SCOPES.includes(x)) ? [...new Set(ask)].join(' ') : ''; };
const pkce = (verifier) => crypto.createHash('sha256').update(String(verifier)).digest('base64url');
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function connectorRoutes(r, app, { session, sendHtml, sameOrigin, version }) {
  const { db } = app;
  const base = app.cfg.publicUrl;
  const resource = `${base}/mcp`;
  const limiter = createLimiter();
  const oauthError = (res, status, error, description) => { res.statusCode = status; return { error, error_description: description }; };

  // ---- discovery ----
  const protectedResource = ({ res }) => { cors(res); return { resource, authorization_servers: [base], scopes_supported: ALL_SCOPES, bearer_methods_supported: ['header'], resource_name: 'Own Your Email' }; };
  r.get('/.well-known/oauth-protected-resource', protectedResource, { public: true });
  r.get('/.well-known/oauth-protected-resource/mcp', protectedResource, { public: true });
  const authServer = ({ res }) => {
    cors(res);
    return {
      issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`, registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'], scopes_supported: ALL_SCOPES, service_documentation: `${base}/welcome`,
    };
  };
  r.get('/.well-known/oauth-authorization-server', authServer, { public: true });
  r.get('/.well-known/openid-configuration', authServer, { public: true });
  for (const p of ['/oauth/register', '/oauth/token', '/mcp']) r.options(p, ({ res }) => { cors(res); res.writeHead(204); res.end(); return null; }, { public: true });

  // ---- registration: any app may register; what it can do still needs a person to allow it ----
  r.post('/oauth/register', ({ body, res }) => {
    cors(res);
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String).slice(0, 10) : [];
    if (!uris.length || !uris.every((u) => u.length <= 500 && okRedirect(u))) return oauthError(res, 400, 'invalid_redirect_uri', 'Each redirect URI must be https, or http on localhost.');
    const id = 'oye_' + rand(18);
    const name = str(body.client_name, 80).replace(/[\r\n<>]/g, '').trim() || 'An app';
    db.run('INSERT INTO oauth_clients(id, name, redirect_uris, created_at) VALUES(?,?,?,?)', id, name, JSON.stringify(uris), app.now());
    res.statusCode = 201;
    return { client_id: id, client_id_issued_at: Math.floor(app.now() / 1000), client_name: name, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }, { public: true, limit: [30, 3600e3] });

  // ---- the allow screen ----
  const page = (res, title, inner, formTo = '') => sendHtml(res, 200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Own Your Email</title></head>
<body style="margin:0;background:#fbf6ea;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#1d1d1b">
<main style="max-width:460px;margin:48px auto;padding:28px;background:#fff;border:2px solid #1d1d1b;border-radius:10px">
<p style="margin:0 0 6px;font-weight:700">Own Your Email</p><h1 style="font-size:22px;margin:0 0 14px">${esc(title)}</h1>${inner}</main></body></html>`,
  // The form may only post here, and the browser may then follow our redirect back to the app that asked.
  { 'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formTo ? ' ' + formTo : ''}; base-uri 'none'; frame-ancestors 'none'` });
  const btn = 'display:inline-block;padding:10px 16px;border:2px solid #1d1d1b;border-radius:8px;font:inherit;font-weight:700;text-decoration:none;color:#1d1d1b;cursor:pointer';

  // Checks the request an app sent people here with. Anything wrong is shown on our page and never redirected:
  // anyone can register a return address, so an error redirect before the person decides would be an open redirect.
  const readRequest = (q) => {
    const client = db.get('SELECT * FROM oauth_clients WHERE id = ?', str(q.client_id, 100));
    if (!client) return { problem: 'This app is not registered with Own Your Email. Go back to the app and connect again.' };
    const redirect = str(q.redirect_uri, 500);
    if (!JSON.parse(client.redirect_uris).includes(redirect)) return { problem: 'The return address this app gave does not match the one it registered.' };
    const back = (params) => { const u = new URL(redirect); for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v); if (q.state) u.searchParams.set('state', String(q.state)); /* returned exactly as sent, or the app rejects it */ return u.toString(); };
    if (q.response_type !== 'code') return { problem: 'This app asked to sign in in a way Own Your Email does not support.' };
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(String(q.code_challenge || ''))) return { problem: 'This app did not send the security check Own Your Email needs (PKCE).' };
    if (q.resource && ![resource, base].includes(String(q.resource).replace(/\/+$/, ''))) return { problem: 'This app asked for access to a different server.' };
    const asked = cleanScope(q.scope);
    if (!asked) return { problem: 'This app asked for access Own Your Email does not offer.' };
    // Sending is never granted because an app asked for it, only by the person's own tick (see the POST below).
    const scope = asked.split(' ').filter((s) => s !== 'send').join(' ') || 'draft'; // asked for sending only: offer drafts and the box, nothing more
    return { client, redirect, back, scope, challenge: String(q.code_challenge) };
  };
  const redirectTo = (res, to) => { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }); res.end(); return null; };

  r.get('/oauth/authorize', ({ req, res, query }) => {
    const q = Object.fromEntries(query);
    const rq = readRequest(q);
    if (rq.problem) return page(res, 'This link does not work', `<p>${esc(rq.problem)}</p><p>Go back to the app and connect again.</p>`) ?? null;
    const user = session(req);
    const self = `/oauth/authorize?${new URLSearchParams(q)}`;
    if (!user) {
      // The sign-in cookie is not sent on a link from another site. One reload from this page sends it, if there is one.
      if (!q._again) return page(res, 'One moment', `<meta http-equiv="refresh" content="0;url=${esc(self + '&_again=1')}"><p><a href="${esc(self + '&_again=1')}">Continue</a></p>`) ?? null;
      const back = self.replace(/&_again=1/g, '');
      return page(res, `Sign in to connect ${rq.client.name}`, `<p>Sign in to Own Your Email first. You come straight back here to allow it.</p><p><a style="${btn}" href="${esc('/?signin&back=' + encodeURIComponent(back))}">Sign in</a></p>`) ?? null;
    }
    const writes = rq.scope.includes('draft');
    const reads = rq.scope.includes('read');
    const host = new URL(rq.redirect).host;
    const sendBox = writes ? `<label style="display:flex;gap:10px;align-items:flex-start;padding:12px;border:2px solid #1d1d1b;border-radius:8px;margin:0 0 12px"><input type="checkbox" name="allow_send" value="1" form="allow" style="margin-top:4px;width:18px;height:18px">
<span><b>Also let it schedule campaigns to send.</b> Off unless you tick it. Each one still has to pass the pre-send check, goes out no sooner than 30 minutes later, and you get an email with a link to cancel it.</span></label>` : '';
    return page(res, `Connect ${rq.client.name}?`, `
<p><b>${esc(rq.client.name)}</b> wants to use your Own Your Email account (${esc(user.email)}), for every brand this login can see.</p>
<p style="margin:0 0 4px">It will be able to:</p><ul style="margin:0 0 12px;padding-left:20px">${reads ? '<li>Read your brands, lists, people, campaigns and their results</li>' : ''}${writes ? '<li>Write and edit draft campaigns</li><li>Add and update people on your lists</li><li>Send a test email to your own address</li>' : ''}</ul>
<p style="margin:0 0 4px">It will never be able to:</p><ul style="margin:0 0 12px;padding-left:20px">${sendBox ? '' : '<li>Send a campaign</li>'}<li>Delete anything or change settings</li></ul>
${sendBox}
<p style="font-size:14px;color:#555">After you allow it, you go back to <b>${esc(host)}</b>. You can disconnect it any time in Settings.</p>
<form id="allow" method="post" action="/oauth/authorize" style="display:flex;gap:10px;margin-top:16px">
${Object.entries({ ...q, _again: '' }).filter(([k]) => k !== '_again' && k !== 'allow_send').map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}
<input type="hidden" name="csrf" value="${esc(user.csrf)}">
<button style="${btn};background:#f6d55c" name="decision" value="allow" type="submit">Allow</button>
<button style="${btn};background:#fff" name="decision" value="deny" type="submit">Cancel</button></form>`, new URL(rq.redirect).origin) ?? null;
  }, { public: true, limit: [60, 15 * 60e3] });

  r.post('/oauth/authorize', ({ req, res, body }) => {
    const user = session(req);
    if (!user || !sameOrigin(req) || body.csrf !== user.csrf) return page(res, 'Please try again', '<p>Your sign-in changed. Go back to the app and connect again.</p>') ?? null;
    const rq = readRequest(body);
    if (rq.problem) return page(res, 'This link does not work', `<p>${esc(rq.problem)}</p>`) ?? null;
    if (body.decision !== 'allow') return redirectTo(res, rq.back({ error: 'access_denied' }));
    const scope = body.allow_send === '1' && rq.scope.includes('draft') ? `${rq.scope} send` : rq.scope;
    const code = rand(32);
    db.run('DELETE FROM oauth_codes WHERE expires_at < ?', app.now());
    db.run('INSERT INTO oauth_codes(code_hash, client_id, user_id, scope, redirect_uri, challenge, expires_at) VALUES(?,?,?,?,?,?,?)',
      sha(code), rq.client.id, user.user_id, scope, rq.redirect, rq.challenge, app.now() + CODE_MS);
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(NULL,?,?,?)', 'connector.allowed', str(`${rq.client.name} for ${user.email}${scope.includes('send') ? ', allowed to send' : ''}`, 500), app.now());
    return redirectTo(res, rq.back({ code, iss: base }));
  }, { public: true, limit: [30, 15 * 60e3] });

  // ---- tokens ----
  const issue = (grantId, scope) => {
    const access = 'oyea_' + rand(32); const refresh = 'oyer_' + rand(32);
    db.run('DELETE FROM oauth_tokens WHERE grant_id = ? AND expires_at < ?', grantId, app.now());
    db.run('INSERT INTO oauth_tokens(token_hash, grant_id, kind, scope, expires_at) VALUES(?,?,?,?,?)', sha(access), grantId, 'access', scope, app.now() + ACCESS_MS);
    db.run('INSERT INTO oauth_tokens(token_hash, grant_id, kind, scope, expires_at) VALUES(?,?,?,?,?)', sha(refresh), grantId, 'refresh', scope, app.now() + REFRESH_MS);
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope };
  };
  r.post('/oauth/token', ({ res, body }) => {
    cors(res);
    res.setHeader('Pragma', 'no-cache');
    if (body.resource && ![resource, base].includes(String(body.resource).replace(/\/+$/, ''))) return oauthError(res, 400, 'invalid_target', 'Tokens here are only for this server.');
    if (body.grant_type === 'authorization_code') {
      return db.tx(() => {
        const row = db.get('SELECT * FROM oauth_codes WHERE code_hash = ?', sha(str(body.code, 200)));
        if (row) db.run('DELETE FROM oauth_codes WHERE code_hash = ?', row.code_hash); // one use only, right or wrong
        if (!row || row.expires_at < app.now() || row.client_id !== str(body.client_id, 100) || row.redirect_uri !== str(body.redirect_uri, 500)) return oauthError(res, 400, 'invalid_grant', 'That sign-in code is not valid. Connect again.');
        if (!VERIFIER.test(String(body.code_verifier || '')) || pkce(body.code_verifier) !== row.challenge) return oauthError(res, 400, 'invalid_grant', 'The code verifier does not match.');
        const grantId = db.insert('INSERT INTO oauth_grants(client_id, user_id, scope, redirect_uri, created_at, last_used_at) VALUES(?,?,?,?,?,?)', row.client_id, row.user_id, row.scope, row.redirect_uri, app.now(), app.now());
        return issue(grantId, row.scope);
      });
    }
    if (body.grant_type === 'refresh_token') {
      return db.tx(() => {
        const t = db.get(`SELECT t.*, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind IN ('refresh','refresh_used')`, sha(str(body.refresh_token, 200)));
        if (!t || t.expires_at < app.now() || (body.client_id && t.client_id !== str(body.client_id, 100))) return oauthError(res, 400, 'invalid_grant', 'Connect again.');
        if (t.kind === 'refresh_used') {
          // A refresh token comes back after it was already swapped: one of the two copies was stolen. End the whole connection.
          db.run('DELETE FROM oauth_grants WHERE id = ?', t.grant_id);
          db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(NULL,?,?,?)', 'connector.revoked', 'a used refresh token came back, so the connection was ended', app.now());
          return oauthError(res, 400, 'invalid_grant', 'Connect again.');
        }
        // Used once; kept (as used) until it would have expired, so a second use can be spotted.
        // A narrower scope may be asked for; never a wider one.
        const ask = body.scope ? cleanScope(body.scope) : t.scope;
        if (!ask || !ask.split(' ').every((s) => t.scope.split(' ').includes(s))) return oauthError(res, 400, 'invalid_scope', 'That is more than this connection was allowed.');
        db.run(`UPDATE oauth_tokens SET kind = 'refresh_used' WHERE token_hash = ?`, t.token_hash);
        return issue(t.grant_id, ask);
      });
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }, { public: true, limit: [120, 60e3] });

  // The login behind a bearer token, shaped like a signed-in session so admin routes treat it the same.
  // An assistant key (oyek_...) does not expire on its own; the person removes it in Settings. An OAuth access token lasts an hour.
  const tokenUser = (req) => {
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    if (!m) return null;
    const raw = m[1];
    if (raw.startsWith('oyek_')) {
      // The login's name and the key's name are both "name". Keep the key's, so a cancel email says which key scheduled the send.
      const k = db.get(`SELECT k.id, k.scope, k.name AS key_name, u.id AS user_id, u.email, u.name, u.role, u.all_brands
        FROM connector_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?`, sha(raw));
      if (!k) return null;
      if (k.role !== 'owner' && isSuspended(app, k.user_id)) return null;
      db.run('UPDATE connector_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)', app.now(), k.id, app.now() - 60e3);
      return { ...k, grant_id: `key:${k.id}`, client_name: k.key_name, client_id: '' };
    }
    const t = db.get(`SELECT t.grant_id, t.expires_at, t.scope, g.client_id, c.name AS client_name, u.id AS user_id, u.email, u.name, u.role, u.all_brands
      FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN users u ON u.id = g.user_id JOIN oauth_clients c ON c.id = g.client_id WHERE t.token_hash = ? AND t.kind = 'access'`, sha(raw));
    if (!t || t.expires_at < app.now()) return null;
    if (t.role !== 'owner' && isSuspended(app, t.user_id)) return null;
    db.run('UPDATE oauth_grants SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)', app.now(), t.grant_id, app.now() - 60e3);
    return t;
  };

  // ---- calling the app's own routes ----
  const call = async (user, method, path, body = {}, query = '') => {
    const found = r.match(method, path);
    // Only signed-in, non-owner-only routes. The tool list below decides which of those are used at all.
    if (!found || found.opts.public || found.opts.owner) fail(403, 'Connected apps cannot do that.');
    const ctx = { req: { headers: {} }, res: { statusCode: 0, setHeader() {}, writableEnded: false }, params: found.params, query: new URLSearchParams(query), body, app, user, ip: 'connector' };
    if (found.params.bid !== undefined) {
      ctx.brand = db.get('SELECT * FROM brands WHERE id = ?', Number(found.params.bid) || 0);
      if (!ctx.brand || !canSeeBrand(app, user, ctx.brand.id)) fail(404, 'That brand does not exist, or this login cannot see it. Use list_brands.');
    }
    return found.handler(ctx);
  };
  const bid = (a) => { const n = Number(a.brand_id); if (!Number.isInteger(n) || n < 1) fail(400, 'brand_id is required. Get it from list_brands.'); return n; };
  const cid = (a) => { const n = Number(a.campaign_id); if (!Number.isInteger(n) || n < 1) fail(400, 'campaign_id is required.'); return n; };
  // Names or ids, the same way the website API takes them. Resolved through the lists route, so a login cannot name a list it cannot see.
  const resolveLists = async (u, brandId, lists) => {
    if (lists == null) return [];
    if (!Array.isArray(lists)) fail(400, 'lists must be a list of names or ids from list_audiences.');
    const known = (await call(u, 'GET', `/api/admin/b/${brandId}/lists`)).lists;
    return lists.slice(0, 20).map((l) => {
      const row = typeof l === 'number' || /^\d+$/.test(String(l))
        ? known.find((x) => x.id === Number(l))
        : known.find((x) => String(x.name).toLowerCase() === String(l).trim().toLowerCase());
      if (!row) fail(400, `There is no list called "${str(l, 80)}". Use list_audiences.`);
      return row.id;
    });
  };
  const reviewLink = (b, c) => `${base}/?signin#/b/${b}/campaigns/${c}`;
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
  const stats = (s) => pick(s || {}, ['sent', 'dry', 'queued', 'failed', 'skipped', 'opened', 'clicked', 'money', 'ab']);
  // A plain body is one text block. Blocks win when both are given, so a structured email is not flattened.
  const withBody = (a) => (a.blocks === undefined && typeof a.body === 'string' ? { ...a, blocks: [{ type: 'text', text: a.body }] } : a);
  const campaignBody = (a) => {
    const out = {};
    if (a.name !== undefined) out.name = a.name;
    if (a.subject !== undefined) out.subject = a.subject;
    if (a.preview_text !== undefined) out.preheader = a.preview_text;
    if (a.blocks !== undefined) { out.blocks = a.blocks; out.mode = 'blocks'; }
    if (a.audience !== undefined) out.audience = a.audience;
    if (a.second_subject !== undefined) out.subject_b = a.second_subject;
    if (a.test_percent !== undefined) out.ab_pct = [0, 10, 20, 30].includes(Number(a.test_percent)) ? Number(a.test_percent) : fail(400, 'test_percent must be 0, 10, 20 or 30.');
    if (a.test_hours !== undefined) out.ab_hours = a.test_hours;
    return out;
  };

  const AUDIENCE = { type: 'object', description: 'Who gets it. Ids come from list_audiences. Only subscribed people are ever included.', properties: {
    all: { type: 'boolean', description: 'Every subscriber of the brand' }, lists: { type: 'array', items: { type: 'integer' } }, segments: { type: 'array', items: { type: 'integer' } },
    exclude_lists: { type: 'array', items: { type: 'integer' } }, exclude_segments: { type: 'array', items: { type: 'integer' } },
    skip_unengaged: { type: 'boolean', description: 'Leave out people who never open' } } };
  const BLOCKS = { type: 'array', description: 'The email, top to bottom. Text takes simple markdown and merge tags such as {{ first_name|default:"there" }}.', items: { type: 'object', properties: {
    type: { type: 'string', enum: ['heading', 'text', 'button', 'image', 'divider'] }, text: { type: 'string' }, label: { type: 'string', description: 'Button text' },
    url: { type: 'string', description: 'Button link' }, src: { type: 'string', description: 'Image address (https)' }, alt: { type: 'string' } }, required: ['type'] } };
  const CONTENT = { name: { type: 'string', description: 'Internal name' }, subject: { type: 'string' }, preview_text: { type: 'string', description: 'The grey line after the subject in the inbox' },
    body: { type: 'string', description: 'The email as plain text, with merge tags such as {{ first_name|default:"there" }}. Used when blocks is left out.' },
    blocks: BLOCKS, audience: AUDIENCE, second_subject: { type: 'string', description: 'Optional A/B test: a second subject line' },
    test_percent: { type: 'integer', enum: [0, 10, 20, 30], description: 'Share of the audience that tries each subject (0 = no test). Needs at least 20 people per subject.' },
    test_hours: { type: 'integer', minimum: 1, maximum: 24, description: 'Hours after the test emails go out before the winner goes to everyone else' } };
  const B_ID = { brand_id: { type: 'integer', description: 'From list_brands' } };
  const C_ID = { ...B_ID, campaign_id: { type: 'integer' } };
  const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  const TOOLS = [
    { name: 'list_brands', title: 'List brands', description: 'The brands this login can see, with their ids and subscriber counts. Start here.', annotations: READ, props: {}, run: async (u) => {
      const d = await call(u, 'GET', '/api/admin/brands');
      return { brands: d.brands.map((b) => ({ id: b.id, name: b.name, live: b.live, from_email: b.from_email, website: b.website, people: b.stats.people, subscribed: b.stats.subscribed, live_automations: b.stats.live_flows })) };
    } },
    { name: 'brand_overview', title: 'Brand overview', description: 'The last 30 days for one brand: emails sent, opens, clicks, money made, new people, unsubscribes.', annotations: READ, props: B_ID, required: ['brand_id'], run: async (u, a) => {
      const d = await call(u, 'GET', `/api/admin/b/${bid(a)}/dashboard`);
      return { last_30_days: { messages: d.messages, people: d.people, unsubscribed: d.unsubscribed, money: d.money }, counts: d.counts, setup_left: d.checklist.filter((x) => !x.done).map((x) => x.label) };
    } },
    { name: 'list_audiences', title: 'List lists and segments', description: 'The lists and segments of a brand, with how many subscribed people each has. Use their ids in a campaign audience.', annotations: READ, props: B_ID, required: ['brand_id'], run: async (u, a) => {
      const d = await call(u, 'GET', `/api/admin/b/${bid(a)}/lists`);
      return { lists: d.lists.map((l) => pick(l, ['id', 'name', 'description', 'members', 'subscribed'])), segments: d.segments.map((s) => pick(s, ['id', 'name'])) };
    } },
    { name: 'find_people', title: 'Find people', description: 'Search a brand\'s people by name or email, or list who is on a list or in a segment. 50 a page.', annotations: READ,
      props: { ...B_ID, search: { type: 'string' }, list_id: { type: 'integer' }, segment_id: { type: 'integer' }, status: { type: 'string', enum: ['subscribed', 'unsubscribed', 'bounced', 'complained'] }, page: { type: 'integer', minimum: 1 } }, required: ['brand_id'], run: async (u, a) => {
        const q = new URLSearchParams({ page: String(a.page || 1), ...(a.search ? { q: str(a.search, 100) } : {}), ...(a.list_id ? { list: String(a.list_id) } : {}), ...(a.segment_id ? { segment: String(a.segment_id) } : {}), ...(a.status ? { status: a.status } : {}) });
        const d = await call(u, 'GET', `/api/admin/b/${bid(a)}/profiles`, {}, q.toString());
        return { total: d.total, page: d.page, people: d.rows.map((p) => pick(p, ['id', 'email', 'first_name', 'last_name', 'status', 'created_at'])) };
      } },
    { name: 'add_subscriber', title: 'Add or update a subscriber', description: 'Add a person, or update them if that email is already on the brand. Set consent to true ONLY when this person just asked to get marketing email. Without it they are saved and get no marketing. An unsubscribed person stays unsubscribed: only they can opt back in. Joining a list does not start automations unless start_automations is true.', annotations: WRITE, scope: 'draft',
      props: { ...B_ID, email: { type: 'string' }, first_name: { type: 'string' }, last_name: { type: 'string' },
        lists: { type: 'array', description: 'List names or ids from list_audiences. At most 20.', items: {} },
        consent: { type: 'boolean', description: 'JSON true only when they opted in to marketing email just now. The text "true" does not count.' },
        consent_source: { type: 'string', description: 'Where they agreed, for the record. Example: "asked in chat".' },
        start_automations: { type: 'boolean', description: 'True starts automations tied to the lists they join, such as a welcome series. Leave false when adding people who are already on the list.' },
        props: { type: 'object', description: 'Your own details, such as { "plan": "gold" }. Merged with what is saved. Values are text, numbers or true/false.' } },
      required: ['brand_id', 'email'], run: async (u, a) => {
        const b = bid(a);
        const listIds = await resolveLists(u, b, a.lists);
        const d = await call(u, 'POST', `/api/admin/b/${b}/profiles`, {
          email: a.email, first_name: a.first_name, last_name: a.last_name, props: a.props, lists: listIds,
          consent: a.consent === true, consent_source: str(a.consent_source, 200) || 'connected app', trigger_flows: a.start_automations === true,
        });
        const p = d.profile;
        const note = p.status === 'subscribed' ? 'Saved. They can receive marketing email.'
          : p.status === 'unsubscribed' ? 'Saved, but they stay unsubscribed. Only they can opt back in.'
            : 'Saved with no marketing consent, so they will not get marketing email until they opt in.';
        return { id: p.id, email: p.email, created: d.created, status: p.status, on_lists: listIds, note };
      } },
    { name: 'list_campaigns', title: 'List campaigns', description: 'Every campaign of a brand, newest first, with status and results (sent, opened, clicked, money made).', annotations: READ, props: B_ID, required: ['brand_id'], run: async (u, a) => {
      const d = await call(u, 'GET', `/api/admin/b/${bid(a)}/campaigns`);
      return { campaigns: d.campaigns.map((c) => ({ ...pick(c, ['id', 'name', 'status', 'channel', 'subject', 'subject_b', 'ab_winner', 'started_at', 'finished_at']), results: stats(c.stats) })) };
    } },
    { name: 'campaign_report', title: 'Campaign report', description: 'One campaign in full: its content, audience, results and A/B subject test results.', annotations: READ, props: C_ID, required: ['brand_id', 'campaign_id'], run: async (u, a) => {
      const d = await call(u, 'GET', `/api/admin/b/${bid(a)}/campaigns/${cid(a)}`);
      const c = d.campaign;
      return { campaign: { ...pick(c, ['id', 'name', 'status', 'channel', 'subject', 'preheader', 'subject_b', 'ab_pct', 'ab_hours', 'ab_winner', 'mode', 'sms_body', 'audience', 'started_at', 'finished_at']),
        ...(c.mode === 'html' ? { html: str(c.html, 100000) } : { blocks: c.blocks }) }, audience_size: d.audience.eligible, results: stats(d.stats), review_link: reviewLink(bid(a), c.id) };
    } },
    { name: 'list_automations', title: 'List automations', description: 'A brand\'s automations (welcome series, abandoned cart and so on) with how many people went through and money made.', annotations: READ, props: B_ID, required: ['brand_id'], run: async (u, a) => {
      const d = await call(u, 'GET', `/api/admin/b/${bid(a)}/flows`);
      return { automations: d.flows.map((f) => ({ ...pick(f, ['id', 'name', 'status', 'kind', 'emails']), runs: f.stats, money: f.money })) };
    } },
    { name: 'draft_automation', title: 'Draft an automation', description: 'Write an automation (a welcome series, abandoned checkout, thank you, win-back and so on) as a DRAFT, with the finished emails in the brand\'s own voice and no blanks to fill in. Ask the owner for facts you do not have; never make up offers, claims or reviews. Give automation_id to replace a draft you wrote. It cannot be switched on from here: the owner does that in Own Your Email.', annotations: WRITE, scope: 'draft',
      props: { ...B_ID, automation_id: { type: 'integer', description: 'Only to replace the content of an existing draft' }, name: { type: 'string' },
        starts_when: { type: 'object', description: 'Give list_id (from list_audiences) to start when someone joins that list, or event to start when something happens. Events a connected Shopify store sends: "Placed Order", "Started Checkout". Others come from the brand\'s own site, such as "Viewed Product" or "Cancelled Subscription".', properties: { list_id: { type: 'integer' }, event: { type: 'string' } } },
        stops_when: { type: 'string', description: 'Optional event that takes someone out early, such as "Placed Order" for an abandoned checkout' },
        repeat: { type: 'string', enum: ['once', 'one_at_a_time', 'always'], description: 'once: each person goes through one time ever. one_at_a_time: again, but not while still in it. always: every time it is triggered. Default once.' },
        steps: { type: 'array', description: 'In order. A wait has amount and unit. An email has subject, preview_text, and body or blocks. Order and checkout events can fill in {{ event.items|default:"your order" }} and, for Started Checkout, a button to {{ event.checkout_url }}.', items: { type: 'object', properties: {
          type: { type: 'string', enum: ['wait', 'email'] }, amount: { type: 'integer', minimum: 0 }, unit: { type: 'string', enum: ['minutes', 'hours', 'days'] },
          name: { type: 'string', description: 'Internal name of the email' }, subject: { type: 'string' }, preview_text: CONTENT.preview_text, body: CONTENT.body, blocks: BLOCKS }, required: ['type'] } } },
      required: ['brand_id', 'name', 'starts_when', 'steps'], run: async (u, a) => {
        const b = bid(a);
        if (!Array.isArray(a.steps) || !a.steps.length) fail(400, 'Give the steps: at least one email.');
        const steps = a.steps.map((s) => {
          if (s?.type === 'wait') return { type: 'delay', amount: s.amount, unit: s.unit };
          if (s?.type !== 'email') fail(400, 'Each step is a wait or an email.');
          const e = withBody(s);
          if (!String(e.subject || '').trim() || !Array.isArray(e.blocks) || !e.blocks.length) fail(400, 'Each email needs a subject, and its content as blocks or body.');
          return { type: 'email', name: e.name, subject: e.subject, preheader: e.preview_text, mode: 'blocks', blocks: e.blocks };
        });
        const list = a.starts_when?.list_id ? (await resolveLists(u, b, [a.starts_when.list_id]))[0] : 0;
        // Always marketing: mail that skips the unsubscribe link is for the owner to choose in the app.
        const body = { name: a.name, kind: 'marketing', trigger: list ? { type: 'list_join', list_id: list } : { type: 'event', event: a.starts_when?.event }, reentry: a.repeat || 'once', exit_event: a.stops_when || '', steps };
        let id = a.automation_id;
        if (id) {
          if (!Number.isInteger(id)) fail(400, 'automation_id must be a number from list_automations.');
          if ((await call(u, 'GET', `/api/admin/b/${b}/flows/${id}`)).flow.status !== 'draft') fail(400, 'Only a draft can be replaced. This automation has been switched on before, so the owner edits it in the app.');
          await call(u, 'PATCH', `/api/admin/b/${b}/flows/${id}`, body);
        } else ({ id } = await call(u, 'POST', `/api/admin/b/${b}/flows`, body));
        const d = await call(u, 'GET', `/api/admin/b/${b}/flows/${id}`);
        return { automation_id: id, status: d.flow.status, must_fix: d.problems, review_link: `${base}/?signin#/b/${b}/flows/${id}`, note: 'Saved as a draft. It sends nothing until the owner opens the review link and switches it on.' };
      } },
    { name: 'draft_campaign', title: 'Draft a campaign', description: 'Write a new email campaign as a DRAFT. Give blocks, or a plain body. When bringing an email over from another tool, rewrite its merge tags as ours: {{ first_name|default:"there" }}, {{ last_name }}, {{ email }}, {{ brand.name }}, and {{ name }} for any other saved detail. Drop its unsubscribe link and postal address, which are added for you. Nothing is sent: the owner reviews and approves it in Own Your Email, using the review_link returned.', annotations: WRITE, scope: 'draft',
      props: { ...B_ID, ...CONTENT }, required: ['brand_id', 'subject'], run: async (u, a) => {
        const b = bid(a);
        const content = withBody(a);
        if (!Array.isArray(content.blocks) || !content.blocks.length) fail(400, 'Give the email as blocks, or as body text.');
        const { id } = await call(u, 'POST', `/api/admin/b/${b}/campaigns`, { name: 'Untitled campaign', audience: { all: true }, ...campaignBody(content), channel: 'email' });
        const d = await call(u, 'GET', `/api/admin/b/${b}/campaigns/${id}`);
        return { campaign_id: id, status: 'draft', audience_size: d.audience.eligible, review_link: reviewLink(b, id), note: 'Saved as a draft. Nothing was sent. Open the review link to approve it.' };
      } },
    { name: 'edit_campaign', title: 'Edit a draft', description: 'Change a draft campaign. Only the fields given change. A campaign that has been approved cannot be edited.', annotations: WRITE, scope: 'draft',
      props: { ...C_ID, ...CONTENT }, required: ['brand_id', 'campaign_id'], run: async (u, a) => {
        const b = bid(a); const c = cid(a);
        await call(u, 'PATCH', `/api/admin/b/${b}/campaigns/${c}`, campaignBody(withBody(a)));
        const d = await call(u, 'GET', `/api/admin/b/${b}/campaigns/${c}`);
        return { campaign_id: c, status: d.campaign.status, audience_size: d.audience.eligible, review_link: reviewLink(b, c) };
      } },
    { name: 'check_campaign', title: 'Check a campaign before sending', description: 'Runs the pre-send check on a campaign: problems that would stop approval, warnings worth a look, and how many people it would reach. It checks facts only (tags, links, size, audience). How the email reads is yours to judge: get it with campaign_report, read it as a busy subscriber would, and tell the owner about anything misleading, contradictory (dates, prices, offers), left unfinished, misspelled, or without a clear next step. Judge the meaning, not single words.', annotations: READ, props: C_ID, required: ['brand_id', 'campaign_id'], run: async (u, a) => {
      const b = bid(a); const c = cid(a);
      const [d, check] = [await call(u, 'GET', `/api/admin/b/${b}/campaigns/${c}`), await call(u, 'GET', `/api/admin/b/${b}/campaigns/${c}/check`)];
      return { status: d.campaign.status, audience_size: d.audience.eligible, left_out: d.audience.left_out, must_fix: check.stops.map((x) => x.text), worth_a_look: check.warns.map((x) => x.text), review_link: reviewLink(b, c) };
    } },
    { name: 'send_test', title: 'Send a test to yourself', description: 'Sends one test of a campaign to this login\'s own email address, with sample details filled in. It cannot send to anyone else.', annotations: { ...WRITE, openWorldHint: true }, scope: 'draft', props: C_ID, required: ['brand_id', 'campaign_id'], run: async (u, a) => {
      if (!limiter(`send_test:${u.grant_id}`, 20, 3600e3, app.now())) fail(429, 'That is 20 tests this hour. Try again later.');
      const b = bid(a);
      const d = await call(u, 'GET', `/api/admin/b/${b}/campaigns/${cid(a)}`);
      if (d.campaign.channel === 'sms') fail(400, 'Text message campaigns are tested from the app.');
      const r = await call(u, 'POST', `/api/admin/b/${b}/test-send`, { content: d.campaign, to: u.email, marketing: true });
      return { sent_to: u.email, status: r.message?.status, note: r.message?.status === 'dry' ? 'The brand is in test mode, so the test was written to the Outbox instead of emailed.' : r.message?.reason || '' };
    } },
    { name: 'schedule_campaign', title: 'Schedule a campaign to send', description: 'Approves a campaign and schedules it to send to its whole audience. confirm must be the JSON value true, and only when the owner clearly asked you to send this campaign. It must pass the pre-send check. It goes out no sooner than 30 minutes from now, and the login is emailed a link to cancel it. Only for connections allowed to send. Without confirm, nothing is scheduled.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, scope: 'send',
      props: { ...C_ID, confirm: { type: 'boolean', description: 'Must be JSON true. Set it only after the owner clearly asked to send this campaign. The text "true" does not count.' }, expected_recipients: { type: 'integer', description: 'The audience_size check_campaign showed. If the audience has changed since, nothing is scheduled.' }, send_at: { type: 'string', description: 'Optional ISO date and time with a time zone, like 2026-12-12T10:00:00-05:00. Ask the owner for their time zone if you do not know it. A time in the past is refused. Anything sooner than 30 minutes from now becomes 30 minutes from now.' } }, required: ['brand_id', 'campaign_id', 'expected_recipients', 'confirm'], run: async (u, a) => {
        const b = bid(a); const c = cid(a);
        if (a.confirm !== true) fail(400, 'confirm must be true. Only pass it when the owner has clearly asked you to send this campaign.');
        if (!Number.isInteger(a.expected_recipients) || a.expected_recipients < 1) fail(400, 'expected_recipients must be the audience_size number from check_campaign.');
        const d = await call(u, 'GET', `/api/admin/b/${b}/campaigns/${c}`);
        // Texts can go live without an email service, so their cancel email might never leave. They are scheduled in the app.
        if (d.campaign.channel !== 'email') fail(400, 'Text message campaigns are scheduled in the app.');
        // Without a time zone the server's own clock would decide, and a past date would send in 30 minutes.
        const asked = a.send_at ? Date.parse(String(a.send_at)) : app.now();
        if (!Number.isFinite(asked) || (a.send_at && !/T\d\d:\d\d.*(Z|[+-]\d\d:?\d\d)$/i.test(String(a.send_at)))) fail(400, 'send_at must be an ISO date and time with a time zone, like 2026-12-12T10:00:00-05:00 or 2026-12-12T15:00:00Z.');
        if (asked < app.now() - 5 * 60e3) fail(400, `send_at is in the past. It is now ${new Date(app.now()).toISOString()}. Check the date with the owner, or leave send_at out to send in 30 minutes.`);
        const when = Math.max(asked, app.now() + SEND_DELAY_MS);
        const brand = db.get('SELECT id, name, live FROM brands WHERE id = ?', b);
        // The cancel email must be able to reach this login, or nobody hears about the send in time.
        if (brand.live && isSuppressed(app, b, u.email)) fail(400, `Your own address (${u.email}) is on this brand's never-email list, so the cancel email could not reach you. Schedule it in the app instead.`);
        const out = await call(u, 'POST', `/api/admin/b/${b}/campaigns/${c}/approve`, { expected: a.expected_recipients, when });
        // Tell the login at once, with the way to stop it. Sent like a test: straight to them, never to the audience.
        // shortcut: a crash between the approve above and this queue would leave it scheduled without the email; the 30 minutes and the app's own list still show it.
        const link = reviewLink(b, c);
        try {
          const at = new Date(when).toUTCString();
          const lines = [`${u.client_name} scheduled "${d.campaign.name}" for ${brand.name}.`, `It goes to ${out.recipients} ${out.recipients === 1 ? 'person' : 'people'} at ${at}${brand.live ? '' : ' (test mode: written to the Outbox, nothing reaches anyone)'}.`, 'To stop it, open the link below and press Cancel before then.'];
          db.tx(() => {
            enqueue(app, { brand_id: b, kind: 'test', to_email: u.email, subject: `Scheduled to send: ${str(d.campaign.subject, 150)}`,
              html: `<div style="font:16px/1.5 system-ui,sans-serif;color:#1d1d1b">${lines.map((l) => `<p>${esc(l)}</p>`).join('')}<p><a href="${esc(link)}">Review or cancel it</a></p></div>`,
              text: `${lines.join('\n\n')}\n\nReview or cancel it: ${link}` });
            db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', b, 'connector.scheduled', str(`${d.campaign.name} by ${u.client_name} for ${u.email}`, 500), app.now());
          });
        } catch (e) { await call(u, 'POST', `/api/admin/b/${b}/campaigns/${c}/cancel`); throw e; } // no cancel email, no send
        return { campaign_id: c, status: 'scheduled', recipients: out.recipients, sends_at: new Date(when).toISOString(), live: out.live, cancel_link: link, note: `Scheduled. ${u.email} was emailed a link to cancel it.` };
      } },
    { name: 'cancel_campaign', title: 'Cancel a scheduled campaign', description: 'Stops a scheduled or sending campaign. A scheduled one goes back to a draft; one already sending stops where it is.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, scope: 'send', props: C_ID, required: ['brand_id', 'campaign_id'], run: async (u, a) => {
        await call(u, 'POST', `/api/admin/b/${bid(a)}/campaigns/${cid(a)}/cancel`);
        return { campaign_id: cid(a), cancelled: true };
      } },
  ];
  // ---- the MCP endpoint: Streamable HTTP. JSON by default; one Server-Sent Event when that is all the client accepts. ----
  const selfOrigin = (() => { try { return new URL(base).origin; } catch { return ''; } })();
  const challenge = (res) => { res.writeHead(401, { ...CORS, 'Content-Type': 'application/json', 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="${SCOPES.join(' ')}"` }); res.end(JSON.stringify({ error: 'invalid_token', error_description: 'Connect again.' })); return null; };
  const guard = (req, res) => {
    if (!originOk(req.headers.origin, selfOrigin)) {
      writeMcp(res, { httpStatus: 403, mode: 'json', headers: CORS, body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'This page is not allowed to call Own Your Email.' } } });
      return false;
    }
    return true;
  };
  // No session id: one process, and each call carries its own token. GET and DELETE are refused so clients know there is no side channel.
  r.get('/mcp', ({ req, res }) => { if (!guard(req, res)) return null; if (!tokenUser(req)) return challenge(res); res.writeHead(405, { ...CORS, Allow: 'POST' }); res.end(); return null; }, { public: true });
  r.delete('/mcp', ({ req, res }) => { if (!guard(req, res)) return null; if (!tokenUser(req)) return challenge(res); res.writeHead(405, { ...CORS, Allow: 'POST' }); res.end(); return null; }, { public: true });
  r.post('/mcp', async ({ req, res, body }) => {
    if (!guard(req, res)) return null;
    // Sign-in discovery has to be a 401, even when Accept is missing or odd. A 406 here would hide the instructions.
    const user = tokenUser(req);
    if (!user) return challenge(res);
    if (!protocolHeaderOk(req.headers['mcp-protocol-version'])) {
      writeMcp(res, { httpStatus: 400, mode: 'json', headers: CORS, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'That protocol version is not supported.' } } });
      return null;
    }
    const mode = responseMode(req.headers.accept);
    if (!mode) {
      writeMcp(res, { httpStatus: 406, mode: 'json', headers: CORS, body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Send Accept: application/json, text/event-stream.' } } });
      return null;
    }
    if (!limiter(`mcp:${user.grant_id}`, 120, 60e3, app.now())) {
      writeMcp(res, { httpStatus: 429, mode, headers: CORS, body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Too many requests. Wait a minute.' } } });
      return null;
    }
    const scopeDenied = (tool) => {
      const need = tool.scope || 'read';
      const what = { read: 'read', draft: 'write drafts or add people', send: 'schedule campaigns to send' }[need];
      if (String(user.grant_id).startsWith('key:')) return `This key was not allowed to ${what}.${need === 'send' ? ' Make a new key and tick "Also let this key schedule campaigns to send".' : ''}`;
      return `This connection was not allowed to ${what}. Disconnect it in Settings and connect again${need === 'send' ? ', ticking "Also let it schedule campaigns to send"' : ''} to allow it.`;
    };
    const out = await handleMcp(body, {
      user, tools: TOOLS, serverInfo: { name: 'own-your-email', title: 'Own Your Email', version }, scopeDenied, log: (...a) => app.log(...a),
      instructions: (u) => `Own Your Email is email marketing for small businesses. Use list_brands first to get brand ids. You can read results and people, add or update a subscriber (set consent to true only when they actually opted in), and write draft campaigns and draft automations. Nothing is sent by drafting. ${u.scope.includes('send') ? 'This connection may schedule a campaign with schedule_campaign: only do that when the owner clearly asks you to send it, after check_campaign shows nothing to fix. Pass confirm true, and pass audience_size as expected_recipients. It goes out 30 minutes later at the earliest, and the owner is emailed a cancel link.' : 'This connection cannot send a campaign: give the owner the review_link so they approve it themselves.'}`,
    });
    writeMcp(res, { httpStatus: out.httpStatus, body: out.body, mode, headers: CORS });
    return null;
  }, { public: true });

  // ---- Settings: the apps a login has connected, and disconnecting them ----
  const keyRows = (userId) => db.all('SELECT id, name, prefix, scope, created_at, last_used_at FROM connector_keys WHERE user_id = ? ORDER BY id DESC', userId);
  r.get('/api/admin/connections', ({ user }) => ({
    connections: db.all(`SELECT g.id, g.scope, g.created_at, g.last_used_at, g.redirect_uri, c.name FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id WHERE g.user_id = ? ORDER BY g.id DESC`, user.user_id)
      .map((g) => ({ id: g.id, name: g.name, scope: g.scope, created_at: g.created_at, last_used_at: g.last_used_at, returns_to: (() => { try { return new URL(g.redirect_uri).host; } catch { return ''; } })() })),
    keys: keyRows(user.user_id),
    mcp_url: resource,
  }));
  r.delete('/api/admin/connections/:id', ({ user, params }) => {
    const g = db.get('SELECT g.*, c.name FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id WHERE g.id = ? AND g.user_id = ?', Number(params.id) || 0, user.user_id) || fail(404, 'Not found.');
    db.run('DELETE FROM oauth_grants WHERE id = ?', g.id);
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(NULL,?,?,?)', 'connector.disconnected', str(`${g.name} for ${user.email}`, 500), app.now());
    return { ok: true };
  });

  // A key stands in for this login. allow_send must be the JSON value true; asking with the text "true" does not grant it.
  r.post('/api/admin/connector-keys', ({ user, body }) => {
    if (db.get('SELECT COUNT(*) AS n FROM connector_keys WHERE user_id = ?', user.user_id).n >= 20) fail(400, 'You already have 20 assistant keys. Remove one first.');
    const name = str(body.name, 80).replace(/[\r\n<>]/g, '').trim() || 'Assistant';
    const scope = body.allow_send === true ? 'read draft send' : 'read draft';
    const key = 'oyek_' + rand(32);
    const id = db.insert('INSERT INTO connector_keys(user_id, name, prefix, key_hash, scope, created_at) VALUES(?,?,?,?,?,?)', user.user_id, name, key.slice(0, 12), sha(key), scope, app.now());
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(NULL,?,?,?)', 'connector.key', str(`${name} for ${user.email}${scope.includes('send') ? ', allowed to send' : ''}`, 500), app.now());
    return { id, key, scope, name };
  }, { limit: [20, 3600e3] });
  r.delete('/api/admin/connector-keys/:id', ({ user, params }) => {
    const k = db.get('SELECT * FROM connector_keys WHERE id = ? AND user_id = ?', Number(params.id) || 0, user.user_id) || fail(404, 'Not found.');
    db.run('DELETE FROM connector_keys WHERE id = ?', k.id);
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(NULL,?,?,?)', 'connector.key_removed', str(`${k.name} for ${user.email}`, 500), app.now());
    return { ok: true };
  });
}
