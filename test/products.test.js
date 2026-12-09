import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile, trackEvent } from '../server/audience.js';
import { saveProduct, productPicker, samplePicker, linesOf } from '../server/products.js';
import { buildEmail, contextFor, cleanBlocks } from '../server/render.js';
import { lintCampaign } from '../server/linter.js';

const DAY = 86400e3;
function setup() {
  let clock = Date.UTC(2026, 5, 1, 12);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 's', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: ':memory:' };
  const { app } = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {} });
  const id = app.db.insert(`INSERT INTO brands(slug, name, website, postal_address, public_key, created_at) VALUES('acme','Acme','https://acme.test','1 Main St','pk',0)`);
  const brand = app.db.get('SELECT * FROM brands WHERE id = ?', id);
  const person = (e) => upsertProfile(app, id, { email: e }, { consent: true, source: 'test' }).profile;
  return { app, brand, person, advance: (ms) => { clock += ms; } };
}
const email = (s, blocks, ctx) => buildEmail(s.brand, { subject: 'Hi', blocks }, contextFor(s.brand, { email: 'a@a.test', first_name: 'Ann', props: {} }, { now: 0, unsubscribe_url: 'https://x.test/u', ...ctx }), { marketing: true });

test('products block: pictures, names, prices and links, written in after the merge', () => {
  const s = setup();
  saveProduct(s.app, s.brand.id, { product_id: '1', title: 'Big {{ email }} candle <b>', url: 'https://acme.test/products/big', image: 'https://cdn.test/big.jpg', price: '24.5', currency: 'USD' });
  s.app.db.run(`UPDATE products SET sold_30d = 5`);
  const out = email(s, [{ type: 'products', source: 'best', count: 3, label: 'Buy it' }], { products: productPicker(s.app, s.brand, 0, {}) });
  assert.match(out.html, /Big \{\{ email \}\} candle &lt;b&gt;/);
  assert.ok(!out.html.includes('a@a.test candle'));
  assert.match(out.html, /<img src="https:\/\/cdn\.test\/big\.jpg"/);
  assert.match(out.html, /\$24\.50/);
  assert.match(out.html, /href="https:\/\/acme\.test\/products\/big"/);
  assert.match(out.html, />Buy it</);
  assert.match(out.text, /Big \{\{ email \}\} candle <b>, \$24\.50: https:\/\/acme\.test\/products\/big/);
  // Nothing to show: the block is left out entirely.
  const none = email(s, [{ type: 'products', source: 'viewed', count: 3 }], { products: productPicker(s.app, s.brand, 0, {}) });
  assert.ok(!/Shop now/.test(none.html));
  // No picker (an old caller): also left out, never an error.
  assert.ok(!/Shop now/.test(email(s, [{ type: 'products', source: 'best' }], {}).html));
  // A tag cannot reach the picker.
  assert.ok(!/function|=>/.test(email(s, [{ type: 'text', text: '{{ products }}' }], { products: productPicker(s.app, s.brand, 0, {}) }).html.replace(/<style[\s\S]*?<\/style>/g, '')));
});

test('products block: cleaned when saved', () => {
  assert.deepEqual(cleanBlocks([{ type: 'products', source: 'evil', count: 99, label: 'Go' }]), [{ type: 'products', label: 'Go', source: 'best', count: 6 }]);
  assert.deepEqual(cleanBlocks([{ type: 'text', text: 'x', source: 'cart', count: 2 }]), [{ type: 'text', text: 'x' }]);
});

test('cart items: the checkout\'s own lines and link, with pictures from the catalog', () => {
  const s = setup();
  saveProduct(s.app, s.brand.id, { product_id: '7', title: 'Catalog name', url: 'https://acme.test/products/seven', image: 'https://cdn.test/7.jpg', price: 30 });
  const event = { checkout_url: 'https://acme.test/cart/70:2', currency: 'USD', lines: linesOf([{ product_id: 7, variant_id: 70, title: 'Seven, blue', quantity: 2, price: '28' }, { title: 'Gift wrap', quantity: 1, price: '2' }]) };
  const items = productPicker(s.app, s.brand, 0, event)('cart', 6);
  assert.deepEqual(items.map((i) => [i.title, i.url, i.image, i.price, i.quantity]), [
    ['Seven, blue', 'https://acme.test/cart/70:2', 'https://cdn.test/7.jpg', 28, 2],
    ['Gift wrap', 'https://acme.test/cart/70:2', '', 2, 1],
  ]);
  const html = email(s, [{ type: 'products', source: 'cart', count: 6 }], { products: productPicker(s.app, s.brand, 0, event) }).html;
  assert.match(html, /2 × \$28\.00/);
  // An order has no cart link: each item goes to its own product page.
  assert.equal(productPicker(s.app, s.brand, 0, { lines: event.lines })('cart', 1)[0].url, 'https://acme.test/products/seven');
  // The button text's own tags are filled in.
  assert.match(email(s, [{ type: 'products', source: 'cart', label: 'Hi {{ first_name }}' }], { products: productPicker(s.app, s.brand, 0, event) }).html, />Hi Ann</);
  // A product-view reminder shows that product.
  const viewed = productPicker(s.app, s.brand, 0, { product_id: '9', name: 'Mug', url: 'https://acme.test/products/mug', image: 'https://cdn.test/mug.jpg', price: 12 })('cart', 3);
  assert.deepEqual(viewed.map((i) => i.title), ['Mug']);
});

test('what they looked at: newest first, each product once, hidden products left out', () => {
  const s = setup();
  const p = s.person('v@a.test');
  const view = (id, name) => { trackEvent(s.app, s.brand.id, p.id, { name: 'Viewed Product', props: { product_id: id, name, url: `https://acme.test/products/${id}`, image: '', price: 5 } }); s.advance(60e3); };
  view('1', 'One'); view('2', 'Two'); view('1', 'One again'); view('3', 'Three');
  saveProduct(s.app, s.brand.id, { product_id: '2', title: 'Two', status: 'draft' });
  assert.deepEqual(productPicker(s.app, s.brand, p.id, {})('viewed', 6).map((i) => i.title), ['Three', 'One again']);
  // A deleted product is not shown from an old view either.
  saveProduct(s.app, s.brand.id, { product_id: '3', deleted: true });
  assert.deepEqual(productPicker(s.app, s.brand, p.id, {})('viewed', 6).map((i) => i.title), ['One again']);
  // Someone else's views never show.
  assert.deepEqual(productPicker(s.app, s.brand, s.person('w@a.test').id, {})('viewed', 6), []);
});

test('best sellers: from the catalog\'s sales, else from orders recorded here with their lines', () => {
  const s = setup();
  const p = s.person('b@a.test');
  const order = (lines, ago = 0) => trackEvent(s.app, s.brand.id, p.id, { name: 'Placed Order', ts: s.app.now() - ago, props: { lines: linesOf(lines) } });
  order([{ title: 'Soap', quantity: 1, price: 4 }, { title: 'Towel', quantity: 3, price: 9 }]);
  order([{ title: 'Soap', quantity: 1, price: 4 }]);
  order([{ title: 'Old thing', quantity: 50, price: 1 }], 40 * DAY);
  assert.deepEqual(productPicker(s.app, s.brand, 0, {})('best', 6).map((i) => [i.title, i.url]), [['Towel', 'https://acme.test'], ['Soap', 'https://acme.test']]);
  // Worked out once per 10 minutes, but a product change starts it over.
  s.app.db.run(`INSERT INTO products(brand_id, product_id, title, price, sold_30d, updated_at) VALUES(?, '5', 'Lamp', 50, 8, 0)`, s.brand.id);
  assert.equal(productPicker(s.app, s.brand, 0, {})('best', 1)[0].title, 'Towel');
  s.advance(11 * 60e3);
  assert.equal(productPicker(s.app, s.brand, 0, {})('best', 1)[0].title, 'Lamp');
  saveProduct(s.app, s.brand.id, { product_id: '5', deleted: true });
  assert.equal(productPicker(s.app, s.brand, 0, {})('best', 1)[0].title, 'Towel');
});

test('previews use the shop\'s products, or made-up ones until there are some', () => {
  const s = setup();
  assert.match(samplePicker(s.app, s.brand)('best', 2)[0].title, /^Sample product/);
  saveProduct(s.app, s.brand.id, { product_id: '1', title: 'Real one' });
  assert.equal(samplePicker(s.app, s.brand)('cart', 2)[0].title, 'Real one');
});

test('the pre-send check says a cart block is left out of a campaign', () => {
  const s = setup();
  const r = lintCampaign(s.app, s.brand, { subject: 'Hi', blocks: JSON.stringify([{ type: 'products', source: 'cart' }]) });
  assert.ok(r.warns.some((w) => w.code === 'cart_products'));
});
