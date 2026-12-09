// Product views from the shop's own website. A small script on the site records "Viewed Product" (and once a visit
// "Active on Site") for people who arrived from one of the brand's emails. Nobody is tracked who did not click an email:
// the email link carries a signed visitor code, the script keeps it in that browser, and only that code can record
// events, for that one person. Anonymous visitors send nothing.
import { trackEvent } from './audience.js';
import { brandSuspended } from './hosted.js';
import { sha } from './crypto.js';

export const VISITOR_PARAM = '_oye';
export const SITE_EVENTS = ['Viewed Product', 'Active on Site'];
const HOUR = 3600e3;
const DAY = 86400e3;
// A visitor code works for 60 days after the click that brought it. A newer click brings a fresh one.
const CODE_DAYS = 60;

// "<profile id>.<day issued>.<signature>". The signature ties it to one brand, one person and that day.
export const visitorCode = (app, brandId, profileId) => {
  const day = Math.floor(app.now() / DAY);
  return `${profileId}.${day}.${app.secrets.sign(`visitor|${brandId}|${profileId}|${day}`)}`;
};
export function readVisitor(app, brandId, code) {
  const m = /^(\d{1,12})\.(\d{1,7})\.([A-Za-z0-9_-]{20,40})$/.exec(String(code || ''));
  if (!m || !app.secrets.verify(`visitor|${brandId}|${m[1]}|${m[2]}`, m[3])) return 0;
  const age = Math.floor(app.now() / DAY) - Number(m[2]);
  return age >= -1 && age < CODE_DAYS ? Number(m[1]) : 0;
}

// The shop's own web addresses: the brand's website and its connected Shopify store. "www." is the same site.
const bare = (h) => String(h || '').toLowerCase().replace(/^www\./, '');
export function siteHosts(app, brand) {
  const hosts = new Set();
  try { if (brand.website) hosts.add(bare(new URL(/^https?:\/\//i.test(brand.website) ? brand.website : 'https://' + brand.website).hostname)); } catch { /* no website set */ }
  const shop = app.db.get(`SELECT shop FROM shopify_stores WHERE brand_id = ? AND status = 'connected'`, brand.id)?.shop;
  if (shop) hosts.add(bare(shop));
  hosts.delete('');
  return hosts;
}
export const onSite = (hosts, url) => { try { return hosts.has(bare(new URL(url).hostname)); } catch { return false; } };

// The script was loaded by a page on that same web address in the last 30 days. Until then, links to it stay exactly
// as written: a website without the script would leave the code in the address bar.
// The exact host, "www." kept: a www site and a bare one can be different pages.
const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
export const scriptSeen = (app, brandId, host) => (app.db.get('SELECT ts FROM site_seen WHERE brand_id = ? AND host = ?', brandId, host)?.ts || 0) > app.now() - 30 * DAY;
export function markScriptSeen(app, brand, referer) {
  const host = hostOf(String(referer || ''));
  if (!host || !siteHosts(app, brand).has(bare(host))) return false;
  const at = app.db.get('SELECT ts FROM site_seen WHERE brand_id = ? AND host = ?', brand.id, host)?.ts || 0;
  if (at < app.now() - HOUR) app.db.run('INSERT INTO site_seen(brand_id, host, ts) VALUES(?, ?, ?) ON CONFLICT(brand_id, host) DO UPDATE SET ts = excluded.ts', brand.id, host, app.now());
  return true;
}

// An email link to the shop's own site gets the visitor code, so the script there knows who arrived.
export function withVisitor(app, brand, profileId, url) {
  if (!profileId || !onSite(siteHosts(app, brand), url) || !scriptSeen(app, brand.id, hostOf(url))) return url;
  try {
    const u = new URL(url);
    u.searchParams.set(VISITOR_PARAM, visitorCode(app, brand.id, profileId));
    return u.toString();
  } catch { return url; }
}

const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const web = (v) => { const s = text(v, 1000); return /^https?:\/\//i.test(s) ? s : ''; };
// A page address never keeps the visitor code, so it cannot end up in a reminder link.
const withoutCode = (url) => { try { const u = new URL(url); u.searchParams.delete(VISITOR_PARAM); return u.toString(); } catch { return ''; } };

// One event from the site script.
export function recordSiteEvent(app, brand, body) {
  if (brandSuspended(app, brand.id)) return { ok: false };
  const profileId = readVisitor(app, brand.id, body?.v);
  const profile = profileId && app.db.get('SELECT id FROM profiles WHERE id = ? AND brand_id = ?', profileId, brand.id);
  if (!profile) return { ok: false };
  const name = SITE_EVENTS.includes(body?.event) ? body.event : '';
  if (!name) return { ok: false };
  const p = body?.props && typeof body.props === 'object' ? body.props : {};
  // A page address must be on the shop's own site, so an email never links somewhere else. A brand with no website
  // and no connected store has no site to check against, so nothing is recorded.
  const url = web(p.url) && withoutCode(web(p.url));
  const pageUrl = url && onSite(siteHosts(app, brand), url) ? url : '';
  if (!pageUrl) return { ok: false };
  const now = app.now();
  if (name === 'Active on Site') {
    const res = trackEvent(app, brand.id, profile.id, { name, props: { url: pageUrl }, dedupe_key: `site:active:${profile.id}:${Math.floor(now / DAY)}` });
    return { ok: true, recorded: res.recorded };
  }
  const props = {
    product_id: text(p.product_id, 80), name: text(p.name, 200), url: pageUrl,
    image: /^https:\/\//i.test(web(p.image)) ? web(p.image) : '',
    price: Number.isFinite(Number(p.price)) && Number(p.price) >= 0 && p.price !== '' && p.price != null ? Math.round(Number(p.price) * 100) / 100 : null,
  };
  // The same person viewing the same product again within the hour is one view.
  const which = sha(props.product_id || props.url).slice(0, 16);
  const res = trackEvent(app, brand.id, profile.id, { name, props, value: props.price ?? undefined, dedupe_key: `site:view:${profile.id}:${which}:${Math.floor(now / HOUR)}` });
  return { ok: true, recorded: res.recorded };
}

// The script the shop puts on every page. Plain JavaScript, no cookies: the code is kept in the browser's storage.
// The code is taken out of the address bar before anything else, so it is never copied or shared with the page link.
export function siteScript(base, publicKey) {
  const endpoint = `${base}/t/v/${publicKey}`;
  return `/* Own Your Email: records product views for people who arrived from your emails. */
(function(){var E=${JSON.stringify(endpoint)},P=${JSON.stringify(VISITOR_PARAM)},K="oye_visitor",v=null;
try{var q=new URLSearchParams(location.search);v=q.get(P);
if(v){q.delete(P);var s=q.toString();history.replaceState(history.state,"",location.pathname+(s?"?"+s:"")+location.hash);}}catch(e){}
try{if(v)localStorage.setItem(K,v);else v=localStorage.getItem(K);}catch(e){}
function send(ev,p){if(!v)return;try{var b=JSON.stringify({v:v,event:ev,props:p||{}});
if(navigator.sendBeacon&&navigator.sendBeacon(E,new Blob([b],{type:"text/plain"})))return;
fetch(E,{method:"POST",body:b,keepalive:true,headers:{"Content-Type":"text/plain"}}).catch(function(){});}catch(e){}}
window.ownYourEmail={track:send};
if(!v)return;
try{function meta(n){var e=document.querySelector('meta[property="'+n+'"]');return e?e.content:"";}
var pq=new URLSearchParams(location.search);pq.delete(P);var ps=pq.toString(),page=location.origin+location.pathname+(ps?"?"+ps:""),m=window.ShopifyAnalytics&&window.ShopifyAnalytics.meta,pr=m&&m.product;
if(pr||/product/i.test(meta("og:type"))){var vr=pr&&pr.variants&&pr.variants[0],price=vr&&vr.price!=null?vr.price/100:parseFloat(meta("product:price:amount")||meta("og:price:amount"));
send("Viewed Product",{product_id:pr?String(pr.id):"",name:meta("og:title")||document.title,url:page,image:meta("og:image").replace(/^\\/\\//,"https://"),price:isNaN(price)?null:price});}
else{var a=null;try{a=sessionStorage.getItem(K+"_a");sessionStorage.setItem(K+"_a","1");}catch(e){}
if(!a)send("Active on Site",{url:page});}}catch(e){}})();
`;
}
