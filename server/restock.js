// Back in stock. A shopper on a sold-out product page leaves an email; when Shopify says the item is in stock again,
// each person waiting gets a "Back in Stock" event, which starts the brand's "Back in stock" automation.
// Asking is not signing up for marketing: someone with no consent on file gets that one alert and nothing else
// (see askedFor in flows.js). Nobody who unsubscribed, bounced or complained is ever emailed from here.
import { parse } from './db.js';
import { brandSuspended } from './hosted.js';
import { upsertProfile, trackEvent } from './audience.js';
import { themeOf } from './render.js';
import { BACK_IN_STOCK } from './flows.js';

export { BACK_IN_STOCK };
const BLOCKED = ['unsubscribed', 'bounced', 'complained'];
const pid = (v) => String(v ?? '').replace(/^gid:\/\/shopify\/\w+\//, '').trim().slice(0, 80);
const MAX_OPEN = 20; // open requests one person can have at a brand

// On when the brand has a live automation started by "Back in Stock" and a connected Shopify store that shares its
// products (the catalog has come in), since only then does Shopify say when something is back.
export function restockOn(app, brand) {
  if (brandSuspended(app, brand.id)) return false;
  // Shopify must have agreed to send "back in stock" updates, or a request could never be answered.
  const store = app.db.get(`SELECT sync FROM shopify_stores WHERE brand_id = ? AND status = 'connected'`, brand.id);
  if (!store || !parse(store.sync, {}).instock_hook) return false;
  if (!app.db.get(`SELECT 1 AS x FROM products WHERE brand_id = ? AND source = 'shopify' LIMIT 1`, brand.id)) return false;
  return app.db.all(`SELECT trigger_def FROM flows WHERE brand_id = ? AND status = 'live'`, brand.id)
    .some((f) => { const t = parse(f.trigger_def, {}); return t.type === 'event' && t.event === BACK_IN_STOCK; });
}

// A request from the product page. Worded the same whatever happened, so it never reveals who is on file.
export function askRestock(app, brand, body) {
  const ok = { ok: true, message: 'Thanks. We will email you when it is back.' };
  if (body?.website) return ok; // bot trap
  if (!restockOn(app, brand)) throw Object.assign(new Error('This shop is not taking back-in-stock requests right now.'), { status: 404 });
  const productId = pid(body?.product_id), variantId = pid(body?.variant_id);
  if (!productId || !app.db.get('SELECT 1 AS x FROM products WHERE brand_id = ? AND product_id = ?', brand.id, productId)) {
    throw Object.assign(new Error('That product was not found.'), { status: 400 });
  }
  // Anyone can type any email here, so this never names, renames or subscribes anyone.
  const { profile } = upsertProfile(app, brand.id, { email: body?.email });
  if (BLOCKED.includes(profile.status)) return ok;
  const open = app.db.get('SELECT COUNT(*) AS n FROM restock_waits WHERE profile_id = ? AND notified_at IS NULL', profile.id).n;
  const again = app.db.get('SELECT 1 AS x FROM restock_waits WHERE profile_id = ? AND product_id = ? AND variant_id = ? AND notified_at IS NULL', profile.id, productId, variantId);
  if (open >= MAX_OPEN && !again) throw Object.assign(new Error('You are already waiting on a lot of items from this shop.'), { status: 400 });
  app.db.run(`INSERT INTO restock_waits(brand_id, profile_id, product_id, variant_id, created_at) VALUES(?,?,?,?,?)
    ON CONFLICT(profile_id, product_id, variant_id) DO UPDATE SET created_at = excluded.created_at, notified_at = NULL`,
  brand.id, profile.id, productId, variantId, app.now());
  return ok;
}

// Shopify says a variant is in stock again. Everyone waiting on that variant, or on the product as a whole, is told once.
export function restocked(app, brandId, productId, variantId) {
  const product = app.db.get('SELECT * FROM products WHERE brand_id = ? AND product_id = ?', brandId, pid(productId));
  // A hidden or deleted product, or a paused automation, keeps the waiting list until the alert can really go out.
  const brand = app.db.get('SELECT * FROM brands WHERE id = ?', brandId);
  if (!product || product.status !== 'active' || !brand || !restockOn(app, brand)) return 0;
  const waits = app.db.all(`SELECT w.id, w.profile_id, p.status FROM restock_waits w JOIN profiles p ON p.id = w.profile_id
    WHERE w.brand_id = ? AND w.product_id = ? AND w.notified_at IS NULL AND (w.variant_id = '' OR w.variant_id = ?)`, brandId, product.product_id, pid(variantId));
  const props = { product_id: product.product_id, variant_id: pid(variantId), name: product.title, url: product.url, image: product.image, price: product.price };
  const done = new Map();
  let told = 0;
  const close = (id) => app.db.run('UPDATE restock_waits SET notified_at = ? WHERE id = ?', app.now(), id);
  for (const w of waits) {
    if (BLOCKED.includes(w.status)) { close(w.id); continue; }
    // One alert a person, even when they asked about the product and about this size.
    if (done.has(w.profile_id)) { if (done.get(w.profile_id)) close(w.id); continue; }
    // A request is closed only once an automation really took the person in, so a filter or a pause leaves it open.
    const ok = trackEvent(app, brandId, w.profile_id, { name: BACK_IN_STOCK, props, value: product.price ?? undefined, dedupe_key: `restock:${w.id}:${app.now()}` }, { asked: true }).started > 0;
    done.set(w.profile_id, ok);
    if (ok) { close(w.id); told++; }
  }
  // shortcut: a restock that arrives while the automation is paused is not replayed later; the person is told at the next restock.
  return told;
}

// What the site script needs to draw the button: checked colors and fonts only.
export function restockFor(app, brand) {
  if (!restockOn(app, brand)) return null;
  const t = themeOf(brand), r = Math.min(Number(t.radius) || 0, 12);
  const css = `:host{all:initial}*{box-sizing:border-box}.r{font-family:${t.font};color:${t.text};margin:12px 0;max-width:420px}`
    + `button{font:inherit;font-weight:700;font-size:15px;padding:11px 16px;border-radius:${r}px;cursor:pointer;width:100%}`
    + `.ask{background:#fff;color:${t.text};border:1px solid ${t.text}}.go{background:${t.primary};color:${t.button_text};border:0;margin-top:8px}.go:disabled{opacity:.6}`
    + `label{display:block;font-size:14px;font-weight:600;margin:0 0 4px}input{display:block;width:100%;font:inherit;font-size:16px;padding:10px 12px;border:1px solid ${t.muted};border-radius:${r}px;color:${t.text};background:#fff}`
    + `p{font-size:14px;line-height:1.5;margin:8px 0 0}.err{color:#b42318}.small{font-size:12px;color:${t.muted}}:focus-visible{outline:3px solid ${t.link};outline-offset:2px}`;
  return { css, small: `Only an email when it is back, from ${brand.name}. No sign-up for other email.` };
}

// The part of the site script that adds "Email me when it's back" under the add-to-cart form of a sold-out Shopify product.
// The product's own .js file says which variants are available; the button follows the variant the shopper picks.
export function restockScript(base, publicKey, cfg) {
  if (!cfg) return '';
  return `
(function(C,F){var m=location.pathname.match(/\\/products\\/([^\\/?#.]+)/);if(!m)return;
function el(t,a,x){var e=document.createElement(t);for(var k in a)e.setAttribute(k,a[k]);if(x!=null)e.textContent=x;return e;}
function cart(){return document.querySelector('form[action*="/cart/add"]');}
function start(){if(!cart())return;var root0=(window.Shopify&&Shopify.routes&&Shopify.routes.root)||"/";
fetch(root0+"products/"+m[1]+".js").then(function(r){return r.json();}).then(function(pr){if(!pr||!pr.variants)return;var host,root,form,sent={};
function cur(){var q=new URLSearchParams(location.search).get("variant"),f=form.querySelector('[name="id"]'),id=(f&&f.value)||q,v=null;
for(var i=0;i<pr.variants.length;i++)if(String(pr.variants[i].id)===String(id))v=pr.variants[i];return v||(pr.variants.length===1?pr.variants[0]:null);}
function show(){form=cart();if(!form){if(host){host.remove();host=null;}return;}var v=cur(),out=v?!v.available:!pr.available,key=v?v.id:"all";if(host&&host.k===key&&out&&host.isConnected)return;if(host){host.remove();host=null;}if(!out||sent[key])return;
host=el("div",{});host.k=key;form.parentNode.insertBefore(host,form.nextSibling);root=host.attachShadow({mode:"closed"});root.appendChild(el("style",{},C.css));
var w=el("div",{class:"r"}),ask=el("button",{class:"ask",type:"button"},"Email me when it's back");w.appendChild(ask);root.appendChild(w);
ask.onclick=function(){ask.remove();var f=el("form",{novalidate:""});f.appendChild(el("label",{for:"e"},"Email"));var em=el("input",{id:"e",type:"email",autocomplete:"email",required:""});f.appendChild(em);
var hp=el("input",{tabindex:"-1",autocomplete:"off","aria-hidden":"true",style:"position:absolute;left:-9999px"});f.appendChild(hp);var go=el("button",{class:"go",type:"submit"},"Tell me when it's back");f.appendChild(go);
var err=el("p",{class:"err",role:"alert"});err.hidden=true;f.appendChild(err);f.appendChild(el("p",{class:"small"},C.small));w.appendChild(f);em.focus();
f.onsubmit=function(ev){ev.preventDefault();go.disabled=true;err.hidden=true;fetch(F,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:em.value,website:hp.value,product_id:String(pr.id),variant_id:v?String(v.id):""})})
.then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"Something went wrong. Please try again.");return j;});})
.then(function(j){sent[key]=1;f.remove();var p=el("p",{role:"status"},j.message);w.appendChild(p);})
.catch(function(e){err.textContent=e.message;err.hidden=false;go.disabled=false;});};};}
show();document.addEventListener("change",function(){setTimeout(show,50);});window.addEventListener("popstate",show);
var last=location.search;setInterval(function(){if(location.search!==last||cart()!==form){last=location.search;show();}},500);}).catch(function(){});}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start();
})(${JSON.stringify(cfg)},${JSON.stringify(`${base}/api/v1/restock/${publicKey}`)});`;
}
