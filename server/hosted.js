// Hosted sign-up: someone pays through a Stripe payment link and gets their own login straight away, with no one
// setting it up by hand. Nothing here exists unless STRIPE_SECRET_KEY is set; a self-hosted copy behaves exactly as before.
//
// How it fits together:
//   /start?plan=month      sends the visitor to the payment link, or to a "we are full" page once every seat is taken.
//   /start/done?session_id Stripe sends the buyer back here. The payment is checked with Stripe, then the buyer lands on
//                          the ordinary "make your login" page through a one-time invite.
//   every few hours        each subscription is checked; a cancelled or unpaid one is signed out and its brands stop sending.
import { fail } from './http.js';
import { rand, sha } from './crypto.js';

const DAY = 86400e3;
const CHECK_EVERY = 6 * 3600e3;
const GOOD = new Set(['active', 'trialing', 'past_due']); // past_due: Stripe is still retrying the card
const ENDED = new Set(['canceled', 'unpaid', 'incomplete_expired', 'paused']);
const SESSION_RE = /^cs_(live|test)_[A-Za-z0-9]{10,250}$/;

const whole = (v, fallback, min, max) => { const n = Math.floor(Number(v)); return v === undefined || v === '' || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n)); };
const payLink = (v) => { const s = String(v || '').trim(); return /^https:\/\/buy\.stripe\.com\/[\w-]+$/.test(s) ? s : ''; };

export function hostedConfig(env) {
  const key = String(env.STRIPE_SECRET_KEY || '').trim();
  if (!key) return null;
  return {
    key,
    links: { month: payLink(env.HOSTED_LINK_MONTH), year: payLink(env.HOSTED_LINK_YEAR) },
    // Only payments made through these payment links open an account: the same Stripe account may sell other things.
    plinks: String(env.HOSTED_PLINK_IDS || '').split(',').map((s) => s.trim()).filter((s) => /^plink_\w+$/.test(s)),
    maxAccounts: whole(env.HOSTED_MAX_ACCOUNTS, 25, 0, 100000),
    brandLimit: whole(env.HOSTED_BRAND_LIMIT, 3, 1, 50),
  };
}

export const hostedOn = (app) => !!app.cfg.hosted?.key && app.cfg.hosted.plinks.length > 0;
// Sign-up opens only once the install has its owner: the first login made must never be a customer's.
const signUpOpen = (app) => hostedOn(app) && !!app.db.get(`SELECT 1 AS x FROM users WHERE role = 'owner'`);
const apiBase = (app) => String(app.cfg.hosted.api || 'https://api.stripe.com').replace(/\/+$/, '');

async function stripe(app, path) {
  let res;
  try {
    res = await fetch(apiBase(app) + path, { headers: { Authorization: `Bearer ${app.cfg.hosted.key}` }, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw Object.assign(new Error('Could not reach the payment service. Try again in a minute.'), { status: 502, cause: e });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`the payment service said no (${res.status})`), { status: res.status === 404 ? 404 : 502, upstream: true });
  if (!data || typeof data.id !== 'string' || !data.id) throw Object.assign(new Error('the payment service sent an answer that could not be read'), { status: 502, upstream: true });
  return data;
}

// Seats in use: everyone who has paid and has not been cancelled.
export const seatsTaken = (app) => app.db.get(`SELECT COUNT(*) AS n FROM hosted_accounts WHERE status != 'suspended'`).n;
export const seatsOpen = (app) => signUpOpen(app) && seatsTaken(app) < app.cfg.hosted.maxAccounts;

// The hosted account behind a login, if it has one.
export const hostedFor = (app, userId) => app.db.get('SELECT * FROM hosted_accounts WHERE user_id = ?', userId) || null;
export const isHostedCustomer = (app, user) => !!user && hostedFor(app, user.user_id)?.status === 'active';
export const isSuspended = (app, userId) => hostedFor(app, userId)?.status === 'suspended';

// The brands a customer made themselves. A brand the owner merely shared with them is not theirs.
export const ownsBrand = (app, user, brandId) => {
  const a = user && hostedFor(app, user.user_id);
  return a?.status === 'active' && !!app.db.get('SELECT 1 AS x FROM hosted_brands WHERE brand_id = ? AND account_id = ?', brandId, a.id);
};
export function ownBrand(app, user, brandId) {
  const a = user && user.role !== 'owner' && hostedFor(app, user.user_id);
  if (a) app.db.run('INSERT OR IGNORE INTO hosted_brands(brand_id, account_id) VALUES(?,?)', brandId, a.id);
}
// A brand whose plan has ended: its website keys stop working too.
export const brandSuspended = (app, brandId) => !!app.db.get(`SELECT 1 AS x FROM hosted_brands b JOIN hosted_accounts h ON h.id = b.account_id WHERE b.brand_id = ? AND h.status = 'suspended'`, brandId);

// A paying customer runs their own brands, up to the plan's number.
export function canAddBrand(app, user) {
  if (!user) return false;
  if (user.role === 'owner') return true;
  const a = hostedFor(app, user.user_id);
  if (a?.status !== 'active') return false;
  return app.db.get('SELECT COUNT(*) AS n FROM hosted_brands WHERE account_id = ?', a.id).n < (app.cfg.hosted?.brandLimit ?? 0);
}

// Called when an invite is used: ties the new login to the payment that made the invite.
// Returns false when the plan ended before the buyer finished signing up, so the invite must not make a login.
export function claimHosted(app, inviteId, userId) {
  const a = app.db.get('SELECT * FROM hosted_accounts WHERE invite_id = ?', inviteId);
  if (!a) return true; // an ordinary invite
  if (a.status !== 'paid' || a.claimed_at) return false;
  app.db.run(`UPDATE hosted_accounts SET user_id = ?, status = 'active', invite_id = NULL, claimed_at = ? WHERE id = ?`, userId, app.now(), a.id);
  return true;
}

// Paying again brings the login and keys back. Brands stay in test mode until the customer presses Go live, because
// going live has its own checks (practice runs are ended first) that a silent switch would skip.
// Stops everything a cancelled account could still do: its sessions end and its brands go back to test mode, so no
// automation keeps mailing on a plan nobody is paying for. Nothing is deleted; paying again brings it all back.
function suspend(app, account, why) {
  const { db } = app;
  db.tx(() => {
    db.run(`UPDATE hosted_accounts SET status = 'suspended', checked_at = ? WHERE id = ?`, app.now(), account.id);
    if (account.invite_id) db.run('DELETE FROM invites WHERE id = ? AND used_at IS NULL', account.invite_id);
    if (account.user_id) db.run('DELETE FROM sessions WHERE user_id = ?', account.user_id);
    // Every brand this customer made, whoever else has been given access to it.
    for (const b of db.all('SELECT brand_id FROM hosted_brands WHERE account_id = ?', account.id)) {
      db.run('UPDATE brands SET live = 0 WHERE id = ?', b.brand_id);
      db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', b.brand_id, 'hosted.suspended', why, app.now());
    }
  });
  app.log('hosted account suspended', `account ${account.id}`, why);
}

function resume(app, account) {
  // Back to where it was: a buyer who never made their login can make it now.
  app.db.run(`UPDATE hosted_accounts SET status = CASE WHEN claimed_at IS NULL THEN 'paid' ELSE 'active' END, checked_at = ? WHERE id = ?`, app.now(), account.id);
  app.log('hosted account active again', `account ${account.id}`);
}

// Looks at a few subscriptions each time it runs, oldest check first. A payment service that is down changes nothing:
// an account is only suspended when Stripe plainly says the subscription has ended.
export async function tickHosted(app) {
  if (!hostedOn(app) || app._hostedBusy) return;
  if (app._hostedNext && app.now() < app._hostedNext) return;
  app._hostedBusy = true;
  try {
    const due = app.db.all(`SELECT * FROM hosted_accounts WHERE subscription_id != '' AND (checked_at IS NULL OR checked_at <= ?) ORDER BY checked_at IS NOT NULL, checked_at LIMIT 20`, app.now() - CHECK_EVERY);
    for (const a of due) {
      let sub;
      try { sub = await stripe(app, `/v1/subscriptions/${encodeURIComponent(a.subscription_id)}`); }
      catch (e) {
        // Try this one again in half an hour and carry on with the others. Being unreachable never suspends anyone.
        app.db.run('UPDATE hosted_accounts SET checked_at = ? WHERE id = ?', app.now() - CHECK_EVERY + 30 * 60e3, a.id);
        app.log('hosted check skipped', `account ${a.id}`, e.message);
        continue;
      }
      const status = String(sub.status || '');
      if (ENDED.has(status) && a.status !== 'suspended') suspend(app, a, `subscription ${status}`);
      else if (GOOD.has(status) && a.status === 'suspended') resume(app, a);
      else app.db.run('UPDATE hosted_accounts SET checked_at = ? WHERE id = ?', GOOD.has(status) || ENDED.has(status) ? app.now() : app.now() - CHECK_EVERY + 30 * 60e3, a.id);
    }
    app._hostedNext = app.now() + (due.length === 20 ? 60e3 : 15 * 60e3);
  } finally {
    app._hostedBusy = false;
  }
}

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} · Own Your Email</title>
<style>body{font:17px/1.5 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.25rem;color:#16130c;background:#fffdf5}h1{font-size:1.6rem}a{color:#16130c}</style></head><body><h1>${title}</h1>${body}</body></html>`;

export function hostedRoutes(r, app, { sendHtml }) {
  const { db } = app;
  const off = () => fail(404, 'Not found.');

  // The landing page asks this to decide between "Start" buttons and "Email me to start".
  r.get('/api/hosted', () => {
    if (!hostedOn(app)) return { on: false };
    const open = seatsOpen(app);
    return { on: true, open, plans: { month: open && !!app.cfg.hosted.links.month, year: open && !!app.cfg.hosted.links.year } };
  }, { public: true, limit: [600, 60e3] });

  r.get('/start', ({ query, res }) => {
    if (!signUpOpen(app)) off();
    const link = app.cfg.hosted.links[query.get('plan') === 'year' ? 'year' : 'month'];
    if (!link) off();
    if (!seatsOpen(app)) {
      sendHtml(res, 200, page('Every seat is taken right now', `<p>Hosted accounts are opened in small groups so each one gets proper help. The next group opens soon.</p><p>Email <a href="mailto:hello@ownyouremail.io?subject=Waitlist">hello@ownyouremail.io</a> and you will hear the day a seat opens. You have not been charged.</p><p><a href="/welcome">Back to the site</a></p>`));
      return null;
    }
    res.writeHead(302, { Location: link, 'Cache-Control': 'no-store' });
    res.end();
    return null;
  }, { public: true, limit: [120, 60e3] });

  // Stripe sends the buyer back here with the id of their checkout. The id is long and random, and it only opens an
  // account when Stripe confirms it was paid through one of our own payment links.
  r.get('/start/done', async ({ query, res }) => {
    if (!signUpOpen(app)) off();
    const sid = String(query.get('session_id') || '');
    if (!SESSION_RE.test(sid)) fail(400, 'That link is not complete. Open the link from your payment confirmation again.');
    const toApp = (hash = '') => { res.writeHead(302, { Location: `/?signin${hash}`, 'Cache-Control': 'no-store' }); res.end(); return null; };
    let account = db.get('SELECT * FROM hosted_accounts WHERE session_id = ?', sid);
    // A payment makes one login, ever. Once used (even if that login was later removed) the link only leads to sign-in.
    if (account?.claimed_at) return toApp();
    if (account?.status === 'suspended') fail(402, 'This plan has ended. Email hello@ownyouremail.io to start it again.');
    if (!account) {
      const s = await stripe(app, `/v1/checkout/sessions/${encodeURIComponent(sid)}`).catch((e) => { if (e.status === 404) fail(404, 'We could not find that payment.'); throw e; });
      const paid = s.status === 'complete' && ['paid', 'no_payment_required'].includes(s.payment_status);
      if (!paid || !app.cfg.hosted.plinks.includes(String(s.payment_link || ''))) fail(402, 'That payment has not gone through. If you were charged, email hello@ownyouremail.io.');
      const sub = typeof s.subscription === 'string' ? s.subscription : String(s.subscription?.id || '');
      // Every hosted plan is a subscription: without one there would be nothing to check when it ends.
      if (!sub) fail(402, 'That payment is not for a hosted plan. If you were charged, email hello@ownyouremail.io.');
      // The checkout says it was paid once; the subscription says whether the plan is still running today.
      const live = await stripe(app, `/v1/subscriptions/${encodeURIComponent(sub)}`);
      if (!GOOD.has(String(live.status || ''))) fail(402, 'This plan has ended. Email hello@ownyouremail.io to start it again.');
      const customer = typeof s.customer === 'string' ? s.customer : String(s.customer?.id || '');
      db.run(`INSERT OR IGNORE INTO hosted_accounts(session_id, customer_id, subscription_id, name, status, created_at) VALUES(?,?,?,?,'paid',?)`,
        sid, customer, sub, String(s.customer_details?.name || '').slice(0, 80), app.now());
      account = db.get('SELECT * FROM hosted_accounts WHERE session_id = ?', sid);
      app.log('hosted account paid', `account ${account.id}`);
    }
    if (account.claimed_at) return toApp();
    // A fresh one-time invite each visit; the one before it stops working.
    const token = rand(24);
    db.tx(() => {
      if (account.invite_id) db.run('DELETE FROM invites WHERE id = ? AND used_at IS NULL', account.invite_id);
      const inviteId = db.insert(`INSERT INTO invites(token_hash, kind, user_id, name, all_brands, brands, created_by, expires_at, created_at) VALUES(?,'join',NULL,?,0,'[]',NULL,?,?)`,
        sha(token), account.name || '', app.now() + 7 * DAY, app.now());
      db.run('UPDATE hosted_accounts SET invite_id = ? WHERE id = ?', inviteId, account.id);
    });
    return toApp(`#/join/${token}`);
  }, { public: true, limit: [20, 15 * 60e3] });

  // The owner's view: who is on the hosted plan.
  r.get('/api/admin/hosted', () => ({
    on: hostedOn(app), seats: hostedOn(app) ? { taken: seatsTaken(app), max: app.cfg.hosted.maxAccounts } : null,
    accounts: db.all(`SELECT h.id, h.status, h.name, h.created_at, h.checked_at, u.email,
      (SELECT COUNT(*) FROM hosted_brands b WHERE b.account_id = h.id) AS brands FROM hosted_accounts h LEFT JOIN users u ON u.id = h.user_id ORDER BY h.id DESC`),
  }), { owner: true });
}
