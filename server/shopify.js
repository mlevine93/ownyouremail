// Shopify sync: a shop's customers come in as people, and its orders and checkouts come in as events
// ("Placed Order", "Started Checkout"), so the usual automations (abandoned checkout, thank-you, win-back) just work.
//
// How a shop connects (Shopify's rules since 2026): the shop owner makes an app for their own store in Shopify's
// Dev Dashboard, with custom distribution, and pastes its Client ID and secret here. We then ask Shopify for an
// offline token through the authorization code grant. Tokens expire after an hour and are refreshed with a
// refresh token, which itself lasts 90 days and is replaced on every refresh.
import crypto from 'node:crypto';
import { fail } from './http.js';
import { parse } from './db.js';
import { rand } from './crypto.js';
import { upsertProfile, addToList, trackEvent, normEmail, validEmail, unsubscribe } from './audience.js';
import { saveProduct, linesOf } from './products.js';
import { restocked } from './restock.js';

export const API_VERSION = '2026-10';
export const SCOPES = 'read_customers,read_orders,read_products';
const TOPICS = ['CUSTOMERS_CREATE', 'CUSTOMERS_UPDATE', 'CUSTOMERS_EMAIL_MARKETING_CONSENT_UPDATE', 'ORDERS_CREATE', 'CHECKOUTS_CREATE', 'CHECKOUTS_UPDATE', 'APP_UNINSTALLED'];
// Product updates need the products scope. A store connected before it was asked for keeps working without them.
const PRODUCT_TOPICS = ['PRODUCTS_CREATE', 'PRODUCTS_UPDATE', 'PRODUCTS_DELETE', 'VARIANTS_IN_STOCK'];
export const hasProductScope = (scope) => String(scope || '').split(',').map((s) => s.trim()).some((s) => s === 'read_products' || s === 'write_products');
const LIST_NAME = 'Shopify customers';
const STATE_MS = 15 * 60e3;
const PAGE = 100;

// "my-shop", "my-shop.myshopify.com", "https://my-shop.myshopify.com/admin" or "admin.shopify.com/store/my-shop" -> "my-shop.myshopify.com".
export function cleanShop(input) {
  let s = String(input || '').trim().toLowerCase().replace(/^https?:\/\//, '');
  const admin = /^admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)/.exec(s);
  if (admin) s = admin[1];
  s = s.replace(/[/?#].*$/, '');
  if (/^[a-z0-9][a-z0-9-]*$/.test(s)) s += '.myshopify.com';
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(s) ? s : '';
}

const base = (app, shop) => (app.cfg.shopifyBase ? String(app.cfg.shopifyBase).replace(/\/+$/, '') : `https://${shop}`);
export const callbackUrl = (app) => `${app.cfg.publicUrl}/shopify/callback`;
export const startUrl = (app) => `${app.cfg.publicUrl}/shopify/start`;
export const hookUrl = (app, brand) => `${app.cfg.publicUrl}/hooks/shopify/${brand.public_key}`;

const row = (app, brandId) => app.db.get('SELECT * FROM shopify_stores WHERE brand_id = ?', brandId);
const conf = (app, r) => (r ? app.secrets.decrypt(r.config) : {});
const saveConf = (app, brandId, c) => app.db.run('UPDATE shopify_stores SET config = ?, updated_at = ? WHERE brand_id = ?', app.secrets.encrypt(c), app.now(), brandId);
const setSync = (app, brandId, patch) => {
  const cur = parse(row(app, brandId)?.sync, {});
  app.db.run('UPDATE shopify_stores SET sync = ?, updated_at = ? WHERE brand_id = ?', JSON.stringify({ ...cur, ...patch }), app.now(), brandId);
};
const setError = (app, brandId, error, status) => app.db.run(
  `UPDATE shopify_stores SET error = ?, status = COALESCE(?, status), updated_at = ? WHERE brand_id = ?`, String(error || '').slice(0, 500), status || null, app.now(), brandId);

// A connection is one store plus one saved app; `gen` changes whenever the owner saves a different pair.
const sameConnection = (app, brandId, shop, gen) => { const r = row(app, brandId); return !!r && r.shop === shop && (conf(app, r).gen || '') === (gen || ''); };
// Work belongs to one connection: the busy flag is per connection, so a replaced store's import never blocks the new one.
const busyKey = (app, brandId) => `${brandId}:${conf(app, row(app, brandId)).gen || ''}`;
const isBusy = (app, brandId) => !!app._shopifyBusy?.has(busyKey(app, brandId));
const same = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Shopify signs the query string it sends to the app: every parameter except hmac, sorted, as key=value joined by &, hex HMAC-SHA256.
export function queryHmacOk(query, secret) {
  const entries = [...query.entries()].filter(([k]) => k !== 'hmac' && k !== 'signature').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const msg = entries.map(([k, v]) => `${k}=${v}`).join('&');
  const want = crypto.createHmac('sha256', String(secret)).update(msg).digest('hex');
  return !!secret && same(want, String(query.get('hmac') || '').toLowerCase());
}
// Webhooks: base64 HMAC-SHA256 of the raw body, keyed with the app's client secret.
export function webhookHmacOk(raw, header, secret) {
  if (!secret || !header) return false;
  const want = crypto.createHmac('sha256', String(secret)).update(raw).digest('base64');
  return same(want, String(header));
}

async function post(url, form) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(20000) });
  } catch (e) { throw Object.assign(new Error('Could not reach Shopify. Try again in a minute.'), { status: 502, cause: e }); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(String(data.error_description || data.error || data.errors || `Shopify said no (${res.status})`)), { status: res.status, upstream: true });
  return data;
}

const tokenFields = (app, d) => ({
  access_token: String(d.access_token || ''),
  access_expires_at: d.expires_in ? app.now() + Number(d.expires_in) * 1000 : null,
  refresh_token: d.refresh_token ? String(d.refresh_token) : '',
  refresh_expires_at: d.refresh_token_expires_in ? app.now() + Number(d.refresh_token_expires_in) * 1000 : null,
  scope: String(d.scope || ''),
});

// A token that is good for at least two more minutes. Refreshes are one at a time per brand, because each one
// replaces the refresh token: two at once would leave one of them holding a token that no longer works.
export async function accessToken(app, brandId, { force = false, shop, gen } = {}) {
  app._shopifyRefresh ||= new Map();
  if (app._shopifyRefresh.has(brandId)) await app._shopifyRefresh.get(brandId).catch(() => {});
  const r = row(app, brandId);
  const c = conf(app, r);
  // Work started for one connection never renews (or breaks) the one that replaced it.
  if (shop && !sameConnection(app, brandId, shop, gen)) fail(409, 'The Shopify connection changed. Try again.');
  if (!r || !c.access_token) fail(409, 'Shopify is not connected for this brand.');
  const fresh = !c.access_expires_at || c.access_expires_at - app.now() > 120e3;
  if (fresh && !force) return c.access_token;
  if (!c.refresh_token) { setError(app, brandId, 'The Shopify connection has expired. Connect again.', 'error'); fail(409, 'The Shopify connection has expired. Connect again.'); }
  const job = (async () => {
    try {
      const d = await post(`${base(app, r.shop)}/admin/oauth/access_token`, { client_id: c.client_id, client_secret: c.client_secret, grant_type: 'refresh_token', refresh_token: c.refresh_token });
      // The owner may have replaced the connection while this was on the wire: never write old-store tokens into a new one.
      if (!sameConnection(app, brandId, r.shop, c.gen)) fail(409, 'The Shopify connection changed. Try again.');
      saveConf(app, brandId, { ...conf(app, row(app, brandId)), ...tokenFields(app, d) });
      return d.access_token;
    } catch (e) {
      if (e.upstream && (e.status === 400 || e.status === 401) && sameConnection(app, brandId, r.shop, c.gen)) setError(app, brandId, 'Shopify would not renew the connection. Connect again.', 'error');
      throw e;
    }
  })();
  app._shopifyRefresh.set(brandId, job);
  try { return await job; } finally { app._shopifyRefresh.delete(brandId); }
}

// One Admin API GraphQL call. Waits and retries when Shopify says the shop's query budget is used up.
export async function gql(app, brandId, query, variables = {}, pin = null) {
  const first = pin ? { shop: pin.shop } : row(app, brandId);
  if (!first) fail(409, 'Shopify is not connected for this brand.');
  const gen = pin ? pin.gen : conf(app, first).gen;
  for (let attempt = 0; attempt < 6; attempt++) {
    // The owner may swap the store while this waits: never send one store's work to another.
    if (!sameConnection(app, brandId, first.shop, gen)) fail(409, 'The Shopify connection changed. Try again.');
    const r = row(app, brandId);
    const token = await accessToken(app, brandId, { shop: first.shop, gen });
    if (!sameConnection(app, brandId, first.shop, gen)) fail(409, 'The Shopify connection changed. Try again.');
    let res;
    try {
      res = await fetch(`${base(app, r.shop)}/admin/api/${API_VERSION}/graphql.json`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30000),
      });
    } catch (e) { throw Object.assign(new Error('Could not reach Shopify. Try again in a minute.'), { status: 502, cause: e }); }
    if (res.status === 401) { await accessToken(app, brandId, { force: true, shop: first.shop, gen }); continue; }
    const data = await res.json().catch(() => ({}));
    if (res.status === 429 || data.errors?.some?.((e) => e.extensions?.code === 'THROTTLED')) { await new Promise((ok) => setTimeout(ok, app.cfg.shopifyWaitMs ?? 2000)); continue; }
    if (!res.ok || data.errors) throw Object.assign(new Error('Shopify said: ' + String((Array.isArray(data.errors) ? data.errors.map((e) => e.message).join('; ') : data.errors) || res.status).slice(0, 300)), { status: 502, upstream: true });
    return data.data;
  }
  throw Object.assign(new Error('Shopify is busy. Try again in a few minutes.'), { status: 503 });
}

function ensureList(app, brandId) {
  const r = row(app, brandId);
  if (r?.list_id && app.db.get('SELECT 1 AS x FROM lists WHERE id = ? AND brand_id = ?', r.list_id, brandId)) return r.list_id;
  const found = app.db.get('SELECT id FROM lists WHERE brand_id = ? AND name = ? COLLATE NOCASE', brandId, LIST_NAME);
  const id = found?.id || app.db.insert('INSERT INTO lists(brand_id, name, description, created_at) VALUES(?,?,?,?)', brandId, LIST_NAME, 'Everyone with an account at your Shopify store. Kept up to date by Shopify sync.', app.now());
  app.db.run('UPDATE shopify_stores SET list_id = ? WHERE brand_id = ?', id, brandId);
  return id;
}

// ---- turning Shopify data into people ----
// Shopify's word for email consent -> ours. Only Shopify's own yes or no changes anything; anything else leaves what we have.
const consentFrom = (state) => {
  const s = String(state || '').toLowerCase();
  return s === 'subscribed' ? 'subscribed' : s === 'unsubscribed' ? 'unsubscribed' : null;
};
const money = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
const itemsOf = (lines) => (Array.isArray(lines) ? lines : []).slice(0, 20);
const itemCount = (lines) => (Array.isArray(lines) ? lines : []).reduce((n, l) => n + (Number(l?.quantity) || 0), 0);
// Shopify sends no recovery link while a checkout is still open, so reminders link to the store's cart instead,
// refilled with the same items (a Shopify cart permalink: /cart/<variant id>:<quantity>,...). If any line can't be
// written that way, or would lose something a permalink can't carry (personalization, a subscription plan), or the
// link would pass Shopify's 2,048-byte limit, it is the plain cart page.
const cartBase = (shop) => (shop ? `https://${shop}/cart` : '');
const cartLink = (shop, lines) => {
  const base = cartBase(shop);
  if (!base) return '';
  const all = Array.isArray(lines) ? lines : [];
  const extras = (v) => (Array.isArray(v) ? v.length > 0 : !!v && typeof v === 'object' ? Object.keys(v).length > 0 : !!v);
  const plain = (l) => !extras(l?.properties) && !l?.selling_plan_id && !extras(l?.selling_plan) && !extras(l?.selling_plan_allocation);
  const parts = all.map((l) => (plain(l) && /^\d+$/.test(String(l?.variant_id ?? '')) && /^[1-9]\d*$/.test(String(l?.quantity ?? '')) ? `${l.variant_id}:${l.quantity}` : null));
  const url = parts.length && parts.every(Boolean) ? `${base}/${parts.join(',')}` : base;
  return url.length <= 2048 ? url : base;
};
const itemSummary = (lines) => itemsOf(lines).map((l) => `${Number(l.quantity) > 1 ? l.quantity + ' x ' : ''}${String(l.title || l.name || '').slice(0, 80)}`).filter(Boolean).join(', ').slice(0, 500);

function person(app, brandId, { email, first_name, last_name, consent, accepts, props }, source) {
  const e = normEmail(email);
  if (!validEmail(e)) return null;
  // Shopify's own consent state wins over the checkout tick box: "pending" (double opt-in not finished) is not a yes.
  const status = consent ? consentFrom(consent) : accepts === true ? 'subscribed' : null;
  // The same Shopify customer under a new email: move the record, so the old address does not stay subscribed on its own.
  const cid = props?.shopify_customer_id;
  if (cid) {
    const old = app.db.get(`SELECT * FROM profiles WHERE brand_id = ? AND json_extract(props, '$.shopify_customer_id') = ? AND email != ?`, brandId, String(cid), e);
    if (old) {
      if (!app.db.get('SELECT 1 AS x FROM profiles WHERE brand_id = ? AND email = ?', brandId, e)) {
        app.db.run('UPDATE profiles SET email = ?, updated_at = ? WHERE id = ?', e, app.now(), old.id);
        // A yes for the old address is not a yes for the new one: unless Shopify says the new address is subscribed,
        // the moved record starts at "none" (an unsubscribe below still applies as usual).
        if (old.status === 'subscribed' && status !== 'subscribed') app.db.run(`UPDATE profiles SET status = 'none', consent_source = '', consent_at = NULL, updated_at = ? WHERE id = ?`, app.now(), old.id);
      } else {
        // The new address already has its own record: the Shopify customer id moves there, so one customer is one record.
        app.db.run(`UPDATE profiles SET props = json_remove(props, '$.shopify_customer_id'), updated_at = ? WHERE id = ?`, app.now(), old.id);
        if (status === 'unsubscribed' && old.status === 'subscribed') unsubscribe(app, old, 'Shopify');
      }
    }
  }
  const prof = upsertProfile(app, brandId, { email: e, first_name, last_name, props }, { status, source }).profile;
  // Order and checkout updates no longer carry the customer's consent, so the tick box is the only signal there. When
  // Shopify itself later says "pending" or "not subscribed" (double opt-in not finished), a yes that came only from
  // that tick box is taken back. A yes from any other source (a signup form, an import) is left alone.
  const st = String(consent || '').toLowerCase();
  if (prof && consent && !consentFrom(consent) && st !== 'invalid' && prof.status === 'subscribed' && prof.consent_source === 'Shopify checkout') {
    app.db.run(`UPDATE profiles SET status = 'none', consent_source = '', consent_at = NULL, updated_at = ? WHERE id = ?`, app.now(), prof.id);
    return app.db.get('SELECT * FROM profiles WHERE id = ?', prof.id);
  }
  return prof;
}

const customerProps = (c) => {
  const p = { shopify_customer_id: c.id != null ? String(c.id).replace(/^gid:\/\/shopify\/Customer\//, '') : undefined };
  const orders = c.numberOfOrders ?? c.orders_count;
  if (orders != null && Number.isFinite(Number(orders))) p.orders_count = Number(orders);
  const spent = money(c.amountSpent?.amount ?? c.total_spent);
  if (spent != null) p.total_spent = spent;
  const tags = Array.isArray(c.tags) ? c.tags.join(', ') : c.tags;
  if (tags) p.shopify_tags = String(tags).slice(0, 500);
  return p;
};

// An order or checkout names an email and, separately, a customer. The customer's consent and id only count when
// both are the same address; otherwise the buyer typed another email and only the checkout tick box applies.
const buyer = (email, c, accepts) => {
  const same = !!c?.email && normEmail(c.email) === normEmail(email);
  return { consent: same ? c.email_marketing_consent?.state : undefined, accepts, props: same && c.id ? customerProps(c) : {} };
};

// A webhook, already checked. Returns what it did, for the log.
export function applyWebhook(app, brandId, topic, p) {
  const src = 'Shopify';
  const listId = ensureList(app, brandId);
  if (topic === 'customers/create' || topic === 'customers/update') {
    const prof = person(app, brandId, {
      email: p.email || p.default_email_address?.email_address, first_name: p.first_name, last_name: p.last_name,
      consent: p.email_marketing_consent?.state ?? p.default_email_address?.marketing_state, props: customerProps(p),
    }, src);
    if (!prof) return 'no email';
    addToList(app, brandId, listId, prof.id, { source: 'Shopify' });
    return 'customer';
  }
  if (topic === 'customers_email_marketing_consent/update' || topic === 'customers/email_marketing_consent_update') {
    const prof = person(app, brandId, { email: p.email_address || p.email, consent: p.email_marketing_consent?.state || 'none', props: p.customer_id != null ? { shopify_customer_id: String(p.customer_id) } : {} }, src);
    return prof ? 'consent' : 'no email';
  }
  if (topic === 'orders/create') {
    const c = p.customer || {};
    const email = p.email || p.contact_email || c.email;
    const prof = person(app, brandId, {
      email, first_name: c.first_name || p.billing_address?.first_name, last_name: c.last_name || p.billing_address?.last_name, ...buyer(email, c, p.buyer_accepts_marketing),
    }, 'Shopify checkout');
    if (!prof) return 'no email';
    addToList(app, brandId, listId, prof.id, { source: 'Shopify' });
    const ts = Date.parse(p.created_at);
    trackEvent(app, brandId, prof.id, {
      name: 'Placed Order', value: money(p.total_price), ts: Number.isFinite(ts) ? ts : null, dedupe_key: 'shopify:order:' + String(p.id),
      props: { order_id: String(p.id), checkout_token: String(p.checkout_token || ''), order_number: String(p.name || p.order_number || ''), total: money(p.total_price), currency: String(p.currency || ''),
        items: itemSummary(p.line_items), item_count: itemCount(p.line_items), lines: linesOf(p.line_items), source: 'shopify' },
    });
    if (p.checkout_token) {
      const started = app.db.get(`SELECT profile_id, ts FROM events WHERE brand_id = ? AND dedupe_key = ?`, brandId, 'shopify:checkout:' + String(p.checkout_token));
      if (started && started.profile_id !== prof.id) {
        app.db.run(`UPDATE flow_runs SET status = 'exited', finished_at = ?, next_at = NULL, exit_reason = 'did "Placed Order"' WHERE status = 'active' AND brand_id = ? AND profile_id = ? AND started_at >= ?
          AND flow_id IN (SELECT id FROM flows WHERE brand_id = ? AND exit_event = 'Placed Order')`, app.now(), brandId, started.profile_id, started.ts - 60e3, brandId);
      }
    }
    return 'order';
  }
  if (topic === 'checkouts/create' || topic === 'checkouts/update') {
    if (p.completed_at) {
      // Paid. The order itself may arrive late (Shopify retries for two days), so the reminder stops here as well.
      const tok = String(p.token || p.id || '');
      // Remembered, so a start or update for this checkout that arrives late does not begin a reminder after payment.
      if (tok) app.db.run('INSERT OR IGNORE INTO shopify_seen(id, ts) VALUES(?,?)', `${brandId}:paid:${tok}`, app.now());
      const started = tok && app.db.get(`SELECT profile_id, ts FROM events WHERE brand_id = ? AND dedupe_key = ?`, brandId, 'shopify:checkout:' + tok);
      if (started) {
        // A run that already queued its last email counts as done while that email waits in the outbox, so those are stopped too.
        // Only the reminder this checkout started (it begins when the checkout is first seen), not one for a later cart.
        const runs = app.db.all(`SELECT id, status FROM flow_runs WHERE status IN ('active', 'done') AND brand_id = ? AND profile_id = ? AND started_at BETWEEN ? AND ?
          AND flow_id IN (SELECT id FROM flows WHERE brand_id = ? AND exit_event = 'Placed Order')`, brandId, started.profile_id, started.ts - 60e3, started.ts + 10 * 60e3, brandId);
        for (const r of runs) {
          if (r.status === 'active') app.db.run(`UPDATE flow_runs SET status = 'exited', finished_at = ?, next_at = NULL, exit_reason = 'checked out' WHERE id = ?`, app.now(), r.id);
          app.db.run(`UPDATE messages SET status = 'skipped', reason = 'checked out' WHERE run_id = ? AND status = 'queued'`, r.id);
        }
      }
      return 'completed';
    }
    const c = p.customer || {};
    const email = p.email || c.email;
    // The shipping name may be a gift's recipient, so it is used only for someone we have no name for yet.
    const own = c.first_name || p.billing_address?.first_name;
    const named = !own && validEmail(normEmail(email)) && app.db.get(`SELECT 1 AS x FROM profiles WHERE brand_id = ? AND email = ? AND first_name != ''`, brandId, normEmail(email));
    const ship = !own && !named ? p.shipping_address : null;
    const prof = person(app, brandId, {
      email, first_name: own || ship?.first_name,
      last_name: own ? c.last_name || p.billing_address?.last_name : ship?.last_name, ...buyer(email, c, p.buyer_accepts_marketing),
    }, 'Shopify checkout');
    // Which fields this update carried (yes/no only, never the values), so a store's real payloads can be checked in the logs.
    app.log?.('shopify checkout update', JSON.stringify({ brand: brandId, url: !!p.abandoned_checkout_url, name: !!(own || p.shipping_address?.first_name), accepts: typeof p.buyer_accepts_marketing === 'boolean' ? p.buyer_accepts_marketing : 'missing', customer: !!p.customer }));
    if (!prof) return 'no email yet';
    // Shopify does not promise delivery order: a checkout that arrives after its own order (or after any order placed
    // since it began) is not a cart left behind.
    const token = String(p.token || p.id);
    const began = Date.parse(p.created_at);
    // The order may carry a different email than the checkout, so its token is matched across the whole brand.
    if (app.db.get(`SELECT 1 AS x FROM events WHERE brand_id = ? AND name = 'Placed Order' AND json_extract(props, '$.checkout_token') = ?`, brandId, token)
      || app.db.get(`SELECT 1 AS x FROM events WHERE brand_id = ? AND profile_id = ? AND name = 'Placed Order' AND ts >= ?`, brandId, prof.id, Number.isFinite(began) ? began : app.now() - 3600e3)
      || app.db.get('SELECT 1 AS x FROM shopify_seen WHERE id = ?', `${brandId}:paid:${token}`)) return 'already ordered';
    // One "Started Checkout" per checkout, whenever it first has an email (often an update, not the create).
    const key = 'shopify:checkout:' + token;
    const shop = row(app, brandId)?.shop || '';
    const fallback = (u) => !!cartBase(shop) && (u === cartBase(shop) || String(u).startsWith(cartBase(shop) + '/'));
    const props = { checkout_url: String(p.abandoned_checkout_url || '') || cartLink(shop, p.line_items), total: money(p.total_price), currency: String(p.currency || ''),
      items: itemSummary(p.line_items), item_count: itemCount(p.line_items), lines: linesOf(p.line_items), source: 'shopify', cart_at: Date.parse(p.updated_at) || 0 };
    const res = trackEvent(app, brandId, prof.id, { name: 'Started Checkout', value: money(p.total_price), dedupe_key: key, props });
    if (res.recorded) return 'checkout';
    // Later updates fill in what the first one lacked (often the cart link) and keep the cart current. Reminders already
    // under way carry their own copy of the event, so theirs is refreshed too.
    const ev = app.db.get('SELECT id, profile_id, props FROM events WHERE brand_id = ? AND dedupe_key = ?', brandId, key);
    if (!ev || ev.profile_id !== prof.id) return 'checkout seen';
    let old = {};
    try { old = JSON.parse(ev.props || '{}') || {}; } catch {}
    // Only gaps are filled: Shopify may deliver an older update after a newer one, so a value already stored is kept.
    const fill = (have) => {
      const out = { ...have };
      for (const [k, v] of Object.entries(props)) if (v !== '' && v != null && !(k === 'item_count' && v === 0) && (have[k] === '' || have[k] == null || (k === 'item_count' && have[k] === 0))) out[k] = v;
      // Shopify's own recovery link, if it ever arrives, replaces the store-cart stand-in.
      const cur = have.checkout_url;
      if (props.checkout_url && !fallback(props.checkout_url) && (!cur || fallback(cur))) out.checkout_url = props.checkout_url;
      // The cart itself (items, count, total and the stand-in link) follows the newest update that lists it, judged by
      // Shopify's own updated_at, so a late older delivery can't put back an old cart. An emptied cart counts too.
      if (Array.isArray(p.line_items) && props.cart_at >= (Number(have.cart_at) || 0)) {
        out.items = props.items; out.item_count = props.item_count; out.lines = props.lines; out.cart_at = props.cart_at;
        if (props.total != null) out.total = props.total;
        if (fallback(props.checkout_url) && (!cur || fallback(cur))) out.checkout_url = props.checkout_url;
      }
      return out;
    };
    const merged = fill(old);
    let changed = JSON.stringify(merged) !== JSON.stringify(old);
    if (changed) app.db.run('UPDATE events SET props = ?, value = COALESCE(value, ?) WHERE id = ?', JSON.stringify(merged), money(p.total_price), ev.id);
    for (const run of app.db.all(`SELECT id, context FROM flow_runs WHERE status = 'active' AND brand_id = ? AND profile_id = ? AND json_extract(context, '$._eid') = ?
      AND json_extract(context, '$.event.source') = 'shopify'`, brandId, prof.id, ev.id)) {
      let ctx;
      try { ctx = JSON.parse(run.context); } catch { continue; }
      const next = fill(ctx.event || {});
      if (JSON.stringify(next) === JSON.stringify(ctx.event || {})) continue;
      app.db.run('UPDATE flow_runs SET context = ? WHERE id = ?', JSON.stringify({ ...ctx, event: next }), run.id);
      changed = true;
    }
    if (!changed) return 'checkout seen';
    return 'checkout updated';
  }
  if (topic === 'variants/in_stock') return `back in stock: ${restocked(app, brandId, p.product_id, p.id)} told`;
  if (topic === 'products/create' || topic === 'products/update' || topic === 'products/delete') {
    if (topic === 'products/delete') { saveProduct(app, brandId, { product_id: p.id, deleted: true }); return 'product removed'; }
    const shop = row(app, brandId)?.shop || '';
    const prices = (Array.isArray(p.variants) ? p.variants : []).map((v) => Number(v?.price)).filter((n) => Number.isFinite(n) && n >= 0);
    // Shown only while it is active and on the online store.
    saveProduct(app, brandId, {
      product_id: p.id, title: p.title, url: p.handle && shop ? `https://${shop}/products/${encodeURIComponent(p.handle)}` : '',
      image: p.image?.src || p.images?.[0]?.src || '', price: prices.length ? Math.min(...prices) : null,
      status: String(p.status || '').toLowerCase() === 'active' && p.published_at ? 'active' : 'hidden', source: 'shopify', shop_at: p.updated_at,
    });
    return 'product';
  }
  if (topic === 'app/uninstalled') {
    saveConf(app, brandId, { ...conf(app, row(app, brandId)), access_token: '', refresh_token: '', access_expires_at: null, refresh_expires_at: null });
    setError(app, brandId, 'The app was removed from the Shopify store.', 'disconnected');
    return 'uninstalled';
  }
  return 'ignored';
}

// ---- setup ----
async function registerWebhooks(app, brand, pin) {
  const want = hookUrl(app, brand);
  const have = await gql(app, brand.id, `{ webhookSubscriptions(first: 100) { nodes { id topic uri } } }`, {}, pin);
  const existing = new Set((have?.webhookSubscriptions?.nodes || []).filter((n) => n.uri === want).map((n) => n.topic));
  const problems = [];
  const topics = hasProductScope(conf(app, row(app, brand.id)).scope) ? [...TOPICS, ...PRODUCT_TOPICS] : TOPICS;
  for (const topic of topics) {
    if (existing.has(topic)) continue;
    const d = await gql(app, brand.id, `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
      webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) { userErrors { field message } webhookSubscription { id } } }`,
    { topic, sub: { uri: want } }, pin);
    const errs = d?.webhookSubscriptionCreate?.userErrors || [];
    if (errs.length) problems.push(`${topic}: ${errs.map((e) => e.message).join('; ')}`);
  }
  if (problems.length) throw Object.assign(new Error('Shopify would not send some updates: ' + problems.join(' · ').slice(0, 400)), { status: 502 });
}

// Bring in every existing customer, a page at a time. Never starts automations: these people did not just do anything.
// Resumes from where it stopped (the cursor is saved after every page), so a restart loses nothing.
export async function backfill(app, brandId) {
  app._shopifyBusy ||= new Set();
  const start = row(app, brandId);
  if (!start) return;
  const gen = conf(app, start).gen;
  const key = busyKey(app, brandId);
  if (app._shopifyBusy.has(key)) return;
  app._shopifyBusy.add(key);
  const mine = () => sameConnection(app, brandId, start.shop, gen);
  try {
    const listId = ensureList(app, brandId);
    let s = parse(start.sync, {});
    if (!s.running) { setSync(app, brandId, { running: true, done: 0, cursor: null, started_at: app.now(), finished_at: null, error: '' }); s = parse(row(app, brandId).sync, {}); }
    let cursor = s.cursor || null;
    let done = Number(s.done) || 0;
    for (let page = 0; page < 5000; page++) {
      if (app.stopping || row(app, brandId)?.status !== 'connected') return;
      const d = await gql(app, brandId, `query($after: String) { customers(first: ${PAGE}, after: $after) {
        nodes { id firstName lastName tags numberOfOrders amountSpent { amount } defaultEmailAddress { emailAddress marketingState } }
        pageInfo { hasNextPage endCursor } } }`, { after: cursor });
      const conn = d?.customers || {};
      const kept = app.db.tx(() => {
        // Disconnected or replaced while the page was on its way: drop it.
        if (row(app, brandId)?.status !== 'connected' || !mine()) return false;
        for (const c of conn.nodes || []) {
          const prof = person(app, brandId, { email: c.defaultEmailAddress?.emailAddress, first_name: c.firstName, last_name: c.lastName, consent: c.defaultEmailAddress?.marketingState, props: customerProps(c) }, 'Shopify');
          if (prof) { addToList(app, brandId, listId, prof.id, { source: 'Shopify', trigger: false }); done++; }
        }
        cursor = conn.pageInfo?.endCursor || cursor;
        setSync(app, brandId, { done, cursor, error: '' });
        return true;
      });
      if (!kept) return;
      if (!conn.pageInfo?.hasNextPage) break;
    }
    if (mine()) setSync(app, brandId, { running: false, finished_at: app.now(), cursor: null, error: '' });
  } catch (e) {
    // Left running from the saved place: the hourly check tries again, so a hiccup at Shopify does not stop the import for good.
    if (mine()) setSync(app, brandId, { error: String(e.message || e).slice(0, 300) });
    app.log('shopify backfill failed', brandId, e.message);
  } finally { app._shopifyBusy.delete(key); }
}

// The product catalog, for product blocks: every product, then how many of each sold in the last 30 days (from the
// newest 2,000 orders at most). Needs the products scope. Run on connect and once a day; product updates keep it
// current in between. Never starts anything: it only fills the products table.
export async function syncProducts(app, brandId) {
  const start = row(app, brandId);
  if (!start || start.status !== 'connected' || !hasProductScope(conf(app, start).scope)) return;
  app._shopifyBusy ||= new Set();
  const key = busyKey(app, brandId) + ':products';
  if (app._shopifyBusy.has(key)) return;
  app._shopifyBusy.add(key);
  const pin = { shop: start.shop, gen: conf(app, start).gen };
  const mine = () => sameConnection(app, brandId, start.shop, pin.gen) && row(app, brandId)?.status === 'connected';
  const began = app.now();
  try {
    let after = null;
    let count = 0;
    let complete = false;
    const seen = new Set();
    for (let page = 0; page < 200; page++) {
      if (app.stopping || !mine()) return;
      const d = await gql(app, brandId, `query($after: String) { products(first: 100, after: $after) {
        nodes { id title handle status updatedAt onlineStoreUrl publishedAt featuredMedia { preview { image { url } } } priceRangeV2 { minVariantPrice { amount currencyCode } } }
        pageInfo { hasNextPage endCursor } } }`, { after }, pin);
      const conn = d?.products || {};
      const kept = app.db.tx(() => {
        if (!mine()) return false;
        for (const n of conn.nodes || []) {
          saveProduct(app, brandId, {
            product_id: n.id, title: n.title, url: n.onlineStoreUrl || (n.handle ? `https://${start.shop}/products/${encodeURIComponent(n.handle)}` : ''),
            image: n.featuredMedia?.preview?.image?.url || '', price: n.priceRangeV2?.minVariantPrice?.amount, currency: n.priceRangeV2?.minVariantPrice?.currencyCode,
            status: n.status === 'ACTIVE' && (n.onlineStoreUrl || n.publishedAt) ? 'active' : 'hidden', source: 'shopify', shop_at: n.updatedAt,
          });
          seen.add(String(n.id).replace(/^gid:\/\/shopify\/Product\//, ''));
          count++;
        }
        return true;
      });
      if (!kept) return;
      after = conn.pageInfo?.endCursor;
      if (!conn.pageInfo) throw new Error('Shopify sent an unreadable product list.');
      if (conn.pageInfo.hasNextPage === false) { complete = true; break; }
    }
    // Sales in the last 30 days.
    const since = new Date(app.now() - 30 * 86400e3).toISOString().slice(0, 10);
    const sold = new Map();
    after = null;
    // shortcut: an order with over 100 lines counts only its first 100; raise if shops sell huge baskets.
    for (let page = 0; page < 200; page++) {
      if (app.stopping || !mine()) return;
      const d = await gql(app, brandId, `query($after: String, $q: String) { orders(first: 10, after: $after, query: $q, sortKey: CREATED_AT, reverse: true) {
        nodes { lineItems(first: 100) { nodes { quantity product { id } } } } pageInfo { hasNextPage endCursor } } }`, { after, q: `created_at:>=${since}` }, pin);
      const conn = d?.orders || {};
      for (const o of conn.nodes || []) for (const l of o.lineItems?.nodes || []) {
        const id = String(l.product?.id || '').replace(/^gid:\/\/shopify\/Product\//, '');
        if (id) sold.set(id, (sold.get(id) || 0) + (Number(l.quantity) || 0));
      }
      after = conn.pageInfo?.endCursor;
      if (!conn.pageInfo?.hasNextPage) break;
    }
    app.db.tx(() => {
      if (!mine()) return;
      // A product Shopify no longer lists is gone, but only when the whole catalog was read (a capped read proves nothing).
      // Hidden, not deleted: a later update or sync can show it again. Rows changed during this sync are left alone.
      if (complete) for (const r of app.db.all(`SELECT product_id FROM products WHERE brand_id = ? AND source = 'shopify' AND status = 'active' AND updated_at < ?`, brandId, began)) {
        if (!seen.has(r.product_id)) app.db.run(`UPDATE products SET status = 'hidden', updated_at = ? WHERE brand_id = ? AND product_id = ?`, app.now(), brandId, r.product_id);
      }
      app.db.run('UPDATE products SET sold_30d = 0 WHERE brand_id = ?', brandId);
      for (const [id, n] of sold) app.db.run('UPDATE products SET sold_30d = ? WHERE brand_id = ? AND product_id = ?', n, brandId, id);
      setSync(app, brandId, { products: count, products_at: app.now(), products_error: '' });
    });
    app._bestCache?.delete(brandId);
  } catch (e) {
    if (mine()) setSync(app, brandId, { products_error: String(e.message || e).slice(0, 300), products_tried_at: app.now() });
    app.log('shopify products failed', brandId, e.message);
  } finally { app._shopifyBusy.delete(key); }
}

// Subscribe to updates, then import. Until the subscriptions are confirmed (`hooks_ok`), the hourly check keeps trying,
// so a restart or a refusal halfway through never leaves a store that looks connected but hears nothing.
export async function finishConnect(app, brandId) {
  const brand = app.db.get('SELECT * FROM brands WHERE id = ?', brandId);
  const start = row(app, brandId);
  if (!brand || !start) return;
  const gen = conf(app, start).gen;
  const mine = () => sameConnection(app, brandId, start.shop, gen);
  app._shopifyBusy ||= new Set();
  const key = busyKey(app, brandId);
  if (app._shopifyBusy.has(key)) return;
  app._shopifyBusy.add(key);
  try {
    await registerWebhooks(app, brand, { shop: start.shop, gen });
    if (!mine()) return;
    setSync(app, brandId, { hooks_ok: true, instock_hook: true });
    setError(app, brandId, '');
  } catch (e) {
    if (!mine()) return;
    setSync(app, brandId, { hooks_ok: false });
    setError(app, brandId, 'Updates from Shopify are not set up yet: ' + e.message);
    return;
  } finally { app._shopifyBusy.delete(key); }
  if (mine()) await backfill(app, brandId);
  if (mine()) await syncProducts(app, brandId);
}

function stateFor(app, brandId) {
  const state = rand(24);
  app.db.run('UPDATE shopify_stores SET state = ?, state_expires = ?, updated_at = ? WHERE brand_id = ?', state, app.now() + STATE_MS, app.now(), brandId);
  return state;
}
const authorizeUrl = (app, r, c, state) => `https://${r.shop}/admin/oauth/authorize?` + new URLSearchParams({ client_id: c.client_id, scope: SCOPES, redirect_uri: callbackUrl(app), state }).toString();

export function shopifyOut(app, brand) {
  const r = row(app, brand.id);
  const c = conf(app, r);
  return {
    setup: { app_url: startUrl(app), redirect_url: callbackUrl(app), scopes: SCOPES },
    store: r ? {
      shop: r.shop, status: r.status, error: r.error, client_id: c.client_id || '', has_secret: !!c.client_secret,
      sync: parse(r.sync, {}), list_id: r.list_id, connected_at: r.connected_at, last_event_at: r.last_event_at,
      people: r.list_id ? app.db.get('SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?', r.list_id).n : 0,
      products_ok: hasProductScope(c.scope), products: app.db.get(`SELECT COUNT(*) AS n FROM products WHERE brand_id = ? AND status = 'active'`, brand.id).n,
    } : null,
  };
}

// Keeps every connection alive: a refresh token unused for 90 days dies, so renew well before then. Also picks a
// stopped import back up after a restart.
export function tickShopify(app) {
  if (app._shopifyCheckedAt && app.now() - app._shopifyCheckedAt < 3600e3) return;
  app._shopifyCheckedAt = app.now();
  for (const r of app.db.all(`SELECT * FROM shopify_stores WHERE status = 'connected'`)) {
    const c = conf(app, r);
    if (c.refresh_token && c.refresh_expires_at && c.refresh_expires_at - app.now() < 45 * 86400e3) accessToken(app, r.brand_id, { force: true }).catch((e) => app.log('shopify renew failed', r.brand_id, e.message));
    const sy = parse(r.sync, {});
    if (isBusy(app, r.brand_id)) continue;
    if (!sy.hooks_ok) finishConnect(app, r.brand_id).catch((e) => app.log('shopify setup failed', r.brand_id, e.message));
    else if (sy.running) backfill(app, r.brand_id);
    // The catalog once a day (a failed try waits a day too, so a refusal is not repeated every hour).
    else if (hasProductScope(c.scope) && app.now() - Math.max(Number(sy.products_at) || 0, Number(sy.products_tried_at) || 0) > 86400e3) syncProducts(app, r.brand_id);
    // A store that allowed products before back-in-stock alerts existed is subscribed to them once (a refusal waits a day).
    if (sy.hooks_ok && hasProductScope(c.scope) && !sy.instock_hook && app.now() - (Number(sy.instock_tried_at) || 0) > 86400e3) {
      setSync(app, r.brand_id, { instock_tried_at: app.now() });
      const brand = app.db.get('SELECT * FROM brands WHERE id = ?', r.brand_id);
      registerWebhooks(app, brand, { shop: r.shop, gen: c.gen })
        .then(() => { if (sameConnection(app, r.brand_id, r.shop, c.gen)) setSync(app, r.brand_id, { instock_hook: true }); })
        .catch((e) => app.log('shopify in-stock hook failed', r.brand_id, e.message));
    }
  }
  app.db.run('DELETE FROM shopify_seen WHERE ts < ?', app.now() - 7 * 86400e3);
}

const page = (title, text) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:480px;margin:12vh auto;padding:0 20px;line-height:1.5"><h1 style="font-size:22px">${title}</h1><p>${text}</p></body>`;

export function shopifyRoutes(r, app, { sendHtml }) {
  const { db } = app;
  const B = '/api/admin/b/:bid';

  r.get(`${B}/shopify`, ({ brand }) => shopifyOut(app, brand));

  // Save the store and the app's keys, then hand back the Shopify page that asks the owner to approve access.
  r.post(`${B}/shopify`, ({ brand, body }) => {
    const shop = cleanShop(body.shop);
    if (!shop) fail(400, 'Enter your store\'s Shopify address, like your-store.myshopify.com.');
    const clientId = String(body.client_id || '').trim();
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(clientId)) fail(400, 'Paste the Client ID from your Shopify app.');
    const taken = db.get('SELECT brand_id FROM shopify_stores WHERE shop = ? AND brand_id != ?', shop, brand.id);
    if (taken) fail(409, 'That store is already connected to another brand.');
    const cur = row(app, brand.id);
    const old = conf(app, cur);
    const secret = String(body.client_secret || '').trim() || (old.client_id === clientId && cur?.shop === shop ? old.client_secret : '');
    if (!/^[\x21-\x7e]{8,200}$/.test(secret)) fail(400, 'Paste the secret from your Shopify app.');
    // A different store or app starts clean: tokens belong to the old pair.
    const keep = cur && cur.shop === shop && old.client_id === clientId ? old : {};
    const c = { ...keep, client_id: clientId, client_secret: secret, gen: keep.gen || rand(8) };
    if (!cur) db.run(`INSERT INTO shopify_stores(brand_id, shop, config, status, updated_at) VALUES(?,?,?,?,?)`, brand.id, shop, app.secrets.encrypt(c), 'pending', app.now());
    else db.run(`UPDATE shopify_stores SET shop = ?, config = ?, status = CASE WHEN ? THEN status ELSE 'pending' END, error = '', updated_at = ? WHERE brand_id = ?`, shop, app.secrets.encrypt(c), keep.access_token ? 1 : 0, app.now(), brand.id);
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', brand.id, 'shopify.saved', shop, app.now());
    return { ok: true, authorize_url: authorizeUrl(app, row(app, brand.id), c, stateFor(app, brand.id)) };
  }, { owner: true });

  r.post(`${B}/shopify/sync`, ({ brand }) => {
    const cur = row(app, brand.id);
    if (cur?.status !== 'connected') fail(409, 'Connect Shopify first.');
    if (!isBusy(app, brand.id)) { setSync(app, brand.id, { running: false }); finishConnect(app, brand.id).catch((e) => app.log('shopify setup failed', brand.id, e.message)); }
    return { ok: true };
  });

  r.delete(`${B}/shopify`, ({ brand }) => {
    db.run('DELETE FROM shopify_stores WHERE brand_id = ?', brand.id);
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', brand.id, 'shopify.removed', '', app.now());
    return { ok: true };
  }, { owner: true });

  // The App URL in Shopify: opened when the owner installs the app from Shopify's install link or opens it from their admin.
  r.get('/shopify/start', ({ query, res }) => {
    const shop = cleanShop(query.get('shop'));
    const cur = shop ? db.get('SELECT * FROM shopify_stores WHERE shop = ?', shop) : null;
    if (!cur) return sendHtml(res, 404, page('Almost there', 'First open Own Your Email, go to Settings, then Shopify, and paste this app\'s Client ID and secret. Then press Connect.')), null;
    const c = conf(app, cur);
    if (!queryHmacOk(query, c.client_secret)) return sendHtml(res, 400, page('That link did not check out', 'Open the app again from your Shopify admin.')), null;
    res.writeHead(302, { Location: authorizeUrl(app, cur, c, stateFor(app, cur.brand_id)), 'Cache-Control': 'no-store' }).end();
    return null;
  }, { public: true, limit: [120, 60e3] });

  // Shopify sends the owner back here after they approve. Swap the one-time code for tokens, then set up updates and the import.
  r.get('/shopify/callback', async ({ query, res }) => {
    const shop = cleanShop(query.get('shop'));
    const state = String(query.get('state') || '');
    const cur = shop && state ? db.get('SELECT * FROM shopify_stores WHERE shop = ? AND state = ?', shop, state) : null;
    if (!cur || !cur.state_expires || cur.state_expires < app.now()) return sendHtml(res, 400, page('That link has expired', 'Go back to Settings, then Shopify, and press Connect again.')), null;
    const c = conf(app, cur);
    if (!queryHmacOk(query, c.client_secret)) return sendHtml(res, 400, page('That link did not check out', 'Go back to Settings, then Shopify, and press Connect again.')), null;
    db.run(`UPDATE shopify_stores SET state = '', state_expires = NULL WHERE brand_id = ?`, cur.brand_id);
    let d;
    try {
      d = await post(`${base(app, shop)}/admin/oauth/access_token`, { client_id: c.client_id, client_secret: c.client_secret, code: String(query.get('code') || ''), expiring: '1' });
    } catch (e) {
      if (sameConnection(app, cur.brand_id, shop, c.gen)) setError(app, cur.brand_id, 'Shopify did not accept the connection: ' + e.message);
      return sendHtml(res, 502, page('Shopify said no', 'Check that the Client ID and secret are from this store\'s app, then try again.')), null;
    }
    if (!sameConnection(app, cur.brand_id, shop, c.gen)) return sendHtml(res, 409, page('The connection changed', 'Go back to Settings, then Shopify, and press Connect again.')), null;
    saveConf(app, cur.brand_id, { ...conf(app, row(app, cur.brand_id)), ...tokenFields(app, d) });
    db.run(`UPDATE shopify_stores SET status = 'connected', error = '', connected_at = ?, sync = '{}' WHERE brand_id = ?`, app.now(), cur.brand_id);
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', cur.brand_id, 'shopify.connected', shop, app.now());
    ensureList(app, cur.brand_id);
    finishConnect(app, cur.brand_id).catch((e) => app.log('shopify setup failed', cur.brand_id, e.message));
    res.writeHead(302, { Location: `${app.cfg.publicUrl}/#/b/${cur.brand_id}/settings/shopify`, 'Cache-Control': 'no-store' }).end();
    return null;
  }, { public: true, limit: [120, 60e3] });

  // Updates from the store. Checked with the app's secret, stored once per delivery, answered fast.
  r.post('/hooks/shopify/:key', ({ req, params, body }) => {
    const brand = db.get('SELECT * FROM brands WHERE public_key = ?', params.key) || fail(404, 'Unknown endpoint.');
    const cur = row(app, brand.id) || fail(404, 'Unknown endpoint.');
    const c = conf(app, cur);
    if (!webhookHmacOk(body.__raw || Buffer.alloc(0), req.headers['x-shopify-hmac-sha256'], c.client_secret)) fail(401, 'Bad webhook signature.');
    if (String(req.headers['x-shopify-shop-domain'] || '').toLowerCase() !== cur.shop) fail(401, 'Wrong store.');
    // A connection waiting to be renewed still hears updates (the signature proved them); only a removed app is ignored.
    if (cur.status !== 'connected' && cur.status !== 'error') return { ok: true, ignored: true };
    const topic = String(req.headers['x-shopify-topic'] || '');
    // Shopify always sends an id. The signature covers only the body, so a copied body is also caught by its own fingerprint,
    // whatever id a replay claims.
    const id = String(req.headers['x-shopify-webhook-id'] || '') || fail(400, 'Missing webhook id.');
    const bodyKey = `${brand.id}:body:${crypto.createHash('sha256').update(body.__raw || Buffer.alloc(0)).digest('hex')}`;
    return db.tx(() => {
      const seen = (k) => Number(db.run('INSERT OR IGNORE INTO shopify_seen(id, ts) VALUES(?,?)', k, app.now()).changes) === 0;
      if (seen(`${brand.id}:${id}`) | seen(bodyKey)) return { ok: true, repeat: true };
      const did = applyWebhook(app, brand.id, topic, body);
      db.run('UPDATE shopify_stores SET last_event_at = ? WHERE brand_id = ?', app.now(), brand.id);
      return { ok: true, did };
    });
  }, { public: true, limit: [3000, 60e3], bodyLimit: 4 * 1024 * 1024 });
}
