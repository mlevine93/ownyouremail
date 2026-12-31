// Endpoints that the outside world reaches: your website's API calls, sign-up forms, tracking links, unsubscribe, provider webhooks.
import { brandSuspended } from './hosted.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { managedOn, svixValid, seenBefore } from './managed.js';
import { fail, sendHtml, sendJson } from './http.js';
import { enqueue, askSmsConfirm } from './sender.js';
import { parse } from './db.js';
import { sha } from './crypto.js';
import { upsertProfile, addToList, trackEvent, unsubscribe, resubscribe, suppress, smsUnsubscribe, smsResubscribe, smsConfirm, profilesByPhone, smsOptOutNumber, normEmail } from './audience.js';
import { smsSettings, twilioSignatureOk, isStop, isStart, isHelp, normPhone, DEAD_NUMBER_CODES } from './sms.js';
import { esc, themeOf } from './render.js';
import { backupLinkMatches, sendNewestBackup, markBackupLinkUsed } from './backup.js';
import { onReport } from './breaker.js';
import { siteScript, recordSiteEvent, withVisitor, markScriptSeen, popupFor } from './site.js';
import { askRestock, restockFor } from './restock.js';

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Max-Age': '86400' };

// An email brought over from another service's web page: scripts, frames and inline event handlers removed, since an
// email never runs them and they have no place in a saved email.
const ENTITY = { colon: ':', tab: '\t', newline: '\n', lpar: '(', rpar: ')', sol: '/', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
// What a browser would read an attribute value as: character references decoded, the invisible characters it ignores removed.
const attrValue = (s) => String(s)
  .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)))
  .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(Math.min(Number(d), 0x10ffff)))
  .replace(/&([a-z]+);?/gi, (m, n) => ENTITY[n.toLowerCase()] ?? m)
  .replace(/[\u0000- \u007f-\u009f]/g, '').toLowerCase();
const SAFE_URL = /^(https?:|mailto:|tel:|#|\/|\?|data:image\/(png|gif|jpe?g|webp);)/;
export function importHtml(v) {
  return String(v ?? '').slice(0, 400000)
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '').replace(/<script\b[^>]*>/gi, '')
    .replace(/<(iframe|object|frameset|form|noscript)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(iframe|object|embed|frame|frameset|form|base|noscript)\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv[^>]*>/gi, '')
    // A browser reads an attribute after a space or a slash, so both are checked.
    .replace(/(?:\s+|(?<=\/))on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // Alternative picture sizes: mail apps mostly ignore them, and each address in them would need checking.
    .replace(/(?:\s+|(?<=\/))srcset\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // Every address in an attribute must be an ordinary link or picture, however it is spelled.
    .replace(/([\s/](?:href|src|action|formaction|background|poster|xlink:href)\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
      (m, pre, _q, a, b, c) => (SAFE_URL.test(attrValue(a ?? b ?? c ?? '')) || !attrValue(a ?? b ?? c ?? '').includes(':') ? m : `${pre}"#"`));
}
export const IMPORT_MAX = 400000;
// Something worth saving: text in the body, or at least one picture (an image-only email is still an email).
const hasEmail = (html) => {
  const bare = html.replace(/<!--[\s\S]*?-->/g, '');
  const body = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(bare)?.[1] ?? bare.replace(/<head\b[\s\S]*?<\/head>/i, '');
  return /<img\b/i.test(body) || !!body.replace(/<style\b[\s\S]*?<\/style>/gi, '').replace(/<[^>]*>/g, '').replace(/&(nbsp|#160|#x0*a0);?/gi, ' ').replace(/[\s ​]+/g, '').trim();
};

function page(brand, title, bodyHtml) {
  const t = themeOf(brand || {});
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{margin:0;background:${t.bg};color:${t.text};font-family:${t.font};line-height:1.55}main{max-width:440px;margin:9vh auto;padding:32px;background:${t.card};border-radius:${t.radius}px}
h1{font-size:22px;margin:0 0 10px}p{margin:0 0 16px}button{font:inherit;font-weight:700;background:${t.primary};color:${t.button_text};border:0;border-radius:${Math.min(t.radius, 24)}px;padding:12px 22px;cursor:pointer}
button.quiet{background:transparent;color:${t.muted};text-decoration:underline;font-weight:400;padding:12px 0}input{font:inherit;width:100%;box-sizing:border-box;padding:11px 12px;margin:0 0 12px;border:1px solid #cfd4dc;border-radius:8px}
label{display:block;font-size:14px;margin:0 0 4px}.muted{color:${t.muted};font-size:13px}.hp{position:absolute;left:-9999px}button:focus-visible,input:focus-visible{outline:3px solid ${t.primary};outline-offset:2px}
@media(max-width:500px){main{margin:16px;padding:26px 20px}input{font-size:16px;padding:13px 12px}button{width:100%;padding:14px 22px}button.quiet{width:auto}}</style></head><body><main>${bodyHtml}</main></body></html>`;
}

export function publicRoutes(r, app) {
  const { db } = app;

  const keyBrand = (req) => {
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    if (!m) fail(401, 'Send your API key as: Authorization: Bearer <key>');
    const k = db.get('SELECT * FROM api_keys WHERE key_hash = ?', sha(m[1]));
    if (!k) fail(401, 'That API key is not valid.');
    if (brandSuspended(app, k.brand_id)) fail(402, 'This plan has ended, so its keys are paused.');
    db.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', app.now(), k.id);
    return db.get('SELECT * FROM brands WHERE id = ?', k.brand_id);
  };
  const listIds = (brand, lists) => (Array.isArray(lists) ? lists : []).slice(0, 20).map((l) => {
    const row = typeof l === 'number' || /^\d+$/.test(String(l))
      ? db.get('SELECT id FROM lists WHERE id = ? AND brand_id = ?', Number(l), brand.id)
      : db.get('SELECT id FROM lists WHERE name = ? COLLATE NOCASE AND brand_id = ?', String(l), brand.id);
    return row?.id || fail(400, `There is no list called "${l}".`);
  });

  // ---- site API (secret key) ----
  // POST /api/v1/identify { email, first_name, last_name, props, lists: [id or name], consent: bool, consent_source }
  r.post('/api/v1/identify', ({ req, body }) => {
    const brand = keyBrand(req);
    return db.tx(() => {
      const ids = listIds(brand, body.lists);
      const { profile, created } = upsertProfile(app, brand.id, body, {
        consent: body.consent === true, resubscribe: body.resubscribe === true, source: String(body.consent_source || 'api'),
        sms_consent: body.sms_consent === true, sms_confirm: body.sms_confirmed !== true, sms_source: String(body.sms_consent_source || body.consent_source || 'api'), country: smsSettings(brand).country,
      });
      if (body.sms_consent === true && String(body.phone ?? '').trim()) askSmsConfirm(app, brand, profile);
      for (const id of ids) addToList(app, brand.id, id, profile.id, { source: 'api' });
      return { ok: true, created, id: profile.id, status: profile.status, sms_status: profile.sms_status };
    });
  }, { public: true, limit: [600, 60e3] });

  // POST /api/v1/track { email, event, props, value, time (ms or ISO), dedupe_key, profile: { first_name, ... } }
  r.post('/api/v1/track', ({ req, body }) => {
    const brand = keyBrand(req);
    return db.tx(() => {
      const { profile } = upsertProfile(app, brand.id, { email: body.email, ...(body.profile && typeof body.profile === 'object' ? body.profile : {}) }, {});
      let ts = body.time == null ? null : typeof body.time === 'number' ? body.time : Date.parse(String(body.time));
      if (typeof ts === 'number' && ts > 0 && ts < 1e11) ts *= 1000;
      const res = trackEvent(app, brand.id, profile.id, { name: body.event, props: body.props, value: body.value, ts, dedupe_key: body.dedupe_key });
      return { ok: true, recorded: res.recorded };
    });
  }, { public: true, limit: [1200, 60e3] });

  // GET /api/v1/lists — the brand and its lists. The browser extension uses it to check a key and fill its list picker.
  r.get('/api/v1/lists', ({ req }) => {
    const brand = keyBrand(req);
    return { brand: { name: brand.name, live: !!brand.live }, lists: db.all('SELECT id, name FROM lists WHERE brand_id = ? ORDER BY name COLLATE NOCASE', brand.id) };
  }, { public: true, limit: [600, 60e3] });

  // POST /api/v1/templates { name, subject, html, source_url } — keep a finished email as a saved email (raw HTML).
  // For bringing emails over from another service, for example a campaign's "view in browser" page.
  r.post('/api/v1/templates', ({ req, body }) => {
    const brand = keyBrand(req);
    // Cutting a long email short could lose its footer and unsubscribe link, so it is refused instead.
    if (String(body.html ?? '').length > IMPORT_MAX) fail(400, 'That email is too long to import (over 400,000 characters).');
    const html = importHtml(body.html);
    if (!hasEmail(html)) fail(400, 'There is no email on that page.');
    const subject = String(body.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    // Kept without its query or #part, which can carry a reader's personal access code.
    const source = String(body.source_url ?? '').split(/[?#]/)[0].slice(0, 500);
    const name = (String(body.name ?? '').replace(/\s+/g, ' ').trim() || subject || 'Imported email').slice(0, 120);
    const id = db.insert('INSERT INTO templates(brand_id, name, subject, preheader, mode, blocks, html, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      brand.id, name, subject, '', 'html', '[]', html, app.now(), app.now());
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', brand.id, 'template.imported', `${name}${source ? ' from ' + source : ''}`.slice(0, 500), app.now());
    return { ok: true, id, name };
  }, { public: true, limit: [60, 60e3], bodyLimit: 2 * 1024 * 1024 });

  // POST /api/v1/unsubscribe { email }  — for opt-outs that arrive some other way (a reply, a phone call).
  r.post('/api/v1/unsubscribe', ({ req, body }) => {
    const brand = keyBrand(req);
    const p = db.get('SELECT * FROM profiles WHERE brand_id = ? AND email = ?', brand.id, String(body.email || '').trim().toLowerCase());
    if (!p) {
      upsertProfile(app, brand.id, { email: body.email }, { status: 'unsubscribed' });
      return { ok: true, changed: true };
    }
    return { ok: true, changed: unsubscribe(app, p, 'api') };
  }, { public: true, limit: [600, 60e3] });

  // ---- product views from the shop's site (see site.js) ----
  r.get('/s/:file', ({ params, req, res }) => {
    const key = String(params.file).replace(/\.js$/, '');
    const brand = db.get('SELECT * FROM brands WHERE public_key = ?', key) || fail(404, 'Unknown script.');
    // Only a load from one of the shop's own pages (the browser names the page) counts as the script being installed.
    markScriptSeen(app, brand, req.headers.referer);
    const js = siteScript(app.cfg.publicUrl, brand.public_key, popupFor(app, brand), restockFor(app, brand));
    // Five minutes, so a change to the pop-up reaches the shop's site soon after it is saved.
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*', 'Content-Length': Buffer.byteLength(js) });
    res.end(js);
    return null;
  }, { public: true, limit: [600, 60e3] });
  r.options('/t/v/:key', ({ res }) => { res.writeHead(204, CORS); res.end(); return null; }, { public: true });
  r.post('/t/v/:key', ({ params, body, res }) => {
    const brand = db.get('SELECT * FROM brands WHERE public_key = ?', params.key) || fail(404, 'Unknown endpoint.');
    // The script sends plain text, so the browser asks no permission first; it is JSON all the same.
    let data = body;
    if (body.__raw && !body.event) { try { data = JSON.parse(body.__raw.toString('utf8')); } catch { data = {}; } }
    const out = db.tx(() => recordSiteEvent(app, brand, data && typeof data === 'object' ? data : {}));
    sendJson(res, 200, { ok: !!out.ok }, CORS);
    return null;
  }, { public: true, limit: [300, 60e3] });

  // ---- back in stock (see restock.js) ----
  r.options('/api/v1/restock/:key', ({ res }) => { res.writeHead(204, CORS); res.end(); return null; }, { public: true });
  // Like a form: a limited number of requests an hour per shop, so it cannot be used to load up strangers' addresses.
  const restockHits = new Map();
  r.post('/api/v1/restock/:key', ({ params, body, res }) => {
    const brand = db.get('SELECT * FROM brands WHERE public_key = ?', params.key) || fail(404, 'Unknown shop.');
    const now = app.now(); let w = restockHits.get(brand.id);
    if (!w || now - w.start > 3600e3) { w = { start: now, n: 0 }; restockHits.set(brand.id, w); }
    if (!body.website && ++w.n > 300) { sendJson(res, 429, { error: 'Too many requests right now. Please try again in an hour.' }, CORS); return null; }
    try { sendJson(res, 200, db.tx(() => askRestock(app, brand, body)), CORS); } catch (e) {
      if (e.status === 400 || e.status === 404) { sendJson(res, e.status, { error: e.message }, CORS); return null; }
      throw e;
    }
    return null;
  }, { public: true, limit: [12, 60e3] });

  // ---- sign-up forms ----
  const formByToken = (token) => db.get('SELECT * FROM forms WHERE token = ?', token) || fail(404, 'This form no longer exists.');
  r.options('/api/v1/forms/:token', ({ res }) => { res.writeHead(204, CORS); res.end(); return null; }, { public: true });
  // Each form takes a limited number of sign-ups an hour, so a script cannot use it to flood strangers with welcome mail.
  const formHits = new Map();
  const formRoom = (id) => {
    const now = app.now(); let w = formHits.get(id);
    if (!w || now - w.start > 3600e3) { w = { start: now, n: 0 }; formHits.set(id, w); }
    return ++w.n <= 300;
  };
  const confirmSig = (profileId, formId) => app.secrets.sign(`confirm|${profileId}|${formId}`);
  r.post('/api/v1/forms/:token', ({ params, body, res }) => {
    const f = formByToken(params.token);
    const cfg = parse(f.config, {});
    if (!body.website && !formRoom(f.id)) { sendJson(res, 429, { error: 'This form is very busy right now. Please try again in an hour.' }, CORS); return null; }
    if (!body.website && cfg.double_optin) {
      // Confirmed sign-up: nobody is subscribed until they press the button in an email sent to that address.
      try {
        db.tx(() => {
          const brand = db.get('SELECT * FROM brands WHERE id = ?', f.brand_id);
          // A stranger can type anyone's email, so a form names only a new person and never renames someone already on file.
          const known = !!db.get('SELECT 1 AS x FROM profiles WHERE brand_id = ? AND email = ?', f.brand_id, normEmail(body.email));
          const named = known ? '' : body.first_name;
          // A new person's number is kept, and if they ticked the box it is asked by text: the phone's owner answers for
          // texts, the inbox's owner for email. Nobody's number on file is replaced from here.
          const phone = cfg.ask_phone && !known ? String(body.phone || '').trim() : '';
          const wantsTexts = !!phone && (body.sms_ok === 'on' || body.sms_ok === true);
          const { profile } = upsertProfile(app, f.brand_id, { email: body.email, first_name: named, phone },
            { sms_consent: wantsTexts, sms_confirm: true, sms_source: `form: ${f.name}`, country: smsSettings(brand).country });
          if (wantsTexts) askSmsConfirm(app, brand, profile);
          // Already on this list: nothing to do. Subscribed but not on this list: they still confirm, or anyone could sign them up for it.
          // With a thank-you code, someone already on the list still gets the email: the page it opens shows the code.
          if (!cfg.discount_code && db.get('SELECT 1 AS x FROM list_members WHERE list_id = ? AND profile_id = ?', f.list_id, profile.id)) return;
          if (['unsubscribed', 'bounced', 'complained'].includes(profile.status)) return; // they can use the link on the unsubscribe page
          if (db.get(`SELECT 1 AS x FROM messages WHERE profile_id = ? AND kind = 'confirm' AND channel = 'email' AND created_at > ?`, profile.id, app.now() - 3600e3)) return; // one confirmation email an hour at most
          const link = `${app.cfg.publicUrl}/c/${profile.token}/${f.id}?s=${confirmSig(profile.id, f.id)}`;
          const t = themeOf(brand);
          enqueue(app, {
            brand_id: brand.id, profile_id: profile.id, kind: 'confirm', to_email: profile.email, subject: `Please confirm: ${brand.name}`,
            text: `One more step: confirm that you want email from ${brand.name}.\n\n${link}\n\nIf you did not ask for this, ignore this email and nothing happens.`,
            html: `<div style="font-family:${t.font};color:${t.text};max-width:520px;margin:0 auto;padding:28px 20px;line-height:1.55"><h1 style="font-size:20px;margin:0 0 12px">One more step</h1><p style="margin:0 0 18px">Confirm that you want email from ${esc(brand.name)}.</p><p style="margin:0 0 22px"><a href="${esc(link)}" style="display:inline-block;background:${t.primary};color:${t.button_text};text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:${Math.min(t.radius, 24)}px">Yes, sign me up</a></p><p style="font-size:13px;color:${t.muted};margin:0">If you did not ask for this, ignore this email and nothing happens.${brand.postal_address ? '<br>' + esc(brand.postal_address) : ''}</p></div>`,
          });
        });
      } catch (e) {
        if (e.status === 400) { sendJson(res, 400, { error: e.message }, CORS); return null; }
        throw e;
      }
      sendJson(res, 200, { ok: true, message: 'Almost done. Check your inbox and press the button in the email we just sent.' + (cfg.discount_code ? ' Your code is on the page it opens.' : '') }, CORS);
      return null;
    }
    // The hidden "website" field is a trap for bots. Real people never fill it in.
    // Worded the same whether or not the email was already on file, so the form never reveals who is on the list.
    const askedYes = !!cfg.ask_phone && !!String(body.phone || '').trim() && (body.sms_ok === 'on' || body.sms_ok === true);
    if (!body.website) {
      try {
        db.tx(() => {
          const brand = db.get('SELECT * FROM brands WHERE id = ?', f.brand_id);
          // The mobile number and the "text me" tick box are both optional; texts need the box ticked.
          let phone = cfg.ask_phone ? String(body.phone || '').trim() : '';
          // Anyone can type any email here, so a form may add a number to a new person but never replace one already on file.
          const known = db.get('SELECT phone FROM profiles WHERE brand_id = ? AND email = ?', f.brand_id, normEmail(body.email));
          if (known) phone = '';
          const { profile } = upsertProfile(app, f.brand_id, { email: body.email, first_name: known ? '' : body.first_name, phone },
            { consent: true, source: `form: ${f.name}`, sms_consent: !!phone && (body.sms_ok === 'on' || body.sms_ok === true), sms_confirm: true, sms_source: `form: ${f.name}`, country: smsSettings(brand).country });
          if (!!phone && (body.sms_ok === 'on' || body.sms_ok === true)) askSmsConfirm(app, brand, profile);
          addToList(app, f.brand_id, f.list_id, profile.id, { source: `form: ${f.name}` });
        });
      } catch (e) {
        if (e.status === 400) { sendJson(res, 400, { error: e.message }, CORS); return null; }
        throw e;
      }
    }
    // The thank-you code is only ever sent here, after a sign-up, never in the form or the site script.
    sendJson(res, 200, { ok: true, message: (cfg.success || 'You are on the list.') + (askedYes ? ' To get texts too, reply YES to the text we send you.' : ''), ...(cfg.discount_code && !body.website ? { discount_code: cfg.discount_code } : {}) }, CORS);
    return null;
  }, { public: true, limit: [12, 60e3] });

  // The link in a "please confirm" email. A button, not an instant yes, so mail scanners that open links do not confirm for people.
  const confirmTarget = (params, query) => {
    const p = db.get('SELECT * FROM profiles WHERE token = ?', params.token);
    const f = p && db.get('SELECT * FROM forms WHERE id = ? AND brand_id = ?', Number(params.form) || 0, p.brand_id);
    if (!p || !f || !app.secrets.verify(`confirm|${p.id}|${f.id}`, query.get('s'))) return null;
    return { p, f, brand: db.get('SELECT * FROM brands WHERE id = ?', p.brand_id) };
  };
  r.get('/c/:token/:form', ({ params, query, res }) => {
    const t = confirmTarget(params, query);
    sendHtml(res, t ? 200 : 404, t
      ? page(t.brand, 'Confirm', `<h1>Get email from ${esc(t.brand.name)}?</h1><p>${esc(t.p.email)} will be added to the list.</p><form method="post"><button>Yes, sign me up</button></form>`)
      : page(null, 'Confirm', '<h1>This link has expired</h1><p>Sign up again to get a new one.</p>'));
    return null;
  }, { public: true, limit: [60, 60e3] });
  r.post('/c/:token/:form', ({ params, query, res }) => {
    const t = confirmTarget(params, query) || fail(404, 'This link has expired.');
    db.tx(() => {
      const { profile } = upsertProfile(app, t.brand.id, { email: t.p.email }, { consent: true, source: `form: ${t.f.name} (confirmed by email)` });
      addToList(app, t.brand.id, t.f.list_id, profile.id, { source: `form: ${t.f.name}` });
    });
    const fc = parse(t.f.config, {});
    sendHtml(res, 200, page(t.brand, 'Confirmed', `<h1>You are on the list</h1><p>${esc(fc.success || 'Thanks for confirming.')}</p>${fc.discount_code ? `<p>Your code: <strong style="font-size:20px;letter-spacing:.06em">${esc(fc.discount_code)}</strong></p>` : ''}`));
    return null;
  }, { public: true, limit: [60, 60e3] });

  // ---- the public landing page for ownyouremail.io ----
  // Off unless LANDING is "on" or "review", so a self-hosted copy never shows it. "review" also tells search engines to stay away.
  const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const landingMode = () => { const v = String(app.cfg.landing ?? process.env.LANDING ?? '').trim().toLowerCase(); return v === 'on' || v === 'review' ? v : ''; };
  const LANDING_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'";
  const LANDING_SHOTS = ['home.jpg', 'automation.jpg', 'email-editor.jpg', 'outbox.jpg', 'home-phone.jpg', 'email-editor-phone.jpg', 'automation-phone.jpg', 'outbox-phone.jpg'];
  const landingFile = (res, file, type, cache) => {
    const mode = landingMode();
    if (!mode) fail(404, 'Not found.');
    let data;
    try { data = fs.readFileSync(file); } catch { fail(404, 'Not found.'); }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': cache, 'Content-Security-Policy': LANDING_CSP, ...(mode === 'review' ? { 'X-Robots-Tag': 'noindex' } : {}) });
    res.end(data);
    return null;
  };
  r.get('/welcome', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'landing.html'), 'text/html; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  r.get('/landing.css', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'landing.css'), 'text/css; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  // The page has one address. This also keeps the file from being served as a plain static file when the page is off.
  r.get('/landing.js', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'landing.js'), 'text/javascript; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  r.get('/klaviyo-alternative', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'klaviyo.html'), 'text/html; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  r.get('/klaviyo-calculator', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'klaviyo-calculator.html'), 'text/html; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  r.get('/klaviyo-calculator.js', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'klaviyo-calculator.js'), 'text/javascript; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  r.get('/mailchimp-alternative', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'mailchimp.html'), 'text/html; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  r.get('/omnisend-alternative', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'omnisend.html'), 'text/html; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  // Guides: plain articles for people searching how Klaviyo bills and how to move.
  for (const g of ['klaviyo-active-profiles', 'move-from-klaviyo']) r.get(`/guides/${g}`, ({ res }) => landingFile(res, path.join(repoRoot, 'site', `guide-${g}.html`), 'text/html; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  r.get('/klaviyo.js', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'klaviyo.js'), 'text/javascript; charset=utf-8', 'no-cache'), { public: true, limit: [600, 60e3] });
  // The 1200x630 picture X, LinkedIn, iMessage and Slack show when someone shares a public page (og:image on every page).
  r.get('/favicon.svg', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'favicon.svg'), 'image/svg+xml', 'public, max-age=86400'), { public: true, limit: [3000, 60e3] });
  r.get('/og.png', ({ res }) => landingFile(res, path.join(repoRoot, 'site', 'og.png'), 'image/png', 'public, max-age=3600'), { public: true, limit: [3000, 60e3] });
  // Search engines: only the public pages, and only when the page is fully on (not "review").
  const SITE_PAGES = ['/welcome', '/klaviyo-alternative', '/klaviyo-calculator', '/mailchimp-alternative', '/omnisend-alternative', '/guides/klaviyo-active-profiles', '/guides/move-from-klaviyo'];
  const siteText = (res, type, body) => {
    if (landingMode() !== 'on') fail(404, 'Not found.');
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600' });
    res.end(body);
    return null;
  };
  r.get('/robots.txt', ({ res }) => siteText(res, 'text/plain; charset=utf-8', `User-agent: *\nDisallow: /api/\nDisallow: /start\nSitemap: https://ownyouremail.io/sitemap.xml\n`), { public: true, limit: [600, 60e3] });
  // A plain-text summary for AI answer engines (llmstxt.org), from the same facts as the pages.
  r.get('/llms.txt', ({ res }) => siteText(res, 'text/plain; charset=utf-8', fs.readFileSync(path.join(repoRoot, 'site', 'llms.txt'))), { public: true, limit: [600, 60e3] });
  r.get('/sitemap.xml', ({ res }) => siteText(res, 'application/xml; charset=utf-8', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${SITE_PAGES.map((p) => `  <url><loc>https://ownyouremail.io${p}</loc></url>`).join('\n')}\n</urlset>\n`), { public: true, limit: [600, 60e3] });
  r.get('/welcome/shots/:name', ({ params, res }) => {
    const name = String(params.name);
    if (!LANDING_SHOTS.includes(name)) fail(404, 'Not found.');
    return landingFile(res, path.join(repoRoot, 'site', 'shots', name), 'image/jpeg', 'public, max-age=3600');
  }, { public: true, limit: [3000, 60e3] });

  // ---- the backup link: the newest backup, for a scheduled job on the owner's own computer ----
  // A wrong, old or cancelled link answers exactly like an address that does not exist.
  // The secret comes in the Authorization header, so it never appears in an address or a request log.
  r.get('/backup/latest.tar.gz', async ({ req, res }) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex');
    const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(String(req.headers.authorization || ''));
    const hash = backupLinkMatches(app, m ? m[1] : '');
    if (!hash) fail(404, 'Not found.');
    const sent = await sendNewestBackup(app, res);
    if (sent === 'none') fail(404, 'Not found.');
    if (sent === 'sent') { markBackupLinkUsed(app, hash); app.log('backup fetched with the backup link'); }
    return null;
  }, { public: true, limit: [6, 3600e3] });

  // ---- images uploaded in the editor ----
  r.get('/i/:file', ({ params, res }) => {
    const name = String(params.file);
    const type = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[name.split('.').pop()];
    if (!app.cfg.dataDir || !type || !/^[\w-]{16,40}\.(png|jpg|gif|webp)$/.test(name)) fail(404, 'Not found.');
    const file = path.join(app.cfg.dataDir, 'uploads', name);
    let data;
    try { data = fs.readFileSync(file); } catch { fail(404, 'Not found.'); }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Security-Policy': "default-src 'none'", 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.end(data);
    return null;
  }, { public: true, limit: [3000, 60e3] });

  r.get('/f/:token', ({ params, res }) => {
    const f = formByToken(params.token);
    const brand = db.get('SELECT * FROM brands WHERE id = ?', f.brand_id);
    const c = parse(f.config, {});
    const html = page(brand, c.headline || brand.name, `
<h1>${esc(c.headline || `Get email from ${brand.name}`)}</h1>${c.text ? `<p>${esc(c.text)}</p>` : ''}
<form id="f" novalidate>
${c.ask_name ? '<label for="n">First name</label><input id="n" name="first_name" autocomplete="given-name">' : ''}
<label for="e">Email</label><input id="e" name="email" type="email" autocomplete="email" required>
${c.ask_phone ? `<label for="p">Mobile number (optional)</label><input id="p" name="phone" type="tel" autocomplete="tel">
<label style="display:flex;gap:8px;align-items:flex-start;font-size:13px;margin:0 0 12px"><input type="checkbox" name="sms_ok" style="width:auto;margin:3px 0 0"><span>${esc(c.sms_consent_text || `Yes, ${brand.name} may send me marketing texts at this number, including automated ones. Consent is not a condition of purchase. Message and data rates may apply. ${smsSettings(brand).frequency}. Reply STOP to opt out, HELP for help.`)}</span></label>` : ''}
<div class="hp" aria-hidden="true"><label>Website<input name="website" tabindex="-1" autocomplete="off"></label></div>
<p id="err" role="alert" style="color:#b42318;display:none"></p>
<button type="submit">${esc(c.button || 'Sign up')}</button>
<p class="muted" style="margin-top:14px">${esc(c.consent_text || `You will get email from ${brand.name}. Unsubscribe any time.`)}</p>
</form>
<script>
const f=document.getElementById('f'),err=document.getElementById('err');
f.addEventListener('submit',async e=>{e.preventDefault();err.style.display='none';const b=f.querySelector('button');b.disabled=true;
try{const r=await fetch(${JSON.stringify(`/api/v1/forms/${f.token}`)},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.fromEntries(new FormData(f)))});
const j=await r.json();if(!r.ok)throw new Error(j.error||'Something went wrong. Please try again.');
const h=document.createElement('h1');h.textContent=j.message;h.tabIndex=-1;f.replaceWith(h);
if(j.discount_code){const p=document.createElement('p');p.append('Your code: ');const s=document.createElement('strong');s.textContent=j.discount_code;p.append(s);h.after(p);}h.focus();}
catch(x){err.textContent=x.message;err.style.display='block';b.disabled=false;}});
</script>`);
    sendHtml(res, 200, html, { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src https: data:" });
    return null;
  }, { public: true, frame: true });

  // ---- tracking ----
  r.get('/t/o/:file', ({ params, res }) => {
    const token = params.file.replace(/\.gif$/, '');
    const m = db.get('SELECT id, brand_id, profile_id, opened_at, subject FROM messages WHERE token = ?', token);
    if (m) {
      db.run('UPDATE messages SET opens = opens + 1, opened_at = COALESCE(opened_at, ?) WHERE id = ?', app.now(), m.id);
      if (!m.opened_at) {
        db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,'open',?)`, m.id, m.brand_id, app.now());
        if (m.profile_id) trackEvent(app, m.brand_id, m.profile_id, { name: 'Opened Email', props: { subject: m.subject, message_id: m.id }, dedupe_key: `open:${m.id}` });
      } else {
        // A reopen, so an order soon after it is credited to this email. Within the hour the latest reopen just
        // moves to now (one row per hour at most); the first open keeps its own time.
        const last = db.get(`SELECT id, ts, (SELECT COUNT(*) FROM message_events WHERE message_id = ? AND type = 'open') AS n
          FROM message_events WHERE message_id = ? AND type = 'open' ORDER BY ts DESC, id DESC LIMIT 1`, m.id, m.id);
        if (last && last.n > 1 && last.ts > app.now() - 3600e3) db.run('UPDATE message_events SET ts = ? WHERE id = ?', app.now(), last.id);
        else db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,'open',?)`, m.id, m.brand_id, app.now());
      }
    }
    res.writeHead(200, { 'Content-Type': 'image/gif', 'Content-Length': GIF.length, 'Cache-Control': 'no-store, private' });
    res.end(GIF);
    return null;
  }, { public: true, limit: [600, 60e3] });

  r.get('/t/c/:token', ({ params, query, res }) => {
    let url = '';
    try { url = Buffer.from(String(query.get('u') || ''), 'base64url').toString('utf8'); } catch { /* handled below */ }
    if (!/^https?:\/\//i.test(url) || !app.secrets.verify(params.token + '|' + url, query.get('s'))) fail(400, 'This link is not valid.');
    const m = db.get('SELECT id, brand_id, profile_id, clicked_at, subject FROM messages WHERE token = ?', params.token);
    let to = url;
    if (m) {
      db.run('UPDATE messages SET clicks = clicks + 1, clicked_at = COALESCE(clicked_at, ?), opened_at = COALESCE(opened_at, ?) WHERE id = ?', app.now(), app.now(), m.id);
      db.run(`INSERT INTO message_events(message_id, brand_id, type, url, ts) VALUES(?,?,'click',?,?)`, m.id, m.brand_id, url.slice(0, 1000), app.now());
      if (m.profile_id && !m.clicked_at) trackEvent(app, m.brand_id, m.profile_id, { name: 'Clicked Email', props: { subject: m.subject, url, message_id: m.id }, dedupe_key: `click:${m.id}` });
      // A link to the shop's own site carries the visitor code, so the site script can record what they look at.
      if (m.profile_id) to = withVisitor(app, db.get('SELECT * FROM brands WHERE id = ?', m.brand_id), m.profile_id, url);
    }
    res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end();
    return null;
  }, { public: true, limit: [600, 60e3] });

  // ---- unsubscribe ----
  const person = (token) => (token === 'sample' ? null : db.get('SELECT * FROM profiles WHERE token = ?', token));
  r.get('/u/:token', ({ params, query, res }) => {
    const p = person(params.token);
    const brand = p ? db.get('SELECT * FROM brands WHERE id = ?', p.brand_id) : null;
    if (!p) {
      sendHtml(res, params.token === 'sample' ? 200 : 404, page(null, 'Unsubscribe', params.token === 'sample'
        ? '<h1>Unsubscribe preview</h1><p>This is where the unsubscribe link in a real email leads. In a preview or test it does nothing.</p>'
        : '<h1>This link has expired</h1><p>Reply to the email you received and ask to be removed.</p>'));
      return null;
    }
    const m = esc(String(query.get('m') || '').slice(0, 60));
    // A button rather than an instant unsubscribe, so mail scanners that open every link do not remove people by accident.
    sendHtml(res, 200, page(brand, 'Unsubscribe', p.status === 'unsubscribed'
      ? `<h1>You are unsubscribed</h1><p>${esc(p.email)} will not get marketing email from ${esc(brand.name)}.</p><form method="post"><input type="hidden" name="action" value="resubscribe"><button class="quiet">That was a mistake, sign me back up</button></form>`
      : `<h1>Unsubscribe from ${esc(brand.name)}?</h1><p>${esc(p.email)} will stop getting marketing email from us.</p><form method="post"><input type="hidden" name="m" value="${m}"><button>Yes, unsubscribe me</button></form>`));
    return null;
  }, { public: true, limit: [60, 60e3] });

  r.post('/u/:token', ({ params, query, body, res }) => {
    const p = person(params.token);
    if (!p) fail(404, 'This link has expired.');
    const brand = db.get('SELECT * FROM brands WHERE id = ?', p.brand_id);
    if (body.action === 'resubscribe') {
      resubscribe(app, p);
      sendHtml(res, 200, page(brand, 'Welcome back', `<h1>You are back on the list</h1><p>${esc(p.email)} will get email from ${esc(brand.name)} again.</p>`));
      return null;
    }
    const changed = unsubscribe(app, p, body['List-Unsubscribe'] ? 'one-click' : 'link');
    const mt = String(body.m || query.get('m') || '');
    const msg = mt && db.get('SELECT id FROM messages WHERE token = ? AND brand_id = ?', mt, p.brand_id);
    if (changed && msg) db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,'unsubscribe',?)`, msg.id, p.brand_id, app.now());
    sendHtml(res, 200, page(brand, 'Unsubscribed', `<h1>Done. You are unsubscribed.</h1><p>${esc(p.email)} will not get marketing email from ${esc(brand.name)}.</p><form method="post"><input type="hidden" name="action" value="resubscribe"><button class="quiet">That was a mistake, sign me back up</button></form>`));
    return null;
  // Gmail and Yahoo send one-click unsubscribes from a few shared servers, so the limit is generous: each link carries
  // an unguessable token, and a refused unsubscribe would leave someone on the list.
  }, { public: true, limit: [3000, 60e3] });

  // ---- Twilio webhooks: replies (STOP, START, HELP, anything else) and delivery reports ----
  const xml = (res, inner = '') => { res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' }); res.end(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`); return null; };
  r.post('/hooks/twilio/:key', ({ req, params, body, res }) => {
    const brand = db.get('SELECT * FROM brands WHERE public_key = ?', params.key) || fail(404, 'Unknown endpoint.');
    const cfg = app.secrets.decrypt(brand.sms_config);
    if (brand.sms_provider !== 'twilio' || !cfg.auth_token) fail(400, 'Texting is not set up for this brand.');
    const fields = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)]));
    if (!twilioSignatureOk(cfg.auth_token, `${app.cfg.publicUrl}/hooks/twilio/${params.key}`, fields, req.headers['x-twilio-signature'])) fail(401, 'Bad webhook signature.');
    if (cfg.account_sid && fields.AccountSid && fields.AccountSid !== cfg.account_sid) fail(401, 'Wrong account.');

    // A delivery report for a text we sent.
    if (fields.MessageStatus && !fields.Body) {
      const msg = fields.MessageSid ? db.get(`SELECT * FROM messages WHERE provider_id = ? AND brand_id = ? AND channel = 'sms'`, fields.MessageSid, brand.id) : null;
      if (!msg) return xml(res);
      const status = fields.MessageStatus.toLowerCase();
      const seen = (type) => !!db.get('SELECT 1 AS x FROM message_events WHERE message_id = ? AND type = ?', msg.id, type);
      if (status === 'delivered' && !seen('delivered')) db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,'delivered',?)`, msg.id, brand.id, app.now());
      if ((status === 'undelivered' || status === 'failed') && !seen('undelivered')) {
        const code = Number(fields.ErrorCode) || 0;
        db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,'undelivered',?)`, msg.id, brand.id, app.now());
        db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ? AND status = 'sent'`, `not delivered${code ? ' (carrier code ' + code + ')' : ''}`, msg.id);
        const p = msg.profile_id ? db.get('SELECT * FROM profiles WHERE id = ?', msg.profile_id) : null;
        if (p && DEAD_NUMBER_CODES.includes(code) && p.phone === msg.to_phone) smsUnsubscribe(app, p, 'the carrier refused this number');
      }
      return xml(res);
    }

    // A reply from a person.
    const from = normPhone(fields.From, smsSettings(brand).country);
    const people = profilesByPhone(app, brand.id, from);
    const text = String(fields.Body || '').slice(0, 1600);
    // The same reply can be delivered twice; the message id makes it count once.
    const key = (p) => (fields.MessageSid ? `sms-in:${fields.MessageSid}:${p.id}` : null);
    // A message Twilio delivers twice must count once: a late repeat of an old START must not undo a newer STOP.
    // Twilio also says how it classified the reply (it knows other languages and any custom keywords set in its console).
    const kind = String(fields.OptOutType || '').toUpperCase();
    const stop = kind === 'STOP' || isStop(text);
    const start = !stop && (kind === 'START' || isStart(text));
    const help = !stop && !start && (kind === 'HELP' || isHelp(text));
    // The message id and what it changes are saved together: if anything fails, Twilio's retry is handled from scratch.
    db.tx(() => {
      if (fields.MessageSid && !Number(db.run('INSERT OR IGNORE INTO sms_inbound(brand_id, sid, ts) VALUES(?,?,?)', brand.id, fields.MessageSid.slice(0, 64), app.now()).changes)) return;
      if (stop) { smsOptOutNumber(app, brand.id, from); for (const p of people) smsUnsubscribe(app, p, 'replied STOP'); return; }
      // START or YES: undoes a STOP, and answers the "reply YES" text sent after a sign-up.
      if (start) { db.run('DELETE FROM sms_optouts WHERE brand_id = ? AND phone = ?', brand.id, from); for (const p of people) { smsResubscribe(app, p, 'replied START'); smsConfirm(app, p); } return; }
      // Twilio answers HELP itself (its built-in opt-out handling), so replying here would send the person two messages.
      if (help) return;
      for (const p of people) trackEvent(app, brand.id, p.id, { name: 'Replied by Text', props: { text: text.slice(0, 500) }, dedupe_key: key(p) });
    });
    return xml(res);
  }, { public: true, limit: [1200, 60e3] });

  // ---- Resend webhooks: bounces and spam complaints ----
  // Signed with the Svix scheme: HMAC-SHA256 over "<id>.<timestamp>.<body>" using the endpoint's signing secret.
  r.post('/hooks/resend/:key', ({ req, params, body }) => {
    const brand = db.get('SELECT * FROM brands WHERE public_key = ?', params.key) || fail(404, 'Unknown endpoint.');
    const secret = app.secrets.decrypt(brand.provider_config).webhook_secret;
    if (!secret) fail(400, 'No webhook signing secret is saved for this brand.');
    const id = String(req.headers['svix-id'] || '');
    const ts = String(req.headers['svix-timestamp'] || '');
    const raw = body.__raw || Buffer.alloc(0);
    if (!id || !ts || Math.abs(app.now() / 1000 - Number(ts)) > 300) fail(400, 'Stale or unsigned webhook.');
    const want = crypto.createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${ts}.${raw.toString('utf8')}`).digest();
    const ok = String(req.headers['svix-signature'] || '').split(' ').some((part) => {
      const got = Buffer.from(part.split(',')[1] || '', 'base64');
      return got.length === want.length && crypto.timingSafeEqual(got, want);
    });
    if (!ok) fail(401, 'Bad webhook signature.');
    const d = body.data || {};
    let msg = d.email_id ? db.get(`SELECT * FROM messages WHERE provider_id = ? AND brand_id = ? AND provider != 'managed'`, String(d.email_id), brand.id) : null;
    if (!msg && d.email_id && db.get('SELECT 1 AS x FROM messages WHERE provider_id = ? AND brand_id != ?', String(d.email_id), brand.id)) return { ok: true, ignored: true };
    if (!msg) {
      // The report can arrive a moment before we have stored the service's id. Fall back to a recent email from this brand to that address.
      const addr = String(Array.isArray(d.to) ? d.to[0] : d.to || '').trim().toLowerCase();
      // Not for a brand on included sending: its in-flight mail has no service recorded yet and could be mistaken for its own.
      if (addr && brand.provider !== 'managed') msg = db.get(`SELECT * FROM messages WHERE brand_id = ? AND to_email = ? AND status IN ('sent','sending') AND COALESCE(provider, '') != 'managed' AND created_at >= ? ORDER BY id DESC LIMIT 1`, brand.id, addr, app.now() - 3 * 86400e3);
    }
    // A brand that just moved to included sending may still have its own service's email in flight: ask for the report again.
    if (!msg && brand.provider === 'managed' && d.email_id && db.get(`SELECT 1 AS x FROM messages WHERE brand_id = ? AND status = 'sending' AND COALESCE(provider_id, '') = ''`, brand.id)) fail(503, 'Not ready yet; send it again.');
    // Only act on mail this brand sent. An event for another brand's message (shared sending account) is ignored here.
    if (!msg) return { ok: true, ignored: true };
    applyResendEvent(app, brand.id, msg, body.type, d);
    return { ok: true };
  }, { public: true, limit: [1200, 60e3] });

  // Included sending: one webhook for the whole sending account. Each event is matched to the email it is about by the
  // sending service's id, and acts only on the brand that sent that email.
  r.post('/hooks/resend-managed', ({ req, body }) => {
    if (!managedOn(app) || !app.cfg.managed.webhookSecret) fail(404, 'Not found.');
    if (!svixValid(app.cfg.managed.webhookSecret, req.headers, body.__raw || Buffer.alloc(0), app.now() / 1000)) fail(401, 'Bad webhook signature.');
    const seenKey = 'managed:' + String(req.headers['svix-id']);
    if (seenBefore(app, seenKey)) return { ok: true, repeat: true };
    // If anything below fails, forget this delivery so the service's retry is acted on instead of skipped as a repeat.
    try {
      const d = body.data || {};
      const msg = d.email_id ? db.get(`SELECT * FROM messages WHERE provider_id = ? AND provider = 'managed'`, String(d.email_id)) : null;
      if (!msg) {
        // The report can beat the sender to saving the service's id. While a send is still in flight, ask for it again later.
        if (d.email_id && db.get(`SELECT 1 AS x FROM messages WHERE status = 'sending' AND COALESCE(provider_id, '') = ''`)) fail(503, 'Not ready yet; send it again.');
        return { ok: true, ignored: true };
      }
      applyResendEvent(app, msg.brand_id, msg, body.type, d);
      return { ok: true };
    } catch (e) { app._svixSeen?.delete(seenKey); throw e; }
  }, { public: true, limit: [3000, 60e3] });
}

// A bounce, spam report or delivery, recorded against one brand's own email.
function applyResendEvent(app, brandId, msg, type, d) {
  const { db } = app;
    const to = msg.to_email;
    // A retried report (after a restart the in-memory repeat check is empty) is recorded once per email, so it cannot count twice.
    const record = (what) => { if (!db.get('SELECT 1 AS x FROM message_events WHERE message_id = ? AND type = ?', msg.id, what)) db.run('INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,?,?)', msg.id, brandId, what, app.now()); };
    if (type === 'email.complained') { record('complaint'); if (to) suppress(app, brandId, to, 'complaint'); onReport(app, brandId, msg.campaign_id); }
    else if (type === 'email.bounced') {
      const kind = String(d.bounce?.type || '').toLowerCase();
      // A full inbox or a temporary error is a soft bounce: kept apart, so it does not count toward the circuit breaker.
      const soft = /transient|temporary|soft/.test(kind);
      record(soft ? 'soft_bounce' : 'bounce');
      // Only a permanent failure blocks the address. A full inbox or a temporary error does not.
      if (to && !soft) suppress(app, brandId, to, 'bounce');
      if (!soft) onReport(app, brandId, msg.campaign_id);
      // An erased person's email keeps no bounce text, which can quote their address.
      if (to) db.run(`UPDATE messages SET reason = ? WHERE id = ?`, 'bounced: ' + String(d.bounce?.message || kind || 'rejected by the receiving server').slice(0, 300), msg.id);
    } else if (type === 'email.delivered') record('delivered');
}
