// Own Your Replies: an offer page for a social post, made by Own Your Post, with an optional double opt-in sign-up.
// Contract: docs/contracts/replies-v1.json (the same file sits in Own Your Post). Guide: docs/REPLIES.md.
//
// Three parts:
// 1. Pairing. A brand owner here makes a one-time code for one brand and one list. Own Your Post trades the code,
//    server to server, for a grant: a key id and a secret that sign every later call. The grant stays "pending" until
//    the Own Your Post owner has seen this brand's name and confirmed. Either side can end it at any time.
// 2. The signed API that Own Your Post calls: make (or find again) a campaign, read its totals, pause or archive it.
//    Every call is signed over method, path, body digest, time and a one-time nonce. Nothing here ever calls out.
// 3. The public pages: the offer itself (/r/:token), and the confirmation link (/rc/:token) in the one email a sign-up
//    asks for. Only a press of the button on that page, from the inbox, subscribes anyone.
//
// What never grants consent here: a comment, a DM, an Instagram name, a page visit, a cookie or a link tap.
// A campaign's numbers are counts only. Who signed up, and their proof of consent, stay in this app.
import crypto from 'node:crypto';
import { fail, sendHtml, sendJson } from './http.js';
import { rand, sha } from './crypto.js';
import { esc, themeOf } from './render.js';
import { enqueue } from './sender.js';
import { upsertProfile, addToList, normEmail, validEmail, isSuppressed } from './audience.js';

export const CONTRACT_VERSION = 1;
export const METRIC_VERSION = 1;
const SKEW_MS = 5 * 60e3;
const NONCE_KEEP_MS = 15 * 60e3;
const PAIR_CODE_MS = 15 * 60e3;
const ATTEMPT_MS = 48 * 3600e3;
const ATTEMPT_KEEP_MS = 30 * 86400e3;
const CONFIRM_COOLDOWN_MS = 3600e3;
const CAMPAIGN_HOURLY = 300;
const BLOCKED = ['unsubscribed', 'bounced', 'complained'];

// ---------- request signing (shared with Own Your Post; test vector in the contract file) ----------
export const bodyDigest = (raw) => crypto.createHash('sha256').update(raw ?? Buffer.alloc(0)).digest('hex');
export const canonical = ({ method, path, timestamp, nonce, digest }) => ['OYR1', String(method).toUpperCase(), path, String(timestamp), nonce, digest].join('\n');
export const signRequest = (secret, parts) => crypto.createHmac('sha256', Buffer.from(secret, 'base64url')).update(canonical(parts)).digest('base64url');

const apiError = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };

// ---------- offer content ----------
const clip = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
/** An https address with a host and no user name or password, or ''. Throws when something was given that is not one. */
export function cleanResourceUrl(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { apiError(400, 'invalid', 'The resource link must be a full https:// address.'); }
  if (u.protocol !== 'https:' || !u.hostname || u.username || u.password || s.length > 2000) apiError(400, 'invalid', 'The resource link must be a full https:// address, with no user name or password in it.');
  return u.toString();
}
export function cleanOffer(o, brandName) {
  const offer = o && typeof o === 'object' ? o : {};
  const title = clip(offer.title, 120).replace(/\s+/g, ' ').trim();
  if (!title) apiError(400, 'invalid', 'The offer needs a title.');
  const body = clip(offer.body, 4000).trim();
  const resource_url = cleanResourceUrl(offer.resource_url);
  if (!body && !resource_url) apiError(400, 'invalid', 'The offer needs something to give: some text, or a link to it.');
  const signup = clip(offer.signup_text, 160).replace(/\s+/g, ' ').trim();
  return { title, body, resource_url, signup_text: signup || `Email me news from ${brandName}.`, signup_on: offer.signup !== false };
}
const offerDigest = (o) => sha(JSON.stringify([o.title, o.body, o.resource_url, o.signup_text, o.signup_on]));

// ---------- schema helpers ----------
const grantOut = (app, g) => {
  const brand = app.db.get('SELECT name FROM brands WHERE id = ?', g.brand_id);
  const list = app.db.get('SELECT name FROM lists WHERE id = ?', g.list_id);
  return { status: g.status, brand: { name: brand?.name || '' }, list: { name: list?.name || '' } };
};
export const offerUrl = (app, c) => `${app.cfg.publicUrl}/r/${c.public_token}`;
const campaignOut = (app, c) => ({ ref: c.ref, status: c.status, revision: c.revision, destination_id: c.destination_id, offer_url: offerUrl(app, c) });

/** Totals for one campaign. Counts only: never who. */
export function summary(app, c) {
  const one = (sql, ...p) => Number(app.db.get(sql, ...p)?.n || 0);
  return {
    metric_version: METRIC_VERSION, as_of: new Date(app.now()).toISOString(), status: c.status,
    new_confirmed: one(`SELECT COUNT(*) AS n FROM reply_credits WHERE campaign_id = ? AND kind = 'new'`, c.id),
    returning_confirmed: one(`SELECT COUNT(*) AS n FROM reply_credits WHERE campaign_id = ? AND kind = 'returning'`, c.id),
    new_still_subscribed: one(`SELECT COUNT(*) AS n FROM reply_credits k JOIN profiles p ON p.id = k.profile_id WHERE k.campaign_id = ? AND k.kind = 'new' AND p.status = 'subscribed'`, c.id),
    waiting_for_confirmation: one(`SELECT COUNT(*) AS n FROM reply_attempts WHERE campaign_id = ? AND status = 'pending' AND expires_at > ?`, c.id, app.now()),
  };
}

// ---------- the owner's side (signed in to Own Your Email) ----------
export function repliesAdminRoutes(r, app, B) {
  const { db } = app;
  const OWNER = { owner: true, customerOk: true };
  r.get(`${B}/replies`, ({ brand }) => {
    const grants = db.all(`SELECT g.*, l.name AS list_name FROM reply_grants g JOIN lists l ON l.id = g.list_id WHERE g.brand_id = ? ORDER BY g.id DESC`, brand.id);
    const codes = db.all(`SELECT c.id, c.expires_at, c.run_automations, l.name AS list_name FROM reply_pair_codes c JOIN lists l ON l.id = c.list_id
      WHERE c.brand_id = ? AND c.used_at IS NULL AND c.expires_at > ? ORDER BY c.id DESC`, brand.id, app.now());
    const campaigns = db.all(`SELECT c.* FROM reply_campaigns c WHERE c.brand_id = ? ORDER BY c.id DESC LIMIT 100`, brand.id);
    return {
      connections: grants.map((g) => ({ id: g.id, status: g.status, peer_name: g.peer_name, peer_origin: g.peer_origin, list_name: g.list_name, run_automations: !!g.run_automations, created_at: g.created_at, confirmed_at: g.confirmed_at, revoked_at: g.revoked_at, last_used_at: g.last_used_at })),
      codes: codes.map((c) => ({ id: c.id, list_name: c.list_name, expires_at: c.expires_at, run_automations: !!c.run_automations })),
      campaigns: campaigns.map((c) => ({ id: c.id, name: c.name, title: c.title, status: c.status, created_at: c.created_at, offer_url: offerUrl(app, c), ...summary(app, c) })),
    };
  });
  // A code to paste into Own Your Post, shown once. Only its hash is kept.
  r.post(`${B}/replies/codes`, ({ brand, body, user }) => {
    const list = db.get('SELECT * FROM lists WHERE id = ? AND brand_id = ?', Number(body.list_id) || 0, brand.id) || fail(400, 'Pick one of this brand\'s lists.');
    const code = 'oyrp_' + rand(24);
    db.run('DELETE FROM reply_pair_codes WHERE expires_at < ?', app.now());
    db.insert('INSERT INTO reply_pair_codes(code_hash, brand_id, list_id, run_automations, created_by, expires_at, created_at) VALUES(?,?,?,?,?,?,?)',
      sha(code), brand.id, list.id, body.run_automations === true ? 1 : 0, user.user_id, app.now() + PAIR_CODE_MS, app.now());
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', brand.id, 'replies.code_made', `list: ${list.name}`, app.now());
    return { code, expires_at: app.now() + PAIR_CODE_MS, brand: { name: brand.name }, list: { name: list.name } };
  }, OWNER);
  r.delete(`${B}/replies/codes/:id`, ({ brand, params }) => {
    db.run('DELETE FROM reply_pair_codes WHERE id = ? AND brand_id = ?', Number(params.id) || 0, brand.id);
    return { ok: true };
  }, OWNER);
  // Ending a connection stops every new sign-up through it. Offer pages already shared keep showing what was promised.
  r.delete(`${B}/replies/connections/:id`, ({ brand, params }) => {
    const g = db.get('SELECT * FROM reply_grants WHERE id = ? AND brand_id = ?', Number(params.id) || 0, brand.id) || fail(404, 'Not found.');
    revokeGrant(app, g, 'ended in Own Your Email');
    return { ok: true };
  }, OWNER);
  r.post(`${B}/replies/campaigns/:id/status`, ({ brand, params, body }) => {
    const c = db.get('SELECT * FROM reply_campaigns WHERE id = ? AND brand_id = ?', Number(params.id) || 0, brand.id) || fail(404, 'Not found.');
    setCampaignStatus(app, c, body.status);
    return { ok: true };
  }, OWNER);
}

export function revokeGrant(app, g, why) {
  app.db.tx(() => {
    app.db.run(`UPDATE reply_grants SET status = 'revoked', revoked_at = ?, secret = '' WHERE id = ? AND status != 'revoked'`, app.now(), g.id);
    app.db.run(`UPDATE reply_campaigns SET status = 'paused', updated_at = ? WHERE grant_id = ? AND status = 'active'`, app.now(), g.id);
    app.db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', g.brand_id, 'replies.disconnected', String(why).slice(0, 200), app.now());
  });
}

function setCampaignStatus(app, c, status) {
  if (!['active', 'paused', 'archived'].includes(status)) apiError(400, 'invalid', 'status must be active, paused or archived.');
  if (c.status === 'archived' && status !== 'archived') apiError(409, 'archived', 'An archived offer cannot be switched back on. Make a new one.');
  if (status === 'active') {
    const g = app.db.get('SELECT status FROM reply_grants WHERE id = ?', c.grant_id);
    if (g?.status !== 'active') apiError(403, 'revoked', 'This connection was ended, so the offer cannot be switched back on.');
  }
  app.db.run('UPDATE reply_campaigns SET status = ?, updated_at = ? WHERE id = ?', status, app.now(), c.id);
}

// ---------- the signed API that Own Your Post calls ----------
export function repliesApiRoutes(r, app) {
  const { db } = app;
  const P = '/api/replies/v1';
  const json = (handler) => async (ctx) => {
    try {
      const out = await handler(ctx);
      sendJson(ctx.res, 200, out);
    } catch (e) {
      if (e.code && e.status) { sendJson(ctx.res, e.status, { error: { code: e.code, message: e.message } }); return null; }
      if (e.status && e.status < 500) { sendJson(ctx.res, e.status, { error: { code: 'invalid', message: e.message } }); return null; }
      throw e;
    }
    return null;
  };

  // Checks the signature, time and nonce, and returns the grant. Every refusal reads the same to the caller.
  const signed = (req, body, pathname, { allowPending = false } = {}) => {
    const h = (n) => String(req.headers[n] || '');
    const keyId = h('x-oyr-key'); const ts = Number(h('x-oyr-timestamp')); const nonce = h('x-oyr-nonce'); const sig = h('x-oyr-signature');
    const no = () => apiError(401, 'unauthorized', 'The request was not signed by a connected Own Your Post.');
    if (!/^oyrk_[A-Za-z0-9_-]{8,64}$/.test(keyId) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{20,100}$/.test(sig) || !Number.isFinite(ts)) no();
    if (Math.abs(app.now() - ts) > SKEW_MS) apiError(401, 'stale', 'The request time is too far from this server\'s clock.');
    const g = db.get('SELECT * FROM reply_grants WHERE key_id = ?', keyId);
    if (!g) no();
    if (g.status === 'revoked') apiError(403, 'revoked', 'This connection was ended. Connect again from both apps.');
    const secret = app.secrets.decrypt(g.secret).secret;
    if (!secret) no();
    const want = Buffer.from(signRequest(secret, { method: req.method, path: pathname, timestamp: ts, nonce, digest: bodyDigest(body.__raw) }));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) no();
    // A nonce counts once per grant; a replay inside the time window is refused.
    db.run('DELETE FROM reply_nonces WHERE ts < ?', app.now() - NONCE_KEEP_MS);
    if (!Number(db.run('INSERT OR IGNORE INTO reply_nonces(grant_id, nonce, ts) VALUES(?,?,?)', g.id, nonce, app.now()).changes)) apiError(401, 'replayed', 'This request was already used.');
    if (g.status !== 'active' && !allowPending) apiError(403, 'not_confirmed', 'The Own Your Post owner has not confirmed this connection yet.');
    db.run('UPDATE reply_grants SET last_used_at = ? WHERE id = ?', app.now(), g.id);
    return g;
  };
  const own = (g, ref) => db.get('SELECT * FROM reply_campaigns WHERE ref = ? AND grant_id = ?', String(ref), g.id) || apiError(404, 'not_found', 'No such campaign for this connection.');
  const OPTS = { public: true, limit: [600, 60e3], bodyLimit: 64 * 1024 };

  // Trade a one-time code for a grant. The code is the only proof, so it is long, short-lived and works once.
  r.post(`${P}/pair`, json(({ body }) => {
    const code = String(body.code || '').trim();
    const peer = body.peer && typeof body.peer === 'object' ? body.peer : {};
    let origin = '';
    try { const u = new URL(String(peer.origin || '')); origin = u.origin; if (!/^https?:$/.test(u.protocol)) origin = ''; } catch { /* checked below */ }
    const workspaceId = String(peer.workspace_id || '').slice(0, 80);
    const name = clip(peer.workspace_name, 120).replace(/\s+/g, ' ').trim();
    if (!/^oyrp_[A-Za-z0-9_-]{20,64}$/.test(code) || !origin || !/^[A-Za-z0-9-]{8,80}$/.test(workspaceId) || !name) apiError(400, 'invalid', 'Send the pairing code and which Own Your Post business is asking.');
    return db.tx(() => {
      const c = db.get('SELECT * FROM reply_pair_codes WHERE code_hash = ?', sha(code));
      // Unknown, used and expired codes all answer the same.
      if (!c || c.used_at || c.expires_at < app.now()) apiError(404, 'invalid_code', 'That code is not valid. Make a new one in Own Your Email.');
      db.run('UPDATE reply_pair_codes SET used_at = ? WHERE id = ?', app.now(), c.id);
      const list = db.get('SELECT * FROM lists WHERE id = ? AND brand_id = ?', c.list_id, c.brand_id) || apiError(404, 'invalid_code', 'That list no longer exists.');
      const keyId = 'oyrk_' + rand(18); const secret = rand(32);
      const id = db.insert(`INSERT INTO reply_grants(key_id, secret, brand_id, list_id, run_automations, peer_origin, peer_workspace_id, peer_name, status, created_by, created_at)
        VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`, keyId, app.secrets.encrypt({ secret }), c.brand_id, list.id, c.run_automations, origin, workspaceId, name, c.created_by, app.now());
      db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', c.brand_id, 'replies.paired', `${name} (${origin})`.slice(0, 300), app.now());
      return { contract_version: CONTRACT_VERSION, grant: { key_id: keyId, secret, ...grantOut(app, db.get('SELECT * FROM reply_grants WHERE id = ?', id)) } };
    });
  }), { public: true, limit: [10, 15 * 60e3], bodyLimit: 8 * 1024 });

  r.get(`${P}/grant`, json(({ req, body }) => ({ grant: grantOut(app, signed(req, body, `${P}/grant`, { allowPending: true })) })), OPTS);
  r.post(`${P}/grant/confirm`, json(({ req, body }) => {
    const g = signed(req, body, `${P}/grant/confirm`, { allowPending: true });
    db.run(`UPDATE reply_grants SET status = 'active', confirmed_at = ? WHERE id = ? AND status = 'pending'`, app.now(), g.id);
    return { grant: grantOut(app, db.get('SELECT * FROM reply_grants WHERE id = ?', g.id)) };
  }), OPTS);
  r.delete(`${P}/grant`, json(({ req, body }) => {
    const g = signed(req, body, `${P}/grant`, { allowPending: true });
    revokeGrant(app, g, `ended from ${g.peer_name}`);
    return { grant: { status: 'revoked' } };
  }), OPTS);

  // Make the campaign for one post destination and revision, or return the one already made for the same request.
  r.post(`${P}/campaigns`, json(({ req, body }) => {
    const g = signed(req, body, `${P}/campaigns`);
    const key = String(body.idempotency_key || '');
    const dest = String(body.destination_id || '');
    const revision = Number(body.revision);
    if (!/^[A-Za-z0-9:_-]{8,120}$/.test(key) || !/^[A-Za-z0-9:_-]{8,120}$/.test(dest) || !Number.isInteger(revision) || revision < 1) apiError(400, 'invalid', 'Send idempotency_key, destination_id and a whole-number revision.');
    const brand = db.get('SELECT * FROM brands WHERE id = ?', g.brand_id);
    const offer = cleanOffer(body.offer, brand.name);
    const name = clip(body.name, 120).replace(/\s+/g, ' ').trim() || offer.title;
    const digest = sha(JSON.stringify([dest, revision, offerDigest(offer), name]));
    return db.tx(() => {
      const same = db.get('SELECT * FROM reply_campaigns WHERE grant_id = ? AND idem_key = ?', g.id, key);
      if (same) {
        if (same.request_digest !== digest) apiError(409, 'idempotency_conflict', 'That idempotency key was already used for a different campaign.');
        return { campaign: campaignOut(app, same), created: false };
      }
      if (db.get('SELECT 1 AS x FROM reply_campaigns WHERE grant_id = ? AND destination_id = ? AND revision = ?', g.id, dest, revision)) apiError(409, 'revision_exists', 'This post revision already has a campaign. Use a new revision.');
      const ref = 'oyrc_' + rand(15);
      db.insert(`INSERT INTO reply_campaigns(ref, public_token, grant_id, brand_id, list_id, destination_id, revision, idem_key, request_digest, name, title, body, resource_url, signup_text, signup_on, status, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?)`, ref, rand(16), g.id, g.brand_id, g.list_id, dest, revision, key, digest, name,
      offer.title, offer.body, offer.resource_url, offer.signup_text, offer.signup_on ? 1 : 0, app.now(), app.now());
      return { campaign: campaignOut(app, db.get('SELECT * FROM reply_campaigns WHERE ref = ?', ref)), created: true };
    });
  }), OPTS);

  r.get(`${P}/campaigns/:ref`, json(({ req, body, params }) => {
    const g = signed(req, body, `${P}/campaigns/${params.ref}`);
    const c = own(g, params.ref);
    return { campaign: campaignOut(app, c), summary: summary(app, c) };
  }), OPTS);
  r.post(`${P}/campaigns/:ref/status`, json(({ req, body, params }) => {
    const g = signed(req, body, `${P}/campaigns/${params.ref}/status`);
    const c = own(g, params.ref);
    setCampaignStatus(app, c, body.status);
    return { campaign: campaignOut(app, db.get('SELECT * FROM reply_campaigns WHERE id = ?', c.id)) };
  }), OPTS);
}

// ---------- public pages ----------
const PAGE_CSS = (t) => `body{margin:0;background:${t.bg};color:${t.text};font-family:${t.font};line-height:1.55}main{max-width:480px;margin:6vh auto;padding:32px;background:${t.card};border:1px solid ${t.text};border-radius:${Math.min(t.radius, 14)}px}
h1,h2{font-family:${t.heading_font};text-wrap:balance}h1{font-size:28px;font-weight:800;margin:0 0 14px;line-height:1.15}h2{font-size:20px;margin:0 0 12px}p{margin:0 0 14px}.brand{font-size:14px;color:${t.muted};margin:0 0 6px;font-weight:600}.offer{white-space:pre-wrap;margin:0 0 18px;font-size:17px}
.btn{display:inline-block;font:inherit;font-weight:700;background:${t.primary};color:${t.button_text};border:2px solid ${t.text};border-radius:${Math.min(t.radius, 24)}px;padding:12px 22px;cursor:pointer;text-decoration:none;min-height:24px}.btn:active{transform:translateY(1px)}a:not(.btn){color:inherit}
.host{display:block;font-size:13px;color:${t.muted};margin:6px 0 0}hr{border:0;border-top:1px solid #ddd8cc;margin:24px 0}
input[type=email]{font:inherit;width:100%;box-sizing:border-box;padding:13px 12px;margin:0 0 14px;border:1px solid #8f8a7d;border-radius:${Math.min(t.radius, 10)}px;font-size:16px}
label{display:block;font-size:15px;margin:0 0 6px}.agree{display:flex;gap:10px;align-items:flex-start;margin:0 0 14px}.agree input{width:22px;height:22px;margin:2px 0 0;flex:none}
.muted{color:${t.muted};font-size:13px}.hp{position:absolute;left:-9999px}.note{background:#fff4d6;color:#5c4400;border-radius:8px;padding:10px 12px;font-size:14px;margin:0 0 16px}.err{color:#b42318}
.btn:focus-visible,input:focus-visible,a:focus-visible{outline:3px solid ${t.primary};outline-offset:2px}
@media(max-width:520px){main{margin:0;min-height:100vh;box-sizing:border-box;border:0;border-radius:0;padding:24px 18px}.btn{display:block;width:100%;box-sizing:border-box;text-align:center}}`;
export function offerPage(brand, title, inner) {
  const t = themeOf(brand || {});
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${PAGE_CSS(t)}</style></head><body><main>${inner}</main></body></html>`;
}

export function renderOffer(app, c, brand, { preview = false, error = '', email = '' } = {}) {
  let host = '';
  if (c.resource_url) { try { host = new URL(c.resource_url).host; } catch { host = ''; } }
  const open = c.status === 'active' && c.signup_on;
  const ended = c.status === 'archived';
  const parts = [`<p class="brand">${esc(brand.name)}</p>`];
  if (preview) parts.push('<p class="note" role="note">Preview. This is how the page looks. Nothing typed here is saved or sent.</p>');
  if (ended) {
    parts.push('<h1>This offer has ended</h1>', `<p>Thanks for your interest in ${esc(brand.name)}.</p>`);
    return offerPage(brand, 'Offer ended', parts.join(''));
  }
  parts.push(`<h1>${esc(c.title)}</h1>`);
  if (c.body) parts.push(`<div class="offer">${esc(c.body)}</div>`);
  if (c.resource_url) parts.push(`<p><a class="btn" href="${esc(c.resource_url)}" rel="noopener noreferrer nofollow">Open it</a><span class="host">Opens ${esc(host)}</span></p>`);
  if (c.signup_on) {
    parts.push('<hr>');
    if (!open) parts.push(`<p class="muted">Sign-up for this offer is closed. Everything above is still yours.</p>`);
    else {
      const form = [
        '<h2>Want more?</h2>',
        error ? `<p class="err" role="alert">${esc(error)}</p>` : '',
        `<label for="e">Your email</label><input id="e" name="email" type="email" autocomplete="email" required value="${esc(email)}"${preview ? ' disabled' : ''}>`,
        `<div class="agree"><input id="a" name="agree" type="checkbox" value="yes" required${preview ? ' disabled' : ''}><label for="a" style="margin:0">${esc(c.signup_text)}</label></div>`,
        '<div class="hp" aria-hidden="true"><label>Leave empty<input name="website" tabindex="-1" autocomplete="off"></label></div>',
        `<button class="btn" type="submit"${preview ? ' disabled' : ''}>Send me a confirmation email</button>`,
        `<p class="muted" style="margin-top:12px">Optional. You get the offer either way. We send one email to confirm, and nothing else until you press its button. Unsubscribe any time.${brand.postal_address ? ' ' + esc(brand.postal_address) : ''}</p>`,
      ].join('');
      parts.push(preview ? `<div>${form}</div>` : `<form method="post" novalidate>${form}</form>`);
    }
  }
  return offerPage(brand, c.title, parts.join(''));
}

/** A sign-up from the offer page: makes one pending attempt and queues one confirmation email. Never subscribes. */
export function askToConfirm(app, c, emailIn) {
  const { db } = app;
  const email = normEmail(emailIn);
  if (!validEmail(email)) return { error: 'That email address does not look right.' };
  return db.tx(() => {
    const fresh = db.get('SELECT * FROM reply_campaigns WHERE id = ?', c.id);
    const grant = db.get('SELECT status FROM reply_grants WHERE id = ?', fresh.grant_id);
    if (fresh.status !== 'active' || !fresh.signup_on || grant?.status !== 'active') return { outcome: 'closed' };
    if (isSuppressed(app, fresh.brand_id, email)) return { outcome: 'quiet' };
    const known = db.get('SELECT * FROM profiles WHERE brand_id = ? AND email = ?', fresh.brand_id, email);
    if (known && BLOCKED.includes(known.status)) return { outcome: 'quiet' };
    // Made with no consent: status stays as it was ('none' for someone new). Nobody's name or number is touched.
    const { profile } = upsertProfile(app, fresh.brand_id, { email }, {});
    // One confirmation email an hour to any address, across every form and offer of this brand.
    if (db.get(`SELECT 1 AS x FROM messages WHERE profile_id = ? AND kind = 'confirm' AND channel = 'email' AND created_at > ?`, profile.id, app.now() - CONFIRM_COOLDOWN_MS)) return { outcome: 'quiet' };
    const brand = db.get('SELECT * FROM brands WHERE id = ?', fresh.brand_id);
    const token = rand(24);
    const consentVersion = sha(`${fresh.signup_text}|${brand.name}|${fresh.list_id}`).slice(0, 16);
    db.insert(`INSERT INTO reply_attempts(campaign_id, brand_id, list_id, profile_id, token_hash, consent_text, consent_version, status, created_at, expires_at)
      VALUES(?,?,?,?,?,?,?,'pending',?,?)`, fresh.id, fresh.brand_id, fresh.list_id, profile.id, sha(token), fresh.signup_text, consentVersion, app.now(), app.now() + ATTEMPT_MS);
    const link = `${app.cfg.publicUrl}/rc/${token}`;
    const t = themeOf(brand);
    enqueue(app, {
      brand_id: brand.id, profile_id: profile.id, kind: 'confirm', to_email: profile.email, subject: `Please confirm: ${brand.name}`,
      text: `You asked for this on the ${brand.name} page "${fresh.title}":\n"${fresh.signup_text}"\n\nConfirm here (the link works for 48 hours):\n${link}\n\nIf you did not ask for this, ignore this email and nothing happens.`,
      html: `<div style="font-family:${t.font};color:${t.text};max-width:520px;margin:0 auto;padding:28px 20px;line-height:1.55"><h1 style="font-size:20px;margin:0 0 12px">One more step</h1><p style="margin:0 0 12px">You asked for this on the ${esc(brand.name)} page "${esc(fresh.title)}":</p><p style="margin:0 0 18px"><strong>${esc(fresh.signup_text)}</strong></p><p style="margin:0 0 22px"><a href="${esc(link)}" style="display:inline-block;background:${t.primary};color:${t.button_text};text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:${Math.min(t.radius, 24)}px">Yes, confirm</a></p><p style="font-size:13px;color:${t.muted};margin:0">The link works for 48 hours. If you did not ask for this, ignore this email and nothing happens.${brand.postal_address ? '<br>' + esc(brand.postal_address) : ''}</p></div>`,
    });
    return { outcome: 'asked' };
  });
}

const attemptFor = (app, token) => {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token))) return null;
  return app.db.get('SELECT * FROM reply_attempts WHERE token_hash = ?', sha(token));
};

/**
 * The press of "Yes, confirm". One transaction: the attempt is used up, the person is classified from this brand's own
 * records, credit is recorded at most once, and the list membership is added through the usual path.
 * Returns { outcome: 'new' | 'returning' | 'counted' | 'blocked' | 'expired' | 'closed' }.
 */
export function confirmAttempt(app, token) {
  const { db } = app;
  return db.tx(() => {
    const a = attemptFor(app, token);
    if (!a) return { outcome: 'expired' };
    if (a.status === 'confirmed') return { outcome: 'counted', brand_id: a.brand_id };
    if (a.status !== 'pending' || a.expires_at < app.now()) return { outcome: 'expired', brand_id: a.brand_id };
    const c = db.get('SELECT * FROM reply_campaigns WHERE id = ?', a.campaign_id);
    const g = c && db.get('SELECT * FROM reply_grants WHERE id = ?', c.grant_id);
    const done = (status, outcome) => {
      db.run(`UPDATE reply_attempts SET status = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'`, status, app.now(), a.id);
      return { outcome, brand_id: a.brand_id };
    };
    // A connection ended or an offer archived since the sign-up: nothing is recorded.
    if (!c || !g || g.status !== 'active' || c.status === 'archived' || c.brand_id !== a.brand_id || c.list_id !== a.list_id) return done('closed', 'closed');
    const p = db.get('SELECT * FROM profiles WHERE id = ? AND brand_id = ?', a.profile_id, a.brand_id);
    if (!p) return done('closed', 'closed');
    if (isSuppressed(app, a.brand_id, p.email) || BLOCKED.includes(p.status)) return done('blocked', 'blocked');
    const source = `Own Your Replies: ${c.name} (confirmed by email)`.slice(0, 200);
    let kind;
    if (p.status === 'none') {
      upsertProfile(app, a.brand_id, { email: p.email }, { consent: true, source });
      kind = 'new';
    } else if (p.status === 'subscribed') kind = 'returning';
    else return done('blocked', 'blocked');
    // A person is "new" to a brand once, ever. If another offer already has that, this one gets "returning".
    if (kind === 'new' && db.get(`SELECT 1 AS x FROM reply_credits WHERE brand_id = ? AND profile_id = ? AND kind = 'new'`, a.brand_id, p.id)) kind = 'returning';
    const credited = Number(db.run('INSERT OR IGNORE INTO reply_credits(brand_id, campaign_id, attempt_id, profile_id, kind, ts) VALUES(?,?,?,?,?,?)',
      a.brand_id, c.id, a.id, p.id, kind, app.now()).changes) > 0;
    // The list's automations start only if the brand owner switched that on when connecting, and only on a first join.
    addToList(app, a.brand_id, a.list_id, p.id, { source, trigger: !!g.run_automations });
    db.run('INSERT OR IGNORE INTO events(brand_id, profile_id, name, props, ts, dedupe_key) VALUES(?,?,?,?,?,?)',
      a.brand_id, p.id, 'Confirmed Offer Sign-up', JSON.stringify({ campaign: c.name, consent_text: a.consent_text, consent_version: a.consent_version }), app.now(), `oyr-attempt-${a.id}`);
    done('confirmed', credited ? kind : 'counted');
    return { outcome: credited ? kind : 'counted', brand_id: a.brand_id };
  });
}

export function repliesPublicRoutes(r, app) {
  const { db } = app;
  const byToken = (token) => (/^[A-Za-z0-9_-]{16,40}$/.test(String(token)) ? db.get('SELECT * FROM reply_campaigns WHERE public_token = ?', String(token)) : null);
  const notFound = (res) => sendHtml(res, 404, offerPage(null, 'Not found', '<h1>This page is not here</h1><p>The link may have been copied wrong.</p>'));
  const hits = new Map();
  const room = (id) => {
    const now = app.now(); let w = hits.get(id);
    if (!w || now - w.start > 3600e3) { w = { start: now, n: 0 }; hits.set(id, w); }
    return ++w.n <= CAMPAIGN_HOURLY;
  };

  // Visits are not counted or stored: the page is the same for everyone and sets no cookie.
  r.get('/r/:token', ({ params, query, res }) => {
    const c = byToken(params.token);
    if (!c) return notFound(res), null;
    const brand = db.get('SELECT * FROM brands WHERE id = ?', c.brand_id);
    sendHtml(res, 200, renderOffer(app, c, brand, { preview: query.get('preview') === '1' }), { 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
    return null;
  }, { public: true, limit: [600, 60e3] });

  // The same neutral answer whether the address is new, known, unsubscribed, suppressed or throttled.
  r.post('/r/:token', ({ params, body, res }) => {
    const c = byToken(params.token);
    if (!c) return notFound(res), null;
    const brand = db.get('SELECT * FROM brands WHERE id = ?', c.brand_id);
    const thanks = () => sendHtml(res, 200, offerPage(brand, 'Check your inbox', `<p class="brand">${esc(brand.name)}</p><h1>Check your inbox</h1><p>If that address can get email from ${esc(brand.name)}, a confirmation email is on its way. Nothing is signed up until you press the button in it.</p><p><a href="/r/${esc(c.public_token)}">Back to the offer</a></p>`));
    if (body.website) return thanks(), null; // the hidden field only bots fill in
    if (body.agree !== 'yes') { sendHtml(res, 400, renderOffer(app, c, brand, { error: 'Tick the box to say yes, or just enjoy the offer above.', email: String(body.email || '').slice(0, 254) })); return null; }
    if (!room(c.id)) { sendHtml(res, 429, offerPage(brand, 'Busy', '<h1>Very busy right now</h1><p>Please try again in an hour. The offer above is still yours.</p>'), { 'Retry-After': '3600' }); return null; }
    const out = askToConfirm(app, c, body.email);
    if (out.error) { sendHtml(res, 400, renderOffer(app, c, brand, { error: out.error, email: String(body.email || '').slice(0, 254) })); return null; }
    thanks();
    return null;
  }, { public: true, limit: [12, 60e3], bodyLimit: 8 * 1024 });

  // Opening the link does nothing but show a button, so a mail scanner that follows links confirms no one.
  r.get('/rc/:token', ({ params, res }) => {
    const a = attemptFor(app, params.token);
    const brand = a && db.get('SELECT * FROM brands WHERE id = ?', a.brand_id);
    const p = a && db.get('SELECT email FROM profiles WHERE id = ?', a.profile_id);
    if (!a || !brand || !p || a.status !== 'pending' || a.expires_at < app.now()) {
      sendHtml(res, a?.status === 'confirmed' ? 200 : 404, offerPage(brand, 'Confirm', a?.status === 'confirmed'
        ? `<h1>Already confirmed</h1><p>Nothing more to do.</p>` : '<h1>This link has expired</h1><p>Go back to the offer page to ask for a new one.</p>'));
      return null;
    }
    sendHtml(res, 200, offerPage(brand, 'Confirm', `<p class="brand">${esc(brand.name)}</p><h1>Confirm your sign-up</h1><p><strong>${esc(a.consent_text)}</strong></p><p>${esc(p.email)} will get email from ${esc(brand.name)}. Unsubscribe any time.</p><form method="post"><button class="btn" type="submit">Yes, confirm</button></form>`), { 'Referrer-Policy': 'no-referrer' });
    return null;
  }, { public: true, limit: [60, 60e3] });

  r.post('/rc/:token', ({ params, res }) => {
    const out = confirmAttempt(app, params.token);
    const brand = out.brand_id ? db.get('SELECT * FROM brands WHERE id = ?', out.brand_id) : null;
    const msg = {
      new: ['You are signed up', `Thanks for confirming. You will hear from ${esc(brand?.name || '')}.`],
      returning: ['You are signed up', 'Thanks for confirming. You were already getting our email, so nothing else changes.'],
      counted: ['Already confirmed', 'Nothing more to do.'],
      blocked: ['Thanks', 'We did not sign this address up. If you unsubscribed before and want email again, use the link at the bottom of any email from us.'],
      closed: ['This offer has closed', 'Nothing was signed up.'],
      expired: ['This link has expired', 'Go back to the offer page to ask for a new one.'],
    }[out.outcome];
    sendHtml(res, out.outcome === 'expired' ? 404 : 200, offerPage(brand, msg[0], `<h1>${msg[0]}</h1><p>${msg[1]}</p>`));
    return null;
  }, { public: true, limit: [30, 60e3], bodyLimit: 1024 });
}

/** Clean-up: unconfirmed attempts are kept 30 days (for the cooldown and support), then deleted. Credits stay. */
export function pruneReplies(app) {
  app.db.run(`UPDATE reply_attempts SET status = 'expired' WHERE status = 'pending' AND expires_at < ?`, app.now());
  app.db.run(`DELETE FROM reply_attempts WHERE status != 'confirmed' AND created_at < ?`, app.now() - ATTEMPT_KEEP_MS);
  app.db.run('DELETE FROM reply_nonces WHERE ts < ?', app.now() - NONCE_KEEP_MS);
  app.db.run('DELETE FROM reply_pair_codes WHERE expires_at < ?', app.now() - 86400e3);
}
