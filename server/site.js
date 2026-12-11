// Product views from the shop's own website. A small script on the site records "Viewed Product" (and once a visit
// "Active on Site") for people who arrived from one of the brand's emails. Nobody is tracked who did not click an email:
// the email link carries a signed visitor code, the script keeps it in that browser, and only that code can record
// events, for that one person. Anonymous visitors send nothing.
import { trackEvent } from './audience.js';
import { brandSuspended } from './hosted.js';
import { sha } from './crypto.js';
import { themeOf } from './render.js';
import { parse } from './db.js';
import { restockScript } from './restock.js';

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

// ---- pop-up sign-up form ----
// The brand's newest form with the pop-up switched on. What the script needs to draw it, and nothing private: the
// discount code is only ever sent back after a sign-up.
export const POPUP_SHOW = ['delay', 'exit'];
export function popupFor(app, brand) {
  if (brandSuspended(app, brand.id)) return null;
  const f = app.db.all('SELECT token, config FROM forms WHERE brand_id = ? ORDER BY id DESC', brand.id)
    .map((r) => ({ token: r.token, c: parse(r.config, {}) })).find((r) => r.c.popup?.on);
  if (!f) return null;
  const c = f.c, p = c.popup, t = themeOf(brand);
  const r = Math.min(Number(t.radius) || 0, 24);
  // Built here from checked colors and fonts, so nothing a visitor sends can reach it.
  // The overlay scrolls and the box centers with margin:auto, so on a short screen nothing is pushed out of reach.
  const css = `:host{all:initial}*{box-sizing:border-box}.w{position:fixed;inset:0;z-index:2147483646;display:flex;overflow-y:auto;padding:16px;background:rgba(0,0,0,.45);font-family:${t.font};color:${t.text}}`
    + `.b{position:relative;margin:auto;width:100%;max-width:420px;background:#fff;border:1px solid ${t.text};border-radius:${r}px;padding:28px 24px 22px}`
    + `h2{margin:0 0 8px;font-size:24px;line-height:1.2;font-family:${t.heading_font}}p{margin:0 0 14px;font-size:15px;line-height:1.5}`
    + `label{display:block;font-size:14px;font-weight:600;margin:0 0 4px}input{display:block;width:100%;font:inherit;font-size:16px;padding:10px 12px;margin:0 0 12px;border:1px solid ${t.muted};border-radius:${Math.min(r, 10)}px;color:${t.text};background:#fff}`
    + `button.go{display:block;width:100%;font:inherit;font-weight:700;font-size:16px;padding:12px;border:0;border-radius:${Math.min(r, 12)}px;background:${t.primary};color:${t.button_text};cursor:pointer}button.go:disabled{opacity:.6}`
    + `.x{position:absolute;top:8px;right:8px;width:36px;height:36px;border:0;background:none;font-size:24px;line-height:1;color:${t.muted};cursor:pointer}`
    + `.small{font-size:12px;color:${t.muted};margin:12px 0 0}.err{color:#b42318}.code{display:block;font-size:22px;font-weight:800;letter-spacing:.06em;padding:10px;margin:0 0 12px;border:2px dashed ${t.text};border-radius:${Math.min(r, 10)}px;text-align:center;user-select:all}`
    + `.t{position:fixed;left:16px;bottom:16px;z-index:2147483645;font-family:${t.font};font-weight:700;font-size:15px;padding:10px 16px;border:1px solid ${t.text};border-radius:${Math.min(r, 999)}px;background:${t.primary};color:${t.button_text};cursor:pointer}`
    + `:focus-visible{outline:3px solid ${t.link};outline-offset:2px}`;
  return {
    token: f.token, headline: c.headline || `Get email from ${brand.name}`, text: c.text || '', button: c.button || 'Sign up',
    ask_name: !!c.ask_name, consent: c.consent_text || `You will get email from ${brand.name}. Unsubscribe any time.`,
    show: POPUP_SHOW.includes(p.show) ? p.show : 'delay', delay: p.delay ?? 8, again: p.again ?? 14, teaser: p.teaser || '', css,
  };
}

// The pop-up part of the site script. Shown to nobody who came from one of the brand's emails (they are already on the
// list), nobody who signed up here before, and nobody who closed it in the last few days. Built with the page's own
// DOM methods in a closed-off shadow root, so the shop's styles cannot break it and no text is ever read as HTML.
function popupScript(base, pop) {
  if (!pop) return '';
  return `
(function(C,F){var S="oye_popup";
function state(){try{if(localStorage.getItem("oye_visitor"))return "done";return localStorage.getItem(S);}catch(e){return null;}}
function snoozed(){var c=Number(state())||0;return c&&Date.now()-c<C.again*864e5;}
if(state()==="done")return;var again=snoozed();
var host,root,box,teaser,last,done=false,busy=false;
function el(t,a,txt){var e=document.createElement(t);for(var k in a)e.setAttribute(k,a[k]);if(txt!=null)e.textContent=txt;return e;}
function setup(){if(host)return;host=el("div",{});document.body.appendChild(host);root=host.attachShadow({mode:"closed"});root.appendChild(el("style",{},C.css));}
function remember(v){try{localStorage.setItem(S,String(v));}catch(e){}}
function close(){if(busy)return;if(box){box.remove();box=null;}if(state()==="done")done=true;if(!done){remember(Date.now());showTeaser();}if(last&&last.focus)last.focus();}
function showTeaser(){if(!C.teaser||teaser||done)return;setup();teaser=el("button",{class:"t",type:"button"},C.teaser);teaser.onclick=function(){teaser.remove();teaser=null;open(true);};root.appendChild(teaser);}
function open(asked){if(box)return;if(!asked&&(state()==="done"||snoozed()))return;if(state()==="done")return;setup();last=document.activeElement;if(teaser){teaser.remove();teaser=null;}
box=el("div",{class:"w"});var b=el("div",{class:"b",role:"dialog","aria-modal":"true","aria-labelledby":"h"});box.appendChild(b);
var x=el("button",{class:"x",type:"button","aria-label":"Close"},"\\u00d7");x.onclick=close;b.appendChild(x);
b.appendChild(el("h2",{id:"h"},C.headline));if(C.text)b.appendChild(el("p",{},C.text));
var f=el("form",{novalidate:""}),n;if(C.ask_name){f.appendChild(el("label",{for:"n"},"First name"));n=el("input",{id:"n",name:"first_name",autocomplete:"given-name"});f.appendChild(n);}
f.appendChild(el("label",{for:"e"},"Email"));var em=el("input",{id:"e",name:"email",type:"email",autocomplete:"email",required:""});f.appendChild(em);
var hp=el("input",{name:"website",tabindex:"-1",autocomplete:"off","aria-hidden":"true",style:"position:absolute;left:-9999px"});f.appendChild(hp);
var err=el("p",{class:"err",role:"alert"});err.hidden=true;f.appendChild(err);var go=el("button",{class:"go",type:"submit"},C.button);f.appendChild(go);
f.appendChild(el("p",{class:"small"},C.consent));b.appendChild(f);
f.onsubmit=function(ev){ev.preventDefault();if(busy)return;busy=true;err.hidden=true;go.disabled=true;var d={email:em.value,website:hp.value};if(n)d.first_name=n.value;
fetch(F,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(d)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"Something went wrong. Please try again.");return j;});})
.then(function(j){busy=false;done=true;remember("done");f.remove();var h=b.querySelector("h2");h.textContent=j.message;if(j.discount_code){b.appendChild(el("p",{},"Your code:"));b.appendChild(el("span",{class:"code"},j.discount_code));}
var ok=el("button",{class:"go",type:"button"},"Keep shopping");ok.onclick=function(){box.remove();box=null;if(last&&last.focus)last.focus();};b.appendChild(ok);ok.focus();})
.catch(function(e){busy=false;err.textContent=e.message;err.hidden=false;go.disabled=false;});};
box.addEventListener("keydown",function(e){if(e.key==="Escape"){close();return;}
if(e.key==="Tab"){var q=b.querySelectorAll("button:not([disabled]),input:not([tabindex='-1'])"),a=q[0],z=q[q.length-1],at=root.activeElement;
if(e.shiftKey&&at===a){e.preventDefault();z.focus();}else if(!e.shiftKey&&at===z){e.preventDefault();a.focus();}}});box.addEventListener("click",function(e){if(e.target===box)close();});
root.appendChild(box);(n||em).focus();}
function start(){if(again){if(C.teaser)showTeaser();return;}var fired=false;function fire(){if(fired)return;fired=true;open();}
var coarse=window.matchMedia&&matchMedia("(pointer:coarse)").matches;
if(C.show==="exit"&&!coarse){document.addEventListener("mouseout",function(e){if(!e.relatedTarget&&e.clientY<=0)fire();});}
else setTimeout(fire,Math.max(0,C.delay)*1000);}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start();
})(${JSON.stringify(pop)},${JSON.stringify(`${base}/api/v1/forms/${pop.token}`)});`;
}

// The script the shop puts on every page. Plain JavaScript, no cookies: the code is kept in the browser's storage.
// The code is taken out of the address bar before anything else, so it is never copied or shared with the page link.
export function siteScript(base, publicKey, popup = null, restock = null) {
  const endpoint = `${base}/t/v/${publicKey}`;
  return `/* Own Your Email: records product views for people who arrived from your emails, shows your sign-up pop-up and back-in-stock button. */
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
if(!a)send("Active on Site",{url:page});}}catch(e){}})();${popupScript(base, popup)}${restockScript(base, publicKey, restock)}
`;
}
