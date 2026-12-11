import { pv, h, fill, api, B, state, toast, act, modal, confirmBox, field, input, textarea, select, check, pill, empty, pagehead, pager, num, pct, when, ago, link, copy, icon, money, MONEY_HELP } from '../ui.js';
import { avatar, newBrandDialog, rerender } from '../app.js';

// One bar per day for the last 30 days. Each bar says its own day and value on hover.
function dayBars(rows, today, value, show, aria, emptyText) {
  const byDay = Object.fromEntries(rows.map((x) => [x.day, value(x)]));
  const days = Array.from({ length: 30 }, (_, i) => ({ day: today - 29 + i, v: byDay[today - 29 + i] || 0 }));
  const max = Math.max(...days.map((x) => x.v));
  if (!max) return h('p', { class: 'muted' }, emptyText);
  const date = (day) => new Date(day * 86400000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return h('div', { class: 'bars', role: 'img', 'aria-label': aria }, days.map((x) =>
    h('div', { class: x.v ? '' : 'zero', style: { height: Math.max(2, (100 * x.v) / max) + '%' }, title: `${date(x.day)}: ${show(x.v)}` })));
}

const stat = (value, label, sub) => h('div', { class: 'card stat' }, h('b', {}, value), h('span', {}, label), sub ? h('small', { class: 'muted' }, sub) : null);

// Why each setup step matters, in one line, and where its button goes.
const STEP = {
  identity: ['Say who the email is from', 'Add your From address and the postal address the law requires at the bottom of marketing email.', 'settings/brand', 'Add my details'],
  provider: ['Connect a sending service', 'A sending service delivers your email to inboxes. Resend is free to start and takes about 15 minutes.', 'settings/sending', 'Connect sending'],
  test: ['Send yourself a test email', 'On the Sending tab, press "Send me a test email". If it lands in your inbox, sending works.', 'settings/sending', 'Send a test'],
  people: ['Bring in your people', 'Import a CSV from the tool you use now, or add a few people by hand.', 'people', 'Add people'],
  write: ['Write your first campaign', 'One email to one list. In test mode it is written to the Outbox and reaches no one.', 'campaigns', 'Write a campaign'],
  live: ['Go live', 'When the practice run looks right, switch this brand from test mode to live.', 'settings/sending', 'Review and go live'],
};

export async function homePage() {
  const [d, tests] = await Promise.all([api('GET', B('/dashboard')), api('GET', B('/messages?status=sent&kind=test&channel=email&page=1')).catch(() => ({ total: 0 }))]);
  const b = state.brand;
  const m = d.messages;
  const out = (m.sent || 0) + (m.dry || 0);
  const joined = (d.join_daily || []).reduce((a, x) => a + x.n, 0);
  const was = Object.fromEntries(d.checklist.map((c) => [c.key, c.done]));
  const steps = [['identity', was.identity], ['provider', was.provider], ['test', (tests.total || 0) > 0], ['people', was.people], ['write', d.counts.approved_campaigns > 0], ['live', was.live]]
    .map(([key, done]) => ({ key, done: !!done, title: STEP[key][0], why: STEP[key][1], to: STEP[key][2], cta: STEP[key][3] }));
  const todo = b.demo ? [] : steps.filter((c) => !c.done); // the demo shop shows its numbers, not setup steps
  const doneCount = steps.length - todo.length;
  const days = [];
  const byDay = Object.fromEntries(d.daily.map((x) => [x.day, x]));
  for (let i = 29; i >= 0; i--) days.push(byDay[d.today - i] || { sent: 0, dry: 0 });
  const max = Math.max(1, ...days.map((x) => (x.sent || 0) + (x.dry || 0)));
  return h('div', { class: 'stack' },
    b.demo ? h('div', { class: 'note' }, 'This is a demo shop. Every person, email and order in it is made up, and it stays in test mode, so it can never email anyone.') : null,
    pagehead(b.name, [todo.length ? `${doneCount} of ${steps.length} setup steps done.` : 'The last 30 days.', b.managed_usage?.limit ? pv(` ${num(b.managed_usage.sent)} of ${num(b.managed_usage.limit)} emails this month.`) : null],
      todo.length ? null : h('a', { class: 'btn', href: link('flows') }, icon('flow'), 'Automations'), todo.length ? null : h('a', { class: 'btn primary', href: link('campaigns') }, icon('send'), 'New campaign')),
    todo.length ? h('section', { class: 'next', 'aria-label': 'What to do next' },
      h('span', { class: 'eyebrow' }, `Level ${steps.indexOf(todo[0]) + 1} of ${steps.length}`),
      h('h2', {}, todo[0].title), h('p', {}, todo[0].why),
      h('a', { class: 'btn primary big', href: link(todo[0].to) }, todo[0].cta),
      h('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Setup progress', 'aria-valuemin': '0', 'aria-valuemax': String(steps.length), 'aria-valuenow': String(doneCount) }, h('span', { style: { width: Math.round((100 * doneCount) / steps.length) + '%' } }))) : null,
    todo.length ? h('details', { class: 'card allsteps' }, h('summary', {}, `See all ${steps.length} steps`),
      h('ul', { class: 'plain steps' }, steps.map((c) => h('li', {}, h('span', { class: 'dot' + (c.done ? ' done' : ''), 'aria-hidden': 'true' }, c.done ? '✓' : ''),
        h('span', { class: 'grow' + (c.done ? ' done-text' : '') }, c.title, c.done ? h('span', { class: 'sr' }, ' (done)') : null),
        c.done ? null : h('a', { class: 'btn small', href: link(c.to), 'aria-label': `${c.cta}: ${c.title}` }, c.cta))))) : null,
    // Numbers and charts wait until setup is done: before that they are mostly zeros and only add noise.
    todo.length ? null : h('div', { class: 'grid cols-5' },
      stat(num(m.sent), 'Emails sent', m.dry ? `plus ${num(m.dry)} written in test mode` : null),
      stat(pct(m.opened, m.sent), 'Opened', `${num(m.opened)} people`),
      stat(pct(m.clicked, m.sent), 'Clicked', `${num(m.clicked)} people`),
      h('div', { class: 'card stat', title: MONEY_HELP }, h('b', {}, money(d.money?.email.revenue, d.money?.email.currency)), h('span', {}, 'Money from email'),
        h('small', { class: 'muted pv' }, d.money?.all.orders ? `${num(d.money.email.orders)} of ${num(d.money.all.orders)} orders` + (d.money.all.currency !== 'mixed' && (!d.money.email.orders || d.money.email.currency === d.money.all.currency)
          ? `, ${pct(d.money.email.revenue, d.money.all.revenue)} of ${money(d.money.all.revenue, d.money.all.currency)}` : '') : 'No orders yet')),
      stat(num(d.people.subscribed), 'Subscribers', `${num(d.people.total)} people in total, ${num(d.people.fresh)} new`)),
    todo.length ? null : h('div', { class: 'grid cols-2' },
      h('div', { class: 'card' }, h('h2', {}, 'Money from email per day'),
        dayBars(d.money_daily || [], d.today, (x) => x.revenue, (v) => money(v, d.money?.email.currency), `${money((d.money_daily || []).reduce((a, x) => a + x.revenue, 0), d.money?.email.currency)} from email over these 30 days`, 'No orders have come from email yet.'),
        m.sent_email && d.money?.email.revenue ? h('p', { class: 'muted pv', style: { marginTop: '12px', fontSize: '13px' } }, `${money(d.money.email.revenue / m.sent_email, d.money.email.currency)} earned for every email sent`) : null),
      h('div', { class: 'card' }, h('h2', {}, 'New subscribers per day'),
        dayBars(d.join_daily || [], d.today, (x) => x.n, (v) => `${num(v)} joined`, `${num(joined)} new subscribers over these 30 days`, 'Nobody new has joined in the last 30 days.'),
        h('p', { class: 'muted pv', style: { marginTop: '12px', fontSize: '13px' } }, `${num(joined)} joined and stayed · ${num(d.unsubscribed)} unsubscribed`))),
    todo.length || !(d.top || []).length ? null : h('div', { class: 'card' }, h('h2', {}, 'What earned the most'), h('p', { class: 'muted' }, 'Emails that led to orders in the last 30 days.'),
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Email'), h('th', {}, 'Type'), h('th', { class: 'num' }, 'Orders'), h('th', { class: 'num' }, 'Money'))),
        h('tbody', {}, d.top.map((t) => h('tr', {},
          h('td', {}, h('a', { href: link(t.campaign_id ? 'campaigns/' + t.campaign_id : 'flows/' + t.flow_id) }, t.name || '(deleted)')), h('td', {}, t.campaign_id ? 'Campaign' : 'Automation'),
          h('td', { class: 'num pv' }, num(t.orders)), h('td', { class: 'num pv' }, money(t.revenue, d.money?.email.currency))))))),
    todo.length ? null : h('div', { class: 'grid cols-2' },
      h('div', { class: 'card' }, h('h2', {}, 'Emails per day'),
        out ? h('div', { class: 'bars', role: 'img', 'aria-label': `${num(out)} emails over the last 30 days` }, days.map((x) => {
          const n = (x.sent || 0) + (x.dry || 0);
          return h('div', { class: n ? (x.sent ? '' : 'dry') : 'zero', style: { height: Math.max(2, (100 * n) / max) + '%' }, title: `${n} emails` });
        })) : h('p', { class: 'muted' }, 'Nothing has gone out yet.'),
        h('div', { class: 'row', style: { marginTop: '12px', fontSize: '13px' } },
          h('span', { class: 'muted pv' }, `${num(d.counts.live_flows)} automation${d.counts.live_flows === 1 ? '' : 's'} on · ${num(d.counts.active_runs)} people part-way through · ${num(m.queued)} waiting to send`),
          m.failed ? h('a', { href: link('outbox'), class: 'pill bad' }, pv(`${num(m.failed)} failed`)) : null,
          d.unsubscribed ? h('span', { class: 'pill warn pv' }, `${num(d.unsubscribed)} unsubscribed`) : null)),
      h('div', { class: 'card' }, h('h2', {}, 'Latest activity'),
        d.recent.length ? h('ul', { class: 'plain timeline' }, d.recent.map((e) => h('li', {}, h('span', { class: 'ic' }, '•'),
          h('span', {}, h('a', { href: link('people/' + e.profile_id) }, pv(e.email)), ' ', pv(e.name, e.value != null ? ` ($${Number(e.value).toFixed(2)})` : '')), h('time', {}, ago(e.ts)))))
          : h('p', { class: 'muted' }, 'When people sign up, open emails or buy, it shows here.'))));
}

// A shop of made-up people and orders, for recording how-to videos without blurring anything.
function demoButton() {
  return h('button', { class: 'btn', onclick: act(async () => {
    const r = await api('POST', '/api/admin/brands/demo', {});
    const { loadBrands } = await import('../app.js');
    await loadBrands();
    toast('Demo shop made. Everything in it is made up.');
    location.hash = `#/b/${r.id}/home`;
  }) }, 'Make a demo shop');
}

function importBrandButton() {
  const file = h('input', { type: 'file', accept: '.json,application/json', style: { display: 'none' }, onchange: act(async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    let data;
    try { data = JSON.parse(await f.text()); } catch { throw new Error('That file is not an Own Your Email brand file.'); }
    const r = await api('POST', '/api/admin/brands/import', data);
    toast(`Imported: ${r.lists} lists, ${r.flows} automations (switched off).`);
    const { loadBrands } = await import('../app.js');
    await loadBrands();
    location.hash = `#/b/${r.id}/flows`;
  }) });
  return h('span', {}, file, h('button', { class: 'btn', onclick: () => file.click() }, 'Import a brand'));
}

export async function brandsPage() {
  const brands = state.brands;
  const owner = state.role === 'owner';
  const adds = owner || state.canAddBrand; // the owner, or a paying customer with room on their plan
  if (!brands.length && !adds) {
    return h('div', { class: 'stack' }, pagehead('Welcome to Own Your Email', 'You are signed in as a team member.'),
      h('div', { class: 'card' }, empty('No brands for you yet', 'The owner of this Own Your Email adds brands and chooses who can see them. Ask them to give you access.')));
  }
  if (!brands.length) {
    return h('div', { class: 'stack' }, pagehead('Welcome to Own Your Email', 'Start by adding the first business you send email for. It takes a minute.'),
      h('div', { class: 'card' }, empty('Add your first brand', 'A brand is one business: its own subscribers, emails, colors and From address. It starts in test mode, so nothing reaches a customer until you say so.', h('div', { class: 'row', style: { justifyContent: 'center' } }, h('button', { class: 'btn primary', onclick: newBrandDialog }, icon('plus'), 'Add your first brand'), ...(owner ? [demoButton()] : []), importBrandButton()))));
  }
  return h('div', { class: 'stack' },
    pagehead('All brands', 'Each one keeps its own people, emails and sending address.', ...(owner ? [demoButton(), importBrandButton()] : []), ...(adds ? [h('button', { class: 'btn primary', onclick: newBrandDialog }, icon('plus'), 'Add a brand')] : [])),
    h('div', { class: 'grid brandgrid' }, brands.map((b) => h('a', { class: 'card brandcard', href: `#/b/${b.id}/home` },
      h('div', { class: 'row' }, avatar(b), h('div', { class: 'grow' }, h('h2', {}, b.name), h('small', {}, b.from_email || 'No From address yet')), pill(b.live ? 'live' : 'dry', b.live ? 'Live' : 'Test mode')),
      h('div', { class: 'grid cols-3' },
        h('div', { class: 'stat' }, h('b', { style: { fontSize: '20px' } }, num(b.stats.subscribed)), h('span', {}, 'subscribers')),
        h('div', { class: 'stat' }, h('b', { style: { fontSize: '20px' } }, num(b.stats.sent + b.stats.dry)), h('span', {}, 'emails, 30 days')),
        h('div', { class: 'stat' }, h('b', { style: { fontSize: '20px' } }, num(b.stats.live_flows)), h('span', {}, 'automations on'))),
      b.stats.failed ? h('div', { class: 'note bad' }, pv(`${num(b.stats.failed)} email${b.stats.failed === 1 ? '' : 's'} failed in the last 30 days.`)) : null))));
}

export function showMessage(id) {
  return act(async () => {
    const d = await api('GET', B('/messages/' + id));
    const m = d.message;
    const isText = m.channel === 'sms';
    const frame = isText ? h('div', { class: 'sms-phone', style: { margin: '0 auto' } }, h('div', { class: 'sms-bubble' }, m.text || 'This text has not been written out yet. It is built at the moment it sends.')) : h('iframe', { sandbox: '', title: 'Email', srcdoc: m.html || '<p style="font-family:sans-serif;color:#666;padding:20px">This email has not been written out yet. It is built at the moment it sends.</p>', style: { width: '100%', height: '520px', border: '1px solid var(--line)', borderRadius: '10px' } });
    frame.classList.add('pv'); // a copy of one person's message
    const box = modal({
      title: isText ? 'Text message' : m.subject || '(not built yet)', size: 'wide',
      body: h('div', { class: 'stack' },
        h('dl', { class: 'kv' }, h('dt', {}, 'To'), h('dd', {}, pv(isText ? m.to_phone || m.to_email : m.to_email)), h('dt', {}, 'Status'), h('dd', {}, pill(m.status), m.reason ? pv(' ' + m.reason) : ''),
          h('dt', {}, m.status === 'queued' ? 'Sends' : 'When'), h('dd', {}, when(m.status === 'queued' ? m.send_after : m.sent_at || m.created_at)),
          isText ? [h('dt', {}, 'Delivered'), h('dd', {}, d.events.some((e) => e.type === 'delivered') ? 'Yes, the carrier confirmed it' : m.status === 'sent' ? 'Handed to the carrier; no confirmation yet' : '–')]
            : [h('dt', {}, 'Opened'), h('dd', { class: 'pv' }, m.opened_at ? `${when(m.opened_at)} (${m.opens}×)` : 'Not yet'), h('dt', {}, 'Clicked'), h('dd', { class: 'pv' }, m.clicked_at ? `${when(m.clicked_at)} (${m.clicks}×)` : 'Not yet')]),
        d.events.filter((e) => e.type === 'click').length ? h('div', { class: 'note' }, 'Clicked: ', pv([...new Set(d.events.filter((e) => e.type === 'click').map((e) => e.url))].slice(0, 5).join(', '))) : null,
        frame),
      actions: [m.status === 'queued' ? h('button', { class: 'btn danger', onclick: act(async () => { await api('POST', B(`/messages/${id}/cancel`), {}); box.close(); toast('Cancelled.'); rerender(); }) }, isText ? 'Cancel this text' : 'Cancel this email') : null,
        h('button', { class: 'btn', onclick: () => box.close() }, 'Close')],
    });
    if (!isText) box.box.querySelector('header h2')?.classList.add('pv'); // the subject can carry a name
  })();
}

export async function outboxPage() {
  const q = { status: '', kind: '', channel: '', page: 1 };
  const table = h('div', { class: 'card flush' });
  async function load() {
    const d = await api('GET', B(`/messages?status=${q.status}&kind=${q.kind}&channel=${q.channel}&page=${q.page}`));
    fill(table, d.rows.length ? h('table', {},
      h('thead', {}, h('tr', {}, ['To', 'Message', 'Sent by', 'Status', 'When'].map((x) => h('th', {}, x)))),
      h('tbody', {}, d.rows.map((m) => h('tr', { class: 'click', tabindex: '0', onclick: () => showMessage(m.id), onkeydown: (e) => { if (e.key === 'Enter') showMessage(m.id); } },
        h('td', {}, pv(m.channel === 'sms' ? m.to_phone || m.to_email : m.to_email)), h('td', {}, m.channel === 'sms' ? [h('span', { class: 'pill' }, 'Text'), ' '] : null, m.subject ? pv(m.subject) : h('span', { class: 'muted' }, 'Built when it sends')),
        h('td', {}, m.kind === 'campaign' ? `Campaign: ${m.campaign_name || 'deleted'}` : m.kind === 'flow' ? `Automation: ${m.flow_name || 'deleted'}` : m.kind === 'confirm' ? 'Sign-up confirmation' : 'Test'),
        h('td', {}, pill(m.status), m.status === 'failed' || m.status === 'skipped' ? h('small', { class: 'pv', style: { display: 'block' } }, m.reason) : null),
        h('td', {}, m.status === 'queued' ? `sends ${ago(m.send_after)}` : ago(m.sent_at || m.created_at)))))) : empty('Nothing here yet', 'Every email and text, sent or held in test mode, is listed here with the exact content.'),
    d.rows.length ? pager(d, (p) => { q.page = p; load(); }) : null);
  }
  await load();
  const filter = (key, options) => select(options, q[key], (v) => { q[key] = v; q.page = 1; load().catch((e) => toast(e.message, true)); }, { class: 'inline', 'aria-label': { channel: 'Email or text', status: 'Status', kind: 'Sent by' }[key] || key });
  return h('div', { class: 'stack' },
    pagehead('Outbox', 'Every email and text this brand has sent, is about to send, or wrote out in test mode.',
      filter('channel', [['', 'Email and text'], ['email', 'Email'], ['sms', 'Text']]),
      filter('status', [['', 'Any status'], ['sent', 'Sent'], ['dry', 'Test mode'], ['queued', 'Waiting'], ['failed', 'Failed'], ['skipped', 'Skipped']]),
      filter('kind', [['', 'Any source'], ['campaign', 'Campaigns'], ['flow', 'Automations'], ['test', 'Tests']])),
    table);
}

export async function formsPage() {
  const [{ forms }, { lists }] = await Promise.all([api('GET', B('/forms')), api('GET', B('/lists'))]);
  const edit = (f) => {
    const v = f ? { name: f.name, list_id: f.list_id, config: { ...f.config } } : { name: 'Sign-up form', list_id: lists[0]?.id, config: { headline: `Get email from ${state.brand.name}`, text: '', button: 'Sign up', success: 'You are on the list.', ask_name: false, consent_text: '', double_optin: true } };
    const c = v.config;
    c.popup = { on: false, show: 'delay', delay: 8, again: 14, teaser: '', ...(c.popup || {}) };
    const pp = c.popup;
    const popupBox = h('div', { class: 'stack', style: { display: pp.on ? '' : 'none' } },
      h('div', { class: 'grid cols-2' },
        field('When it opens', select([['delay', 'After a few seconds'], ['exit', 'When they are about to leave']], pp.show, (x) => { pp.show = x; })),
        field('Seconds to wait', input(String(pp.delay), (x) => { pp.delay = Number(x) || 0; }, { type: 'number', min: 0, max: 120 }), 'On phones, "about to leave" cannot be seen, so it waits this long instead.')),
      h('div', { class: 'grid cols-2' },
        field('Show again after closing', input(String(pp.again), (x) => { pp.again = Number(x) || 14; }, { type: 'number', min: 1, max: 90 }), 'Days. Someone who signs up never sees it again.'),
        field('Small tab after closing (optional)', input(pp.teaser, (x) => { pp.teaser = x; }, { placeholder: 'Get 10% off' }), 'A button in the corner that opens it again.')),
      h('p', { class: 'muted', style: { margin: 0, fontSize: '14px' } }, 'Needs the site script from Settings → Your website on your shop. People who arrived from one of your emails never see it. If more than one form has a pop-up, the newest one is used.'));
    const m = modal({
      title: f ? 'Edit form' : 'New sign-up form',
      body: h('div', { class: 'stack' },
        h('div', { class: 'grid cols-2' }, field('Name (only you see this)', input(v.name, (x) => { v.name = x; })), field('Adds people to', select(lists.map((l) => [l.id, l.name]), v.list_id, (x) => { v.list_id = Number(x); }))),
        field('Headline', input(c.headline, (x) => { c.headline = x; })), field('Text under the headline', textarea(c.text, (x) => { c.text = x; }, { rows: 2 })),
        h('div', { class: 'grid cols-2' }, field('Button', input(c.button, (x) => { c.button = x; })), field('After they sign up', input(c.success, (x) => { c.success = x; }))),
        field('Small print', input(c.consent_text, (x) => { c.consent_text = x; }, { placeholder: `You will get email from ${state.brand.name}. Unsubscribe any time.` }), 'Says what they are agreeing to. This is your record of consent.'),
        check('Ask people to confirm by email first (recommended)', c.double_optin, (x) => { c.double_optin = x; }, 'They get one email with a button to press, and join the list only after pressing it. This keeps typos and fake sign-ups off your list. In test mode that email is written to the Outbox.'),
        check('Also ask for a first name', c.ask_name, (x) => { c.ask_name = x; }),
        check('Also offer text messages', c.ask_phone, (x) => { c.ask_phone = x; }, 'Adds an optional mobile number and an unticked box people must tick to agree to marketing texts, with the standard wording US carriers expect. The pop-up asks for email only.'),
        field('Thank-you code (optional)', input(c.discount_code || '', (x) => { c.discount_code = x; }, { placeholder: 'WELCOME10' }), 'Shown once someone signs up, or after they confirm when confirming is on. Make the code in Shopify first (Discounts). Anyone who fills in the form sees it, including people already on your list.'),
        check('Also show it as a pop-up on my site', pp.on, (x) => { pp.on = x; popupBox.style.display = x ? '' : 'none'; }),
        popupBox),
      actions: [f ? h('button', { class: 'btn danger', onclick: act(async () => { if (await confirmBox('Delete this form?', 'The link and any embed of it will stop working.', { label: 'Delete', danger: true })) { await api('DELETE', B('/forms/' + f.id)); m.close(); rerender(); } }) }, 'Delete') : null,
        h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => { await api(f ? 'PATCH' : 'POST', B('/forms' + (f ? '/' + f.id : '')), v); m.close(); rerender(); }) }, 'Save')],
    });
  };
  const embed = (f) => `<iframe src="${f.url}" title="Sign up" style="width:100%;max-width:480px;height:420px;border:0"></iframe>`;
  return h('div', { class: 'stack' },
    pagehead('Sign-up forms', 'A hosted page you can link to or embed, or a pop-up on your own site. Everyone who signs up gives consent and joins a list, which can start an automation.',
      h('button', { class: 'btn primary', disabled: !lists.length, onclick: () => edit(null) }, icon('plus'), 'New form')),
    state.meta.local ? h('div', { class: 'note warn' }, 'This copy of Own Your Email runs on your own computer, so these links only work for you until it is put online.') : null,
    forms.length ? h('div', { class: 'grid cols-2' }, forms.map((f) => h('div', { class: 'card stack' },
      h('div', { class: 'row' }, h('h2', { class: 'grow' }, f.name), f.config.popup?.on ? h('span', { class: 'pill' }, 'Pop-up on') : null, h('span', { class: 'pill' }, `Adds to ${f.list_name}`)),
      h('div', { class: 'row' }, h('a', { class: 'btn small', href: f.url, target: '_blank', rel: 'noopener' }, 'Open form'), h('button', { class: 'btn small', onclick: () => copy(f.url) }, icon('copy'), 'Copy link'),
        h('button', { class: 'btn small', onclick: () => copy(embed(f)) }, icon('copy'), 'Copy embed code'), h('button', { class: 'btn small', onclick: () => edit(f) }, 'Edit')),
      h('small', {}, 'Your own site can also post straight to it: ', h('code', {}, `POST ${f.url.replace('/f/', '/api/v1/forms/')}`), ' with JSON ', h('code', {}, '{ "email": "…" }')))))
      : h('div', { class: 'card' }, empty('No forms yet', lists.length ? 'Make one to start collecting subscribers.' : 'Create a list first, then come back.', null)));
}
