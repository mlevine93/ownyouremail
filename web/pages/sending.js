import { pv, h, fill, api, B, state, toast, act, modal, menu, confirmBox, field, input, select, check, pill, empty, pagehead, num, pct, when, ago, link, go, icon, setDirty, count, people, money, MONEY_HELP } from '../ui.js';
import { emailEditor, smsEditor, rulesBuilder } from '../components.js';
import { rerender } from '../app.js';

const uid = () => 's_' + Math.random().toString(36).slice(2, 10);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- saved emails ----------
export async function emailsPage() {
  const { templates } = await api('GET', B('/templates'));
  const create = act(async () => { const r = await api('POST', B('/templates'), { name: 'Untitled email', blocks: [{ type: 'text', text: 'Hi {{ first_name|default:"there" }},\n\n' }] }); go(`/b/${state.brand.id}/emails/${r.id}`); });
  return h('div', { class: 'stack' },
    pagehead('Saved emails', 'Reusable emails. Start a campaign from one, or keep your standard layouts here.', h('button', { class: 'btn primary', onclick: create }, icon('plus'), 'New email')),
    templates.length ? h('div', { class: 'card flush' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Subject'), h('th', {}, 'Edited'))),
      h('tbody', {}, templates.map((t) => h('tr', { class: 'click', tabindex: '0', onclick: () => go(`/b/${state.brand.id}/emails/${t.id}`), onkeydown: (e) => { if (e.key === 'Enter') go(`/b/${state.brand.id}/emails/${t.id}`); } },
        h('td', {}, h('b', {}, t.name)), h('td', {}, t.subject || h('span', { class: 'muted' }, 'No subject yet')), h('td', {}, ago(t.updated_at)))))))
      : h('div', { class: 'card' }, empty('No saved emails', 'Build an email once and reuse it.', h('button', { class: 'btn primary', onclick: create }, 'New email'))));
}

export async function emailPage(id) {
  const { templates } = await api('GET', B('/templates'));
  const t = templates.find((x) => String(x.id) === String(id));
  if (!t) throw new Error('That email no longer exists.');
  let name = t.name;
  let saved = { name, ...pickContent(t) };
  const ed = emailEditor(t, {});
  const now = () => ({ name, ...pickContent(ed.get()) });
  setDirty(() => !same(saved, now()));
  const save = act(async () => { await api('PATCH', B('/templates/' + id), now()); saved = now(); toast('Saved.'); });
  return h('div', { class: 'stack' },
    h('div', {}, h('a', { class: 'crumb', href: link('emails') }, '← Saved emails'),
      h('div', { class: 'pagehead' }, h('div', { class: 'grow' }, input(name, (x) => { name = x; }, { 'aria-label': 'Email name', style: 'font-size:20px;font-weight:650;margin:0' })),
        h('div', { class: 'row' },
          h('button', { class: 'btn danger', onclick: act(async () => { if (await confirmBox('Delete this email?', 'Campaigns already made from it are not affected.', { label: 'Delete', danger: true })) { await api('DELETE', B('/templates/' + id)); setDirty(null); go(`/b/${state.brand.id}/emails`); } }) }, 'Delete'),
          h('button', { class: 'btn', onclick: act(async () => { await api('PATCH', B('/templates/' + id), now()); saved = now(); const r = await api('POST', B('/campaigns'), { name, template_id: Number(id) }); go(`/b/${state.brand.id}/campaigns/${r.id}`); }) }, 'Use in a campaign'),
          h('button', { class: 'btn primary', onclick: save }, 'Save')))),
    ed.el);
}
const pickContent = (c) => ({ subject: c.subject || '', preheader: c.preheader || '', from_name: c.from_name || '', reply_to: c.reply_to || '', mode: c.mode || 'blocks', blocks: c.blocks || [], html: c.html || '' });

// ---------- campaigns ----------
export async function campaignsPage() {
  const [{ campaigns }, { templates }] = await Promise.all([api('GET', B('/campaigns')), api('GET', B('/templates'))]);
  const create = (templateId) => act(async () => { const r = await api('POST', B('/campaigns'), templateId ? { name: 'New campaign', template_id: templateId } : { name: 'New campaign', blocks: [{ type: 'text', text: 'Hi {{ first_name|default:"there" }},\n\n' }] }); go(`/b/${state.brand.id}/campaigns/${r.id}`); })();
  const createText = act(async () => { const r = await api('POST', B('/campaigns'), { name: 'New text campaign', channel: 'sms', sms_body: '' }); go(`/b/${state.brand.id}/campaigns/${r.id}`); });
  const newBtn = h('button', { class: 'btn primary', onclick: (e) => menu(e.currentTarget, [{ label: 'Email campaign', icon: icon('mail'), onclick: () => create(0) }, { label: 'Text message campaign', icon: icon('chat'), onclick: () => createText() },
    ...(templates.length ? ['-', { label: 'Start from a saved email' }, ...templates.slice(0, 15).map((t) => ({ label: t.name, onclick: () => create(t.id) }))] : [])]) }, icon('plus'), 'New campaign');
  return h('div', { class: 'stack' },
    pagehead('Campaigns', 'One-off emails or texts to a list or segment, such as a newsletter. Nothing sends until you approve it.', newBtn),
    campaigns.length ? h('div', { class: 'card flush' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Campaign'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Recipients'), h('th', { class: 'num' }, 'Opened'), h('th', { class: 'num' }, 'Clicked'), h('th', { class: 'num', title: MONEY_HELP }, 'Money made'), h('th', {}, 'When'))),
      h('tbody', {}, campaigns.map((c) => {
        const s = c.stats; const out = (s.sent || 0) + (s.dry || 0);
        return h('tr', { class: 'click', tabindex: '0', onclick: () => go(`/b/${state.brand.id}/campaigns/${c.id}`), onkeydown: (e) => { if (e.key === 'Enter') go(`/b/${state.brand.id}/campaigns/${c.id}`); } },
          h('td', {}, h('b', {}, c.name), h('small', { style: { display: 'block' } }, c.channel === 'sms' ? 'Text: ' + (c.sms_body || 'not written yet').slice(0, 70) : c.subject || 'No subject yet')), h('td', {}, pill(c.status, c.status === 'sent' && !s.sent && s.dry ? 'Test run done' : null)),
          h('td', { class: 'num' }, pv(s.total ? num(out) : '–')), h('td', { class: 'num' }, pv(c.channel !== 'sms' && s.sent ? pct(s.opened, s.sent) : '–')), h('td', { class: 'num' }, pv(c.channel !== 'sms' && s.sent ? pct(s.clicked, s.sent) : '–')),
          h('td', { class: 'num' }, pv(c.channel !== 'sms' && s.sent ? money(s.money?.revenue, s.money?.currency) : '–')),
          h('td', {}, c.status === 'scheduled' ? `sends ${ago(c.scheduled_at)}` : c.started_at ? ago(c.started_at) : `edited ${ago(c.updated_at)}`));
      })))) : h('div', { class: 'card' }, empty('No campaigns yet', 'Write an email, pick who gets it, review, approve.', null)));
}

export async function campaignPage(id) {
  const asked = state.brand?.id;
  const [d, { lists, segments }] = await Promise.all([api('GET', B('/campaigns/' + id)), api('GET', B('/lists'))]);
  const c = d.campaign;
  // Keep the brand's pause banner current while this page refreshes itself.
  if (state.brand && state.brand.id === asked && typeof d.send_paused === 'string') state.brand.send_paused = d.send_paused;
  const back = h('a', { class: 'crumb', href: link('campaigns') }, '← Campaigns');
  const b = state.brand;
  const sms = c.channel === 'sms';
  const what = sms ? 'text' : 'email';

  if (c.status !== 'draft') {
    const s = d.stats; const out = (s.sent || 0) + (s.dry || 0);
    const frame = sms ? h('div', { class: 'sms-phone', style: { margin: '18px auto' } }, h('div', { class: 'sms-bubble' }, c.sms_body))
      : h('iframe', { sandbox: '', title: 'Email', style: { width: '100%', height: '560px', border: '0', display: 'block' } });
    if (!sms) api('POST', B('/render'), { content: c }).then((r) => { frame.srcdoc = r.html; }).catch(() => {});
    else api('POST', B('/sms-preview'), { body: c.sms_body }).then((r) => { frame.firstChild.textContent = r.text; }).catch(() => {});
    if (['scheduled', 'sending', 'testing'].includes(c.status)) setTimeout(() => { if (location.hash.endsWith(`/campaigns/${id}`)) rerender(); }, 6000);
    return h('div', { class: 'stack' }, h('div', {}, back, pagehead(c.name, sms ? 'Text message campaign' : c.subject, pill(c.status, c.status === 'sent' && !s.sent && s.dry ? 'Test run done' : null),
      ['scheduled', 'sending', 'testing'].includes(c.status) ? h('button', { class: 'btn danger', onclick: act(async () => { if (await confirmBox(c.status !== 'scheduled' ? 'Stop this campaign?' : 'Cancel the approval?', c.status !== 'scheduled' ? `Messages that already went out stay sent. The ${num((s.queued || 0) + (s.ab_waiting || 0))} still waiting are cancelled.` : 'It goes back to a draft you can edit.', { label: 'Yes, stop it', danger: true })) { await api('POST', B(`/campaigns/${id}/cancel`), {}); rerender(); } }) }, c.status !== 'scheduled' ? 'Stop sending' : 'Cancel approval') : null,
      c.status === 'sent' && !s.sent && s.dry ? h('button', { class: 'btn primary', onclick: act(async () => { const r = await api('POST', B(`/campaigns/${id}/duplicate`), {}); toast(b.live ? 'Here is a fresh copy. Review and approve it to send for real.' : 'Here is a fresh copy. Take the brand live in Settings, then review and approve it.'); go(`/b/${b.id}/campaigns/${r.id}`); }) }, 'Send this for real…') : null,
      h('button', { class: 'btn', onclick: act(async () => { const r = await api('POST', B(`/campaigns/${id}/duplicate`), {}); go(`/b/${b.id}/campaigns/${r.id}`); }) }, 'Duplicate'),
      ['sent', 'cancelled'].includes(c.status) ? h('button', { class: 'btn danger', onclick: act(async () => { if (await confirmBox('Delete this campaign?', 'Its numbers go with it. The messages themselves stay in the Outbox.', { label: 'Delete', danger: true })) { await api('DELETE', B('/campaigns/' + id)); go(`/b/${b.id}/campaigns`); } }) }, 'Delete') : null)),
    c.status === 'scheduled' ? h('div', { class: 'note' }, `Approved. It starts ${when(c.scheduled_at)}.`) : null,
    c.status === 'paused' ? h('div', { class: 'note bad', role: 'alert' }, h('b', {}, 'This campaign stopped itself. '), c.paused_reason.replace(/^[A-Za-z ]+ paused: /, ''), ' The ', pv(num((s.queued || 0) + (s.ab_waiting || 0))), ' not yet sent are waiting. ',
      h('div', { class: 'row', style: { marginTop: '8px' } },
        h('button', { class: 'btn small', onclick: act(async () => { if (await confirmBox('Send to the rest?', `The ${num((s.queued || 0) + (s.ab_waiting || 0))} people still waiting get this email. If bounces or spam reports stay this high, it stops again.`, { label: 'Resume' })) { await api('POST', B(`/campaigns/${id}/resume`), {}); rerender(); } }) }, 'Resume'),
        h('button', { class: 'btn small danger', onclick: act(async () => { if (await confirmBox('Cancel the rest?', `Emails already sent stay sent. The ${num((s.queued || 0) + (s.ab_waiting || 0))} still waiting are cancelled.`, { label: 'Cancel the rest', danger: true })) { await api('POST', B(`/campaigns/${id}/cancel`), {}); rerender(); } }) }, 'Cancel the rest'))) : null,
    d.limit_wait && s.queued ? h('div', { class: 'note' }, h('b', {}, 'Done for now. '), `${d.limit_wait.reason} The rest continue ${when(d.limit_wait.until)}.`) : null,
    d.paused && c.status === 'sending' ? h('div', { class: 'note bad', role: 'alert' }, h('b', {}, 'Sending is paused. '), `Your sending service refused the last message: ${d.paused.reason} Nobody was skipped. It tries again ${ago(d.paused.until)}; fix the problem in Settings to get going sooner.`) : null,
    s.failed && !['cancelled', 'paused'].includes(c.status) ? h('div', { class: 'note warn' }, pv(count(s.failed, 'message')), ' failed. ', h('a', { href: link('outbox') }, 'See why in the Outbox'), '. ',
      h('button', { class: 'btn small', onclick: act(async () => { const r = await api('POST', B(`/campaigns/${id}/retry-failed`), {}); toast(r.retried ? `Trying ${count(r.retried, 'message')} again.` : 'Nothing can be retried safely: these may already have arrived.'); rerender(); }) }, 'Try the failed ones again')) : null,
    !s.sent && s.dry ? h('div', { class: 'note warn' }, 'This was a practice run. ', pv(count(s.dry, what)), ' went to the Outbox and nobody was contacted. ', h('a', { href: link('outbox') }, 'Read them in the Outbox'), '. When you are happy, press "Send this for real".') : null,
    h('div', { class: 'grid ' + (sms ? 'cols-2' : 'cols-5') },
      h('div', { class: 'card stat' }, h('b', {}, num(out)), h('span', {}, s.sent ? 'Sent' : 'Written out')), sms ? null : h('div', { class: 'card stat' }, h('b', {}, pct(s.opened, s.sent)), h('span', {}, 'Opened (', pv(num(s.opened)), ')')),
      sms ? null : h('div', { class: 'card stat' }, h('b', {}, pct(s.clicked, s.sent)), h('span', {}, 'Clicked (', pv(num(s.clicked)), ')')),
      sms ? null : h('div', { class: 'card stat', title: MONEY_HELP }, h('b', {}, money(s.money?.revenue, s.money?.currency)), h('span', {}, 'Money made (', pv(count(s.money?.orders, 'order')), ')')),
      h('div', { class: 'card stat' }, h('b', {}, num((s.queued || 0))), h('span', {}, 'Still waiting'), (s.failed || s.skipped) ? h('small', {}, `${num(s.failed)} failed · ${num(s.skipped)} skipped`) : null)),
    s.ab && !sms ? h('div', { class: 'card stack' }, h('h2', {}, 'Subject line test'),
      c.status === 'testing' ? h('p', { class: 'muted', style: { margin: 0 } }, s.ab_until ? `The winner is picked ${when(s.ab_until)} and sent to the other ${num(s.ab_waiting)}.` : `The test emails are still going out. The ${c.ab_hours}-hour wait starts once they are all sent.`)
        : c.ab_winner ? h('p', { style: { margin: 0 } }, h('b', {}, `Subject ${c.ab_winner === 'B' ? '2' : '1'} won`), ' and is the subject for everyone else.') : null,
      h('table', { class: 'table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Subject'), h('th', {}, 'Sent'), h('th', {}, 'Opened'), h('th', {}, 'Clicked'))),
        h('tbody', {}, [['A', c.subject], ['B', c.subject_b]].map(([v, subj], i) => h('tr', {}, h('td', {}, `${i + 1}. ${subj}`, c.ab_winner === v ? h('span', { class: 'pill good', style: { marginLeft: '6px' } }, 'Winner') : null),
          h('td', {}, pv(num(s.ab[v].sent))), h('td', {}, pct(s.ab[v].opened, s.ab[v].sent)), h('td', {}, pct(s.ab[v].clicked, s.ab[v].sent)))))),
      h('small', {}, 'Only the two test groups are counted here. The totals above include everyone.')) : null,
    h('div', { class: 'card flush' }, frame));
  }

  let name = c.name;
  const aud = structuredClone(c.audience);
  const ed = sms ? smsEditor(c.sms_body, {}) : emailEditor(c, {});
  const content = () => (sms ? { sms_body: ed.get() } : pickContent(ed.get()));
  const ab = { subject_b: c.subject_b || '', ab_pct: c.ab_pct || 0, ab_hours: c.ab_hours || 4 };
  let saved = { name, audience: structuredClone(aud), ...content(), ...(sms ? {} : { ...ab }) };
  const now = () => ({ name, audience: aud, ...content(), ...(sms ? {} : { ...ab }) });
  // A/B subject test: a second subject goes to a small random group, the first to another, and the one more people
  // open is sent to everyone else after the wait.
  const abNote = h('small', {});
  const drawAbNote = () => {
    const each = Math.floor((d.audience.eligible || 0) * ab.ab_pct / 100);
    abNote.replaceChildren(...[].concat(!ab.ab_pct || !ab.subject_b.trim() ? 'Off. Write a second subject and pick a test size to turn it on.'
      : each < 20 ? `Too few people for a fair test: each subject would go to ${each}. It needs at least 20 each, so the first subject goes to everyone.`
        : ['Each subject goes to ', pv(num(each)), ` random people. ${ab.ab_hours} ${ab.ab_hours === 1 ? 'hour' : 'hours'} after those are sent, the subject ${b.track_opens ? 'more people opened' : 'more people clicked'} goes to the other `, pv(num((d.audience.eligible || 0) - 2 * each)), '. A tie goes to the first subject.']));
  };
  const abCard = sms ? null : h('details', { class: 'card stack', open: ab.subject_b ? true : null },
    h('summary', { style: { cursor: 'pointer', fontWeight: 650 } }, 'Test two subject lines (optional)'),
    field('Second subject line', input(ab.subject_b, (x) => { ab.subject_b = x; drawAbNote(); }, { maxlength: 300, placeholder: 'e.g. Fresh batch out of the oven at 10am' }),
      'A different subject for the same email. Write one that tries a different idea, not just different words.'),
    h('div', { class: 'grid cols-2' },
      field('Test on', select([['0', 'Off'], ['10', '10% for each subject'], ['20', '20% for each subject'], ['30', '30% for each subject']], String(ab.ab_pct), (x) => { ab.ab_pct = Number(x); drawAbNote(); }),
        'How much of the audience tries each subject before the rest get the winner.'),
      field('Pick the winner after', select([1, 2, 4, 8, 12, 24].map((x) => [String(x), `${x} ${x === 1 ? 'hour' : 'hours'}`]), String(ab.ab_hours), (x) => { ab.ab_hours = Number(x); drawAbNote(); }),
        'Longer waits give a surer answer. 4 hours is a good default.')),
    !b.track_opens && !b.track_clicks ? h('div', { class: 'note warn' }, 'Open and click tracking are off for this brand, so there is no way to tell which subject did better. The first subject would win. Turn tracking on in Settings.') : null,
    abNote);
  drawAbNote();
  setDirty(() => !same(saved, now()));
  const save = async () => { const sent = structuredClone(now()); await api('PATCH', B('/campaigns/' + id), sent); saved = sent; };
  const leftOut = (a) => {
    const quiet = a.unengaged || 0;
    const other = (a.left_out || 0) - quiet;
    return (other ? ` ${num(other)} more are in this audience but ${sms ? 'have not agreed to texts or have no mobile number' : 'are not subscribed'}, so they are left out.` : '')
      + (quiet ? ` ${num(quiet)} who never open ${quiet === 1 ? 'is' : 'are'} left out.` : '');
  };
  // The count opens into the actual names and addresses this selection reaches.
  const countEl = h('details', { class: 'note' });
  const drawCount = (a) => {
    const who = a.who || [];
    fill(countEl, h('summary', { style: { cursor: who.length ? 'pointer' : 'default' } }, pv(`${people(a.eligible)} would get this.` + leftOut(a)), who.length ? ' See who' : null),
      who.length ? h('ul', { class: 'stack', style: { gap: '2px', margin: '10px 0 0', paddingLeft: '18px', maxHeight: '320px', overflowY: 'auto' } },
        who.map((p) => h('li', {}, pv(p.name ? `${p.name} · ` : '', sms ? (p.phone || p.email) : p.email)))) : null,
      a.eligible > who.length ? h('small', {}, pv(`Showing the first ${num(who.length)}. All ${num(a.eligible)} get it.`)) : null);
  };
  drawCount(d.audience);
  let t;
  const recount = () => { clearTimeout(t); t = setTimeout(async () => { try { await save(); const r = await api('GET', B('/campaigns/' + id)); d.audience = r.audience; drawAbNote(); drawCount(r.audience); } catch (e) { countEl.textContent = e.message; } }, 300); };
  const toggle = (key, idv) => (on) => { aud[key] = on ? [...new Set([...aud[key], idv])] : aud[key].filter((x) => x !== idv); recount(); };
  const group = (title, key, items) => (items.length ? h('div', { class: 'stack', style: { gap: '6px' } }, h('h3', {}, title), items.map((x) => check([x.name, x.subscribed != null ? pv(sms ? ` (${num(x.sms_subscribed)} agreed to texts)` : ` (${num(x.subscribed)} subscribed)`) : null], aud[key].includes(x.id), toggle(key, x.id)))) : null);

  // Specific people: search by name or email and tick the ones to include.
  aud.people = aud.people || [];
  const chosen = new Map((await Promise.all(aud.people.map((pid) => api('GET', B('/profiles/' + pid)).then((r) => r.profile).catch(() => null)))).filter(Boolean).map((p) => [p.id, p]));
  // Someone deleted since this draft was saved simply drops out; that alone is not an unsaved change.
  aud.people = [...chosen.keys()];
  saved.audience.people = [...aud.people];
  const label = (p) => [p.first_name, p.last_name].filter(Boolean).join(' ') ? `${[p.first_name, p.last_name].filter(Boolean).join(' ')} (${p.email})` : p.email;
  const chips = h('div', { class: 'chips' });
  const results = h('div', { class: 'stack', style: { gap: '4px' } });
  const drawChips = () => fill(chips, ...[...chosen.values()].map((p) => h('span', { class: 'chip' }, pv(label(p)),
    h('button', { type: 'button', class: 'chip-x', 'aria-label': `Remove ${p.email}`, onclick: () => { chosen.delete(p.id); aud.people = [...chosen.keys()]; drawChips(); drawResults(lastRows); recount(); } }, '×'))));
  let lastRows = [];
  const reachable = (p) => (sms ? (p.sms_status === 'subscribed' && !!p.phone ? '' : ' (has not agreed to texts, will be left out)') : (p.status === 'subscribed' ? '' : ` (${p.status}, will be left out)`));
  const drawResults = (rows) => { lastRows = rows; fill(results, ...rows.map((p) => check([pv(label(p)), reachable(p)], chosen.has(p.id),
    (on) => {
      if (on && chosen.size >= 500) { toast('Up to 500 people can be picked one by one. For more, use a list or segment.'); drawResults(lastRows); return; }
      if (on) chosen.set(p.id, p); else chosen.delete(p.id); aud.people = [...chosen.keys()]; drawChips(); recount();
    }))); };
  let st;
  const search = input('', (q) => { clearTimeout(st); st = setTimeout(async () => {
    if (!q.trim()) return drawResults([]);
    const r = await api('GET', B('/profiles?page=1&q=' + encodeURIComponent(q.trim()))).catch(() => ({ rows: [] }));
    drawResults(r.rows.slice(0, 8));
  }, 250); }, { type: 'search', class: 'pvi', placeholder: 'Search by name or email', 'aria-label': 'Search people to add' });
  const picker = h('div', { class: 'stack', style: { gap: '6px' } }, h('h3', {}, 'Specific people'), search, results, chips);
  drawChips();

  // Two ways to choose: groups of people, or only the people picked by name. Picking "only" clears everything else,
  // so what is ticked is exactly who gets it.
  const groupsOn = () => !!(aud.all || aud.lists.length || aud.segments.length || aud.joined_days || aud.exclude_lists.length || aud.exclude_segments.length);
  let mode = !groupsOn() && aud.people.length ? 'only' : 'groups';
  const joinedSel = select([['0', 'No'], ['1', 'In the last day'], ['7', 'In the last 7 days'], ['30', 'In the last 30 days'], ['90', 'In the last 90 days'],
    ...([0, 1, 7, 30, 90].includes(aud.joined_days || 0) ? [] : [[String(aud.joined_days), `In the last ${aud.joined_days} days`]])], String(aud.joined_days || 0),
    (x) => { aud.joined_days = Number(x); recount(); }, { 'aria-label': 'People who joined recently' });
  const pickSlot = h('div', {});
  const groupsBox = h('div', { class: 'stack' },
    check('Every subscriber of this brand', aud.all, (on) => { aud.all = on; recount(); }),
    h('div', { class: 'grid cols-2' }, group('People on these lists', 'lists', lists), group('People in these segments', 'segments', segments)),
    h('div', { class: 'grid cols-2' }, pickSlot, h('div', { class: 'stack', style: { gap: '6px' } }, h('h3', {}, 'People who joined recently'), joinedSel)),
    sms ? null : h('div', { class: 'stack', style: { gap: '4px' } }, check('Leave out people who never open', !!aud.skip_unengaged, (on) => { aud.skip_unengaged = on; recount(); }),
      h('small', {}, 'People who joined over 30 days ago and opened or clicked none of their last 5 or more emails in 120 days. Sending to them hurts delivery for everyone else. People you pick by name are kept.')),
    h('details', {}, h('summary', { style: { cursor: 'pointer', fontWeight: 600, fontSize: '14px' } }, 'Leave some people out'),
      h('div', { class: 'grid cols-2', style: { marginTop: '10px' } }, group('Not on these lists', 'exclude_lists', lists.map((l) => ({ id: l.id, name: l.name }))), group('Not in these segments', 'exclude_segments', segments)),
      h('small', {}, 'People you pick by name are never left out.')));
  const onlyBox = h('div', { class: 'stack' }, h('p', { class: 'muted', style: { margin: 0 } }, 'Search for each person and tick them. Only the people ticked here get it.'));
  // The picker moves between the two boxes so there is one search, wherever it is used.
  const place = () => {
    groupsBox.hidden = mode !== 'groups'; onlyBox.hidden = mode !== 'only';
    (mode === 'only' ? onlyBox : pickSlot).append(picker);
    picker.querySelector('h3').textContent = mode === 'only' ? 'People' : 'Add specific people too';
  };
  const modeRow = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'How to choose who gets it' },
    ...[['groups', 'Groups of people'], ['only', 'Only people I pick']].map(([key, label]) => h('label', { class: 'seg-opt' },
      h('input', { type: 'radio', name: 'who-mode', value: key, checked: mode === key, onchange: () => {
        mode = key;
        if (key === 'only') {
          // Everything but the picked people is cleared, and the boxes on the other side are unticked to match.
          Object.assign(aud, { all: false, lists: [], segments: [], exclude_lists: [], exclude_segments: [], joined_days: 0, skip_unengaged: false });
          groupsBox.querySelectorAll('input').forEach((x) => { if (x.type === 'checkbox') x.checked = false; });
          joinedSel.value = '0';
        }
        place(); recount();
      } }), h('span', {}, label))));
  place();

  const review = act(async () => {
    await save();
    const [r, lint] = await Promise.all([api('GET', B('/campaigns/' + id)), api('GET', B(`/campaigns/${id}/check`)).catch(() => ({ stops: [{ text: 'The pre-send check did not load. Close this and try again.' }], warns: [] }))]);
    const n = r.audience.eligible;
    let mode = 'now'; let at = '';
    const problems = [];
    if (sms) { if (!String(r.campaign.sms_body || '').trim()) problems.push('Write the text message.'); }
    else {
      if (!String(r.campaign.subject || '').trim()) problems.push('Add a subject line.');
      if (!b.from_email) problems.push(['Add a From address in ', h('a', { href: link('settings') }, 'Settings'), '.']);
      if (!String(b.postal_address || '').trim()) problems.push(['Add your postal address in ', h('a', { href: link('settings') }, 'Settings'), ' (the law requires one on marketing email).']);
    }
    if (sms && b.live && b.sms_provider === 'none') problems.push(['Connect a texting service in ', h('a', { href: link('settings') }, 'Settings'), '.']);
    for (const x of lint.stops) problems.push(x.text);
    if (!n) problems.push(sms ? 'Pick who gets it. Nobody in this audience has agreed to texts yet.' : 'Pick who gets it. Nobody in this audience is subscribed yet.');
    const perMin = sms ? b.sms_settings.rate_per_min : b.rate_per_min;
    const mins = Math.ceil(n / Math.max(1, perMin));
    const took = mins < 2 ? 'about a minute' : mins < 90 ? `about ${mins} minutes` : `about ${Math.round(mins / 6) / 10} hours`;
    const later = h('input', { type: 'radio', name: 'w', onchange: () => { mode = 'later'; label(); } });
    const go2 = h('button', { class: 'btn ' + (b.live ? 'go' : 'primary'), disabled: problems.length > 0 });
    const label = () => {
      const t = mode === 'later' && at ? new Date(at) : null;
      const whenTxt = t && Number.isFinite(t.getTime()) ? `, starting ${when(t.getTime())}` : '';
      go2.replaceChildren(...(b.live ? ['Approve and send to ', pv(num(n))] : ['Approve test run (', pv(num(n)), ')']), whenTxt);
    };
    label();
    // Claude's read arrives after the rest, and says nothing when it is not set up.
    const read = h('div', { role: 'status' });
    if (!sms) api('GET', B(`/campaigns/${id}/read`)).then(({ problems: p }) => {
      if (p) fill(read, p.length ? h('div', { class: 'note warn' }, h('b', {}, 'Claude read it as a subscriber would:'), h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px' } }, p.map((x) => h('li', {}, x))),
        h('small', { style: { display: 'block', marginTop: '6px' } }, 'Advice only. Claude can be wrong.')) : h('small', {}, 'Claude read it as a subscriber would and found nothing to fix.'));
    }).catch(() => {});
    const m = modal({
      title: 'Review and approve',
      body: h('div', { class: 'stack' },
        sms ? h('dl', { class: 'kv' }, h('dt', {}, 'Text'), h('dd', { style: { whiteSpace: 'pre-wrap' } }, r.campaign.sms_body || h('b', { style: { color: 'var(--bad)' } }, 'Missing')), h('dt', {}, 'Recipients'), h('dd', {}, pv(`${people(n)} who agreed to texts`)))
          : h('dl', { class: 'kv' }, h('dt', {}, 'Subject'), h('dd', {}, r.campaign.subject || h('b', { style: { color: 'var(--bad)' } }, 'Missing')),
            ...(r.campaign.subject_b.trim() && r.campaign.ab_pct ? [h('dt', {}, 'Second subject'), h('dd', {}, r.campaign.subject_b, h('small', { style: { display: 'block' } }, Math.floor(n * Math.min(r.campaign.ab_pct, 50) / 100) < 20 ? 'Not tested: too few people (it needs at least 20 per subject), so everyone gets the first subject.'
              : `Tested on ${r.campaign.ab_pct}% each; the winner goes to everyone else ${r.campaign.ab_hours} hours after the test emails are out.`))] : []), h('dt', {}, 'From'), h('dd', {}, `${r.campaign.from_name || b.from_name} <${b.from_email || 'not set'}>`), h('dt', {}, 'Replies go to'), h('dd', {}, r.campaign.reply_to || b.reply_to || b.from_email || 'not set'), h('dt', {}, 'Recipients'), h('dd', {}, pv(people(n)))),
        sms && b.live && b.sms_provider === 'none' ? h('div', { class: 'note warn' }, h('b', {}, 'No texting service is connected, '), 'so ', pv(count(n, 'text')), ' would be written to the Outbox and not sent. Connect one in Settings.')
          : b.live ? h('div', { class: 'note good' }, h('b', {}, `This sends a real ${what} to `, pv(people(n)), '.'), ' It cannot be unsent.', sms ? ` Texts only go out between ${b.sms_settings.start}:00 and ${b.sms_settings.end}:00 in each person's own time zone, read from their area code (${b.sms_settings.timezone} when the area code does not say); outside that they wait.` : '')
            : h('div', { class: 'note warn' }, h('b', {}, 'Test mode: '), 'nobody is contacted. ', pv(count(n, what)), ` will be written to the Outbox so you can read ${n === 1 ? 'it' : 'them'}.`),
        problems.length ? h('div', { class: 'note bad', role: 'alert' }, h('b', {}, 'Before this can be approved:'), h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px' } }, problems.map((p) => h('li', {}, p)))) : null,
        lint.warns.length ? h('div', { class: 'note warn' }, h('b', {}, 'Worth a look before sending:'), h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px' } }, lint.warns.map((w) => h('li', {}, w.text))),
          h('small', { style: { display: 'block', marginTop: '6px' } }, 'These do not stop you from sending.')) : null,
        read,
        n && !lint.warns.some((w) => w.code === 'send_limit') ? h('small', {}, `At ${num(perMin)} a minute this takes ${took} to finish. The pace is set in Settings.`) : null,
        h('div', { class: 'stack', style: { gap: '8px' } },
          h('label', { class: 'check' }, h('input', { type: 'radio', name: 'w', checked: true, onchange: () => { mode = 'now'; label(); } }), 'Start right away'),
          h('label', { class: 'check' }, later, h('span', {}, 'Start at ', h('input', { type: 'datetime-local', class: 'inline', 'aria-label': 'Send time', min: new Date(Date.now() - new Date().getTimezoneOffset() * 60e3).toISOString().slice(0, 16),
            oninput: (e) => { at = e.target.value; if (at) { later.checked = true; mode = 'later'; } label(); } }), h('small', { style: { display: 'block' } }, 'In your own time zone.'))))),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Keep editing'), go2],
    });
    go2.addEventListener('click', act(async () => {
      const ts = mode === 'later' ? new Date(at).getTime() : 'now';
      if (mode === 'later' && !Number.isFinite(ts)) throw new Error('Pick a date and time.');
      await api('POST', B(`/campaigns/${id}/approve`), { when: ts, expected: n });
      m.close(); setDirty(null); toast(b.live ? (mode === 'later' ? 'Approved. It starts at the time you picked.' : 'Approved. Sending starts shortly.') : 'Approved. Check the Outbox in a few seconds.'); rerender();
    }));
  });

  return h('div', { class: 'stack' },
    h('div', {}, back, h('div', { class: 'pagehead' }, h('div', { class: 'grow' }, input(name, (x) => { name = x; }, { 'aria-label': 'Campaign name', style: 'font-size:20px;font-weight:650;margin:0' })),
      h('div', { class: 'row' }, pill('draft'),
        h('button', { class: 'btn danger', onclick: act(async () => { if (await confirmBox('Delete this draft?', 'It cannot be brought back.', { label: 'Delete', danger: true })) { await api('DELETE', B('/campaigns/' + id)); setDirty(null); go(`/b/${b.id}/campaigns`); } }) }, 'Delete'),
        h('button', { class: 'btn', onclick: act(async () => { await save(); toast('Saved.'); }) }, 'Save draft'), h('button', { class: 'btn primary', onclick: review }, 'Review and approve…')))),
    h('div', { class: 'card stack' }, h('h2', {}, 'Who gets it'), modeRow, groupsBox, onlyBox,
      countEl, h('small', {}, sms ? 'Only people who agreed to marketing texts are ever included. Someone on two lists gets one text.' : 'Only subscribed people are ever included. Someone on two lists gets one email.')),
    sms ? h('div', { class: 'card stack' }, h('h2', {}, 'The text'), ed.el) : ed.el, abCard);
}

// ---------- automations ----------
export async function flowsPage() {
  const d = await api('GET', B('/flows'));
  const create = (key) => act(async () => { const r = await api('POST', B('/flows'), { recipe: key }); go(`/b/${state.brand.id}/flows/${r.id}`); })();
  const pick = () => {
    const m = modal({
      title: 'New automation', size: 'wide',
      body: h('div', { class: 'grid cols-2' }, d.recipes.map((r) => h('button', { class: 'card', style: { textAlign: 'left', cursor: 'pointer', font: 'inherit' }, onclick: () => { m.close(); create(r.key); } }, h('h2', {}, r.name), h('p', { class: 'muted', style: { margin: '6px 0 8px' } }, r.about), r.needs_site ? h('span', { class: 'pill warn' }, 'Needs Shopify or your website connected') : h('span', { class: 'pill good' }, 'Works right away')))),
    });
  };
  return h('div', { class: 'stack' },
    pagehead('Automations', 'Emails and texts that send themselves when something happens: someone signs up, an order ships, a birthday comes up.', h('button', { class: 'btn primary', onclick: pick }, icon('plus'), 'New automation')),
    d.flows.length ? h('div', { class: 'card flush' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Automation'), h('th', {}, 'Status'), h('th', {}, 'Starts when'), h('th', { class: 'num' }, 'Messages'), h('th', { class: 'num' }, 'In progress'), h('th', { class: 'num' }, 'Finished'), h('th', { class: 'num', title: MONEY_HELP }, 'Money made'))),
      h('tbody', {}, d.flows.map((f) => h('tr', { class: 'click', tabindex: '0', onclick: () => go(`/b/${state.brand.id}/flows/${f.id}`), onkeydown: (e) => { if (e.key === 'Enter') go(`/b/${state.brand.id}/flows/${f.id}`); } },
        h('td', {}, h('b', {}, f.name), h('small', { style: { display: 'block' } }, f.kind === 'transactional' ? 'Order and account email' : 'Marketing email')), h('td', {}, pill(f.status)),
        h('td', {}, f.trigger.type === 'event' ? `"${f.trigger.event || '…'}" happens` : f.trigger.type === 'list_join' ? 'Someone joins a list' : h('span', { class: 'muted' }, 'Not set')),
        h('td', { class: 'num' }, f.emails), h('td', { class: 'num' }, pv(num(f.stats.active))), h('td', { class: 'num' }, pv(num(f.stats.done))), h('td', { class: 'num' }, pv(f.money?.orders ? money(f.money.revenue, f.money.currency) : '–')))))))
      : h('div', { class: 'card' }, empty('No automations yet', 'Start with a welcome series, or build your own.', h('button', { class: 'btn primary', onclick: pick }, 'New automation'))));
}

export async function flowPage(id) {
  const [d, { lists }, ev] = await Promise.all([api('GET', B('/flows/' + id)), api('GET', B('/lists')), api('GET', B('/event-names'))]);
  const f = d.flow;
  const b = state.brand;
  const v = { name: f.name, kind: f.kind, trigger: structuredClone(f.trigger), reentry: f.reentry, exit_event: f.exit_event, steps: structuredClone(f.steps) };
  if (!v.trigger.type) v.trigger = { type: 'list_join', list_id: lists[0]?.id || 0 };
  if (v.trigger.type === 'list_join' && !lists.some((l) => l.id === Number(v.trigger.list_id))) v.trigger.list_id = lists[0]?.id || 0;
  if (v.trigger.type === 'event' && !v.trigger.filter) v.trigger.filter = { match: 'all', conditions: [] };
  let saved = structuredClone(v);
  setDirty(() => !same(saved, v));
  const eventNames = ev.names.map((n) => n.name).filter((n) => !['Received Email'].includes(n));
  const canvas = h('div', { class: 'flow' });
  const settings = h('div', { class: 'stack' });
  const problemsEl = h('div', {});
  const showProblems = (list) => fill(problemsEl, list.length ? h('div', { class: 'note warn' }, h('b', {}, 'Before this can be turned on: '), list.join(' ')) : '');
  showProblems(f.status === 'live' ? [] : d.problems);
  const save = async () => { const r = await api('PATCH', B('/flows/' + id), v); v.steps = r.flow.steps; saved = structuredClone(v); showProblems(r.problems); drawCanvas(); return r; };
  const eventFields = () => { const set = new Set(); (v.trigger.filter?.conditions || []).forEach((c) => { if (String(c.field).startsWith('event.')) set.add(c.field.slice(6)); }); return [...set]; };

  function editEmail(step) {
    const ed = emailEditor(step, { marketing: v.kind === 'marketing', eventFields });
    let nm = step.name || '';
    const m = modal({
      title: 'Edit email', size: 'full',
      body: h('div', { class: 'stack' }, field('Name (only you see this)', input(nm, (x) => { nm = x; }, { placeholder: 'e.g. Day 3: what comes in the mail' })), ed.el),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => { const c = pickContent(ed.get()); Object.assign(step, c, { name: nm, from_name: c.from_name.trim() }); await save(); m.close(); toast('Saved.'); }) }, 'Save email')],
    });
  }

  function editSms(step) {
    let nm = step.name || '';
    const ed = smsEditor(step.body, { marketing: v.kind === 'marketing', eventFields });
    const m = modal({
      title: 'Edit text message', size: 'wide',
      body: h('div', { class: 'stack' }, field('Name (only you see this)', input(nm, (x) => { nm = x; }, { placeholder: 'e.g. Day 2: shipping reminder' })), ed.el),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => { step.body = ed.get(); step.name = nm; await save(); m.close(); toast('Saved.'); }) }, 'Save text')],
    });
  }

  function adder(arr, index) {
    const add = (step) => { arr.splice(index, 0, step); drawCanvas(); };
    return h('button', { class: 'plus', 'aria-label': 'Add a step here', title: 'Add a step', onclick: (e) => menu(e.currentTarget, [
      { label: 'Send an email', icon: icon('mail'), onclick: () => { const s = { id: uid(), type: 'email', name: '', subject: '', preheader: '', mode: 'blocks', blocks: [{ type: 'text', text: 'Hi {{ first_name|default:"there" }},\n\n' }], html: '' }; add(s); editEmail(s); } },
      { label: 'Send a text', icon: icon('chat'), onclick: () => { const s = { id: uid(), type: 'sms', name: '', body: '' }; add(s); editSms(s); } },
      { label: 'Wait', icon: icon('down'), onclick: () => add({ id: uid(), type: 'delay', amount: 1, unit: 'days' }) },
      { label: 'Split into two paths', icon: icon('flow'), onclick: () => add({ id: uid(), type: 'split', rules: { match: 'all', conditions: [] }, yes: [], no: [] }) },
    ]) }, '+');
  }
  const wire = () => h('div', { class: 'wire' });
  function stepNode(arr, i) {
    const s = arr[i];
    const remove = h('button', { class: 'btn ghost small', 'aria-label': 'Remove step', onclick: act(async () => {
      if (s.type !== 'delay' && !(await confirmBox('Remove this step?', s.type === 'split' ? 'Both paths under it are removed too.' : 'Anyone waiting at this exact step right now leaves the automation. Everyone else carries on.', { label: 'Remove', danger: true }))) return;
      arr.splice(i, 1); drawCanvas();
    }) }, icon('x'));
    const up = h('button', { class: 'btn ghost small', 'aria-label': 'Move earlier', disabled: i === 0, onclick: () => { [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]]; drawCanvas(); } }, icon('up'));
    const down = h('button', { class: 'btn ghost small', 'aria-label': 'Move later', disabled: i === arr.length - 1, onclick: () => { [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]]; drawCanvas(); } }, icon('down'));
    if (s.type === 'delay') {
      return h('div', { class: 'node delay' }, h('header', {}, h('span', { class: 'kind' }, 'Wait'), h('div', { class: 'grow rowin' },
        input(s.amount, (x) => { s.amount = Math.max(0, Number(x) || 0); }, { type: 'number', min: 0, 'aria-label': 'How long' }),
        select([['minutes', 'minutes'], ['hours', 'hours'], ['days', 'days'], ['weeks', 'weeks']], s.unit, (x) => { s.unit = x; }, { 'aria-label': 'Unit' })), up, down, remove),
      d.stats.waiting[arr[i + 1]?.id] ? h('div', { class: 'meta pv' }, `${num(d.stats.waiting[arr[i + 1].id])} waiting here`) : null);
    }
    if (s.type === 'email') {
      const st = d.stats.steps[s.id];
      return h('div', { class: 'node' }, h('header', {}, h('span', { class: 'kind' }, 'Email'), h('b', {}, s.name || ''), up, down, remove),
        h('div', { class: 'subject' }, s.subject || h('span', { style: { color: 'var(--bad)' } }, 'No subject line yet')),
        h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { class: 'btn small', onclick: () => editEmail(s) }, 'Edit email'),
          st ? h('span', { class: 'meta pv', style: { margin: 0 } }, `${num(st.sent)} ${st.dry === st.sent && st.sent ? 'written (test mode)' : 'sent'}`, st.sent - st.dry > 0 ? ` · ${pct(st.opened, st.sent - st.dry)} opened · ${pct(st.clicked, st.sent - st.dry)} clicked` : '', st.skipped ? ` · ${num(st.skipped)} skipped` : '', st.failed ? ` · ${num(st.failed)} failed` : '',
            st.sent - st.dry > 0 ? h('span', { title: MONEY_HELP }, ` · ${money(d.stats.money?.steps?.[s.id]?.revenue, d.stats.money?.steps?.[s.id]?.currency)} made`) : '') : null));
    }
    if (s.type === 'sms') {
      const st = d.stats.steps[s.id];
      return h('div', { class: 'node' }, h('header', {}, h('span', { class: 'kind' }, 'Text'), h('b', {}, s.name || ''), up, down, remove),
        h('div', { class: 'subject' }, s.body ? s.body.slice(0, 120) : h('span', { style: { color: 'var(--bad)' } }, 'Not written yet')),
        h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { class: 'btn small', onclick: () => editSms(s) }, 'Edit text'),
          st ? h('span', { class: 'meta pv', style: { margin: 0 } }, `${num(st.sent)} ${st.dry === st.sent && st.sent ? 'written (test mode)' : 'sent'}`, st.skipped ? ` · ${num(st.skipped)} skipped` : '', st.failed ? ` · ${num(st.failed)} failed` : '') : null));
    }
    return h('div', { class: 'split' },
      h('div', { class: 'node' }, h('header', {}, h('span', { class: 'kind' }, 'Split'), h('b', {}, 'Is this true for the person?'), up, down, remove), h('div', { class: 'sp', style: { height: '8px' } }),
        rulesBuilder(s.rules, { lists, eventNames, allowEvent: v.trigger.type === 'event' })),
      wire(), h('div', { class: 'branches' }, h('div', { class: 'branch yes' }, h('span', { class: 'tag' }, 'Yes'), stepList(s.yes)), h('div', { class: 'branch no' }, h('span', { class: 'tag' }, 'No'), stepList(s.no))));
  }
  function stepList(arr) {
    const out = [adder(arr, 0)];
    arr.forEach((_, i) => out.push(wire(), stepNode(arr, i), wire(), adder(arr, i + 1)));
    return out;
  }
  function drawCanvas() {
    const t = v.trigger;
    const listName = lists.find((l) => l.id === Number(t.list_id))?.name;
    fill(canvas, 
      h('div', { class: 'node trigger' }, h('small', {}, 'STARTS WHEN'), h('div', {}, t.type === 'event' ? `"${t.event || '…'}" happens` : `Someone joins ${listName ? `"${listName}"` : 'a list'}`)),
      wire(), ...stepList(v.steps), wire(), h('div', { class: 'endcap' }, 'End'));
  }
  function drawSettings() {
    const t = v.trigger;
    fill(settings, 
      h('div', { class: 'card stack' }, h('h2', {}, 'Starts when'),
        select([['list_join', 'Someone joins a list'], ['event', 'Something happens (an event)']], t.type, (x) => { v.trigger = x === 'event' ? { type: 'event', event: '', filter: { match: 'all', conditions: [] } } : { type: 'list_join', list_id: lists[0]?.id || 0 }; drawSettings(); drawCanvas(); }, { 'aria-label': 'Trigger type' }),
        t.type === 'list_join' ? (lists.length ? field('Which list', select(lists.map((l) => [l.id, l.name]), t.list_id, (x) => { t.list_id = Number(x); drawCanvas(); })) : h('div', { class: 'note warn' }, 'Create a list first.'))
          : [field('Event name', h('input', { type: 'text', value: t.event || '', list: 'evnames', placeholder: 'e.g. Package Shipped', oninput: (e) => { t.event = e.target.value; drawCanvas(); } }), 'Exactly as your website or script sends it.'),
            h('datalist', { id: 'evnames' }, eventNames.map((n) => h('option', { value: n }))),
            h('details', { open: (t.filter?.conditions || []).length > 0 ? true : null }, h('summary', { style: { cursor: 'pointer', fontWeight: 600, fontSize: '14px' } }, 'Only when…'), h('div', { class: 'sp', style: { height: '8px' } }),
              rulesBuilder(t.filter, { lists, eventNames, allowEvent: true }))]),
      h('div', { class: 'card stack' }, h('h2', {}, 'Settings for this automation'),
        field('Kind of message', select([['marketing', 'Marketing'], ['transactional', 'Order and account']], v.kind, (x) => { v.kind = x; drawSettings(); }),
          v.kind === 'marketing' ? 'Emails only go to subscribed people and carry an unsubscribe link. Texts only go to people who agreed to texts, in daytime hours.' : 'Goes to anyone it concerns, even without marketing consent. Use only for mail about something they bought or did, never for promotion.'),
        field('Can a person go through it again?', select([['once', 'No, once per person'], ['one_at_a_time', 'Yes, but only after they finish the last trip'], ['always', 'Yes, every single time (even overlapping)']], v.reentry, (x) => { v.reentry = x; }),
          'Overlapping suits one email per order or shipment. One at a time suits reminders.'),
        field('Stop early when the person does this', h('input', { type: 'text', value: v.exit_event || '', list: 'evnames2', placeholder: 'e.g. Placed Order (optional)', oninput: (e) => { v.exit_event = e.target.value; } })),
        h('datalist', { id: 'evnames2' }, eventNames.map((n) => h('option', { value: n })))),
      h('div', { class: 'card' }, h('h2', {}, 'So far'),
        h('dl', { class: 'kv nums', style: { gridTemplateColumns: '1fr auto' } }, h('dt', {}, 'Started'), h('dd', {}, num(d.stats.runs.total)), h('dt', {}, 'In progress'), h('dd', {}, num(d.stats.runs.active)), h('dt', {}, 'Finished'), h('dd', {}, num(d.stats.runs.done)), h('dt', {}, 'Left early'), h('dd', {}, num(d.stats.runs.exited))),
        h('a', { href: link('outbox'), style: { fontSize: '13px' } }, 'See the messages in the Outbox')));
  }
  drawSettings(); drawCanvas();

  const setStatus = (status) => act(async () => {
    const r = await save();
    if (status === 'live') {
      if (r.problems.length) throw new Error(r.problems[0]);
      const ok = await confirmBox('Turn this automation on?', h('div', { class: 'stack' },
        h('p', {}, b.live ? `${b.name} is live, so from now on this sends real messages on its own, to everyone who triggers it.` : `${b.name} is in test mode. The automation runs for real people, but each message is written to the Outbox instead of being sent.`),
        h('p', { class: 'muted' }, 'People already on the list or who triggered the event earlier are not pulled in. It starts with the next one.'),
        // An event nobody has sent yet usually means the shop is not connected, and the automation would wait forever.
        v.trigger.type === 'event' && v.trigger.event && !eventNames.includes(v.trigger.event)
          ? h('p', { class: 'note' }, `"${v.trigger.event}" has never been recorded for ${b.name}, so nothing will start this yet. `,
            /checkout|order/i.test(v.trigger.event) ? h('a', { href: `#/b/${b.id}/settings/shopify` }, 'Connect your Shopify store') : 'Check that your website or shop sends this event.', '.')
          : null), { label: 'Turn on', go: true });
      if (!ok) return;
    }
    await api('POST', B(`/flows/${id}/status`), { status });
    toast(status === 'live' ? 'On.' : 'Paused. People part-way through wait where they are.'); rerender();
  });

  return h('div', { class: 'stack' },
    h('div', {}, h('a', { class: 'crumb', href: link('flows') }, '← Automations'),
      h('div', { class: 'pagehead' }, h('div', { class: 'grow' }, input(v.name, (x) => { v.name = x; }, { 'aria-label': 'Automation name', style: 'font-size:20px;font-weight:650;margin:0' })),
        h('div', { class: 'row' }, pill(f.status),
          h('button', { class: 'btn ghost', 'aria-label': 'More', onclick: (e) => menu(e.currentTarget, [
            { label: 'Duplicate', onclick: act(async () => { const r = await api('POST', B(`/flows/${id}/duplicate`), {}); go(`/b/${b.id}/flows/${r.id}`); }) },
            { label: 'Delete', onclick: act(async () => { if (await confirmBox('Delete this automation?', 'People part-way through stop getting its emails. Emails already sent stay in the Outbox.', { label: 'Delete', danger: true })) { await api('DELETE', B('/flows/' + id)); setDirty(null); go(`/b/${b.id}/flows`); } }) },
          ]) }, '⋯'),
          h('button', { class: 'btn', onclick: act(async () => { await save(); toast('Saved.'); }) }, 'Save'),
          f.status === 'live' ? h('button', { class: 'btn', onclick: setStatus('paused') }, 'Pause') : h('button', { class: 'btn go', onclick: setStatus('live') }, 'Turn on')))),
    problemsEl,
    flowWrap(settings, canvas));
}

// On a narrow screen the steps come first, in the page itself (not only on screen), so keyboard order matches what is seen.
// Re-ordered when the window crosses 1000px. Only the panel without keyboard focus moves, so focus stays put.
// Both listeners drop once the page is gone (checked when the address changes, since the app routes by hash).
function flowWrap(settings, canvas) {
  const mq = matchMedia('(max-width: 1000px)');
  const wrap = h('div', { class: 'flowwrap' }, ...(mq.matches ? [canvas, settings] : [settings, canvas]));
  const order = () => {
    const [first, second] = mq.matches ? [canvas, settings] : [settings, canvas];
    if (wrap.firstElementChild === first) return;
    if (second.contains(document.activeElement)) wrap.prepend(first); else wrap.append(second);
  };
  const stop = () => setTimeout(() => { if (!wrap.isConnected) { mq.removeEventListener('change', order); removeEventListener('hashchange', stop); } }, 0);
  mq.addEventListener('change', order);
  addEventListener('hashchange', stop);
  return wrap;
}
