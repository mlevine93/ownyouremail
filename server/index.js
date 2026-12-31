// Entry point: builds the app, serves the interface and API, and runs the background worker.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { makeSecrets, rand, sha, hashPassword, verifyPassword, needsRehash, dummyHash } from './crypto.js';
import { createRouter, parseBody, cookies, clientIp, createLimiter, serveStatic, sendJson, sendHtml, omitBody, HttpError, fail } from './http.js';
import { adminRoutes } from './routes-admin.js';
import { publicRoutes } from './routes-public.js';
import { tickFlows } from './flows.js';
import { tickCampaigns } from './campaigns.js';
import { tickSender, recoverInterrupted, pruneBodies } from './sender.js';
import { normEmail, validEmail } from './audience.js';
import { accountRoutes, canSeeBrand } from './accounts.js';
import { tickBackup, lastBackupAt } from './backup.js';
import { problems } from './alerts.js';
import { managedConfig } from './managed.js';
import { shopifyRoutes, tickShopify } from './shopify.js';
import { connectorRoutes } from './connector.js';
import { repliesApiRoutes, repliesPublicRoutes, pruneReplies } from './replies.js';
import { hostedConfig, hostedRoutes, tickHosted, isSuspended, isHostedCustomer, canAddBrand, ownsBrand } from './hosted.js';

// Sign-in problems are logged by a short fingerprint of the address, so the log holds no email addresses.
const logId = (email) => (email ? 'account ' + sha(email).slice(0, 10) : 'no address');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_MS = 30 * 86400e3;
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return ''; } })();
const COOKIE = 'mailroom_session';

export function loadConfig(env = process.env) {
  const port = Number(env.PORT) || 4455;
  // On Railway: listen on every interface, keep data on the attached disk, use the service's public address, trust its proxy.
  const railway = !!(env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_PROJECT_ID);
  if (railway && !env.RAILWAY_VOLUME_MOUNT_PATH) {
    // Without a disk everything would vanish at the next deploy. Refuse to start rather than lose data.
    throw new Error('No disk attached. In Railway, add a Volume to this service (mount path /data), then redeploy.');
  }
  const dataDir = path.resolve(env.MAILROOM_DATA || env.RAILWAY_VOLUME_MOUNT_PATH || path.join(ROOT, 'data'));
  const dbPath = path.resolve(env.MAILROOM_DB || path.join(dataDir, 'mailroom.db'));
  if (railway) {
    const disk = path.resolve(env.RAILWAY_VOLUME_MOUNT_PATH);
    const inside = (p) => p === disk || p.startsWith(disk + path.sep);
    if (!inside(dataDir) || !inside(dbPath)) throw new Error(`MAILROOM_DATA and MAILROOM_DB must be on the attached disk (${disk}); anything else is wiped at the next deploy.`);
  }
  const publicUrl = String(env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${port}`)).replace(/\/+$/, '');
  let secret = env.APP_SECRET;
  if (!secret) {
    // No secret supplied: keep one beside the database so links and stored keys survive restarts.
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'secret.key');
    if (!fs.existsSync(file)) {
      // A database without its key means a half-restored backup: saved sending keys and links in sent mail would silently break.
      if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0 && env.ALLOW_NEW_SECRET !== '1') {
        throw new Error(`Found a database at ${dbPath} but no secret.key beside it. Restore secret.key from the same backup. To start anyway with a new key (saved sending keys must then be re-entered), set ALLOW_NEW_SECRET=1.`);
      }
      fs.writeFileSync(file, rand(48), { mode: 0o600 });
    }
    secret = fs.readFileSync(file, 'utf8').trim();
  }
  return {
    port, dataDir, publicUrl, secret,
    keyInFile: !env.APP_SECRET,
    host: env.HOST || (railway ? '0.0.0.0' : '127.0.0.1'),
    dbFile: dbPath,
    isLocal: /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(publicUrl),
    allowLocalLive: env.ALLOW_LOCAL_LIVE === '1',
    setupToken: env.SETUP_TOKEN || '',
    trustProxy: env.TRUST_PROXY === '1' || (railway && env.TRUST_PROXY !== '0'),
    tickMs: Number(env.TICK_MS) || 5000,
    // HOLD_SENDING=1 keeps every email and text in the queue (see docs/RESTORE.md).
    holdSending: env.HOLD_SENDING === '1',
    // A copy of the data is taken once a day into <data folder>/backups, and the newest few are kept.
    backupDaily: String(env.BACKUP_DAILY || '').trim().toLowerCase() !== 'off',
    // Lets an LLM read the columns of an imported file. Absent unless ANTHROPIC_API_KEY is set.
    anthropicKey: String(env.ANTHROPIC_API_KEY || '').trim(),
    // Included sending through the install's own Resend account (hosted plans). Absent unless MANAGED_RESEND_KEY is set.
    managed: managedConfig(env),
    // Paid sign-up without anyone setting it up by hand (hosted plans). Absent unless STRIPE_SECRET_KEY is set.
    hosted: hostedConfig(env),
    backupKeep: Number(env.BACKUP_KEEP) >= 1 && Number(env.BACKUP_KEEP) <= 60 ? Math.floor(Number(env.BACKUP_KEEP)) : 7,
  };
}

export function createApp(cfg, overrides = {}) {
  const app = {
    cfg, db: overrides.db || openDb(cfg.dbFile), secrets: makeSecrets(cfg.secret),
    now: overrides.now || (() => Date.now()), providers: overrides.providers, smsProviders: overrides.smsProviders,
    log: overrides.log || ((...a) => console.log(new Date().toISOString(), ...a)),
    jobTrouble: {}, // worker jobs that failed on their last run: name -> { since, message }
  };
  const { db } = app;
  // A wrong APP_SECRET (or a secret.key from another copy) cannot unlock the saved sending keys, and they would quietly
  // read as empty. Say so loudly at start, and in the health check, instead of failing sends one by one.
  try {
    const sealed = db.all(`SELECT provider_config AS v FROM brands WHERE provider_config != '' UNION ALL SELECT sms_config FROM brands WHERE sms_config != '' UNION ALL SELECT config FROM shopify_stores WHERE config != ''`);
    if (sealed.some((x) => !app.secrets.opens(x.v))) {
      app.keyMismatch = true;
      app.log('WARNING: the secret key cannot unlock the saved sending keys. Restore the secret.key (or APP_SECRET) that belongs with this database.');
    }
  } catch { /* a brand-new database has nothing to check */ }
  const limiter = createLimiter();
  const router = createRouter();
  const secure = cfg.publicUrl.startsWith('https://');
  const cookieFlags = `Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;

  const session = (req) => {
    const token = cookies(req)[COOKIE];
    if (!token) return null;
    const s = db.get('SELECT s.*, u.email, u.name, u.role, u.all_brands FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?', sha(token));
    if (!s || s.expires_at < app.now()) return null;
    if (s.role !== 'owner' && isSuspended(app, s.user_id)) return null; // a hosted plan that ended
    return s;
  };
  const startSession = (res, userId) => {
    const token = rand(32);
    const csrf = rand(18);
    db.run('DELETE FROM sessions WHERE expires_at < ?', app.now());
    db.run('INSERT INTO sessions(token_hash, user_id, csrf, expires_at) VALUES(?,?,?,?)', sha(token), userId, csrf, app.now() + SESSION_MS);
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; Max-Age=${SESSION_MS / 1000}; ${cookieFlags}`);
    return csrf;
  };
  const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  // Whoever creates the owner account controls every brand. On your own machine, only a local browser may do it.
  // On a server, it takes the SETUP_TOKEN you set in the environment.
  const setupMode = () => (cfg.setupToken ? 'token' : cfg.isLocal && !cfg.trustProxy ? 'local' : 'blocked');
  const sameOrigin = (req) => { const o = req.headers.origin; if (!o) return true; try { return o === cfg.publicUrl || new URL(o).host === req.headers.host; } catch { return false; } };
  const password = (p) => (String(p || '').length >= 10 ? String(p) : fail(400, 'Use a password of at least 10 characters.'));

  // ---- sign-in ----
  // For the host's health check: answers once the database is open.
  // Also says whether the background worker (which sends mail and moves automations along) is still ticking.
  const health = ({ res }) => {
    const stale = app.lastTick && app.now() - app.lastTick > Math.max(60e3, cfg.tickMs * 6);
    if (stale) res.statusCode = 503;
    // When the newest backup was taken (never where it is kept). A stale date here is worth an alert.
    let lastBackup = null;
    try { const at = lastBackupAt(app); lastBackup = at ? new Date(at).toISOString() : null; } catch { /* unreadable folder reads as no backup */ }
    if (app.keyMismatch) res.statusCode = 503;
    // A job that has kept failing for five minutes means mail or automations are stuck even though the worker still ticks.
    // Only the job names are shown here; the reasons are in the server log.
    // Only the three jobs that run on every tick and move mail count here. The others run now and then (clean-up,
    // backup, Shopify, plan checks), so one quiet run says nothing about them; a stale last_backup is their alarm.
    const broken = ['campaigns', 'automations', 'sending'].filter((name) => app.jobTrouble[name] && app.now() - app.jobTrouble[name].since >= 5 * 60e3);
    if (broken.length) res.statusCode = 503;
    return {
      ok: !!db.get('SELECT 1 AS ok').ok && !stale && !app.keyMismatch && !broken.length, version: VERSION,
      problems: problems(app), worker: stale ? 'stalled' : broken.length ? `failing: ${broken.join(', ')}` : 'ok', last_backup: lastBackup,
      ...(cfg.holdSending ? { sending: 'held (HOLD_SENDING=1)' } : {}),
      ...(app.keyMismatch ? { keys: 'cannot be unlocked: wrong secret key' } : {}),
    };
  };
  router.get('/api/health', health, { public: true });
  // For an uptime checker: the same answer, but a 503 when anything needs a person. Kept apart from /api/health because
  // the host reads that one before it lets a new version start, and a paused brand must not block a fix from going out.
  router.get('/api/health/alerts', ({ res }) => {
    const h = health({ res });
    if (h.problems.length) res.statusCode = 503;
    return { ...h, ok: h.ok && !h.problems.length };
  }, { public: true });
  router.get('/api/session', ({ req }) => {
    const s = session(req);
    const setupNeeded = !db.get('SELECT 1 AS x FROM users LIMIT 1');
    return { setup_needed: setupNeeded, setup_mode: setupNeeded ? setupMode() : '', signed_in: !!s, csrf: s?.csrf || '', email: s?.email || '', name: s?.name || '', role: s?.role || '', user_id: s?.user_id || 0, can_add_brand: canAddBrand(app, s), customer: isHostedCustomer(app, s) };
  }, { public: true });
  router.post('/api/setup', async ({ req, body, res }) => {
    if (db.get('SELECT 1 AS x FROM users LIMIT 1')) fail(403, 'Setup is already done. Sign in instead.');
    const mode = setupMode();
    if (mode === 'blocked') fail(403, 'Set SETUP_TOKEN in the server environment, restart, and enter that code here.');
    // Both the connection and the address typed in the browser must be this machine (a look-alike hostname pointed at 127.0.0.1 does not count).
    const hostName = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    if (mode === 'local' && (!isLoopback(req) || !['localhost', '127.0.0.1', '[::1]'].includes(hostName))) fail(403, 'First-time setup must be done from the computer Own Your Email is running on, at its localhost address.');
    if (mode === 'token') {
      const a = Buffer.from(sha(String(body.setup_token || ''))); const b = Buffer.from(sha(cfg.setupToken));
      if (!crypto.timingSafeEqual(a, b)) fail(403, 'That setup code is not right.');
    }
    const email = normEmail(body.email);
    if (!validEmail(email)) fail(400, 'Enter your email address.');
    const passHash = await hashPassword(password(body.password));
    // Checked again after the wait: two setup requests at once must not both make an owner.
    if (db.get('SELECT 1 AS x FROM users LIMIT 1')) fail(403, 'Setup is already done. Sign in instead.');
    const id = db.insert(`INSERT INTO users(email, pass_hash, name, role, all_brands, created_at) VALUES(?,?,?,'owner',1,?)`, email, passHash, String(body.name || '').slice(0, 80).trim(), app.now());
    return { ok: true, csrf: startSession(res, id) };
  }, { public: true, limit: [10, 15 * 60e3] });
  router.post('/api/login', async ({ body, res }) => {
    // Wrong guesses are counted per account too, so trying from many addresses does not get more tries.
    const who = normEmail(body.email).slice(0, 254);
    if (!limiter(`login-account:${who}`, 12, 15 * 60e3, app.now())) { app.log('sign-in locked for 15 minutes after repeated failures', logId(who)); fail(429, 'Too many tries for this account. Wait 15 minutes and try again.'); }
    const u = db.get('SELECT * FROM users WHERE email = ?', who);
    // Same work and same answer whether or not the account exists.
    const ok = (await verifyPassword(String(body.password ?? ''), u?.pass_hash || await dummyHash())) && !!u;
    if (!ok) { app.log('failed sign-in', logId(who)); fail(401, 'That email and password do not match.'); }
    // Older, cheaper hashes are upgraded the first time the right password comes in.
    if (needsRehash(u.pass_hash)) {
      const fresh = await hashPassword(String(body.password));
      if (Number(db.run('UPDATE users SET pass_hash = ? WHERE id = ? AND pass_hash = ?', fresh, u.id, u.pass_hash).changes)) u.pass_hash = fresh;
    }
    // The password may have been reset, changed or upgraded by another sign-in while it was being checked. Only a
    // password that matches the one on file right now signs in.
    const onFile = db.get('SELECT pass_hash FROM users WHERE id = ?', u.id)?.pass_hash;
    if (onFile !== u.pass_hash && !(onFile && await verifyPassword(String(body.password), onFile) && db.get('SELECT pass_hash FROM users WHERE id = ?', u.id)?.pass_hash === onFile)) fail(401, 'That email and password do not match.');
    if (u.role !== 'owner' && isSuspended(app, u.id)) fail(402, 'This plan has ended, so the account is paused. Nothing was deleted. Email hello@ownyouremail.io to start it again.');
    return { ok: true, csrf: startSession(res, u.id) };
  }, { public: true, limit: [10, 15 * 60e3] });
  router.post('/api/logout', ({ req, res }) => {
    const token = cookies(req)[COOKIE];
    if (token) db.run('DELETE FROM sessions WHERE token_hash = ?', sha(token));
    res.setHeader('Set-Cookie', `${COOKIE}=; Max-Age=0; ${cookieFlags}`);
    return { ok: true };
  }, { public: true });
  router.post('/api/admin/password', async ({ body, user }) => {
    const u = db.get('SELECT * FROM users WHERE id = ?', user.user_id);
    if (!(await verifyPassword(String(body.current ?? ''), u.pass_hash))) fail(400, 'Your current password is not right.');
    const next = await hashPassword(password(body.next));
    // Only replaces the password that was just checked, never one reset in the meantime.
    if (!Number(db.run('UPDATE users SET pass_hash = ? WHERE id = ? AND pass_hash = ?', next, u.id, u.pass_hash).changes)) fail(409, 'Your password was changed somewhere else a moment ago. Sign in again and try once more.');
    db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', u.id, user.token_hash);
    db.run(`DELETE FROM invites WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL`, u.id);
    return { ok: true };
  });

  accountRoutes(router, app, { startSession, password });
  publicRoutes(router, app);
  repliesPublicRoutes(router, app);
  repliesApiRoutes(router, app);
  adminRoutes(router, app);
  shopifyRoutes(router, app, { sendHtml });
  hostedRoutes(router, app, { sendHtml });
  // After the others: connected apps reach only routes that already exist, through the router.
  connectorRoutes(router, app, { session, sendHtml, sameOrigin, version: VERSION });

  const webRoot = path.join(ROOT, 'web');
  const APP_CSP = "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; frame-src 'self' about:; object-src 'none'; base-uri 'none'; form-action 'self'";
  // Public marketing addresses. Search engines should see one copy of each, on the apex host and without a trailing slash.
  const PUBLIC_SITE_PATHS = new Set([
    '/', '/welcome', '/klaviyo-alternative', '/mailchimp-alternative', '/omnisend-alternative',
    '/guides/klaviyo-active-profiles', '/guides/move-from-klaviyo',
    '/landing.css', '/landing.js', '/klaviyo.js', '/favicon.svg', '/og.png', '/llms.txt', '/robots.txt', '/sitemap.xml',
  ]);
  const landingMode = () => {
    const v = String(cfg.landing ?? process.env.LANDING ?? '').trim().toLowerCase();
    return v === 'on' || v === 'review' ? v : '';
  };
  const isPublicSitePath = (pathname) => PUBLIC_SITE_PATHS.has(pathname) || /^\/welcome\/shots\/[A-Za-z0-9._-]+$/.test(pathname);
  const requestHost = (req) => String(req.headers.host || '').replace(/:\d+$/, '').replace(/\.$/, '').toLowerCase();
  // Only the hosted public site: a self-hosted copy has LANDING off, and a request that is not the www alias is left alone.
  const wwwCanonicalOrigin = (req) => {
    const host = requestHost(req);
    if (host === 'www.ownyouremail.io') return 'https://ownyouremail.io';
    try {
      const apex = new URL(cfg.publicUrl);
      if (apex.hostname && host === `www.${apex.hostname.toLowerCase()}`) return apex.origin;
    } catch { /* a broken PUBLIC_URL cannot name a www alias */ }
    return '';
  };

  // Owner-only routes. A few are also open to a paying hosted customer, who runs their own brands (customerOk).
  const ownerOk = (found, user) => !found.opts.owner || user.role === 'owner' || (!!found.opts.customerOk && isHostedCustomer(app, user));

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const rawPath = url.pathname;
    // One spelling per address: "/api/login/" is "/api/login", so no check can be dodged with a trailing slash.
    const pathname = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') || '/' : rawPath;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    res.setHeader('Referrer-Policy', 'same-origin');
    const landing = landingMode();
    const publicSite = !!landing && isPublicSitePath(pathname);
    // HEAD on the public pages is the same as GET, without a body. Other HEAD requests stay unmatched, as before.
    const readMethod = req.method === 'HEAD' && landing && (publicSite || pathname === '/') ? 'GET' : req.method;
    if (readMethod !== req.method) omitBody(res);
    // www and a trailing slash are duplicate copies of a public page. Send GET and HEAD to the one canonical address.
    // POST, webhooks, forms, tracking, unsubscribe, /api/ and /start are left alone so those links keep working.
    if ((req.method === 'GET' || req.method === 'HEAD') && publicSite) {
      const wwwOrigin = wwwCanonicalOrigin(req);
      const slash = rawPath !== pathname && pathname !== '/';
      if (wwwOrigin || slash) {
        const dest = (wwwOrigin || '') + pathname + url.search;
        res.writeHead(301, { Location: dest, 'Cache-Control': 'no-store' });
        return res.end();
      }
    }
    // With the public page switched on, a visitor who is not signed in sees it first. "/?signin" always opens the app.
    // The same address still opens the app when a session cookie is present, so this stays uncached.
    if (readMethod === 'GET' && pathname === '/' && landing === 'on' && !cookies(req)[COOKIE] && !url.searchParams.has('signin')) {
      res.writeHead(301, { Location: '/welcome' + url.search, 'Cache-Control': 'no-store', Vary: 'Cookie' });
      return res.end();
    }
    const found = router.match(readMethod, pathname);
    if (!found) {
      if (readMethod === 'GET' && !pathname.startsWith('/api/')) {
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Content-Security-Policy', APP_CSP);
        if (serveStatic(webRoot, pathname, res)) return;
      }
      return sendJson(res, 404, { error: 'Not found.' });
    }
    if (!found.opts.frame) res.setHeader('X-Frame-Options', 'DENY');
    const ip = clientIp(req, cfg.trustProxy);
    const [max, windowMs] = found.opts.limit || [0, 0];
    if (max && !limiter(`${req.method}:${found.pattern}:${ip}`, max, windowMs, app.now())) {
      return sendJson(res, 429, { error: 'Too many requests. Wait a minute and try again.' }, { 'Retry-After': '60' });
    }
    let user = null;
    if (!found.opts.public) {
      user = session(req);
      if (!user) return sendJson(res, 401, { error: 'Please sign in.' });
      if (req.method !== 'GET') {
        // Cross-site request forgery guard: the page must echo the token it was given, and the request must come from our own origin.
        const origin = req.headers.origin;
        if (origin && !sameOrigin(req)) return sendJson(res, 403, { error: 'Request blocked.' });
        if (req.headers['x-csrf'] !== user.csrf) return sendJson(res, 403, { error: 'Your session expired. Reload the page.' });
      }
      if (!ownerOk(found, user)) return sendJson(res, 403, { error: 'Only the owner can do that.' });
    }
    if (req.method !== 'GET' && pathname.startsWith('/api/')) {
      // API calls must be JSON. A plain web form on another site cannot send that, which shuts the door on forged requests,
      // and "false" can never arrive as a text value that reads as true.
      const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'];
      if (hasBody && !/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] || '').trim())) return sendJson(res, 415, { error: 'Send JSON (Content-Type: application/json).' });
      if ((['/api/setup', '/api/login', '/api/logout'].includes(pathname) || pathname.startsWith('/api/invite/')) && !sameOrigin(req)) return sendJson(res, 403, { error: 'Request blocked.' });
    }
    // Only the signed-in import routes take a big file. Everything the public can reach is kept small.
    const body = await parseBody(req, found.opts.bodyLimit || (found.opts.big && !found.opts.public ? 25 * 1024 * 1024 : found.opts.public ? 256 * 1024 : 2 * 1024 * 1024));
    if (!found.opts.public) {
      const again = session(req);
      if (!again || again.user_id !== user.user_id) return sendJson(res, 401, { error: 'Please sign in.' });
      user = again;
      if (!ownerOk(found, user)) return sendJson(res, 403, { error: 'Only the owner can do that.' });
    }
    const ctx = { req, res, params: found.params, query: url.searchParams, body, app, user, ip };
    if (found.params.bid !== undefined) {
      ctx.brand = db.get('SELECT * FROM brands WHERE id = ?', Number(found.params.bid) || 0);
      // A login without access to this brand is told it does not exist, so brand names do not leak either.
      if (!ctx.brand || (!found.opts.public && !canSeeBrand(app, user, ctx.brand.id))) return sendJson(res, 404, { error: 'That brand does not exist.' });
      // A customer's extra rights reach only the brands they made, never one the owner shared with them.
      if (found.opts.owner && found.opts.customerOk && user.role !== 'owner' && !ownsBrand(app, user, ctx.brand.id)) return sendJson(res, 403, { error: 'Only the owner can do that.' });
    }
    const result = await found.handler(ctx);
    if (result !== null && !res.writableEnded) sendJson(res, res.statusCode || 200, result ?? { ok: true }); // a handler may set its own status (the health check's 503)
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      const status = e instanceof HttpError || Number.isInteger(e.status) ? e.status : 500;
      if (status >= 500) app.log('request failed', req.method, (() => { try { return new URL(req.url, 'http://x').pathname; } catch { return '[bad path]'; } })().replace(/\/(api\/invite|api\/v1\/forms|backup|u|c|t\/o|t\/c|f|r|rc|api\/replies\/v1\/campaigns)\/[^/]+/, '/$1/[hidden]'), e.stack || e.message);
      if (!res.headersSent) sendJson(res, status, { error: status >= 500 ? 'Something went wrong on our side.' : e.message });
      else res.end();
    });
  });

  let timer = null;
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      app.lastTick = app.now();
      // Each job runs on its own: one that breaks is written down for the health check and the rest still run.
      const job = async (name, fn) => {
        try { await fn(); delete app.jobTrouble[name]; } catch (e) {
          app.jobTrouble[name] = { since: app.jobTrouble[name]?.since || app.now(), message: String(e.message || e).slice(0, 200) };
          app.log(`worker job "${name}" failed`, e.stack || e.message);
        }
      };
      await job('campaigns', () => tickCampaigns(app));
      await job('automations', () => tickFlows(app));
      await job('sending', () => tickSender(app));
      await job('clean-up', () => { pruneBodies(app); pruneReplies(app); });
      await job('backup', () => tickBackup(app, { background: true }));
      await job('shopify', () => tickShopify(app));
      tickHosted(app).catch((e) => app.log('hosted check failed', e.message));
    } catch (e) {
      app.log('worker tick failed', e.stack || e.message);
    } finally {
      ticking = false;
    }
  };

  return {
    app, server, tick,
    start() {
      const stuck = recoverInterrupted(app);
      if (stuck.retried) app.log(`${stuck.retried} email(s) were interrupted mid-send last time and are being sent again (Resend drops a repeat).`);
      if (stuck.failed) app.log(`${stuck.failed} message(s) were interrupted mid-send last time and were not retried.`);
      timer = setInterval(tick, cfg.tickMs);
      return new Promise((resolve) => server.listen(cfg.port, cfg.host, () => resolve(server.address())));
    },
    async stop() {
      clearInterval(timer);
      app.stopping = true;
      // Let a send that is already on the wire finish and be recorded, so a restart never marks a delivered message as failed.
      for (let i = 0; ticking && i < 250; i++) await new Promise((r) => setTimeout(r, 100));
      server.closeIdleConnections?.();
      await new Promise((resolve) => { server.close(resolve); setTimeout(resolve, 3000).unref(); });
      if (!overrides.db) db.close();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* no .env file, which is fine */ }
  const cfg = loadConfig();
  const instance = createApp(cfg);
  instance.server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`Port ${cfg.port} is already in use. Another copy may be running. Stop it, or start this one on another port: PORT=4456 node server/index.js`);
    else console.error(e.message);
    process.exit(1);
  });
  instance.start().then(() => {
    console.log(`Own Your Email is running at ${cfg.publicUrl}  (data: ${cfg.dataDir})`);
    if (cfg.isLocal) console.log('Running locally: brands stay in test mode until PUBLIC_URL points at a public address.');
  });
  const bye = () => instance.stop().finally(() => process.exit(0));
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}
