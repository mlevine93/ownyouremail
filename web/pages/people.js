import { pv, h, fill, api, B, state, toast, act, modal, confirmBox, field, input, textarea, select, check, pill, empty, pagehead, pager, num, when, ago, day, link, go, icon } from '../ui.js';
import { rulesBuilder } from '../components.js';
import { rerender } from '../app.js';
import { showMessage } from './main.js';

function importDialog(lists) {
  const v = { csv: '', mapping: [], list_id: lists[0]?.id || 0, consent: false, sms_consent: false, consent_source: '', trigger_flows: false, meanings: {}, no_optouts: false };
  const stage = h('div', { class: 'stack' });
  const MAP = [['email', 'Email address'], ['first_name', 'First name'], ['last_name', 'Last name'], ['consent', 'Subscribed / unsubscribed'], ['phone', 'Mobile number'], ['sms_consent', 'Agreed to texts (yes / no)'], ['prop', 'Keep as a custom detail'], ['skip', 'Skip']];
  const MEANS = [['', 'Choose…'], ['subscribed', 'Subscribed'], ['not_out', 'Did not opt out (follows the tick box)'], ['none', 'Never agreed (no marketing)'], ['unsubscribed', 'Unsubscribed'], ['blocked', 'Bounced or spam report (never email)']];
  const m = modal({ title: 'Import people', size: 'wide', body: stage });
  const pick = () => fill(stage, 
    h('p', {}, 'Upload a CSV file, such as an export from another email tool. The first row should be column names.'),
    h('input', { type: 'file', accept: '.csv,text/csv,text/plain', onchange: act(async (e) => { const f = e.target.files[0]; if (!f) return; if (f.size > 20e6) throw new Error('That file is over 20 MB. Split it into smaller files.'); v.csv = await f.text(); await preview(); }) }),
    h('p', { class: 'muted' }, 'or paste it:'),
    textarea('', (x) => { v.csv = x; }, { rows: 6, class: 'pvi', placeholder: 'Email,First Name\nann@example.com,Ann', 'aria-label': 'CSV text' }),
    h('div', { class: 'row' }, h('div', { class: 'grow' }), h('button', { class: 'btn primary', onclick: act(preview) }, 'Next')));
  async function preview() {
    if (!v.csv.trim()) throw new Error('Choose a file or paste some rows first.');
    const p = await api('POST', B('/import/preview'), { csv: v.csv });
    if (!p.headers.length) throw new Error('That file looks empty.');
    v.mapping = p.mapping; v.no_optouts = false;
    v.meanings = Object.fromEntries(p.values.map((list, i) => [i, Object.fromEntries(list.map((x) => [x.word, x.meaning]))]));
    // What the file says about opt-outs. Redrawn when a column or a tick changes.
    const said = h('div', { class: 'stack' });
    const cols = (role) => p.headers.map((_, i) => i).filter((i) => role.includes(v.mapping[i]));
    const mustConfirm = () => cols(['prop', 'skip']).length > 0 && ((v.consent && !cols(['consent']).length) || (v.sms_consent && !cols(['sms_consent']).length));
    const drawSaid = () => {
      v.no_optouts = false;
      const known = cols(['consent']);
      fill(said,
        known.length ? h('div', { class: 'card stack' }, h('h3', {}, 'What these words mean'),
          h('p', { class: 'muted' }, 'This decides who can get marketing, row by row, and wins over the tick box. A blank follows the tick box.'),
          known.map((i) => p.values[i].map((x) => field(x.word === '*' ? h('span', {}, pv(p.headers[i]), ': anything filled in') : h('span', {}, pv(p.headers[i]), ': ', pv(x.value)),
            select(MEANS, v.meanings[i][x.word], (y) => { v.meanings[i][x.word] = y; }))))) : null,
        mustConfirm() ? check('None of the other columns say who unsubscribed', false, (x) => { v.no_optouts = x; }, h('span', {}, 'Look at these first: ', pv(cols(['prop', 'skip']).map((i) => p.headers[i]).join(', ')), '. If one does, set it to "Subscribed / unsubscribed" above.')) : null);
    };
    fill(stage, 
      h('p', {}, pv(num(p.count)), ` ${p.count === 1 ? 'row' : 'rows'} found. Check what each column is.${p.assisted ? ' Claude filled in the ones it recognised, so look them over.' : ''}`),
      h('div', { class: 'card flush import-map', style: { overflowX: 'auto', maxWidth: '100%' } }, h('table', {},
        h('thead', {}, h('tr', {}, p.headers.map((hd, i) => h('th', {}, pv(hd), select(MAP, v.mapping[i], (x) => { v.mapping[i] = x; drawSaid(); }, { 'aria-label': `Column ${hd}` }))))),
        h('tbody', {}, p.sample.map((r) => h('tr', {}, p.headers.map((_, i) => h('td', {}, pv(r[i] ?? '')))))))),
      field('Add them to a list', select([[0, 'No list'], ...lists.map((l) => [l.id, l.name])], v.list_id, (x) => { v.list_id = Number(x); })),
      h('div', { class: 'card stack' }, h('h3', {}, 'Did these people ask to get email from this brand?'),
        check('Yes, they signed up for marketing email', v.consent, (x) => { v.consent = x; drawSaid(); }, 'Leave this off if you are not sure. People without consent can still get order and account emails, never marketing.'),
        field('Where they signed up (kept as your record)', input('', (x) => { v.consent_source = x; }, { placeholder: 'e.g. website footer form, 2024 to 2026' })),
        h('small', {}, 'Anyone already unsubscribed here stays unsubscribed.')),
      p.mapping.includes('phone') ? h('div', { class: 'card stack' }, h('h3', {}, 'Did these people agree to get marketing texts at these numbers?'),
        check('Yes, each of them agreed to marketing texts from this brand', v.sms_consent, (x) => { v.sms_consent = x; drawSaid(); }, 'Having someone\'s number is not permission to text them. US law needs their written agreement to marketing texts. Leave this off if you are not sure; you can still keep the numbers.'),
        h('small', {}, 'An "agreed to texts" column in the file decides row by row and wins over the tick box.')) : null,
      said,
      check('Start automations for these people', v.trigger_flows, (x) => { v.trigger_flows = x; }, 'Off is right for existing subscribers. Turn it on only if these are new sign-ups who should get your welcome series now.'),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: pick }, 'Back'), h('div', { class: 'grow' }),
        h('button', { class: 'btn primary', onclick: act(async () => {
          if (cols(['consent']).some((i) => Object.values(v.meanings[i]).includes(''))) throw new Error('Choose what each word means first.');
          const r = await api('POST', B('/import'), v);
          fill(stage, h('h3', {}, 'Import finished'),
            h('dl', { class: 'kv nums' }, h('dt', {}, 'New people'), h('dd', {}, num(r.created)), h('dt', {}, 'Updated'), h('dd', {}, num(r.updated)), h('dt', {}, 'Added to the list'), h('dd', {}, num(r.added_to_list)),
              h('dt', {}, 'Kept unsubscribed'), h('dd', {}, num(r.unsubscribed_kept)), h('dt', {}, 'Repeated in the file'), h('dd', {}, num(r.duplicates)),
              r.bad_phones ? [h('dt', {}, 'Mobile numbers that did not look right (left blank)'), h('dd', {}, num(r.bad_phones))] : null,
              h('dt', {}, 'Bad email, skipped'), h('dd', {}, r.invalid ? `${num(r.invalid)} (rows ${r.invalid_rows.join(', ')}${r.invalid > r.invalid_rows.length ? '…' : ''})` : '0')),
            h('div', { class: 'row' }, h('div', { class: 'grow' }), h('button', { class: 'btn primary', onclick: () => { m.close(); rerender(); } }, 'Done')));
        }) }, `Import ${num(p.count)} rows`)));
    drawSaid();
  }
  pick();
}

function addPersonDialog(lists) {
  const v = { email: '', first_name: '', last_name: '', phone: '', consent: false, sms_consent: false, lists: [], trigger_flows: true };
  const m = modal({
    title: 'Add a person',
    body: h('div', { class: 'stack' }, field('Email', input('', (x) => { v.email = x; }, { type: 'email' })),
      h('div', { class: 'grid cols-2' }, field('First name', input('', (x) => { v.first_name = x; })), field('Last name', input('', (x) => { v.last_name = x; }))),
      check('They asked to get marketing email', false, (x) => { v.consent = x; }),
      field('Mobile number (optional)', input('', (x) => { v.phone = x; }, { type: 'tel', placeholder: '(555) 555-0142' })),
      check('They agreed to get marketing texts at this number', false, (x) => { v.sms_consent = x; }),
      lists.length ? h('div', { class: 'stack', style: { gap: '6px' } }, h('h3', {}, 'Add to lists'), lists.map((l) => check(l.name, false, (x) => { v.lists = x ? [...v.lists, l.id] : v.lists.filter((i) => i !== l.id); }))) : null,
      check('Start any automation tied to those lists', true, (x) => { v.trigger_flows = x; })),
    actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: act(async () => { const r = await api('POST', B('/profiles'), v); m.close(); go(`/b/${state.brand.id}/people/${r.profile.id}`); }) }, 'Add')],
  });
}

const smsPill = (p) => (p.sms_status === 'subscribed' ? pill('subscribed', 'Agreed to texts') : p.sms_status === 'unsubscribed' ? pill('unsubscribed', 'Opted out of texts') : p.sms_status === 'pending' ? pill('none', 'Asked by text, waiting for YES') : pill('none', 'No text consent'));

export async function peoplePage() {
  const { lists, segments } = await api('GET', B('/lists'));
  const q = { q: '', status: '', list: '', segment: '', page: 1 };
  const table = h('div', { class: 'card flush' });
  async function load() {
    const d = await api('GET', B(`/profiles?q=${encodeURIComponent(q.q)}&status=${q.status}&list=${q.list}&segment=${q.segment}&page=${q.page}`));
    const open = (p) => go(`/b/${state.brand.id}/people/${p.id}`);
    fill(table, d.rows.length ? h('table', {},
      h('thead', {}, h('tr', {}, ['Email', 'Name', 'Email status', 'Texts', 'Added'].map((x) => h('th', {}, x)))),
      h('tbody', {}, d.rows.map((p) => h('tr', { class: 'click', tabindex: '0', onclick: () => open(p), onkeydown: (e) => { if (e.key === 'Enter') open(p); } },
        h('td', {}, pv(p.email)), h('td', {}, [p.first_name, p.last_name].filter(Boolean).join(' ') ? pv([p.first_name, p.last_name].filter(Boolean).join(' ')) : h('span', { class: 'muted' }, '–')), h('td', {}, pill(p.status)), h('td', {}, p.phone ? smsPill(p) : h('span', { class: 'muted' }, '–')), h('td', {}, day(p.created_at))))))
      : q.q || q.status || q.list || q.segment ? empty('Nobody matches', 'Try a different search or filter.')
        : empty('No people yet', 'Import your subscribers, add someone by hand, or connect your website so sign-ups arrive on their own.', h('button', { class: 'btn primary', onclick: () => importDialog(lists) }, 'Import people')),
    d.rows.length ? pager(d, (p) => { q.page = p; load(); }) : null);
  }
  await load();
  let t;
  const reload = () => { q.page = 1; load().catch((e) => toast(e.message, true)); };
  return h('div', { class: 'stack' },
    pagehead('People', 'Everyone this brand knows about, whether or not they get marketing email.',
      h('a', { class: 'btn', href: B('/profiles.csv') }, 'Export'), h('button', { class: 'btn', onclick: () => importDialog(lists) }, 'Import'),
      h('button', { class: 'btn primary', onclick: () => addPersonDialog(lists) }, icon('plus'), 'Add a person')),
    h('div', { class: 'row' },
      h('div', { class: 'grow' }, input('', (x) => { q.q = x; clearTimeout(t); t = setTimeout(reload, 250); }, { type: 'search', class: 'pvi', placeholder: 'Search by email, name or number', 'aria-label': 'Search people', style: 'margin:0' })),
      select([['', 'Any status'], ['subscribed', 'Subscribed'], ['none', 'No consent yet'], ['unsubscribed', 'Unsubscribed'], ['bounced', 'Bounced'], ['complained', 'Reported spam']], '', (x) => { q.status = x; reload(); }, { class: 'inline', 'aria-label': 'Status' }),
      select([['', 'Any list'], ...lists.map((l) => [l.id, l.name])], '', (x) => { q.list = x; q.segment = ''; reload(); }, { class: 'inline', 'aria-label': 'List' }),
      segments.length ? select([['', 'Any segment'], ...segments.map((s) => [s.id, s.name])], '', (x) => { q.segment = x; reload(); }, { class: 'inline', 'aria-label': 'Segment' }) : null),
    table);
}

export async function profilePage(id) {
  const [d, { lists }] = await Promise.all([api('GET', B('/profiles/' + id)), api('GET', B('/lists'))]);
  const p = d.profile;
  const props = Object.entries(p.props);
  const patch = (body, msg) => act(async () => { await api('PATCH', B('/profiles/' + id), body); if (msg) toast(msg); rerender(); });
  const notOn = lists.filter((l) => !d.lists.some((x) => x.id === l.id));
  const items = [
    ...d.events.map((e) => ({ ts: e.ts, el: h('span', {}, h('b', {}, e.name), e.value != null ? pv(` $${Number(e.value).toFixed(2)}`) : '', Object.keys(e.props).length ? h('small', { class: 'pv', style: { display: 'block' } }, Object.entries(e.props).filter(([k]) => k !== 'message_id').map(([k, v]) => `${k}: ${v}`).join(' · ').slice(0, 200)) : null) })),
    ...d.messages.filter((m) => m.status !== 'sent').map((m) => ({ ts: m.sent_at || m.created_at, el: h('span', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); showMessage(m.id); } }, pv((m.channel === 'sms' ? 'Text: ' : '') + (m.subject || (m.channel === 'sms' ? 'message' : 'Email')))), ' ', pill(m.status), m.reason ? h('small', { class: 'pv', style: { display: 'block' } }, m.reason) : null) })),
  ].sort((a, b) => b.ts - a.ts);
  const editProps = () => {
    const rows = props.map(([k, v]) => ({ k, v: String(v) }));
    const list = h('div', { class: 'stack', style: { gap: '8px' } });
    const draw = () => fill(list, ...rows.map((r, i) => h('div', { class: 'row' }, input(r.k, (x) => { r.k = x; }, { placeholder: 'name', style: 'margin:0;width:40%', 'aria-label': 'Detail name' }), h('div', { class: 'grow' }, input(r.v, (x) => { r.v = x; }, { class: 'pvi', placeholder: 'value', style: 'margin:0', 'aria-label': 'Value' })),
      h('button', { class: 'btn ghost small', 'aria-label': 'Remove', onclick: () => { rows.splice(i, 1); draw(); } }, icon('x')))),
    h('div', {}, h('button', { class: 'btn small', onclick: () => { rows.push({ k: '', v: '' }); draw(); } }, icon('plus'), 'Add a detail')));
    draw();
    const v = { first_name: p.first_name, last_name: p.last_name, phone: p.phone || '' };
    const m = modal({
      title: 'Edit details',
      body: h('div', { class: 'stack' }, h('div', { class: 'grid cols-2' }, field('First name', input(p.first_name, (x) => { v.first_name = x; }, { class: 'pvi' })), field('Last name', input(p.last_name, (x) => { v.last_name = x; }, { class: 'pvi' }))),
        field('Mobile number', input(p.phone || '', (x) => { v.phone = x; }, { type: 'tel', class: 'pvi', placeholder: '(555) 555-0142' }), 'Changing the number clears their agreement to texts: the new number has not agreed to anything yet.'), h('h3', {}, 'Custom details'), list),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => { await api('PATCH', B('/profiles/' + id), { ...v, props: Object.fromEntries(rows.filter((r) => r.k.trim()).map((r) => [r.k.trim(), r.v])) }); m.close(); rerender(); }) }, 'Save')],
    });
  };
  const recordEvent = () => {
    const v = { name: '', props: '' };
    const m = modal({
      title: 'Record an event by hand',
      body: h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Useful for trying out an automation. If an automation that is on starts from this event, this person enters it.'),
        field('Event name', input('', (x) => { v.name = x; }, { placeholder: 'e.g. Package Shipped' })),
        field('Details (optional)', textarea('', (x) => { v.props = x; }, { rows: 3, placeholder: 'child_first_name: Max\nitem: Letter 3' }), 'One per line, as name: value.')),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => {
          const pr = Object.fromEntries(v.props.split('\n').map((l) => l.split(/:(.*)/s).map((x) => (x || '').trim())).filter(([k]) => k).map(([k, val]) => [k, val || '']));
          await api('POST', B(`/profiles/${id}/events`), { name: v.name, props: pr }); m.close(); toast('Recorded.'); rerender();
        }) }, 'Record')],
    });
  };
  return h('div', { class: 'stack' },
    h('div', {}, h('a', { class: 'crumb', href: link('people') }, '← People'),
      pagehead(pv(p.email), pv([p.first_name, p.last_name].filter(Boolean).join(' ') || 'No name on file'), pill(p.status),
        p.status === 'subscribed' ? h('button', { class: 'btn', onclick: act(async () => { if (await confirmBox('Unsubscribe this person?', 'They stop getting marketing email and leave any marketing automation they are in.', { label: 'Unsubscribe' })) await patch({ status: 'unsubscribed' }, 'Unsubscribed.')(); }) }, 'Unsubscribe')
          : ['none', 'unsubscribed'].includes(p.status) ? h('button', { class: 'btn', onclick: act(async () => { if (await confirmBox('Mark as subscribed?', 'Only do this if this person told you they want marketing email from this brand. It is recorded as confirmed by you.', { label: 'They asked, subscribe them' })) await patch({ status: 'subscribed' }, 'Subscribed.')(); }) }, 'Mark as subscribed') : null,
        h('button', { class: 'btn danger', onclick: act(async () => { if (await confirmBox('Delete this person?', 'This removes them, their history and the copies of emails sent to them. It cannot be undone.', { label: 'Delete for good', danger: true })) { await api('DELETE', B('/profiles/' + id)); go(`/b/${state.brand.id}/people`); } }) }, 'Delete'))),
    d.suppressed ? h('div', { class: 'note bad' }, 'This address is on the do-not-email list (it bounced, reported spam, or was imported as suppressed). Nothing will be sent to it.') : null,
    h('div', { class: 'grid cols-2' },
      h('div', { class: 'stack' },
        h('div', { class: 'card' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Details'), h('button', { class: 'btn small', onclick: editProps }, 'Edit')), h('div', { class: 'sp' }),
          h('dl', { class: 'kv' }, h('dt', {}, 'Added'), h('dd', {}, when(p.created_at)),
            h('dt', {}, 'Email consent'), h('dd', {}, p.consent_at ? `${day(p.consent_at)} · ${p.consent_source || 'source not recorded'}` : 'None on record'),
            h('dt', {}, 'Mobile'), h('dd', {}, p.phone ? pv(p.phone) : 'None on file'),
            p.phone ? [h('dt', {}, 'Texts'), h('dd', {}, smsPill(p), p.sms_consent_at && ['subscribed', 'pending'].includes(p.sms_status) ? ` ${day(p.sms_consent_at)} · ${p.sms_consent_source || 'source not recorded'}` : '', ' ',
              p.sms_status === 'subscribed' ? h('button', { class: 'btn ghost small', onclick: patch({ sms_status: 'unsubscribed' }, 'Opted out of texts.') }, 'Opt out')
                : ['none', 'pending'].includes(p.sms_status) ? h('button', { class: 'btn ghost small', onclick: act(async () => { if (await confirmBox('Mark as agreed to texts?', `Only do this if this person gave you written agreement to get marketing texts from this brand at ${p.phone}. It is recorded as confirmed by you.`, { label: 'They agreed, opt them in', priv: true })) await patch({ sms_status: 'subscribed', sms_phone: p.phone }, 'Opted in to texts.')(); }) }, 'They agreed…')
                  : h('small', {}, 'Only they can opt back in, by texting START.'))] : null,
            props.map(([k, v]) => [h('dt', {}, k), h('dd', {}, pv(String(v)))]))),
        h('div', { class: 'card' }, h('h2', {}, 'Lists'),
          d.lists.length ? h('ul', { class: 'plain' }, d.lists.map((l) => h('li', { class: 'row', style: { padding: '5px 0' } }, h('span', { class: 'grow' }, l.name, h('small', {}, ` · joined ${day(l.added_at)}`)),
            h('button', { class: 'btn ghost small', onclick: act(async () => { await api('DELETE', B(`/profiles/${id}/lists/${l.id}`)); rerender(); }) }, 'Remove')))) : h('p', { class: 'muted' }, 'Not on any list.'),
          notOn.length ? h('div', { class: 'row', style: { marginTop: '8px' } }, (() => { let pick = notOn[0].id; return [select(notOn.map((l) => [l.id, l.name]), pick, (x) => { pick = Number(x); }, { class: 'inline', 'aria-label': 'List to add' }),
            h('button', { class: 'btn small', onclick: act(async () => { await api('POST', B(`/profiles/${id}/lists`), { list_id: pick }); rerender(); }) }, 'Add to list')]; })()) : null),
        d.runs.length ? h('div', { class: 'card' }, h('h2', {}, 'Automations'), h('ul', { class: 'plain' }, d.runs.map((r) => h('li', { class: 'row', style: { padding: '5px 0' } },
          h('a', { class: 'grow', href: link('flows/' + r.flow_id) }, r.flow_name), pill(r.status), h('small', {}, r.status === 'active' ? `next step ${ago(r.next_at)}` : r.exit_reason || day(r.started_at)))))) : null),
      h('div', { class: 'card' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'History'), h('button', { class: 'btn small', onclick: recordEvent }, 'Record an event')),
        items.length ? h('ul', { class: 'plain timeline' }, items.slice(0, 80).map((it) => h('li', {}, h('span', { class: 'ic' }, '•'), it.el, h('time', {}, ago(it.ts))))) : h('p', { class: 'muted', style: { marginTop: '10px' } }, 'Nothing yet.'))));
}

export async function audiencesPage() {
  const [{ lists, segments }, ev] = await Promise.all([api('GET', B('/lists')), api('GET', B('/event-names'))]);
  const editList = (l) => {
    const v = { name: l?.name || '', description: l?.description || '' };
    const m = modal({
      title: l ? 'Edit list' : 'New list',
      body: h('div', { class: 'stack' }, field('Name', input(v.name, (x) => { v.name = x; })), field('What it is for', input(v.description, (x) => { v.description = x; }))),
      actions: [l ? h('button', { class: 'btn danger', onclick: act(async () => { if (await confirmBox(`Delete "${l.name}"?`, 'The people stay; only the list goes.', { label: 'Delete list', danger: true })) { await api('DELETE', B('/lists/' + l.id)); m.close(); rerender(); } }) }, 'Delete') : null,
        h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => { await api(l ? 'PATCH' : 'POST', B('/lists' + (l ? '/' + l.id : '')), v); m.close(); rerender(); }) }, 'Save')],
    });
  };
  const editSegment = (s) => {
    const v = { name: s?.name || '', rules: structuredClone(s?.rules || { match: 'all', conditions: [{ type: 'prop', field: 'status', op: 'eq', value: 'subscribed' }] }) };
    const count = h('div', { class: 'note' }, 'Counting…');
    let t;
    const recount = () => { clearTimeout(t); t = setTimeout(async () => { try { const r = await api('POST', B('/segments/preview'), { rules: v.rules }); count.replaceChildren(pv(`${num(r.count)} ${r.count === 1 ? 'person matches' : 'people match'} right now, ${num(r.subscribed)} of them subscribed.${r.sample.length ? ' For example: ' + r.sample.slice(0, 3).map((x) => x.email).join(', ') : ''}`)); } catch (e) { count.textContent = e.message; } }, 300); };
    recount();
    const m = modal({
      title: s ? 'Edit segment' : 'New segment', size: 'wide',
      body: h('div', { class: 'stack' }, field('Name', input(v.name, (x) => { v.name = x; }, { placeholder: 'e.g. Bought in the last 90 days' })),
        h('p', { class: 'muted' }, 'A segment is a rule. People move in and out on their own as they change.'),
        rulesBuilder(v.rules, { lists, eventNames: ev.names.map((n) => n.name), onChange: recount }), count),
      actions: [s ? h('button', { class: 'btn danger', onclick: act(async () => { if (await confirmBox(`Delete "${s.name}"?`, 'Campaigns that used it will no longer include these people.', { label: 'Delete segment', danger: true })) { await api('DELETE', B('/segments/' + s.id)); m.close(); rerender(); } }) }, 'Delete') : null,
        h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => { await api(s ? 'PATCH' : 'POST', B('/segments' + (s ? '/' + s.id : '')), v); m.close(); rerender(); }) }, 'Save')],
    });
  };
  return h('div', { class: 'stack' },
    pagehead('Lists & segments', 'A list is a group people join. A segment is a rule that picks people out.',
      h('button', { class: 'btn', onclick: () => editSegment(null) }, icon('plus'), 'New segment'), h('button', { class: 'btn primary', onclick: () => editList(null) }, icon('plus'), 'New list')),
    h('div', { class: 'card flush' }, lists.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'List'), h('th', { class: 'num' }, 'People'), h('th', { class: 'num' }, 'Subscribed'), h('th', {}, ''))),
      h('tbody', {}, lists.map((l) => h('tr', {}, h('td', {}, h('b', {}, l.name), l.description ? h('small', { style: { display: 'block' } }, l.description) : null), h('td', { class: 'num' }, pv(num(l.members))), h('td', { class: 'num' }, pv(num(l.subscribed))),
        h('td', { style: { textAlign: 'right' } }, h('button', { class: 'btn small', onclick: () => editList(l) }, 'Edit')))))) : empty('No lists yet', 'Make a list for each way people sign up.')),
    h('div', { class: 'card flush' }, segments.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Segment'), h('th', {}, 'Rule'), h('th', {}, ''))),
      h('tbody', {}, segments.map((s) => h('tr', {}, h('td', {}, h('b', {}, s.name)), h('td', {}, h('small', {}, `${s.rules.conditions.length} condition${s.rules.conditions.length === 1 ? '' : 's'}, match ${s.rules.match}`)),
        h('td', { style: { textAlign: 'right' } }, h('button', { class: 'btn small', onclick: () => editSegment(s) }, 'Edit')))))) : empty('No segments yet', 'For example: subscribed, on the Leads list, and has not ordered in 60 days.')));
}
