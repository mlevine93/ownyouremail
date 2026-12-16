import { h, api, state, toast, act, modal, menu, field, input, icon, go, isDirty, setDirty, num, confirmBox, pv, blurOn, setBlur } from './ui.js';
import { homePage, brandsPage, outboxPage, formsPage } from './pages/main.js';
import { peoplePage, profilePage, audiencesPage } from './pages/people.js';
import { campaignsPage, campaignPage, emailsPage, emailPage, flowsPage, flowPage } from './pages/sending.js';
import { settingsPage } from './pages/settings.js';
import { loginsPage, joinScreen } from './pages/logins.js';
import { repliesPage } from './pages/replies.js';

const root = document.getElementById('app');
// Four places to go. Everything about writing and sending lives under Emails, with its own row of tabs.
const NAV = [['home', 'Home', 'home'], ['people', 'People', 'people'], ['campaigns', 'Emails', 'send'], ['settings', 'Settings', 'cog']];
const EMAIL_TABS = [['campaigns', 'Campaigns'], ['flows', 'Automations'], ['emails', 'Saved emails'], ['outbox', 'Outbox']];
const MORE = [['audiences', 'Lists & segments', 'lists'], ['forms', 'Sign-up forms', 'form'], ['replies', 'Own Your Replies', 'chat']];
const groupOf = (section) => (EMAIL_TABS.some(([k]) => k === section) ? 'campaigns' : section);
const PAGES = {
  home: homePage, people: (a) => (a[0] ? profilePage(a[0]) : peoplePage()), audiences: audiencesPage,
  campaigns: (a) => (a[0] ? campaignPage(a[0]) : campaignsPage()), flows: (a) => (a[0] ? flowPage(a[0]) : flowsPage()),
  emails: (a) => (a[0] ? emailPage(a[0]) : emailsPage()), outbox: outboxPage, forms: formsPage, replies: repliesPage, settings: settingsPage,
};

const COLORS = ['#1f4fd8', '#0f7a4a', '#b4521a', '#7a3fc4', '#b42362', '#0c7c8a', '#5b6472'];
export const brandColor = (b) => b.theme?.primary && b.theme.primary !== '#1f6feb' ? b.theme.primary : COLORS[b.id % COLORS.length];
export const avatar = (b) => h('span', { class: 'avatar', 'aria-hidden': 'true', style: { background: brandColor(b) } }, (b.name || '?').trim()[0]?.toUpperCase() || '?');

export async function loadBrands() {
  const d = await api('GET', '/api/admin/brands');
  state.brands = d.brands;
  state.meta = { public_url: d.public_url, local: d.local, providers: d.providers, sms_providers: d.sms_providers, default_theme: d.default_theme };
  if (state.brand) state.brand = state.brands.find((b) => b.id === state.brand.id) || null;
  return d;
}

export function newBrandDialog() {
  const v = { name: '', from_email: '', postal_address: '', website: '' };
  const m = modal({
    title: 'Add a brand',
    body: h('div', { class: 'stack' },
      h('p', { class: 'muted' }, 'Each brand has its own people, emails, look and sending address. Nothing is shared between brands.'),
      field('Brand name', input('', (x) => { v.name = x; }, { placeholder: 'e.g. Corner Bakery' }), 'Your business name, the way customers know it.'),
      field('Emails come from', input('', (x) => { v.from_email = x; }, { type: 'email', placeholder: 'e.g. hello@cornerbakery.com' }), 'An email address (not a street address) your emails are sent from. Use one on your own website\'s domain, not Gmail or Yahoo. You can change it later.'),
      field('Website', input('', (x) => { v.website = x; }, { placeholder: 'https://cornerbakery.com' }), 'Your store or website address, starting with https://.'),
      field('Postal address', input('', (x) => { v.postal_address = x; }, { placeholder: 'e.g. 12 Main St, Red Bank, NJ 07701' }), 'A real mailing address (street or PO box, city, state, ZIP). It is printed at the bottom of marketing emails because US law requires one.')),
    actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: act(async () => { const r = await api('POST', '/api/admin/brands', v); m.close(); await loadBrands(); go(`/b/${r.brand.id}/home`); }) }, 'Add brand')],
  });
}

function brandMenu(anchor) {
  menu(anchor, [
    { label: 'Switch brand' },
    ...state.brands.map((b) => ({ label: b.name, icon: avatar(b), href: `#/b/${b.id}/home` })),
    '-', { label: 'All brands', icon: icon('grid'), href: '#/brands' }, ...(state.canAddBrand ? [{ label: 'Add a brand', icon: icon('plus'), onclick: newBrandDialog }] : []),
  ]);
}

const wordmark = (href) => h(href ? 'a' : 'div', { class: 'wordmark', href: href || null }, h('span', { class: 'logo', 'aria-hidden': 'true' }, icon('mail')), h('span', {}, 'Own Your Email'));

function shell(section, content) {
  const b = state.brand;
  const side = h('aside', { class: 'side' },
    wordmark('#/brands'),
    b ? h('button', { class: 'brandpick', 'aria-haspopup': 'menu', onclick: (e) => brandMenu(e.currentTarget) }, avatar(b),
      h('span', { class: 'name' }, b.name, h('span', { class: 'sub' }, b.live ? 'Live' : 'Test mode')), icon('chev'))
      : null,
    b ? h('nav', { class: 'nav', 'aria-label': 'Sections' }, NAV.map(([key, label, ic]) =>
      h('a', { href: `#/b/${b.id}/${key}`, 'aria-current': key === groupOf(section) ? 'page' : null, title: label }, icon(ic), h('span', {}, label))),
      h('details', { class: 'more', open: MORE.some(([k]) => k === section) || null }, h('summary', {}, 'More'),
        MORE.map(([key, label, ic]) => h('a', { href: `#/b/${b.id}/${key}`, 'aria-current': key === section ? 'page' : null, title: label }, icon(ic), h('span', {}, label))))) : null,
    h('div', { class: 'foot' },
      h('a', { class: 'btn ghost small', href: '#/brands' }, icon('grid'), 'All brands'),
      state.role === 'owner' ? h('a', { class: 'btn ghost small', href: '#/logins', 'aria-current': section === 'logins' ? 'page' : null }, icon('people'), 'Logins') : null,
      h('button', { class: 'btn ghost small blurswitch', type: 'button', 'aria-pressed': String(blurOn()), title: 'Blurs names, email addresses and numbers on this screen, so you can take a screenshot or share your screen. Stays on until you switch it off.',
        onclick: (e) => { setBlur(!blurOn()); e.currentTarget.setAttribute('aria-pressed', String(blurOn())); e.currentTarget.lastChild.textContent = blurOn() ? 'Blur is on' : 'Blur private info'; setTitle(); } }, icon('eye'), h('span', {}, blurOn() ? 'Blur is on' : 'Blur private info')),
      h('small', { class: 'muted', style: { padding: '4px 10px' } }, pv(state.name || state.email)),
      h('button', { class: 'btn ghost small', onclick: act(async () => { await api('POST', '/api/logout', {}); location.reload(); }) }, 'Sign out'),
      // AGPL-3.0 section 13: people using the app over a network can reach its source. A changed copy should point this at its own code.
      h('a', { class: 'muted', style: { padding: '4px 10px', fontSize: '12px' }, href: 'https://github.com/mlevine93/ownyouremail', target: '_blank', rel: 'noopener' }, 'Source code (AGPL-3.0)')));
  const banner = !b ? null : b.live
    ? h('div', { class: 'banner live' }, h('span', { class: 'grow' }, h('b', {}, 'Live. '), `Approved campaigns and automations that are on send real messages${b.from_email ? ' from ' + b.from_email : ''}.`))
    : h('div', { class: 'banner slim' }, h('span', { class: 'grow' }, h('b', {}, 'Test mode: '), 'nothing reaches anyone yet. ',
      h('a', { href: `#/b/${b.id}/outbox` }, 'See what would go out')));
  // The circuit breaker stopped marketing mail, or it cannot see bounces and spam reports at all.
  const health = !b || !b.live ? null : b.send_paused
    ? h('div', { class: 'banner bad', role: 'alert' }, h('span', { class: 'grow' }, h('b', {}, 'Marketing email is paused. '), b.send_paused.replace(/^[A-Za-z ]+ paused: /, ''), ' Order and account emails still go.'),
      h('button', { class: 'btn small', onclick: act(async () => {
        if (!(await confirmBox('Resume marketing email?', 'Held campaigns and automation emails start going out again. If bounces or spam reports stay this high, sending stops again.', { label: 'Resume sending' }))) return;
        await api('POST', `/api/admin/b/${b.id}/health/resume`, {}); await loadBrands(); toast('Sending resumed.'); rerender();
      }) }, 'Resume'))
    : b.bounce_reports === 'off'
      ? h('div', { class: 'banner slim' }, h('span', { class: 'grow' }, h('b', {}, 'Bounce and spam reports are not connected. '), 'Without them, sending cannot stop itself when a list goes bad. ', h('a', { href: `#/b/${b.id}/settings` }, 'Connect them in Settings')))
      : null;
  const sub = b && groupOf(section) === 'campaigns' ? h('nav', { class: 'subtabs', 'aria-label': 'Emails' }, EMAIL_TABS.map(([key, label]) =>
    h('a', { href: `#/b/${b.id}/${key}`, 'aria-current': key === section ? 'page' : null }, label))) : null;
  root.className = 'shell';
  root.replaceChildren(side, h('main', { class: 'main', id: 'main', tabindex: '-1' }, banner, health, sub, content));
}

let current = location.hash;
let shown = null;
let seq = 0;
// For a page that changes its own address (the Settings tabs): keeps the unsaved-changes check pointed at the right place.
export const noteAddress = () => { current = shown = location.hash; };
// After moving to a different page: start at the top, name the tab, and put keyboard focus on the new content.
// A refresh of the same page (after a save, say) leaves scroll and focus alone.
// The browser tab's name. With the privacy blur on, a heading that is someone's address stays out of it.
function setTitle() {
  const h1 = document.querySelector('#main h1');
  const title = (h1 && !(blurOn() && h1.querySelector('.pv')) ? h1.textContent : '') || document.querySelector('#main input[aria-label$=" name"]')?.value || '';
  document.title = [...new Set([title, state.brand?.name, 'Own Your Email'].filter(Boolean))].join(' · ');
}
function landed() {
  shown = location.hash;
  scrollTo(0, 0);
  setTitle();
  document.getElementById('main')?.focus({ preventScroll: true });
}
async function route() {
  const dirtyDialog = [...document.querySelectorAll('.scrim')].some((m) => m._dirty?.());
  if (location.hash !== current && (isDirty() || dirtyDialog) && !confirm('You have changes that are not saved. Leave without saving?')) { history.replaceState(null, '', current); return; }
  const moved = location.hash !== shown;
  current = location.hash;
  setDirty(null);
  document.querySelectorAll('.menu').forEach((m) => m.remove());
  // Going Back with a dialog open closes the dialog, so it does not sit over the next page.
  if (location.hash !== shown) [...document.querySelectorAll('.scrim')].reverse().forEach((m) => (m._close ? m._close() : m.remove()));
  const mine = ++seq;
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  try {
    if (parts[0] === 'join' && parts[1]) return joinScreen(root, parts[1], start);
    if (parts[0] === 'logins') { state.brand = null; const el = await loginsPage(); if (mine === seq) { shell('logins', el); if (moved) landed(); } return; }
    if (parts[0] === 'b' && parts[1]) {
      state.brand = state.brands.find((x) => String(x.id) === parts[1]) || null;
      if (!state.brand) { await loadBrands(); state.brand = state.brands.find((x) => String(x.id) === parts[1]) || null; }
      if (!state.brand) return go('/brands');
      localStorage.setItem('mailroom.brand', state.brand.id);
      const section = PAGES[parts[2]] ? parts[2] : 'home';
      const el = await PAGES[section](parts.slice(3));
      if (mine === seq) shell(section, el);
    } else {
      state.brand = null;
      if (parts[0] === 'brands' || !state.brands.length) await loadBrands();
      if (!state.brands.length || parts[0] === 'brands') { const el = await brandsPage(); if (mine === seq) { shell('', el); if (moved) landed(); } return; }
      const last = state.brands.find((x) => String(x.id) === localStorage.getItem('mailroom.brand')) || state.brands[0];
      return go(`/b/${last.id}/home`);
    }
    if (mine === seq && moved) landed();
  } catch (e) {
    if (mine === seq) shell(parts[2] || '', h('div', { class: 'card' }, h('h2', {}, 'This page could not load'), h('p', { class: 'muted' }, e.message), h('button', { class: 'btn', onclick: () => route() }, 'Try again')));
  }
}
export const rerender = () => route();

function authScreen(setup, mode) {
  const v = { email: '', password: '', setup_token: '' };
  const submit = act(async (e) => {
    e.preventDefault();
    const r = await api('POST', setup ? '/api/setup' : '/api/login', v);
    state.csrf = r.csrf; state.email = v.email;
    await start(); // signing in to connect an app goes back to its allow screen from there
  });
  root.className = 'auth';
  root.replaceChildren(h('form', { class: 'card stack', onsubmit: submit },
    h('div', {}, wordmark(),
      h('h1', {}, setup ? 'Create your account' : 'Sign in'), h('p', { class: 'muted', style: { margin: 0 } }, setup ? 'This is the owner account. It sees every brand, and you can invite others later.' : 'Your lists, emails and automations are where you left them.')),
    field('Email', input('', (x) => { v.email = x; }, { type: 'email', autocomplete: 'username', required: true })),
    field('Password', input('', (x) => { v.password = x; }, { type: 'password', autocomplete: setup ? 'new-password' : 'current-password', required: true, minlength: setup ? 10 : null }), setup ? 'At least 10 characters.' : null),
    setup && mode === 'token' ? field('Setup code', input('', (x) => { v.setup_token = x; }, { type: 'password', autocomplete: 'off', required: true }), 'The SETUP_TOKEN value from the server settings.') : null,
    setup && mode === 'blocked' ? h('div', { class: 'note warn' }, 'This copy is reachable from the internet, so first-time setup is locked. Set SETUP_TOKEN in the server environment, restart, then come back.') : null,
    h('button', { class: 'btn primary', type: 'submit', disabled: setup && mode === 'blocked' }, setup ? 'Create account and continue' : 'Sign in'),
    setup ? null : h('small', {}, 'Forgot your password? Ask the owner for a new-password link (Logins page). If you are the owner, see "Locked out" in the install guide.')));
  root.querySelector('input').focus();
}

// On a phone each table row is shown as a small card, so every cell carries its column's name (see style.css).
function labelCells(scope) {
  for (const t of scope.querySelectorAll('table')) {
    const heads = [...t.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    if (!heads.length) continue;
    for (const tr of t.querySelectorAll('tbody tr')) {
      [...tr.children].forEach((td, i) => { if (!td.hasAttribute('data-label')) td.setAttribute('data-label', td.colSpan > 1 ? '' : heads[i] || ''); });
    }
  }
}
new MutationObserver(() => labelCells(root)).observe(root, { childList: true, subtree: true });

async function start() {
  // An invite or new-password link works whether or not someone is already signed in.
  const m = /^#\/join\/([\w-]+)/.exec(location.hash);
  if (m) return joinScreen(root, m[1], start);
  const s = await api('GET', '/api/session');
  if (!s.signed_in) return authScreen(s.setup_needed, s.setup_mode);
  const back = new URLSearchParams(location.search).get('back') || '';
  if (back.startsWith('/oauth/authorize?')) { location.href = back; return; }
  state.csrf = s.csrf; state.email = s.email; state.name = s.name; state.role = s.role; state.canAddBrand = !!s.can_add_brand; state.customer = !!s.customer;
  await loadBrands();
  window.removeEventListener('hashchange', route);
  window.addEventListener('hashchange', route);
  await route();
}
document.getElementById('skip')?.addEventListener('click', () => document.getElementById('main')?.focus());
start().catch((e) => { root.textContent = 'Own Your Email could not start: ' + e.message; });
export { toast, num };
