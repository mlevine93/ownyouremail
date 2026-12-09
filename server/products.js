// Product blocks: a row of products in an email (the items in someone's cart, what they looked at, or the shop's best
// sellers), each with its picture, name, price and a link.
//
// Where the details come from:
// - The catalog (the products table) is filled only by Shopify, with the products scope: never by a visitor's browser,
//   because everyone's best sellers come from it.
// - "Looked at" uses that person's own product views, so what their browser sent only ever reaches their own email.
// - Cart items are the lines of the checkout or order that started the automation, filled in from the catalog.
import { parse } from './db.js';

export const PRODUCT_SOURCES = ['cart', 'viewed', 'best'];
const DAY = 86400e3;
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const https = (v) => { const s = text(v, 1000); return /^https:\/\//i.test(s) ? s : ''; };
const webUrl = (v) => { const s = text(v, 1000); return /^https?:\/\//i.test(s) ? s : ''; };
const price = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Math.round(Number(v) * 100) / 100);
const pid = (v) => text(String(v ?? '').replace(/^gid:\/\/shopify\/Product\//, ''), 80);

// The lines of an order or checkout, kept on its event so a reminder can show them. At most 10.
export const linesOf = (lines) => (Array.isArray(lines) ? lines : []).slice(0, 10).map((l) => ({
  product_id: pid(l?.product_id), variant_id: text(l?.variant_id, 40), title: text(l?.title || l?.name, 200),
  quantity: Math.max(1, Math.min(999, Math.round(Number(l?.quantity) || 1))), price: price(l?.price),
})).filter((l) => l.title || l.product_id);

// ---- the catalog ----
// A deleted product stays as a 'deleted' row, so a late update cannot bring it back and a past view of it is not shown.
// shop_at is when Shopify last changed it: an update older than what is stored is ignored (webhooks can arrive late).
export function saveProduct(app, brandId, p) {
  const id = pid(p.product_id);
  if (!id) return;
  app._bestCache?.delete(brandId);
  if (p.deleted) {
    app.db.run(`INSERT INTO products(brand_id, product_id, status, source, shop_at, updated_at) VALUES(?,?, 'deleted', 'shopify', ?, ?)
      ON CONFLICT(brand_id, product_id) DO UPDATE SET status = 'deleted', sold_30d = 0, shop_at = excluded.shop_at, updated_at = excluded.updated_at`, brandId, id, Number.MAX_SAFE_INTEGER, app.now());
    return;
  }
  const status = String(p.status || 'active').toLowerCase() === 'active' ? 'active' : 'hidden';
  app.db.run(`INSERT INTO products(brand_id, product_id, title, url, image, price, currency, status, source, shop_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(brand_id, product_id) DO UPDATE SET title = excluded.title, url = CASE WHEN excluded.url != '' THEN excluded.url ELSE products.url END,
      image = excluded.image, price = COALESCE(excluded.price, products.price), currency = CASE WHEN excluded.currency != '' THEN excluded.currency ELSE products.currency END,
      status = excluded.status, source = excluded.source, shop_at = excluded.shop_at, updated_at = excluded.updated_at
    WHERE products.status != 'deleted' AND excluded.shop_at >= products.shop_at`,
  brandId, id, text(p.title, 200), webUrl(p.url), https(p.image), price(p.price), text(p.currency, 3).toUpperCase(),
  status, text(p.source || 'shopify', 20), Date.parse(p.shop_at) || Number(p.shop_at) || 0, app.now());
}
const catalogRow = (app, brandId, id) => (id ? app.db.get('SELECT * FROM products WHERE brand_id = ? AND product_id = ?', brandId, id) : null);
const fromRow = (r) => ({ title: r.title, url: r.url, image: r.image, price: r.price, currency: r.currency });

// ---- picking products for one email ----
function cartItems(app, brandId, event, website) {
  const ev = event || {};
  // A product-view reminder: the product itself.
  if (ev.product_id || (ev.name && ev.url && !Array.isArray(ev.lines))) {
    const r = catalogRow(app, brandId, pid(ev.product_id));
    if (r && r.status !== 'active') return [];
    return [r ? fromRow(r) :{ title: text(ev.name, 200), url: webUrl(ev.url), image: https(ev.image), price: price(ev.price), currency: '' }];
  }
  const link = webUrl(ev.checkout_url) || webUrl(website);
  return linesOf(ev.lines).map((l) => {
    const found = catalogRow(app, brandId, l.product_id);
    const r = found?.status === 'active' ? found : null;
    // The cart's own price and the link back to that cart win: it is what they were about to pay.
    return { title: l.title || r?.title || '', url: webUrl(ev.checkout_url) || r?.url || link, image: r?.image || '', price: l.price ?? r?.price ?? null, currency: text(ev.currency, 3) || r?.currency || '', quantity: l.quantity };
  });
}

function viewedItems(app, brandId, profileId) {
  if (!profileId) return [];
  const seen = new Set();
  const out = [];
  for (const e of app.db.all(`SELECT props FROM events WHERE brand_id = ? AND profile_id = ? AND name = 'Viewed Product' ORDER BY ts DESC, id DESC LIMIT 60`, brandId, profileId)) {
    const p = parse(e.props, {});
    const key = pid(p.product_id) || webUrl(p.url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const r = catalogRow(app, brandId, pid(p.product_id));
    if (r && r.status !== 'active') continue;
    out.push(r ? { ...fromRow(r), url: r.url || webUrl(p.url) } : { title: text(p.name, 200), url: webUrl(p.url), image: https(p.image), price: price(p.price), currency: '' });
  }
  return out;
}

// The shop's best sellers over the last 30 days. Worked out once per brand every 10 minutes, so a campaign to many
// people asks once. From the Shopify catalog when it has sales, otherwise from orders recorded here with their lines.
function bestItems(app, brandId) {
  app._bestCache ||= new Map();
  const hit = app._bestCache.get(brandId);
  if (hit && app.now() - hit.at < 600e3) return hit.items;
  let items = app.db.all(`SELECT * FROM products WHERE brand_id = ? AND status = 'active' AND sold_30d > 0 ORDER BY sold_30d DESC, updated_at DESC LIMIT 12`, brandId).map(fromRow);
  if (!items.length) {
    const tally = new Map();
    for (const e of app.db.all(`SELECT props FROM events WHERE brand_id = ? AND name = 'Placed Order' AND ts > ? ORDER BY ts DESC LIMIT 3000`, brandId, app.now() - 30 * DAY)) {
      for (const l of linesOf(parse(e.props, {}).lines)) {
        const key = l.product_id || l.title.toLowerCase();
        const t = tally.get(key) || { n: 0, line: l };
        t.n += l.quantity;
        tally.set(key, t);
      }
    }
    items = [...tally.values()].sort((a, b) => b.n - a.n).map(({ line }) => {
      const r = catalogRow(app, brandId, line.product_id);
      if (r && r.status !== 'active') return null;
      return r ? fromRow(r) : { title: line.title, url: '', image: '', price: line.price, currency: '' };
    }).filter(Boolean).slice(0, 12);
  }
  app._bestCache.set(brandId, { at: app.now(), items });
  return items;
}

// What a product block shows. A function, so nothing is looked up for an email without product blocks.
export function productPicker(app, brand, profileId, event) {
  const memo = new Map();
  return (source, count) => {
    const n = Math.max(1, Math.min(6, Number(count) || 3));
    if (!memo.has(source)) {
      memo.set(source, source === 'cart' ? cartItems(app, brand.id, event, brand.website)
        : source === 'viewed' ? viewedItems(app, brand.id, profileId)
          : source === 'best' ? bestItems(app, brand.id) : []);
    }
    // Every item needs a name; one without a link goes to the shop's website.
    return memo.get(source).filter((i) => i.title).slice(0, n).map((i) => ({ ...i, url: i.url || webUrl(brand.website) }));
  };
}

// For previews and tests: the shop's own products when there are some, otherwise clearly made-up ones.
export function samplePicker(app, brand) {
  const real = app.db.all(`SELECT * FROM products WHERE brand_id = ? AND status = 'active' ORDER BY sold_30d DESC, updated_at DESC LIMIT 6`, brand.id).map(fromRow);
  const fake = [1, 2, 3, 4, 5, 6].map((i) => ({ title: `Sample product ${i}`, url: webUrl(brand.website), image: '', price: 20 + i * 5, currency: '' }));
  const list = real.length ? real : fake;
  return (source, count) => list.slice(0, Math.max(1, Math.min(6, Number(count) || 3))).map((i) => ({ ...i, url: i.url || webUrl(brand.website) }));
}

export const formatPrice = (amount, currency) => {
  if (amount == null) return '';
  if (/^[A-Z]{3}$/.test(currency || '')) { try { return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount); } catch {} }
  return Number(amount).toFixed(2);
};
