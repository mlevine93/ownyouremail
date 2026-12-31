// Tiny DOM toolkit. No framework, no build step. Text is always set as text, never as HTML.
export const state = { csrf: '', email: '', brands: [], meta: {}, brand: null };

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (['value', 'checked', 'disabled', 'selected', 'srcdoc', 'indeterminate'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false || kid === '') continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const ICONS = {
  home: 'M3 11l9-7 9 7v8a1 1 0 01-1 1h-5v-6H9v6H4a1 1 0 01-1-1z',
  people: 'M16 19v-1a4 4 0 00-4-4H7a4 4 0 00-4 4v1M9.5 10a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM21 19v-1a4 4 0 00-3-3.9M15.5 3.2a3.5 3.5 0 010 6.6',
  lists: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  send: 'M21 3L10 14M21 3l-7 18-4-7-7-4z',
  flow: 'M6 3v6a3 3 0 003 3h6a3 3 0 013 3v6M6 3a2 2 0 100 .01M18 21a2 2 0 100-.01M6 9v12',
  mail: 'M3 6h18v12H3zM3 7l9 7 9-7',
  chat: 'M4 5h16v11H9l-5 4z',
  inbox: 'M3 13l3-8h12l3 8v6H3zM3 13h5l1 3h6l1-3h5',
  form: 'M5 3h14v18H5zM9 8h6M9 12h6M9 16h3',
  cog: 'M12 15a3 3 0 100-6 3 3 0 000 6zM19 12a7 7 0 00-.1-1.3l2-1.5-2-3.4-2.3 1a7 7 0 00-2.2-1.3L14 3h-4l-.4 2.5a7 7 0 00-2.2 1.3l-2.3-1-2 3.4 2 1.5a7 7 0 000 2.6l-2 1.5 2 3.4 2.3-1a7 7 0 002.2 1.3L10 21h4l.4-2.5a7 7 0 002.2-1.3l2.3 1 2-3.4-2-1.5c.07-.42.1-.86.1-1.3z',
  up: 'M12 19V5M5 12l7-7 7 7', down: 'M12 5v14M5 12l7 7 7-7', x: 'M6 6l12 12M18 6L6 18', plus: 'M12 5v14M5 12h14',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 100-6 3 3 0 000 6z',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1', chev: 'M7 10l5 5 5-5', grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
};
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICONS[name] || ''); svg.append(p);
  return svg;
}

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method, credentials: 'same-origin',
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(state.csrf ? { 'X-CSRF': state.csrf } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(method === 'GET' ? 'Could not reach the app. Check your internet connection and try again.' : 'Could not reach the app, so nothing was saved. Check your internet connection and try again.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (res.status === 401 && !path.startsWith('/api/login') && !path.startsWith('/api/session')) {
    // Signed out in the middle of writing something: keep the page so the work is not lost.
    if (isDirty()) throw new Error('You were signed out, so this was not saved. Open the app in a new tab, sign in there, then come back and save again.');
    location.reload(); throw new Error('Please sign in again.');
  }
  if (!res.ok) throw new Error(data?.error || (res.status >= 500 ? 'That did not work, and nothing was changed. Try again in a moment; if it keeps happening, restart the app and check its log.' : `Something went wrong (${res.status}).`));
  return data;
}
// Privacy blur: one switch (side menu) that blurs people's details and the numbers, for screenshots and screen shares.
// It only changes how this browser draws the page: the data is still on the page, and exports are not touched.
// Anything wrapped in pv() is blurred while the switch is on; the choice is kept in this browser until switched off.
export const pv = (...kids) => h('span', { class: 'pv' }, ...kids);
export const blurOn = () => document.documentElement.classList.contains('blur-on');
export function setBlur(on) {
  document.documentElement.classList.toggle('blur-on', !!on);
  try { localStorage.setItem('mailroom.blur', on ? '1' : '0'); } catch { /* private window: lasts until the tab closes */ }
}
try { if (localStorage.getItem('mailroom.blur') === '1') document.documentElement.classList.add('blur-on'); } catch { /* no storage */ }

export const B = (path = '') => `/api/admin/b/${state.brand.id}${path}`;

export function toast(message, bad = false) {
  const box0 = document.getElementById('toasts');
  // The same error twice in a row shows once.
  if (bad && [...box0.querySelectorAll('.toast.bad span')].some((x) => x.textContent === message)) return;
  const t = h('div', { class: 'toast' + (bad ? ' bad' : ''), role: bad ? 'alert' : null }, h('span', {}, message),
    bad ? h('button', { class: 'toast-x', 'aria-label': 'Dismiss', onclick: () => t.remove() }, '×') : null);
  const box = document.getElementById('toasts');
  if (bad) [...box.querySelectorAll('.toast.bad')].slice(0, -2).forEach((x) => x.remove());
  box.append(t);
  setTimeout(() => t.remove(), bad ? 30000 : 3200);
}
// Wrap a click handler: disable the button while it runs and show any error.
export const act = (fn) => async (e) => {
  const btn = e?.currentTarget?.tagName === 'BUTTON' ? e.currentTarget : null;
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
  const slow = btn ? setTimeout(() => btn.classList.add('busy'), 400) : null;
  // A step that worked clears the error messages left over from earlier tries.
  const before = [...document.querySelectorAll('#toasts .toast.bad')];
  try { await fn(e); before.forEach((x) => x.remove()); } catch (err) { toast(err.message, true); } finally { clearTimeout(slow); if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); btn.classList.remove('busy'); } }
};

export function modal({ title, body, actions = [], size = '', onClose, priv = false }) {
  const last = document.activeElement;
  const app = document.getElementById('app');
  let touched = false;
  const top = () => scrim === [...document.querySelectorAll('.scrim')].pop();
  const close = () => {
    scrim.remove(); document.removeEventListener('keydown', onKey);
    const below = [...document.querySelectorAll('.scrim')].pop();
    if (below) below.inert = false; else if (app) app.inert = false;
    onClose?.(); last?.focus?.();
  };
  // Escape, the X and a click outside all ask first when something was typed or chosen. The dialog's own buttons close it directly.
  let asking = false;
  const tryClose = async () => {
    if (!touched) return close();
    if (asking) return;
    asking = true;
    const yes = await confirmBox('Close without saving?', 'What you typed in this box will be lost.', { label: 'Close without saving', danger: true });
    asking = false;
    if (yes) close();
  };
  const onKey = (e) => {
    if (!top()) return;
    if (e.key === 'Escape') { e.preventDefault(); tryClose(); return; }
    if (e.key !== 'Tab') return;
    // Keep Tab inside the dialog.
    const f = [...box.querySelectorAll('a[href], button, input, select, textarea, [contenteditable=true], [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && x.offsetParent !== null);
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
  };
  const box = h('div', { class: 'modal ' + size, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('header', {}, h('h2', { class: priv ? 'pv' : null }, title), h('button', { class: 'btn ghost small', 'aria-label': 'Close', onclick: () => tryClose() }, icon('x'))),
    body,
    actions.length ? h('footer', {}, actions) : null);
  box.addEventListener('input', () => { touched = true; });
  box.addEventListener('change', () => { touched = true; });
  const scrim = h('div', { class: 'scrim', onmousedown: (e) => { if (e.target === scrim) tryClose(); } }, box);
  const under = [...document.querySelectorAll('.scrim')].pop();
  if (under) under.inert = true; else if (app) app.inert = true;
  scrim._close = close; scrim._dirty = () => touched;
  document.body.append(scrim);
  document.addEventListener('keydown', onKey);
  // With the privacy blur on, a box holding someone's details is not focused for them: focus would show it.
  const first = box.querySelector('input, textarea, select');
  ((first && !(blurOn() && first.classList.contains('pvi')) ? first : null) || box.querySelector('button.primary') || box.querySelector('button'))?.focus();
  return { close, box };
}

// priv blurs the text and privTitle the heading while the privacy blur is on, for boxes that name a person.
export function confirmBox(title, text, { label = 'Confirm', danger = false, go = false, priv = false, privTitle = false, size = '' } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const m = modal({
      title, size, priv: privTitle, body: typeof text === 'string' ? h('p', { class: priv ? 'pv' : null }, text) : text, onClose: () => { if (!done) resolve(false); },
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn ' + (danger ? 'danger' : go ? 'go' : 'primary'), onclick: () => { done = true; m.close(); resolve(true); } }, label)],
    });
  });
}

export function menu(anchor, items) {
  document.querySelectorAll('.menu').forEach((m) => m.remove());
  const el = h('div', { class: 'menu', role: 'menu' }, items.map((it) =>
    it === '-' ? h('hr') : it.label && !it.onclick && !it.href ? h('div', { class: 'lbl' }, it.label)
      : it.href ? h('a', { href: it.href, role: 'menuitem', onclick: () => el.remove() }, it.icon, it.label)
        : h('button', { role: 'menuitem', onclick: () => { el.remove(); it.onclick(); } }, it.icon, it.label)));
  // Inside a dialog the page behind is switched off, so the menu must live in the dialog's layer.
  const layer = [...document.querySelectorAll('.scrim')].pop();
  (layer || document.body).append(el);
  const r = anchor.getBoundingClientRect();
  const sx = layer ? 0 : scrollX; const sy = layer ? 0 : scrollY;
  if (layer) el.style.position = 'fixed';
  el.style.left = Math.max(8, Math.min(r.left + sx, sx + innerWidth - el.offsetWidth - 8)) + 'px';
  const below = r.bottom + sy + 6;
  el.style.top = (r.bottom + el.offsetHeight + 12 > innerHeight ? Math.max(sy + 8, r.top + sy - el.offsetHeight - 6) : below) + 'px';
  const off = (e) => { if (!el.contains(e.target)) { el.remove(); document.removeEventListener('mousedown', off); } };
  setTimeout(() => document.addEventListener('mousedown', off));
  el.querySelector('button, a')?.focus();
  // Arrow keys move through the menu; Escape closes only the menu, not a dialog behind it.
  el.addEventListener('keydown', (e) => {
    const items = [...el.querySelectorAll('button, a')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); el.remove(); anchor.focus(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
  });

  return el;
}

export const field = (label, input, hint) => h('label', { class: 'f' }, label, input, hint ? h('span', { class: 'hint' }, hint) : null);
export const input = (value, oninput, attrs = {}) => h('input', { type: 'text', value: value ?? '', oninput: (e) => oninput?.(e.target.value), ...attrs });
export const textarea = (value, oninput, attrs = {}) => h('textarea', { oninput: (e) => oninput?.(e.target.value), ...attrs }, value ?? '');
export const select = (options, value, onchange, attrs = {}) =>
  h('select', { onchange: (e) => onchange?.(e.target.value), ...attrs }, options.map(([v, label]) => h('option', { value: v, selected: String(v) === String(value) }, label)));
export const check = (label, checked, onchange, hint) =>
  h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!checked, onchange: (e) => onchange?.(e.target.checked) }), h('span', {}, label, hint ? h('small', { style: { display: 'block' } }, hint) : null));
export const seg = (options, value, onchange) => {
  const el = h('div', { class: 'seg', role: 'group' }, options.map(([v, label]) =>
    h('button', { type: 'button', 'aria-pressed': String(v === value), onclick: () => { [...el.children].forEach((b, i) => b.setAttribute('aria-pressed', String(options[i][0] === v))); onchange(v); } }, label)));
  return el;
};

export const num = (n) => Number(n || 0).toLocaleString('en-US');
// "1 person", "2 people", "1 text", "3 texts"
export const count = (n, one, many) => `${num(n)} ${Number(n) === 1 ? one : many || one + 's'}`;
export const people = (n) => count(n, 'person', 'people');
export const pct = (a, b) => (b ? Math.round((100 * (a || 0)) / b) + '%' : '–');
// Money in the shop's own currency (from its orders), dollars when unknown. Whole amounts from 1,000 up.
export const money = (v, cur) => {
  const n = Number(v || 0);
  const digits = Math.abs(n) >= 1000 || Number.isInteger(n) ? 0 : 2;
  // Orders in more than one currency: show the plain total and say so, rather than a wrong symbol.
  if (cur === 'mixed') return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }) + ' (mixed currencies)';
  try { return n.toLocaleString('en-US', { style: 'currency', currency: /^[A-Z]{3}$/.test(cur || '') ? cur : 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }); }
  catch { return '$' + n.toFixed(digits); }
};
// "Money made" for one email, campaign or automation: credited orders, the last email opened or clicked within 5 days.
export const MONEY_HELP = 'Orders placed within 5 days of opening or clicking this email. Each order counts once, for the last email the buyer opened or clicked.';
export const when = (ts) => (ts ? new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '–');
export const day = (ts) => (ts ? new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '–');
export function ago(ts) {
  if (!ts) return '–';
  const s = (Date.now() - ts) / 1000;
  if (s < 0) { const f = -s; return f < 3600 ? `in ${Math.ceil(f / 60)} min` : f < 86400 ? `in ${Math.round(f / 3600)} hr` : `in ${Math.round(f / 86400)} days`; }
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} hr ago` : s < 30 * 86400 ? `${Math.floor(s / 86400)} days ago` : day(ts);
}

const STATUS = {
  subscribed: ['good', 'Subscribed'], none: ['', 'No consent yet'], unsubscribed: ['warn', 'Unsubscribed'], bounced: ['bad', 'Bounced'], complained: ['bad', 'Reported spam'],
  sent: ['good', 'Sent'], dry: ['info', 'Test mode'], queued: ['warn', 'Waiting'], sending: ['warn', 'Sending'], testing: ['warn', 'Testing subjects'], failed: ['bad', 'Failed'], skipped: ['', 'Skipped'],
  draft: ['', 'Draft'], live: ['good', 'On'], paused: ['warn', 'Paused'], scheduled: ['info', 'Approved'], cancelled: ['', 'Cancelled'],
  active: ['info', 'In progress'], done: ['good', 'Finished'], exited: ['', 'Left early'],
};
export const pill = (status, label) => h('span', { class: 'pill ' + (STATUS[status]?.[0] || '') }, label || STATUS[status]?.[1] || status);

export const empty = (title, text, action) => h('div', { class: 'empty' }, h('h2', {}, title), h('p', {}, text), action || null);
export const pagehead = (title, sub, ...actions) => h('div', { class: 'pagehead' }, h('div', { class: 'grow' }, h('h1', {}, title), sub ? h('p', {}, sub) : null), h('div', { class: 'row' }, actions));
export const go = (path) => { location.hash = path; };
export const link = (path) => `#/b/${state.brand.id}/${path}`;

export function pager(data, onPage) {
  const pages = Math.max(1, Math.ceil(data.total / data.size));
  return h('div', { class: 'pager' }, pv(num(data.total)), ' total',
    pages > 1 ? [h('button', { class: 'btn small', disabled: data.page <= 1, onclick: () => onPage(data.page - 1) }, 'Previous'), `Page ${data.page} of ${pages}`,
      h('button', { class: 'btn small', disabled: data.page >= pages, onclick: () => onPage(data.page + 1) }, 'Next')] : null);
}

export async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied.'); } catch { toast('Could not copy. Select the text and copy it by hand.', true); }
}

// Pages register a "has unsaved changes" check so navigation can warn first.
let dirtyCheck = null;
export const setDirty = (fn) => { dirtyCheck = fn; };
export const isDirty = () => { try { return !!dirtyCheck?.(); } catch { return false; } };
window.addEventListener('beforeunload', (e) => { if (isDirty()) { e.preventDefault(); e.returnValue = ''; } });

// replaceChildren() turns a null child into the text "null"; this skips null, false and '' the way h() does.
export const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false && k !== '').map((k) => (k.nodeType ? k : document.createTextNode(String(k)))));
