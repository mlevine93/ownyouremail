import { pv as hide, h, fill, api, B, state, toast, act, modal, confirmBox, field, input, textarea, select, check, pill, num, when, day, copy, icon, go, setDirty } from '../ui.js';
import { loadBrands, rerender, noteAddress } from '../app.js';
import { FONTS } from '../richtext.js';
import { richEditor, loadSignatures, forgetSignatures, uploadButton } from '../components.js';

const BODY_SIZES = [9, 10, 10.5, 11, 12, 13, 14, 15, 16, 18, 20];

const TABS = [['brand', 'Brand'], ['look', 'Look and signatures'], ['sending', 'Sending'], ['texts', 'Text messages'], ['shopify', 'Shopify'], ['site', 'Your website'], ['account', 'Blocked and account']];
// Which tab is open survives a save (the page redraws) but not a move to another page.
let memo = { hash: '', tab: 'brand' };
// Edits not saved yet, carried through one redraw of the page so saving or changing one card never discards another.
let kept = null;

export async function settingsPage(args = []) {
  const b = state.brand;
  if (memo.hash !== location.hash) memo = { hash: location.hash, tab: TABS.some(([k]) => k === args[0]) ? args[0] : 'brand' };
  const [keys, sup, shop, conn] = await Promise.all([api('GET', B('/keys')), api('GET', B('/suppressions')), api('GET', B('/shopify')), api('GET', '/api/admin/connections').catch((e) => ({ connections: [], mcp_url: '', error: e.message }))]);
  const v = { name: b.name, from_name: b.from_name, from_email: b.from_email, reply_to: b.reply_to, postal_address: b.postal_address, website: b.website, logo_url: b.logo_url, theme: { ...b.theme } };
  let saved = JSON.stringify(v);
  const held = kept?.brand === b.id ? kept : {};
  kept = null;
  if (held.v) Object.assign(v, held.v);
  // The sending and text cards keep their own drafts; `snap` holds what each looked like when last saved.
  const snap = {};
  const changed = (key, draft) => key in snap && snap[key] !== JSON.stringify(draft);
  const redraw = () => {
    kept = { brand: b.id, v: saved !== JSON.stringify(v) ? v : null, pv: changed('pv', pv) ? pv : null, sv: changed('sv', sv) ? sv : null };
    return rerender();
  };
  setDirty(() => saved !== JSON.stringify(v) || changed('pv', pv) || changed('sv', sv));
  // Saving one card must not throw away edits typed into another.
  const reload = async () => { if (saved !== JSON.stringify(v)) { const sent = JSON.stringify(v); await api('PATCH', B(''), v); saved = sent; } await loadBrands(); redraw(); };

  // look preview
  const frame = h('iframe', { sandbox: '', title: 'Sample email', style: { width: '100%', height: '430px', border: '1px solid var(--line)', borderRadius: '10px' } });
  let t;
  const sample = { subject: 'A sample', mode: 'blocks', blocks: [{ type: 'heading', text: 'This is how your emails look', size: 'h2' }, { type: 'text', text: 'Hi {{ first_name|default:"there" }},\n\nColors, font, size and corners here apply to every email this brand sends. [Links look like this](https://example.com).' }, { type: 'button', label: 'A button', url: 'https://example.com' }] };
  // The preview uses saved brand settings, so it refreshes after each save.
  const preview = () => api('POST', B('/render'), { content: sample }).then((r) => { frame.srcdoc = r.html; }).catch(() => {});
  preview();
  const saveBrand = act(async () => { const sent = JSON.stringify(v); const r = await api('PATCH', B(''), v); saved = sent; state.brand = r.brand; drawConfirm(); await loadBrands(); toast('Saved.'); preview(); });
  const color = (key, label) => h('label', { class: 'f' }, label, h('div', { class: 'row' }, h('input', { type: 'color', value: v.theme[key], oninput: (e) => { v.theme[key] = e.target.value; } })));

  // sending service
  const P = state.meta.providers;
  const pv = { provider: b.provider, provider_config: { ...b.provider_config }, rate_per_min: b.rate_per_min, track_opens: b.track_opens, track_clicks: b.track_clicks };
  snap.pv = JSON.stringify(pv);
  if (held.pv) Object.assign(pv, held.pv);
  const provBox = h('div', { class: 'stack' });
  const LABEL = { api_key: 'API key', host: 'Mail server (host)', port: 'Port', secure: 'Security', user: 'Username', pass: 'Password or app password' };
  function drawProvider() {
    const p = P[pv.provider];
    if (pv.provider === 'smtp' && !pv.provider_config.secure) pv.provider_config.secure = 'tls';
    const pick = (x) => { pv.provider = x; pv.provider_config = x === b.provider ? { ...b.provider_config } : {}; drawProvider(); };
    // Included sending, when this copy offers it, comes first; bringing your own service sits in its own group.
    const own = Object.entries(P).filter(([, x]) => !x.managed);
    const serviceSelect = h('select', { onchange: (e) => pick(e.target.value), 'aria-label': 'Service' },
      h('option', { value: 'none', selected: pv.provider === 'none' }, 'None yet (test mode only)'),
      P.managed ? h('option', { value: 'managed', selected: pv.provider === 'managed' }, 'Own Your Email sends it for you (included, recommended)') : null,
      h('optgroup', { label: 'Use my own sending service' }, own.map(([k, x]) => h('option', { value: k, selected: pv.provider === k }, x.label))));
    const managedHere = pv.provider === 'managed';
    fill(provBox, ...[
      field('Service', serviceSelect),
      managedHere ? managedPanel() : null,
      pv.provider === 'resend' ? h('div', { class: 'note' }, h('b', {}, 'Five steps, about 15 minutes:'), h('ol', { style: { margin: '6px 0 0', paddingLeft: '20px' } },
        h('li', {}, 'Make a free account at ', h('a', { href: 'https://resend.com/signup', target: '_blank', rel: 'noopener' }, 'resend.com'), '.'),
        h('li', {}, 'In Resend, open ', h('a', { href: 'https://resend.com/domains', target: '_blank', rel: 'noopener' }, 'Domains'), ', add your domain (a subdomain such as mail.yourbusiness.com is safest), and copy the records it shows.'),
        h('li', {}, 'Add those records at the company where you bought your domain (its "DNS" page). Wait until Resend says Verified.'),
        h('li', {}, 'In Resend, open ', h('a', { href: 'https://resend.com/api-keys', target: '_blank', rel: 'noopener' }, 'API keys'), ', create one with "Sending access", and paste it below.'),
        h('li', {}, 'Save, then use "Check my domain" and "Send me a test email" on this page.'))) : null,
      pv.provider === 'smtp' ? h('div', { class: 'note' }, 'Works with any mailbox. For Google Workspace: host smtp.gmail.com, port 465, security TLS, and an app password. Mailbox providers cap daily volume and are built for person-to-person mail, so use this for small lists. Some hosts block mail ports: on Railway\'s Free, Trial and Hobby plans SMTP cannot connect, so use Resend there. Setup steps: docs/SENDING.md in the project.') : null,
      p ? h('div', { class: 'grid cols-2' }, p.fields.map((f) => f === 'secure'
        ? field(LABEL[f], select([['tls', 'TLS (port 465)'], ['starttls', 'STARTTLS (port 587)']], pv.provider_config.secure || 'tls', (x) => { pv.provider_config.secure = x; }))
        : field(LABEL[f] || f, input(pv.provider_config[f] || '', (x) => { pv.provider_config[f] = x; }, { type: p.secret.includes(f) ? 'password' : 'text', autocomplete: p.secret.includes(f) ? 'new-password' : 'off', placeholder: p.secret.includes(f) && b.has_secret && pv.provider === b.provider ? 'Saved. Leave blank to keep it.' : '' })))) : null,
      pv.provider === 'resend' ? h('details', {}, h('summary', { style: { cursor: 'pointer', fontWeight: 600, fontSize: '14px' } }, 'Bounces and spam reports (recommended)'),
        h('div', { class: 'stack', style: { marginTop: '10px' } }, h('p', { class: 'muted' }, 'In Resend, add a webhook pointing at this address for the bounced, complained and delivered events. Then paste its signing secret below. Addresses that bounce or report spam are then blocked automatically.'),
          h('div', { class: 'row' }, h('code', { class: 'grow', style: { wordBreak: 'break-all' } }, b.webhook_url), h('button', { class: 'btn small', onclick: () => copy(b.webhook_url) }, 'Copy')),
          field('Webhook signing secret', input('', (x) => { pv.provider_config.webhook_secret = x; }, { type: 'password', autocomplete: 'new-password', placeholder: b.has_webhook_secret ? 'Saved. Leave blank to keep it.' : 'whsec_…' })))) : null,
      h('div', { class: 'grid cols-2' }, field('Fastest pace (emails per minute)', input(pv.rate_per_min, (x) => { pv.rate_per_min = Number(x) || 30; }, { type: 'number', min: 1, max: 600 }), 'Slower is kinder to a new sending domain.'),
        h('div', { class: 'stack', style: { gap: '8px', paddingTop: '22px' } }, check('Count opens', pv.track_opens, (x) => { pv.track_opens = x; }), check('Count link clicks', pv.track_clicks, (x) => { pv.track_clicks = x; }))),
      h('div', { class: 'row' }, h('div', { class: 'grow' }),
        b.provider !== 'none' ? h('button', { class: 'btn', onclick: act(async () => {
          const r = await api('POST', B('/test-send'), { to: state.email, marketing: false, content: { subject: `It works: ${b.name} can send email`, mode: 'blocks', blocks: [{ type: 'text', text: 'This is a test from your own email app. If you are reading it in your inbox, sending is set up correctly.' }] } });
          if (r.message.status === 'sent') toast(`Sent to ${state.email}. Check your inbox (and the spam folder, the first time).`); else toast(`It did not send: ${r.message.reason}`, true);
        }) }, 'Send me a test email') : null,
        managedHere && b.provider !== 'managed' ? null : h('button', { class: 'btn primary', onclick: act(async () => { const sent = JSON.stringify(pv); await api('PATCH', B(''), pv); snap.pv = sent; toast('Sending settings saved.'); await reload(); }) }, 'Save sending settings'))].filter(Boolean));
  }

  // Included sending: one address in, DNS records out, a check, then "Ready to send". No account or key to paste.
  const mBox = h('div', { class: 'stack' });
  let mState = null;
  function managedPanel() {
    if (!mState) api('GET', B('/managed-domain')).then((r) => { mState = r; drawManaged(); }).catch((e) => { fill(mBox, h('div', { class: 'note bad' }, e.message)); });
    else drawManaged();
    return mBox;
  }
  function drawManaged() {
    const limit = num(mState.limit || 0);
    // The shared address: ready the moment the brand exists. Nothing to set up, ever.
    if (mState.shared) {
      fill(mBox,
        h('div', { class: 'row' }, h('b', { class: 'grow' }, mState.from_email), mState.paused ? h('span', { class: 'pill bad' }, 'Paused') : h('span', { class: 'pill good' }, 'Ready to send')),
        mState.paused ? h('div', { class: 'note bad' }, mState.paused) : null,
        h('p', { class: 'muted', style: { margin: 0 } }, 'Your emails go out from this address with your business name on them. There is nothing to set up.'),
        h('p', { style: { margin: 0 } }, mState.reply_to ? ['Replies go to ', h('b', {}, mState.reply_to), '. Change it under Brand.'] : h('b', {}, 'Add the address where replies should go under Brand (your own email is fine).')),
        h('small', { class: 'muted' }, hide(`${num(mState.sent_this_month || 0)} of ${limit} emails this month.`)),
        state.role === 'owner' && mState.paused ? h('div', { class: 'row' }, h('button', { class: 'btn small', onclick: act(async () => {
          await api('POST', B('/managed-shared/resume'), {}); mState = null; toast('Sending resumed.'); await loadBrands(); redraw();
        }) }, 'Resume sending (owner)')) : null,
        h('details', {}, h('summary', {}, 'Optional: send from your own web address instead'),
          h('p', { class: 'muted' }, 'Only if you want emails to come from an address like hello@yourbusiness.com. It needs a few records added where your web address is managed. Most businesses never need this.'),
          ownDomainForm()));
      return;
    }
    if (!mState.domain) {
      fill(mBox,
        mState.shared_offer ? h('div', { class: 'note' }, h('b', {}, 'Easiest: '), `send from ${mState.shared_offer.address} with your business name on it. Ready right away, nothing to set up.`,
          h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { class: 'btn primary', onclick: act(async () => {
            await api('POST', B('/managed-shared'), {}); mState = null; toast('Ready to send.'); await loadBrands(); redraw();
          }) }, 'Use this address'))) : null,
        mState.shared_offer ? h('details', {}, h('summary', {}, 'Or send from your own web address'), ownDomainForm()) : ownDomainForm());
      return;
    }
    drawOwnDomain(limit);
  }
  function ownDomainForm() {
    let address = b.from_email && !(mState.shared_offer && b.from_email.endsWith('@' + mState.shared_offer.domain)) ? b.from_email : '';
    return h('div', { class: 'stack' },
        field('Which address should your emails come from?', input(address, (x) => { address = x; }, { type: 'email', placeholder: 'hello@mail.yourbusiness.com' }),
          'Use an address on your own domain. If you give yourbusiness.com, we set up mail.yourbusiness.com, so these emails stay apart from your everyday mail.'),
        h('div', { class: 'row' }, h('button', { class: 'btn', onclick: act(async () => {
          mState = await api('POST', B('/managed-domain'), { address });
          toast('Set up. Now add the records below.');
          await loadBrands(); redraw();
        }) }, 'Set it up')));
  }
  function drawOwnDomain(limit) {
    const ready = mState.status === 'verified';
    fill(mBox,
      h('div', { class: 'row' }, h('b', { class: 'grow' }, mState.domain), ready ? h('span', { class: 'pill good' }, 'Ready to send') : pill('dry', 'Waiting for DNS records')),
      ready ? h('p', { class: 'muted', style: { margin: 0 } }, `Emails can go out from any address ending in @${mState.domain}.`) :
        h('p', { style: { margin: 0 } }, 'Add these at the company where you bought your domain. It usually takes a few minutes, sometimes a few hours.'),
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Type'), h('th', {}, 'Name'), h('th', {}, 'Value'), h('th', {}, ''))),
        h('tbody', {}, (mState.records || []).map((rec) => h('tr', {},
          h('td', {}, rec.type + (rec.priority != null ? ` (priority ${rec.priority})` : '')),
          h('td', {}, h('code', { style: { wordBreak: 'break-all' } }, rec.name), ' ', h('button', { class: 'btn small', onclick: () => copy(rec.name) }, 'Copy')),
          h('td', {}, h('code', { style: { wordBreak: 'break-all' } }, rec.value)),
          h('td', {}, h('button', { class: 'btn small', onclick: () => copy(rec.value) }, 'Copy')))))),
      b.managed_usage ? h('small', { class: 'muted' }, `${num(b.managed_usage.sent)} of ${limit} emails this month.`) : null,
      h('div', { class: 'row' },
        ready ? null : h('button', { class: 'btn primary', onclick: act(async () => {
          mState = await api('POST', B('/managed-domain/verify'), {});
          toast(mState.status === 'verified' ? 'Verified. You are ready to send.' : 'Not found yet. DNS can take a while; check again in a few minutes.');
          await loadBrands(); redraw();
        }) }, 'Check again'),
        h('div', { class: 'grow' }),
        h('button', { class: 'btn danger small', onclick: act(async () => {
          if (!(await confirmBox(`Remove ${mState.domain}?`, 'Emails stop going out until you set up sending again. The brand goes back to test mode.', { label: 'Remove', danger: true }))) return;
          await api('DELETE', B('/managed-domain'));
          mState = null; toast('Removed.');
          await loadBrands(); redraw();
        }) }, 'Remove')));
  }
  drawProvider();

  // text messages
  const SP = state.meta.sms_providers || {};
  const sv = { sms_provider: b.sms_provider || 'none', sms_config: { ...(b.sms_config || {}) }, sms_settings: { ...b.sms_settings } };
  snap.sv = JSON.stringify(sv);
  if (held.sv) Object.assign(sv, held.sv);
  const smsBox = h('div', { class: 'stack' });
  const ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu', 'America/Toronto', 'America/Vancouver', 'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Australia/Sydney'];
  const hours = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i).map((n) => [n, n === 0 ? 'midnight' : n === 12 ? 'noon' : n < 12 ? `${n} am` : `${n - 12} pm`]);
  // The first text a person gets, as it will read with the words above (same rule as server/sms.js smsConfirmText).
  const firstTextPreview = h('div', { class: 'note' });
  function drawConfirm() {
    const freq = Array.from(String(sv.sms_settings.frequency || '').replace(/\s+/g, ' ').trim()).slice(0, 40).join('').replace(/[.\s]+$/, '') || 'Msg frequency varies';
    // state.brand, not the b captured when the page opened: a rename saved since then must show here too.
    const name = String((state.brand || b).name || '').trim() || 'Hi';
    fill(firstTextPreview, h('b', {}, 'First text people get: '), `${name}: Reply YES to get our marketing texts. ${freq}. Msg & data rates may apply. Reply HELP for help, STOP to opt out.`);
  }
  function drawSms() {
    const on = sv.sms_provider !== 'none';
    drawConfirm();
    fill(smsBox, ...[
      field('Service', select([['none', 'None yet (texts are written to the Outbox only)'], ...Object.entries(SP).map(([k, x]) => [k, x.label])], sv.sms_provider, (x) => { sv.sms_provider = x; drawSms(); })),
      on ? h('div', { class: 'note' }, 'You need a Twilio account and a number that is approved for business texting. In the US that means registering your brand and campaign with the carriers first (Twilio calls it A2P 10DLC, or toll-free verification); Twilio walks you through it and unregistered numbers get blocked. Twilio bills you for each text.') : null,
      on ? h('div', { class: 'grid cols-2' },
        field('Account SID', input(sv.sms_config.account_sid || '', (x) => { sv.sms_config.account_sid = x.trim(); }, { autocomplete: 'off', placeholder: 'AC…' })),
        field('Auth Token', input('', (x) => { sv.sms_config.auth_token = x.trim(); }, { type: 'password', autocomplete: 'new-password', placeholder: b.has_sms_secret && sv.sms_provider === b.sms_provider ? 'Saved. Leave blank to keep it.' : '' }))) : null,
      on ? field('Texts are sent from', input(sv.sms_config.from || '', (x) => { sv.sms_config.from = x.trim(); }, { placeholder: '(555) 555-0100  or  MG… (Messaging Service)' }), 'Your Twilio phone number, or a Messaging Service SID.') : null,
      on ? h('details', { open: true }, h('summary', { style: { cursor: 'pointer', fontWeight: 600, fontSize: '14px' } }, 'Replies and STOP requests (required)'),
        h('div', { class: 'stack', style: { marginTop: '10px' } }, h('p', { class: 'muted' }, 'In Twilio, open your phone number (or Messaging Service) and paste this address under "A message comes in" as a webhook, method POST. It is how STOP, START and replies reach this app, so people who opt out are never texted again.'),
          h('div', { class: 'row' }, h('code', { class: 'grow', style: { wordBreak: 'break-all' } }, b.sms_webhook_url), h('button', { class: 'btn small', onclick: () => copy(b.sms_webhook_url) }, 'Copy')),
          state.meta.local ? h('div', { class: 'note warn' }, 'This copy runs on your own computer, so Twilio cannot reach that address until it is online.') : null)) : null,
      h('div', { class: 'grid cols-3' },
        field('Earliest', select(hours(6, 12), sv.sms_settings.start, (x) => { sv.sms_settings.start = Number(x); })),
        field('Latest', select(hours(13, 22), sv.sms_settings.end, (x) => { sv.sms_settings.end = Number(x); })),
        field('Time zone', select(ZONES.includes(sv.sms_settings.timezone) ? ZONES.map((z) => [z, z.split('/')[1].replace('_', ' ')]) : [[sv.sms_settings.timezone, sv.sms_settings.timezone], ...ZONES.map((z) => [z, z.split('/')[1].replace('_', ' ')])], sv.sms_settings.timezone, (x) => { sv.sms_settings.timezone = x; }))),
      h('small', {}, 'Marketing texts only go out between these hours, in each person\'s own time zone, read from the area code of their number. A text that comes due at night there waits for their morning. Where an area code covers two time zones, it waits until it is daytime in both. Numbers whose area code does not say (other countries, 800-style numbers) use the time zone picked here. Order and account texts are not held.'),
      h('div', { class: 'grid cols-2' },
        field('Fastest pace (texts per minute)', input(sv.sms_settings.rate_per_min, (x) => { sv.sms_settings.rate_per_min = Number(x) || 30; }, { type: 'number', min: 1, max: 600 })),
        field('Country code for numbers typed without one', input(sv.sms_settings.country, (x) => { sv.sms_settings.country = x; }, { inputmode: 'numeric' }), '1 is the US and Canada.')),
      field('How often you text', input(sv.sms_settings.frequency || '', (x) => { sv.sms_settings.frequency = x; drawConfirm(); }, { maxlength: 80, placeholder: 'Msg frequency varies' }),
        'Use the same words you gave the carriers when you registered, for example "Up to 4 msgs/month". Up to 40 characters. It goes in the first text and in the standard texting wording on your sign-up forms. A form where you wrote your own texting wording keeps your words, so update those by hand.'),
      firstTextPreview,
      h('div', { class: 'row' }, h('div', { class: 'grow' }), h('button', { class: 'btn primary', onclick: act(async () => { const sent = JSON.stringify(sv); await api('PATCH', B(''), sv); snap.sv = sent; toast('Text message settings saved.'); await reload(); }) }, 'Save text settings'))].filter(Boolean));
  }
  drawSms();

  // domain check
  const dnsBox = h('div', {});
  let selector = '';
  const runDns = act(async () => {
    fill(dnsBox, h('p', { class: 'muted' }, 'Looking up your domain…'));
    const r = await api('GET', B('/dns?selector=' + encodeURIComponent(selector)));
    fill(dnsBox, r.checks.length ? h('div', { class: 'stack', style: { gap: '8px' } }, r.checks.map((c) => h('div', { class: 'row top' }, pill(c.status === 'pass' ? 'sent' : c.status === 'fail' ? 'failed' : 'queued', c.status === 'pass' ? 'Found' : c.status === 'fail' ? 'Missing' : 'Not found'),
      h('div', { class: 'grow' }, h('b', {}, c.name), ' ', c.help, c.record ? h('small', { class: 'mono', style: { display: 'block', wordBreak: 'break-all' } }, c.record) : null))),
    h('small', {}, `Checked ${r.domain}. These records live at your domain registrar and tell Gmail, Yahoo and others that this mail is really from you.`)) : h('p', { class: 'muted' }, r.note));
  });

  // go live
  const liveCard = h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Test mode or live'), pill(b.live ? 'live' : 'dry', b.live ? 'Live' : 'Test mode')),
    h('p', { class: 'muted', style: { margin: 0 } }, b.live ? 'Approved campaigns and automations that are on send real emails and texts.' : 'Everything runs exactly as it would live, except that emails and texts are written to the Outbox instead of being sent. Use this to check a new brand end to end.'),
    state.meta.local && !b.live ? h('div', { class: 'note warn' }, 'This copy runs on your own computer. Going live needs it online at a public address, so that unsubscribe links and open tracking work for the people you email.') : null,
    h('div', {}, b.live
      ? h('button', { class: 'btn', onclick: act(async () => { await api('PATCH', B(''), { live: false }); toast('Back in test mode.'); await reload(); }) }, 'Switch back to test mode')
      : h('button', { class: 'btn go', disabled: !!state.meta.local, onclick: act(async () => {
        if (!(await confirmBox(`Take ${b.name} live?`, h('div', { class: 'stack' }, h('p', {}, `From this moment, automations that are on and campaigns you approve send real email from ${b.from_email || 'your From address'}.`), h('p', { class: 'muted' }, 'Emails already written in test mode are not sent. Trips through automations that began in test mode end; new ones start for real. Approved campaigns still waiting will send.')), { label: 'Go live', go: true }))) return;
        await api('PATCH', B(''), { live: true }); toast(`${b.name} is live.`); await reload();
      }) }, 'Go live…')));

  // site connection
  const base = state.meta.public_url;
  const newKey = act(async () => {
    const r = await api('POST', B('/keys'), { name: 'Website' });
    modal({ title: 'Your new key', body: h('div', { class: 'stack' }, h('p', {}, 'Copy it now. For safety it is shown only this once.'), h('pre', { class: 'snip' }, r.key), h('button', { class: 'btn', onclick: () => copy(r.key) }, icon('copy'), 'Copy key')), onClose: rerender });
  });
  const newAssistantKey = act(async () => {
    const v = { name: 'Assistant', allow_send: false };
    const m = modal({
      title: 'New assistant key',
      body: h('div', { class: 'stack' },
        h('p', {}, 'Use this when Claude or ChatGPT asks for an API key, or for Claude Code. It works as you, for every brand this login can see. It is shown only once. A website key does not work for this.'),
        field('Name', input(v.name, (x) => { v.name = x; }, { maxlength: 80 })),
        check('Also let this key schedule campaigns to send', false, (x) => { v.allow_send = x; }, 'Off unless you tick it. Each campaign still waits 30 minutes, and you are emailed a link to cancel it.')),
      actions: [
        h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => {
          const r = await api('POST', '/api/admin/connector-keys', { name: v.name, allow_send: v.allow_send === true });
          m.close();
          modal({ title: 'Your new assistant key', body: h('div', { class: 'stack' }, h('p', {}, 'Copy it now. For safety it is shown only this once.'), h('pre', { class: 'snip' }, r.key), h('button', { class: 'btn', onclick: () => copy(r.key) }, icon('copy'), 'Copy key')), onClose: rerender });
        }) }, 'Create key'),
      ],
    });
  });
  const snippet = `// Tell Own Your Email something happened (starts any automation tied to that event)
await fetch("${base}/api/v1/track", {
  method: "POST",
  headers: { "Authorization": "Bearer YOUR_KEY", "Content-Type": "application/json" },
  body: JSON.stringify({
    email: "parent@example.com",
    event: "Package Shipped",
    props: { child_first_name: "Max", item: "Letter 3" },
    dedupe_key: "shipment-1042"   // same key twice is ignored, so retries are safe
  })
});

// Add or update a person, with consent, and put them on a list
await fetch("${base}/api/v1/identify", {
  method: "POST",
  headers: { "Authorization": "Bearer YOUR_KEY", "Content-Type": "application/json" },
  body: JSON.stringify({ email: "parent@example.com", first_name: "Ann", lists: ["Newsletter"],
                         consent: true, consent_source: "website footer form" })
});`;

  const supImport = () => {
    let text = '';
    const m = modal({
      title: 'Add addresses that must never be emailed',
      body: h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Paste one address per line, or an exported suppression list from another tool. They are blocked for this brand, whatever list they are on.'), textarea('', (x) => { text = x; }, { rows: 8, 'aria-label': 'Addresses' })),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: act(async () => { const r = await api('POST', B('/suppressions/import'), { text }); m.close(); toast(`${num(r.added)} addresses blocked.`); redraw(); }) }, 'Block these')],
    });
  };
  const changePassword = () => {
    const p = { current: '', next: '' };
    const m = modal({
      title: 'Change your password',
      body: h('div', { class: 'stack' }, field('Current password', input('', (x) => { p.current = x; }, { type: 'password', autocomplete: 'current-password' })), field('New password', input('', (x) => { p.next = x; }, { type: 'password', autocomplete: 'new-password' }), 'At least 10 characters.')),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: act(async () => { await api('POST', '/api/admin/password', p); m.close(); toast('Password changed.'); }) }, 'Change password')],
    });
  };
  const removeBrand = () => {
    let typed = '';
    const m = modal({
      title: `Delete ${b.name}?`,
      body: h('div', { class: 'stack' }, h('div', { class: 'note bad' }, 'This deletes the brand with all its people, lists, emails, automations and history. It cannot be undone.'), field(`Type "${b.name}" to confirm`, input('', (x) => { typed = x; }))),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn danger', onclick: act(async () => { await api('DELETE', B(''), { confirm: typed }); m.close(); setDirty(null); state.brand = null; await loadBrands(); go('/brands'); }) }, 'Delete brand')],
    });
  };

  // saved signatures
  const sigBox = h('div', {});
  const editSig = (s = null) => {
    let name = s?.name || ''; let html = s?.html || ''; let makeDefault = !!s?.is_default;
    const ed = richEditor(html, { label: 'Signature', minHeight: 140, onChange: (x) => { html = x; } });
    const m = modal({
      title: s ? 'Edit signature' : 'New signature', size: 'wide',
      body: h('div', { class: 'stack' }, field('Name (only you see this)', input(name, (x) => { name = x; }, { placeholder: 'e.g. Mack, founder' })),
        h('div', { class: 'f' }, h('span', { id: 'sig-label' }, 'Signature'), ed.el, h('span', { class: 'hint' }, 'Format it like any text, or use </> to type or paste HTML. Personal details such as {{ brand.website }} work here too.')),
        s?.is_default ? h('small', {}, 'This is the default signature.') : check('Make this the default signature', makeDefault, (x) => { makeDefault = x; })),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: act(async () => {
        const payload = { name, html: ed.getHtml(), ...(makeDefault ? { is_default: true } : {}) };
        if (s) await api('PATCH', B('/signatures/' + s.id), payload); else await api('POST', B('/signatures'), payload);
        m.close(); toast('Signature saved.'); drawSigs();
      }) }, 'Save signature')],
    });
  };
  async function drawSigs() {
    forgetSignatures();
    const sigs = await loadSignatures();
    fill(sigBox, sigs.length
      ? h('ul', { class: 'plain sig-list' }, sigs.map((s) => h('li', {},
        h('span', { class: 'grow' }, h('b', {}, s.name), s.is_default ? [' ', pill('live', 'Default')] : null),
        s.is_default ? null : h('button', { class: 'btn small', onclick: act(async () => { await api('PATCH', B('/signatures/' + s.id), { is_default: true }); drawSigs(); }) }, 'Make default'),
        h('button', { class: 'btn small', onclick: () => editSig(s) }, 'Edit'),
        h('button', { class: 'btn small danger', onclick: act(async () => { if (await confirmBox(`Delete "${s.name}"?`, 'Emails with a signature block that uses it switch to the default signature. Copies already pasted into text stay as they are.', { label: 'Delete', danger: true })) { await api('DELETE', B('/signatures/' + s.id)); drawSigs(); } }) }, 'Delete'))))
      : h('p', { class: 'muted', style: { margin: 0 } }, 'No signatures yet.'));
  }
  drawSigs();

  const panels = {};
  // One limit for the whole copy, so only its owner sees it.
  const limitCard = state.role === 'owner' ? h('div', { class: 'card stack' }) : null;
  const drawLimits = (l) => {
    const next = { daily: l.daily, monthly: l.monthly };
    const box = (key, label) => field(label, input(l[key] || '', (x) => { next[key] = Number(x) || 0; }, { type: 'number', min: 0, step: 1, placeholder: 'No limit' }));
    fill(limitCard, h('h2', {}, 'Leave room for everyday email'),
      h('p', { class: 'muted', style: { margin: 0 } }, 'Campaigns stop for the day when all your brands together have sent this many emails, and continue the next day. Welcome emails, receipts and tests keep going. This applies to every brand.'),
      h('div', { class: 'grid cols-2' }, box('daily', 'Stop campaigns at this many emails a day'), box('monthly', 'And this many a month')),
      h('small', { class: 'muted' }, hide(`Used so far: ${l.used_today == null ? 'all' : num(l.used_today)} today, ${l.used_this_month == null ? 'all' : num(l.used_this_month)} this month. `), "Resend's free plan allows 100 a day and 3,000 a month."),
      h('div', { class: 'row' }, h('div', { class: 'grow' }), h('button', { class: 'btn primary', onclick: act(async () => { drawLimits(await api('POST', '/api/admin/campaign-limits', next)); toast('Limit saved.'); }) }, 'Save limit')));
  };
  if (limitCard) api('GET', '/api/admin/campaign-limits').then(drawLimits).catch((e) => fill(limitCard, h('div', { class: 'note bad' }, e.message)));

  const tabButtons = TABS.map(([key, label]) => h('button', { type: 'button', role: 'tab', id: 'tab-' + key, 'aria-controls': 'panel-' + key, 'aria-selected': String(key === memo.tab), tabindex: key === memo.tab ? '0' : '-1',
    onclick: () => show(key), onkeydown: (e) => {
      const i = TABS.findIndex(([k]) => k === key);
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault(); show(TABS[(to + TABS.length) % TABS.length][0], true);
    } }, label));
  function show(key, focus) {
    memo.tab = key;
    if (key === 'texts') drawConfirm();
    // Keep the address in step with the open tab, so a link to another tab always moves.
    history.replaceState(null, '', location.hash.replace(/(\/settings)(\/[^/]*)?$/, '$1/' + key));
    memo.hash = location.hash;
    noteAddress();
    TABS.forEach(([k], i) => { panels[k].hidden = k !== key; tabButtons[i].setAttribute('aria-selected', String(k === key)); tabButtons[i].tabIndex = k === key ? 0 : -1; if (k === key && focus) tabButtons[i].focus(); });
  }
  const panel = (key, ...children) => (panels[key] = h('div', { class: 'tabpanel stack', role: 'tabpanel', id: 'panel-' + key, 'aria-labelledby': 'tab-' + key, hidden: key === memo.tab ? null : '' }, children));

  return h('div', { class: 'stack' },
    h('div', { class: 'pagehead' }, h('div', { class: 'grow' }, h('h1', {}, 'Settings'), h('p', {}, `Everything here applies to ${b.name} only.`))),
    h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Settings sections' }, tabButtons),
    panel('brand',
      h('div', { class: 'card stack' }, h('h2', {}, 'Who the email is from'),
        field('Brand name', input(v.name, (x) => { v.name = x; }, { placeholder: 'e.g. Corner Bakery' }), 'Your business name, the way customers know it. It shows in this app and in the footer of your emails.'),
        field('From name', input(v.from_name, (x) => { v.from_name = x; }, { placeholder: 'e.g. Corner Bakery, or Sam at Corner Bakery' }), 'The name people see in their inbox next to your email. Usually your brand name, or a person plus the brand.'),
        field('From address', input(v.from_email, (x) => { v.from_email = x; }, { type: 'email', placeholder: 'e.g. hello@cornerbakery.com' }), 'An email address (not a street address). Your emails are sent from it, so customers see it as the sender. Use one on your own website\'s domain, like hello@yourshop.com, not Gmail or Yahoo, so emails land in inboxes instead of spam.'),
        field('Replies go to', input(v.reply_to, (x) => { v.reply_to = x; }, { type: 'email', placeholder: 'e.g. sam@cornerbakery.com' }), 'The email inbox where customer replies land. Use an address you actually check, like your own work email. Fill this in: on the shared sending address, emails wait until it is set.'),
        field('Postal address', input(v.postal_address, (x) => { v.postal_address = x; }, { placeholder: 'e.g. 12 Main St, Red Bank, NJ 07701' }), 'A real mailing address for your business: street address or PO box, city, state and ZIP. It is printed at the bottom of every marketing email because US law (CAN-SPAM) requires one.'),
        field('Website', input(v.website, (x) => { v.website = x; }, { placeholder: 'https://cornerbakery.com' }), 'Your store or website address, starting with https://. Emails can link here, and product buttons fall back to it.'),
        (() => { const logo = input(v.logo_url, (x) => { v.logo_url = x; }, { placeholder: 'https://cornerbakery.com/logo.png' }); return h('div', { class: 'row', style: { alignItems: 'flex-end' } }, h('div', { class: 'grow' }, field('Logo (optional)', logo, 'Shown at the top of every designed email. Click Upload to pick a PNG or JPG from your computer, or paste a link to your logo picture. A wide logo on a clear or white background looks best.')), uploadButton((url) => { logo.value = url; v.logo_url = url; })); })(),
        h('div', { class: 'row' }, h('div', { class: 'grow' }), h('button', { class: 'btn primary', onclick: saveBrand }, 'Save')))),
    panel('look',
      h('div', { class: 'card stack' }, h('h2', {}, 'How the email looks'),
        h('div', { class: 'grid cols-3' }, color('primary', 'Buttons'), color('link', 'Links'), color('button_text', 'Button text'), color('text', 'Text'), color('bg', 'Page background'), color('card', 'Email background'), color('muted', 'Footer text')),
        h('div', { class: 'grid cols-3' }, field('Default font', select(FONTS.some(([f]) => f === v.theme.font) ? FONTS : [[v.theme.font, 'Current'], ...FONTS], v.theme.font, (x) => { v.theme.font = x; v.theme.heading_font = x; }), 'Fonts every inbox already has.'),
          field('Default size', select((BODY_SIZES.includes(Number(v.theme.font_size)) ? BODY_SIZES : [...BODY_SIZES, Number(v.theme.font_size)].sort((a, z) => a - z)).map((s) => [s, s + ' pt']), v.theme.font_size || 12, (x) => { v.theme.font_size = Number(x); }), '12 pt suits most email.'),
          field('Rounded corners', input(v.theme.radius, (x) => { v.theme.radius = Number(x) || 0; }, { type: 'number', min: 0, max: 32 }), '0 is square.')),
        frame, h('small', {}, 'Save to refresh the sample.'),
        h('div', { class: 'row' }, h('div', { class: 'grow' }), h('button', { class: 'btn primary', onclick: saveBrand }, 'Save'))),
    h('div', { class: 'card stack', id: 'signatures' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Signatures'), h('button', { class: 'btn', onclick: () => editSig() }, icon('plus'), 'New signature')),
      h('p', { class: 'muted', style: { margin: 0 } }, 'Save your sign-offs once. Add a Signature block to any email, or use the Signature button in a text box to paste a copy. The default is used wherever you do not pick one.'),
      sigBox)),
    panel('sending',
      h('div', { class: 'card stack' }, h('h2', {}, 'Sending service'), h('p', { class: 'muted', style: { margin: 0 } }, 'Own Your Email decides what to send and when. A sending service does the actual delivery to inboxes.'), provBox),
      h('div', { class: 'card stack' }, h('h2', {}, 'Is your domain set up to send?'),
        h('p', { class: 'muted', style: { margin: 0 } }, 'Three records decide whether inboxes trust mail from your address.'),
        h('div', { class: 'row' }, h('div', { class: 'grow' }, input('', (x) => { selector = x.trim(); }, { placeholder: 'DKIM selector (optional)', 'aria-label': 'DKIM selector', style: 'margin:0' })), h('button', { class: 'btn', onclick: runDns }, 'Check my domain')),
        dnsBox),
      limitCard, liveCard),
    panel('texts', h('div', { class: 'card stack', id: 'texts' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Text messages'), pill(b.sms_provider === 'none' ? 'draft' : 'live', b.sms_provider === 'none' ? 'Not connected' : 'Connected')),
      h('p', { class: 'muted', style: { margin: 0 } }, 'Send texts in campaigns and automations, alongside email. Texts need their own permission from each person: an email subscriber has not agreed to texts.'),
      smsBox)),
    panel('shopify', shopifyCard(shop, redraw)),
    panel('site', h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Connect your website'), state.role === 'owner' || state.customer ? h('button', { class: 'btn', onclick: newKey }, icon('plus'), 'New key') : null),
      h('p', { class: 'muted', style: { margin: 0 } }, 'Your site or scripts tell Own Your Email when someone signs up, buys or cancels. Each key works for this brand only.'),
      keys.keys.length ? h('table', {}, h('tbody', {}, keys.keys.map((k) => h('tr', {}, h('td', {}, h('b', {}, k.name)), h('td', { class: 'mono' }, k.prefix + '…'), h('td', {}, k.last_used_at ? `last used ${when(k.last_used_at)}` : 'never used'),
        h('td', { style: { textAlign: 'right' } }, state.role !== 'owner' && !state.customer ? null : h('button', { class: 'btn small danger', onclick: act(async () => { if (await confirmBox('Remove this key?', 'Anything still using it stops working straight away.', { label: 'Remove key', danger: true })) { await api('DELETE', B('/keys/' + k.id)); redraw(); } }) }, 'Remove')))))) : null,
      h('details', {}, h('summary', { style: { cursor: 'pointer', fontWeight: 600, fontSize: '14px' } }, 'Show example code'), h('pre', { class: 'snip' }, snippet))),
      h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Site script'), pill(keys.last_view_at ? 'live' : 'draft', keys.last_view_at ? 'Working' : 'Not seen yet')),
        h('p', { class: 'muted', style: { margin: 0 } }, 'One line for your site. It shows your sign-up pop-up (turn it on for a form under Sign-up forms), and it records which products people look at after clicking one of your emails, for the "Browsed but did not buy" automation. Visitors who did not come from an email are not recorded.'),
        h('div', { class: 'row' }, h('code', { class: 'grow', style: { wordBreak: 'break-all' } }, `<script src="${keys.site_script}" async></script>`), h('button', { class: 'btn small', onclick: () => copy(`<script src="${keys.site_script}" async></script>`) }, 'Copy')),
        h('p', { style: { margin: 0, fontSize: '14px' } }, 'On Shopify: Online Store, then Themes, then the three dots next to your theme, then Edit code. Open theme.liquid and paste the line just above ', h('code', {}, '</head>'), ', then Save. Your website address in the Brand tab must match your shop, or links from emails will not be recognized.'),
        h('p', { class: 'muted', style: { margin: 0, fontSize: '14px' } }, keys.last_view_at ? `Last product view: ${when(keys.last_view_at)}.` : 'To test: send yourself a campaign with a link to a product, click it, and this turns to Working.'))),
    panel('account',
      h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Never email these'), h('button', { class: 'btn small', onclick: supImport }, 'Add addresses')),
        h('p', { class: 'muted', style: { margin: 0 } }, hide(num(sup.total)), ` blocked address${sup.total === 1 ? '' : 'es'}. Hard bounces and spam reports land here on their own.`),
        sup.rows.length ? h('ul', { class: 'plain', style: { fontSize: '14px', maxHeight: '180px', overflowY: 'auto' } }, sup.rows.slice(0, 50).map((s) => h('li', { class: 'row', style: { padding: '3px 0' } }, h('span', { class: 'grow' }, hide(s.email)), h('small', {}, `${s.reason} · ${day(s.ts)}`)))) : null),
      h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Connected apps'), h('button', { class: 'btn', onclick: newAssistantKey }, icon('plus'), 'New assistant key')),
        h('p', { class: 'muted', style: { margin: 0 } }, 'Let Claude, ChatGPT and other assistants read your results, add people, and write draft campaigns for every brand you can see. They can only schedule a campaign to send if you tick that box when you connect them; each one then waits at least 30 minutes and you are emailed a link to cancel it.'),
        h('div', { class: 'row' }, h('span', { style: { minWidth: '110px' } }, 'Connector address'), h('code', { class: 'grow', style: { wordBreak: 'break-all' } }, conn.mcp_url), h('button', { class: 'btn small', onclick: () => copy(conn.mcp_url) }, 'Copy')),
        h('details', {}, h('summary', { style: { cursor: 'pointer', fontWeight: 600, fontSize: '14px' } }, 'How to connect Claude or ChatGPT'),
          h('div', { class: 'stack', style: { gap: '8px', marginTop: '8px' } },
            h('p', { style: { margin: 0 } }, h('b', {}, 'Claude'), ' (the app or claude.ai): Customize, then Connectors, then Add, then Add custom connector. Paste the address above. Leave the sign-in method on OAuth (the one it detected). Sign in here and press Allow.'),
            h('p', { style: { margin: 0 } }, h('b', {}, 'Claude Code'), ', in PowerShell or Command Prompt:'),
            h('div', { class: 'row' }, h('code', { class: 'grow', style: { wordBreak: 'break-all' } }, `claude mcp add --transport http ownyouremail ${conn.mcp_url}`), h('button', { class: 'btn small', onclick: () => copy(`claude mcp add --transport http ownyouremail ${conn.mcp_url}`) }, 'Copy')),
            h('p', { class: 'muted', style: { margin: 0 } }, 'Then open Claude Code, type /mcp, choose ownyouremail, and sign in.'),
            h('p', { style: { margin: 0 } }, h('b', {}, 'ChatGPT'), ' (on the web): Plugins, then the plus button, then Add custom MCP server. Paste the address. Choose OAuth. Tick that you understand, then create it. A website key does not work here. Use an assistant key only when a screen asks for an API key.'))),
        conn.connections.length ? h('table', {}, h('tbody', {}, conn.connections.map((g) => h('tr', {}, h('td', {}, h('b', {}, g.name), h('small', { style: { display: 'block' } }, `returns to ${g.returns_to}`)),
          h('td', {}, g.scope.includes('send') ? h('b', {}, 'Can schedule sends') : g.scope.includes('draft') ? (g.scope.includes('read') ? 'Read and write drafts' : 'Write drafts only') : 'Read only'), h('td', {}, g.last_used_at ? `last used ${when(g.last_used_at)}` : 'not used yet'),
          h('td', { style: { textAlign: 'right' } }, h('button', { class: 'btn small danger', onclick: act(async () => { if (await confirmBox(`Disconnect ${g.name}?`, 'It loses access straight away. You can connect it again later.', { label: 'Disconnect', danger: true })) { await api('DELETE', '/api/admin/connections/' + g.id); rerender(); } }) }, 'Disconnect'))))))
          : conn.error ? h('div', { class: 'note bad' }, `Connected apps did not load: ${conn.error} Reload the page to see and disconnect them.`) : (conn.keys || []).length ? null : h('small', {}, 'No apps connected yet.'),
        (conn.keys || []).length ? h('table', {}, h('tbody', {}, conn.keys.map((k) => h('tr', {}, h('td', {}, h('b', {}, k.name)), h('td', { class: 'mono' }, k.prefix + '…'),
          h('td', {}, k.scope.includes('send') ? h('b', {}, 'Can schedule sends') : 'Read and write drafts'), h('td', {}, k.last_used_at ? `last used ${when(k.last_used_at)}` : 'not used yet'),
          h('td', { style: { textAlign: 'right' } }, h('button', { class: 'btn small danger', onclick: act(async () => { if (await confirmBox(`Remove the key ${k.name}?`, 'Anything still using it stops straight away.', { label: 'Remove key', danger: true })) { await api('DELETE', '/api/admin/connector-keys/' + k.id); rerender(); } }) }, 'Remove')))))) : null),
      h('div', { class: 'card stack' }, h('h2', {}, 'Account and danger zone'),
        h('div', { class: 'row' }, h('span', { class: 'grow' }, 'Signed in as ', hide(state.email)), h('button', { class: 'btn small', onclick: changePassword }, 'Change password')),
        h('div', { class: 'row' }, h('span', { class: 'grow' }, 'Copy this brand\'s setup to another install (no people, no keys)'), h('a', { class: 'btn small', href: B('/export') }, 'Download')),
        state.role !== 'owner' ? null : h('div', { class: 'row' }, h('span', { class: 'grow' }, 'Delete this brand and all of its data'), h('button', { class: 'btn small danger', onclick: removeBrand }, 'Delete brand…')))));
}

// Shopify: the connected store, or the steps to connect one.
function shopifyCard(d, redraw) {
  const st = d.store;
  const owner = state.role === 'owner';
  const copyRow = (label, value) => h('div', { class: 'row' }, h('span', { style: { minWidth: '110px' } }, label), h('code', { class: 'grow', style: { wordBreak: 'break-all' } }, value), h('button', { class: 'btn small', onclick: () => copy(value) }, 'Copy'));
  if (st?.status === 'connected') {
    const s = st.sync || {};
    const syncLine = s.running ? `Bringing in your customers: ${num(s.done)} so far.` : s.error ? `The import stopped: ${s.error}` : s.finished_at ? `Import finished ${when(s.finished_at)}.` : 'The import starts in a moment.';
    return h('div', { class: 'card stack' },
      h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Shopify'), pill('live', 'Connected')),
      h('p', { style: { margin: 0 } }, h('b', {}, st.shop), hide(` · ${num(st.people)} ${st.people === 1 ? 'person' : 'people'} on the Shopify customers list`)),
      h('p', { class: 'muted', style: { margin: 0 } }, 'New customers, orders and checkouts arrive on their own. Orders show up as "Placed Order" and carts as "Started Checkout", ready for the Abandoned checkout, Thank you and Win-back automations. Existing customers are brought in without starting any automation.'),
      h('p', { style: { margin: 0 } }, syncLine, ' ', `Last update from Shopify: ${st.last_event_at ? when(st.last_event_at) : 'none yet'}.`),
      st.products_ok
        ? h('p', { style: { margin: 0 } }, `Products: ${num(st.products)} for product blocks in emails`, s.products_error ? ` (last update failed: ${s.products_error})` : s.products_at ? `, updated ${when(s.products_at)}.` : ', coming in now.')
        : h('div', { class: 'note warn stack', style: { gap: '6px' } },
          h('span', {}, 'To show your products in emails (pictures, prices and best sellers), let Own Your Email read your products. In your app at dev.shopify.com, change the access scopes to ', h('code', {}, d.setup.scopes), ' ', h('button', { class: 'btn small', onclick: () => copy(d.setup.scopes) }, 'Copy'), ' and click "Release". Then press the button here and approve in Shopify.'),
          owner ? h('div', {}, h('button', { class: 'btn small', onclick: act(async () => { const r = await api('POST', B('/shopify'), { shop: st.shop, client_id: st.client_id, client_secret: '' }); location.href = r.authorize_url; }) }, 'Allow products')) : null),
      st.error ? h('p', { class: 'note bad', style: { margin: 0 } }, st.error) : null,
      h('div', { class: 'row' }, h('div', { class: 'grow' }),
        h('button', { class: 'btn', onclick: act(async () => { await api('POST', B('/shopify/sync')); toast('Import started.'); redraw(); }) }, 'Import customers again'),
        owner ? h('button', { class: 'btn danger', onclick: act(async () => { if (await confirmBox('Disconnect Shopify?', 'Updates stop arriving. People already brought in stay. To remove access completely, also uninstall the app in your Shopify admin.', { label: 'Disconnect', danger: true })) { await api('DELETE', B('/shopify')); redraw(); } }) }, 'Disconnect') : null));
  }
  const v = { shop: st?.shop || '', client_id: st?.client_id || '', client_secret: '' };
  const connect = act(async () => {
    const r = await api('POST', B('/shopify'), v);
    location.href = r.authorize_url;
  });
  return h('div', { class: 'card stack' },
    h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Connect your Shopify store'), st ? pill(st.status === 'disconnected' ? 'cancelled' : 'draft', st.status === 'disconnected' ? 'Disconnected' : 'Not finished') : null),
    h('p', { class: 'muted', style: { margin: 0 } }, 'Once connected, your Shopify customers come in here, and emails can go out when someone orders or leaves a cart. You do this once, and it takes about 10 minutes. Nothing is sent to anyone while you set it up.'),
    st?.error ? h('p', { class: 'note bad', style: { margin: 0 } }, st.error) : null,
    state.meta.local ? h('div', { class: 'note warn' }, 'This copy runs on your own computer, so Shopify cannot reach the addresses below until it is online.') : null,
    h('p', { style: { margin: 0 } }, 'Shopify only lets your store talk to another tool through a small private "app" that you make yourself. It is free, and only your store can use it. Here is how:'),
    h('ol', { style: { margin: 0, paddingLeft: '20px', lineHeight: 1.7 } },
      h('li', {}, 'Open ', h('a', { href: 'https://dev.shopify.com', target: '_blank', rel: 'noopener' }, 'dev.shopify.com'), ' and sign in with the same login you use for your store. Click "Apps", then "Create app", then "Start from Dev Dashboard". Name it anything, like "Own Your Email".'),
      h('li', {}, 'Shopify asks where the app lives and where to send you back after you approve it. Copy these two lines into those boxes. If you see a setting called "Embed app in Shopify admin", turn it off.',
        h('div', { class: 'stack', style: { gap: '6px', margin: '6px 0' } }, copyRow('App URL', d.setup.app_url), copyRow('Redirect URL', d.setup.redirect_url))),
      h('li', {}, 'Shopify asks what the app may see (it calls these "access scopes"). Copy this line into that box: ', h('code', {}, d.setup.scopes), ' ', h('button', { class: 'btn small', onclick: () => copy(d.setup.scopes) }, 'Copy'), ' It lets Own Your Email read customers, orders, carts and products. It cannot change your store or take payments.'),
      h('li', {}, 'Click "Release". Then, in the app\'s "Settings", find "Protected customer data" and allow customer data, names and email. Shopify asks for this because the app reads who your customers are.'),
      h('li', {}, 'On the app\'s main page, Shopify shows a "Client ID" and a "Secret". Paste both below, with your store address, and click "Connect Shopify". Shopify opens a page asking you to approve. Click approve, and you come back here, connected.')),
    h('p', { class: 'muted', style: { margin: 0 } }, 'Stuck? The usual cause is a copied line with a missing letter or an extra space. Copy it again with the Copy button and try once more.'),
    !owner ? h('p', { class: 'muted' }, 'Only the owner can connect a store.') : [
      field('Shopify store', input(v.shop, (x) => { v.shop = x; }, { placeholder: 'your-store.myshopify.com', autocomplete: 'off', spellcheck: 'false' })),
      h('div', { class: 'grid cols-2' },
        field('Client ID', input(v.client_id, (x) => { v.client_id = x.trim(); }, { autocomplete: 'off' })),
        field('Secret', input('', (x) => { v.client_secret = x.trim(); }, { type: 'password', autocomplete: 'new-password', placeholder: st?.has_secret ? 'Saved. Paste again to change it.' : '' }))),
      h('div', { class: 'row' }, h('div', { class: 'grow' }), h('button', { class: 'btn primary', onclick: connect }, 'Connect Shopify'))]);
}
