import { pv, h, fill, api, state, toast, act, modal, confirmBox, field, input, pill, pagehead, empty, day, ago, when, copy, icon } from '../ui.js';
import { rerender } from '../app.js';

// Pick "every brand" or a list of them. Returns the element and a getter.
function accessPicker(start) {
  const v = { all_brands: !!start.all_brands, brands: [...(start.brands || [])] };
  const boxes = h('div', { class: 'stack', style: { gap: '6px', paddingLeft: '26px' } }, state.brands.map((b) =>
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v.brands.includes(b.id), disabled: v.all_brands, onchange: (e) => { v.brands = e.target.checked ? [...v.brands, b.id] : v.brands.filter((x) => x !== b.id); } }), b.name)));
  const setAll = (all) => { v.all_brands = all; boxes.querySelectorAll('input').forEach((i) => { i.disabled = all; }); };
  const name = 'acc-' + Math.random().toString(36).slice(2);
  const el = h('div', { class: 'stack', style: { gap: '8px' } },
    h('label', { class: 'check' }, h('input', { type: 'radio', name, checked: v.all_brands, onchange: () => setAll(true) }), h('span', {}, 'Every brand, including ones added later')),
    h('label', { class: 'check' }, h('input', { type: 'radio', name, checked: !v.all_brands, onchange: () => setAll(false) }), h('span', {}, 'Only these:')),
    boxes);
  return { el, get: () => ({ all_brands: v.all_brands, brands: v.all_brands ? [] : v.brands }) };
}

function showLink(title, text, url) {
  modal({
    title,
    body: h('div', { class: 'stack' }, h('p', {}, text), h('pre', { class: 'snip' }, url),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => copy(url) }, icon('copy'), 'Copy link'))),
    onClose: rerender,
  });
}

const fileSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

// Backups: the daily copies the app keeps, and the private link a scheduled job can use to fetch the newest one.
function backupsCard(b) {
  const newest = b.backups[0];
  const showBackupLink = (url) => modal({
    title: 'Your backup link',
    body: h('div', { class: 'stack' },
      h('p', {}, 'This link downloads the newest backup without signing in. Use it in a scheduled job on your own computer. The part after # is the secret: the job sends it as an "Authorization: Bearer" header to the address before the #. The install guide has a ready-made example.'),
      h('pre', { class: 'snip', id: 'backup-link-value' }, url),
      h('div', { class: 'note' }, 'Anyone with this link can download your whole list and its keys. It is shown once: when you close this box it cannot be shown again. Store it somewhere private, never in an email or a chat.'),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', id: 'copy-backup-link', type: 'button', onclick: act(async () => { await navigator.clipboard.writeText(url); toast('Copied.'); }) }, icon('copy'), 'Copy link'))),
    onClose: rerender,
  });
  const makeLink = act(async () => {
    if (b.link && !(await confirmBox('Replace the backup link?', 'The current link stops working straight away. Anything that uses it will need the new one.', { label: 'Replace link', danger: true }))) return;
    const r = await api('POST', '/api/admin/backups/link', {});
    showBackupLink(r.url);
  });
  return h('div', { class: 'card stack' },
    h('div', { class: 'row' },
      h('div', { class: 'grow' }, h('h2', {}, 'Backups'),
        h('p', { class: 'muted', style: { margin: 0 } }, newest ? `Last backup ${ago(new Date(newest.at).getTime())}. ` : 'No backup yet. ',
          b.daily ? `One is taken every day and the newest ${b.keep} are kept.` : 'Daily backups are switched off on this copy.')),
      newest ? h('a', { class: 'btn', href: '/api/admin/backups/latest.tar.gz', download: '' }, 'Download newest') : null,
      h('button', { class: 'btn', type: 'button', onclick: act(async () => { await api('POST', '/api/admin/backups', {}); toast('Backup taken.'); rerender(); }) }, 'Back up now')),
    b.last_error ? h('div', { class: 'note bad' }, `The last backup failed (${when(new Date(b.last_error.at).getTime())}): ${b.last_error.message}`) : null,
    b.backups.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Taken', 'Size'].map((x) => h('th', {}, x)))),
      h('tbody', {}, b.backups.map((x) => h('tr', {}, h('td', {}, when(new Date(x.at).getTime())), h('td', {}, fileSize(x.size)))))) : null,
    h('small', {}, 'These copies sit on the same disk as the live data. Keep one somewhere else too. A backup holds every brand\'s people and the saved sending keys, so treat the file as private.'),
    h('div', { class: 'row', style: { borderTop: '1px solid var(--line)', paddingTop: '14px' } },
      h('div', { class: 'grow' }, h('h3', { style: { margin: 0 } }, 'Backup link'),
        h('small', {}, b.link
          ? `Created ${when(new Date(b.link.created_at).getTime())}, ${b.link.last_used_at ? 'last used ' + when(new Date(b.link.last_used_at).getTime()) : 'not used yet'}.`
          : 'A private address that lets a scheduled job on your computer fetch the newest backup every day.')),
      b.link ? [
        h('button', { class: 'btn small', type: 'button', id: 'replace-backup-link', onclick: makeLink }, 'Replace link'), ' ',
        h('button', { class: 'btn small danger', type: 'button', id: 'cancel-backup-link', onclick: act(async () => {
          if (!(await confirmBox('Cancel the backup link?', 'The link stops working straight away. Your backups themselves are not touched.', { label: 'Cancel link', danger: true }))) return;
          await api('DELETE', '/api/admin/backups/link'); toast('Link cancelled.'); rerender();
        }) }, 'Cancel link')]
        : h('button', { class: 'btn primary', type: 'button', id: 'create-backup-link', onclick: makeLink }, 'Create backup link')));
}

const accessText = (u) => (u.role === 'owner' || u.all_brands ? 'Every brand'
  : u.brands.length ? u.brands.map((id) => state.brands.find((b) => b.id === id)?.name).filter(Boolean).join(', ') : 'No brands yet');

export async function loginsPage() {
  if (state.role !== 'owner') return h('div', { class: 'card' }, empty('Only the owner manages logins', 'Ask the owner if you need access to another brand.'));
  const [d, backups] = await Promise.all([api('GET', '/api/admin/users'), api('GET', '/api/admin/backups').catch(() => null)]);

  const invite = () => {
    let name = '';
    const picker = accessPicker({ all_brands: false, brands: [] });
    const m = modal({
      title: 'Invite someone',
      body: h('div', { class: 'stack' },
        field('Their name', input('', (x) => { name = x; }, { placeholder: 'e.g. Sam' })),
        h('div', {}, h('h3', { style: { marginBottom: '8px' } }, 'What they can see'), picker.el),
        h('div', { class: 'note' }, 'They can do everything inside the brands they see. Only you can delete a brand or manage logins.')),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => {
          const access = picker.get();
          if (!access.all_brands && !access.brands.length) throw new Error('Pick at least one brand, or choose every brand.');
          const r = await api('POST', '/api/admin/invites', { name, ...access });
          m.close();
          showLink('Invite link ready', 'Send this link to them yourself, by text or email. It works once and runs out in 7 days. They pick their own email and password.', r.link);
        }) }, 'Make invite link')],
    });
  };

  const editAccess = (u) => {
    const picker = accessPicker(u);
    const m = modal({
      title: `What ${u.name || u.email} can see`, priv: true,
      body: picker.el,
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => { await api('PATCH', `/api/admin/users/${u.id}`, picker.get()); m.close(); toast('Saved.'); rerender(); }) }, 'Save')],
    });
  };

  const rows = d.users.map((u) => h('tr', {},
    h('td', {}, h('b', {}, pv(u.name || u.email)), u.name ? h('small', { class: 'pv', style: { display: 'block' } }, u.email) : null),
    h('td', {}, pill(u.role === 'owner' ? 'live' : 'draft', u.role === 'owner' ? 'Owner' : 'Member'), u.id === d.me ? h('small', {}, ' (you)') : null),
    h('td', {}, accessText(u)),
    h('td', {}, day(u.created_at)),
    h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } }, u.role === 'owner' ? null : [
      h('button', { class: 'btn small', onclick: () => editAccess(u) }, 'Access'), ' ',
      h('button', { class: 'btn small', onclick: act(async () => {
        if (!(await confirmBox('Make a new-password link?', `For when ${u.name || u.email} forgets their password. The link works once, runs out in 24 hours, and signs them out everywhere when used.`, { label: 'Make link', priv: true }))) return;
        const r = await api('POST', `/api/admin/users/${u.id}/reset`, {});
        showLink('New-password link', 'Send this to them yourself. It works once and runs out in 24 hours.', r.link);
      }) }, 'Password link'), ' ',
      h('button', { class: 'btn small danger', onclick: act(async () => {
        if (!(await confirmBox(`Remove ${u.name || u.email}?`, 'They are signed out straight away and can no longer sign in. Nothing they made is deleted.', { label: 'Remove login', danger: true, privTitle: true }))) return;
        await api('DELETE', `/api/admin/users/${u.id}`); toast('Removed.'); rerender();
      }) }, 'Remove')])));

  return h('div', { class: 'stack' },
    pagehead('Logins', 'Who can sign in, and which brands each person sees.', h('button', { class: 'btn primary', onclick: invite }, icon('plus'), 'Invite someone')),
    h('div', { class: 'card flush' }, h('table', {}, h('thead', {}, h('tr', {}, ['Person', 'Role', 'Sees', 'Since', ''].map((x) => h('th', {}, x)))), h('tbody', {}, rows))),
    d.invites.length ? h('div', { class: 'card stack' }, h('h2', {}, 'Links not used yet'),
      h('ul', { class: 'plain' }, d.invites.map((i) => h('li', { class: 'row', style: { padding: '6px 0' } },
        h('span', { class: 'grow' }, i.kind === 'reset' ? ['New-password link for ', pv(i.name || 'a member')] : ['Invite for ', pv(i.name || 'someone')], h('small', {}, ` · runs out ${ago(i.expires_at)}`)),
        h('button', { class: 'btn small', onclick: act(async () => { await api('DELETE', `/api/admin/invites/${i.id}`); rerender(); }) }, 'Cancel link')))),
      h('small', {}, 'For safety a link is only shown once. If one was lost, cancel it and make a new one.')) : null,
    backups ? backupsCard(backups) : null);
}

// The page someone lands on from an invite or new-password link. Works whether or not they are signed in.
export async function joinScreen(root, token, done) {
  root.className = 'auth';
  let info;
  try { info = await api('GET', `/api/invite/${encodeURIComponent(token)}`); }
  catch (e) {
    fill(root, h('div', { class: 'card stack' }, h('h1', {}, 'This link no longer works'), h('p', { class: 'muted' }, e.message), h('button', { class: 'btn', onclick: () => { location.hash = '#/'; location.reload(); } }, 'Go to sign in')));
    return;
  }
  const reset = info.kind === 'reset';
  const v = { name: info.name || '', email: '', password: '' };
  const submit = act(async (e) => {
    e.preventDefault();
    const r = await api('POST', `/api/invite/${encodeURIComponent(token)}`, v);
    state.csrf = r.csrf;
    history.replaceState(null, '', '#/');
    await done();
  });
  fill(root, h('form', { class: 'card stack', onsubmit: submit },
    h('div', {}, h('h1', {}, reset ? 'Choose a new password' : `Welcome${info.name ? ', ' + info.name : ''}`),
      h('p', { class: 'muted' }, reset ? `For ${info.email}. You'll be signed out everywhere else.` : 'Set up your login for Own Your Email.')),
    reset ? null : field('Your name', input(v.name, (x) => { v.name = x; }, { autocomplete: 'name' })),
    reset ? null : field('Email', input('', (x) => { v.email = x; }, { type: 'email', autocomplete: 'username', required: true })),
    field('Password', input('', (x) => { v.password = x; }, { type: 'password', autocomplete: 'new-password', required: true, minlength: 10 }), 'At least 10 characters.'),
    h('button', { class: 'btn primary', type: 'submit' }, reset ? 'Save new password' : 'Create my login')));
  root.querySelector('input')?.focus();
}
