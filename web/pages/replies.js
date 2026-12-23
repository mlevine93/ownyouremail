// Own Your Replies: let Own Your Post make offer pages for this brand, and see what each offer brought in.
import { h, api, B, state, act, modal, confirmBox, field, select, check, pill, empty, pagehead, num, when, copy, icon } from '../ui.js';
import { rerender } from '../app.js';

const STATUS = { pending: 'Waiting for Own Your Post', active: 'Connected', revoked: 'Ended' };
const OFFER = { active: 'Taking sign-ups', paused: 'Paused', archived: 'Ended' };

function connectDialog(lists) {
  const v = { list_id: lists[0]?.id, run_automations: false };
  const m = modal({
    title: 'Connect Own Your Post', size: 'oyr',
    body: h('div', { class: 'stack' },
      h('p', { class: 'muted' }, `Own Your Post can then make offer pages for ${state.brand.name}. Each page shows what a post promised, with an optional sign-up that people confirm by email. Own Your Post sees totals only, never who signed up.`),
      field('People who confirm join', select(lists.map((l) => [l.id, l.name]), v.list_id, (x) => { v.list_id = Number(x); })),
      check('Start this list\'s automations when someone confirms', false, (x) => { v.run_automations = x; },
        'Off unless you turn it on. Even then an automation starts once per person, and only after they press the button in the confirmation email.')),
    actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: act(async () => { const r = await api('POST', B('/replies/codes'), v); m.close(); showCode(r); }) }, 'Make a connection code')],
  });
}

function showCode(r) {
  const m = modal({
    title: 'Your connection code', size: 'oyr',
    body: h('div', { class: 'stack' },
      h('p', {}, `Paste this into Own Your Post, under Replies, within 15 minutes. It works once and connects `, h('strong', {}, r.brand.name), ' (list: ', h('strong', {}, r.list.name), ').'),
      h('div', { class: 'row' }, h('code', { class: 'code', 'aria-label': 'Connection code' }, r.code), h('button', { class: 'btn', onclick: () => copy(r.code) }, icon('copy'), 'Copy')),
      h('p', { class: 'muted' }, 'It is not shown again. Own Your Post will show this brand\'s name before its owner confirms.')),
    actions: [h('button', { class: 'btn primary', onclick: () => { m.close(); rerender(); } }, 'Done')],
  });
}

export async function repliesPage() {
  const [{ connections, codes, campaigns }, { lists }] = await Promise.all([api('GET', B('/replies')), api('GET', B('/lists'))]);
  const live = connections.filter((c) => c.status !== 'revoked');
  const end = (c) => act(async () => {
    if (await confirmBox('End this connection?', 'Own Your Post can no longer make offers or read totals. Offers already shared keep showing what they promised, with sign-up closed. Nobody is removed from your lists.', { label: 'End connection', danger: true, size: 'oyr' })) {
      await api('DELETE', B(`/replies/connections/${c.id}`)); rerender();
    }
  });
  const setStatus = (c, status) => act(async () => { await api('POST', B(`/replies/campaigns/${c.id}/status`), { status }); rerender(); });
  return h('div', { class: 'stack oyr' },
    pagehead('Own Your Replies', 'Offer pages for your social posts, made from Own Your Post. People get what the post promised, and can choose to join your list by confirming by email.',
      h('button', { class: 'btn primary', disabled: !lists.length, onclick: () => connectDialog(lists) }, icon('plus'), 'Connect Own Your Post')),
    state.meta.local ? h('div', { class: 'note warn' }, 'This copy runs on your own computer, so offer links only work on this computer, and confirmation emails are written to the Outbox instead of being sent.') : null,
    h('div', { class: 'card stack' },
      h('h2', {}, 'Connections'),
      live.length || codes.length ? h('div', { class: 'rows' },
        ...live.map((c) => h('div', { class: 'row' },
          h('div', { class: 'grow' }, h('strong', {}, c.peer_name), h('div', { class: 'muted' }, `${c.peer_origin} · adds to ${c.list_name}${c.run_automations ? ' · starts automations' : ''} · since ${when(c.created_at)}`)),
          pill(c.status === 'active' ? 'sent' : 'queued', STATUS[c.status]), h('button', { class: 'btn small danger', onclick: end(c) }, 'End'))),
        ...codes.map((c) => h('div', { class: 'row' }, h('div', { class: 'grow' }, h('strong', {}, 'Unused code'), h('div', { class: 'muted' }, `adds to ${c.list_name} · expires ${when(c.expires_at)}`)),
          h('button', { class: 'btn small', onclick: act(async () => { await api('DELETE', B(`/replies/codes/${c.id}`)); rerender(); }) }, 'Cancel code'))))
        : empty('Not connected', lists.length ? 'Connect Own Your Post to make offer pages for this brand.' : 'Create a list first, then come back.', null)),
    h('div', { class: 'card stack' },
      h('h2', {}, 'Offers'),
      campaigns.length ? h('table', { class: 'table' },
        h('thead', {}, h('tr', {}, ['Offer', 'Status', 'New subscribers', 'Already subscribed', 'Waiting to confirm', ''].map((x, i) => h('th', { scope: 'col', class: i > 1 && i < 5 ? 'num' : null }, x)))),
        h('tbody', {}, campaigns.map((c) => h('tr', {},
          h('td', {}, h('a', { href: c.offer_url, target: '_blank', rel: 'noopener' }, c.title), h('div', { class: 'muted' }, when(c.created_at))),
          h('td', {}, OFFER[c.status] || c.status),
          h('td', { class: 'num', title: 'First-ever confirmed subscription to this brand, through this offer' }, num(c.new_confirmed)),
          h('td', { class: 'num', title: 'Already subscribed, and confirmed through this offer' }, num(c.returning_confirmed)),
          h('td', { class: 'num' }, num(c.waiting_for_confirmation)),
          h('td', {}, c.status === 'active' ? h('button', { class: 'btn small', onclick: setStatus(c, 'paused') }, 'Pause')
            : c.status === 'paused' ? h('div', { class: 'row' }, h('button', { class: 'btn small', onclick: setStatus(c, 'active') }, 'Resume'), h('button', { class: 'btn small', onclick: setStatus(c, 'archived') }, 'End offer')) : null)))))
        : empty('No offers yet', 'Offers made in Own Your Post appear here with their totals.', null)));
}
