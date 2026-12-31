// The outbox. Everything that might be emailed becomes a row in `messages` first; the worker sends from there.
// A brand that is not switched to live never sends: its messages are rendered and kept as "dry" so you can read them.
import crypto from 'node:crypto';
import { rand } from './crypto.js';
import { parse } from './db.js';
import { buildEmail, applyTracking, contextFor } from './render.js';
import { findStep, isMarketing, askedFor } from './flows.js';
import { isSuppressed, suppress, trackEvent, smsUnsubscribe, smsOptedOut, SMS_CONFIRM_WAIT } from './audience.js';
import { SMS_PROVIDERS, renderSms, quietUntil, smsSettings, normPhone, DEAD_NUMBER_CODES, smsConfirmText } from './sms.js';
import { sendResend } from './providers/resend.js';
import { sendSmtp } from './providers/smtp.js';
import { managedBlock, managedSendConfig } from './managed.js';
import { brandPaused, onReport, checkCampaign } from './breaker.js';
import { productPicker, samplePicker } from './products.js';
import { campaignWait, noteUsage } from './limits.js';
import { noteStuck, noteSent } from './alerts.js';

export const PROVIDERS = {
  resend: { label: 'Resend', fields: ['api_key'], secret: ['api_key'], send: sendResend },
  smtp: { label: 'SMTP (Google Workspace, Fastmail, any mail host)', fields: ['host', 'port', 'secure', 'user', 'pass'], secret: ['pass'], send: sendSmtp },
  // Included sending: the install's own Resend account. Only offered when the install sets MANAGED_RESEND_KEY.
  managed: { label: 'Own Your Email sends it for you (included)', fields: [], secret: [], send: sendResend, managed: true },
};

export function enqueue(app, m) {
  const now = app.now();
  const r = app.db.run(
    `INSERT OR IGNORE INTO messages(brand_id, profile_id, kind, campaign_id, flow_id, step_id, run_id, to_email, subject, html, text, from_name, reply_to, status, token, created_at, send_after, channel, to_phone, variant)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?)`,
    m.brand_id, m.profile_id ?? null, m.kind, m.campaign_id ?? null, m.flow_id ?? null, m.step_id ?? null, m.run_id ?? null,
    m.to_email || '', m.subject || '', m.html || '', m.text || '', m.from_name || '', m.reply_to || '', rand(18), now, m.send_after || now,
    m.channel === 'sms' ? 'sms' : 'email', m.to_phone || '', m.variant || '');
  return Number(r.changes) ? Number(r.lastInsertRowid) : null;
}

function contentFor(app, msg) {
  if (msg.kind === 'campaign') {
    const c = app.db.get('SELECT * FROM campaigns WHERE id = ?', msg.campaign_id);
    // An A/B test's second subject goes to the people given variant B.
    return c ? { content: String(msg.variant || '').startsWith('B') && c.subject_b ? { ...c, subject: c.subject_b } : c, marketing: true, campaign: c } : null;
  }
  if (msg.kind === 'flow') {
    const f = app.db.get('SELECT * FROM flows WHERE id = ?', msg.flow_id);
    const found = f && findStep(parse(f.steps, []), msg.step_id);
    return found ? { content: found.step, marketing: isMarketing(f), flow: f, run: app.db.get('SELECT * FROM flow_runs WHERE id = ?', msg.run_id) } : null;
  }
  return null;
}

export function fromHeader(brand, override = '') {
  const name = String(override || brand.from_name || brand.name || '').replace(/["\r\n<>]/g, '').trim();
  if (!name) return brand.from_email;
  // A name with a comma or other punctuation must be quoted, or mail servers read it as several addresses.
  return /[^\w\s'&!-]/.test(name) ? `"${name.replace(/\\/g, '')}" <${brand.from_email}>` : `${name} <${brand.from_email}>`;
}

// Decide and prepare one message. Returns { action: 'skip' | 'fail' | 'dry' | 'send', ... }.
// Two more reasons a queued automation message is dropped. A trip that began in test mode is a practice run and never
// reaches anyone once the brand is live. And mail held while the automation was paused is dropped if it was due more
// than a day before the automation came back: a month-old cart reminder should not go out the moment it is switched on.
function flowStale(app, brand, msg, src) {
  if (brand.live && parse(src.run.context, {})._test) return { action: 'skip', reason: 'started as a practice run, before the brand went live' };
  if (msg.send_after < app.now() - 86400e3 && Number(src.flow.resumed_at) > msg.send_after + 86400e3) return { action: 'skip', reason: 'was held too long while the automation was paused' };
  return null;
}

export function prepare(app, msg) {
  const { db } = app;
  const brand = db.get('SELECT * FROM brands WHERE id = ?', msg.brand_id);
  if (!brand) return { action: 'fail', reason: 'brand no longer exists' };
  const base = app.cfg.publicUrl;

  if (msg.channel === 'sms') return prepareSms(app, msg, brand);
  if (msg.kind === 'test' || msg.kind === 'confirm') {
    if (isSuppressed(app, brand.id, msg.to_email)) return { action: 'skip', reason: 'address is on the never-email list' };
    if (msg.kind === 'confirm') {
      const who = msg.profile_id ? db.get('SELECT status FROM profiles WHERE id = ?', msg.profile_id) : null;
      if (!who || ['unsubscribed', 'bounced', 'complained'].includes(who.status)) return { action: 'skip', reason: 'they unsubscribed before the confirmation went out' };
    }
    // A test goes to the address the owner typed, even in test mode. A "please confirm" email to a visitor only goes out once the brand is live.
    return { action: brand.provider !== 'none' && brand.from_email && (msg.kind === 'test' || brand.live) ? 'send' : 'dry', brand, subject: msg.subject, html: msg.html, text: msg.text, headers: {}, fromName: msg.from_name || '', replyTo: msg.reply_to || '' };
  }
  const profile = msg.profile_id ? db.get('SELECT * FROM profiles WHERE id = ?', msg.profile_id) : null;
  if (!profile) return { action: 'skip', reason: 'person was deleted' };
  const src = contentFor(app, msg);
  if (!src) return { action: 'skip', reason: 'the email was removed before it could send' };
  // A campaign stopped by the circuit breaker keeps everyone not yet sent to, until it is resumed or cancelled.
  if (src.campaign?.status === 'paused') return { action: 'hold', until: app.now() + 6 * 3600e3 };
  if (src.campaign && src.campaign.status !== 'sending' && src.campaign.status !== 'testing') return { action: 'skip', reason: 'campaign was cancelled' };
  if (src.flow) {
    // A paused automation holds its mail; an exit event or an ended run cancels it.
    if (src.flow.status !== 'live') return { action: 'hold' };
    if (!src.run || src.run.status === 'exited') return { action: 'skip', reason: src.run?.exit_reason || 'left the automation' };
    if (src.flow.exit_event && hasExited(app, src.flow, src.run)) return { action: 'skip', reason: `did "${src.flow.exit_event}"` };
    const stale = flowStale(app, brand, msg, src); if (stale) return stale;
  }

  if (isSuppressed(app, brand.id, profile.email) || ['bounced', 'complained'].includes(profile.status)) return { action: 'skip', reason: 'address is suppressed' };
  // The one alert someone asked for (askedFor in flows.js): the first email of that trip, never a later one.
  const asked = src.flow && askedFor(profile, parse(src.run.context, {}))
    && !db.get(`SELECT 1 AS x FROM messages WHERE run_id = ? AND channel = 'email' AND id < ?`, msg.run_id, msg.id);
  if (src.marketing && profile.status !== 'subscribed' && !asked) return { action: 'skip', reason: profile.status === 'unsubscribed' ? 'unsubscribed' : 'no marketing consent on record' };
  if (!brand.from_email) return { action: 'fail', reason: 'brand has no From address yet' };
  if (src.marketing && !brand.postal_address.trim()) return { action: 'fail', reason: 'brand has no postal address (required on marketing email)' };
  if (!String(src.content.subject || '').trim()) return { action: 'fail', reason: 'email has no subject line' };

  const unsubscribe_url = `${base}/u/${profile.token}?m=${msg.token}`;
  const event = parse(src.run?.context, {}).event;
  const ctx = contextFor(brand, profile, { event, unsubscribe_url, now: app.now(), products: productPicker(app, brand, profile.id, event) });
  const built = buildEmail(withSignatures(app, brand), src.content, ctx, { marketing: src.marketing });
  const html = applyTracking(built.html, { base, token: msg.token, sign: app.secrets.sign, opens: !!brand.track_opens, clicks: !!brand.track_clicks });
  const headers = src.marketing
    ? { 'List-Unsubscribe': `<${unsubscribe_url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
    : {};
  // A campaign approved as a test run stays a test run, even if the brand goes live while it is still working through its queue.
  if (!String(built.subject || '').trim()) return { action: 'fail', reason: 'the subject line came out empty for this person' };
  const live = !!brand.live && brand.provider !== 'none' && (!src.campaign || !!src.campaign.approved_live);
  // A campaign approved for real waits if the brand is switched to test mode part-way; it is not used up as a practice run.
  if (src.campaign?.approved_live && !live) return { action: 'hold' };
  return { action: live ? 'send' : 'dry', brand, profile, marketing: !!src.marketing, subject: built.subject, html, text: built.text, headers, fromName: src.content.from_name || '', replyTo: src.content.reply_to || '' };
}

// The same decisions for a text message. Texts have their own consent, their own sending service and quiet hours.
function prepareSms(app, msg, brand) {
  const { db } = app;
  const ready = brand.sms_provider !== 'none';
  const preview = (t) => t.replace(/\s+/g, ' ').slice(0, 90);
  if (msg.kind === 'test') {
    if (smsOptedOut(app, brand.id, msg.to_phone)) return { action: 'skip', reason: 'this number texted STOP, so nothing is sent to it' };
    return { action: ready ? 'send' : 'dry', sms: true, brand, to: msg.to_phone, text: msg.text, subject: preview(msg.text) };
  }
  const profile = msg.profile_id ? db.get('SELECT * FROM profiles WHERE id = ?', msg.profile_id) : null;
  if (msg.kind === 'confirm') {
    // "Reply YES": the person just asked for it, so it goes at any hour, but only while the question still stands.
    if (smsOptedOut(app, brand.id, msg.to_phone)) return { action: 'skip', reason: 'this number texted STOP, so nothing is sent to it' };
    if (!profile || profile.sms_status !== 'pending' || profile.phone !== msg.to_phone) return { action: 'skip', reason: 'no longer waiting for a YES from this number' };
    return { action: ready && brand.live ? 'send' : 'dry', sms: true, brand, profile, to: msg.to_phone, text: msg.text, subject: preview(msg.text) };
  }
  if (!profile) return { action: 'skip', reason: 'person was deleted' };
  const src = contentFor(app, msg);
  if (!src) return { action: 'skip', reason: 'the text was removed before it could send' };
  if (src.campaign && src.campaign.status !== 'sending') return { action: 'skip', reason: 'campaign was cancelled' };
  if (src.flow) {
    if (src.flow.status !== 'live') return { action: 'hold' };
    if (!src.run || src.run.status === 'exited') return { action: 'skip', reason: src.run?.exit_reason || 'left the automation' };
    if (src.flow.exit_event && hasExited(app, src.flow, src.run)) return { action: 'skip', reason: `did "${src.flow.exit_event}"` };
    const stale = flowStale(app, brand, msg, src); if (stale) return stale;
  }
  if (!profile.phone) return { action: 'skip', reason: 'no mobile number on file' };
  if (profile.sms_status === 'unsubscribed' || smsOptedOut(app, brand.id, profile.phone)) return { action: 'skip', reason: 'opted out of texts' };
  // An automation text for someone who has been asked to reply YES waits a day for the answer.
  if (src.marketing && src.flow && profile.sms_status === 'pending' && app.now() - msg.created_at < SMS_CONFIRM_WAIT) return { action: 'hold', until: app.now() + 15 * 60e3 };
  if (src.marketing && src.flow && profile.sms_status === 'subscribed' && Number(profile.sms_consent_at) > msg.created_at + SMS_CONFIRM_WAIT) return { action: 'skip', reason: 'did not reply YES to the confirmation text' };
  if (src.marketing && profile.sms_status !== 'subscribed') return { action: 'skip', reason: profile.sms_status === 'pending' ? 'did not reply YES to the confirmation text' : 'no consent for marketing texts on record' };
  // Checked again here, because two people on file can come to share a number after the campaign was queued.
  if (src.campaign && db.get(`SELECT 1 AS x FROM messages WHERE campaign_id = ? AND channel = 'sms' AND to_phone = ? AND id != ? AND status IN ('sent','sending','dry')`, src.campaign.id, profile.phone, msg.id)) return { action: 'skip', reason: 'this number already got this text' };
  const body = src.campaign ? src.campaign.sms_body : src.content.body;
  const ctx = contextFor(brand, profile, { event: parse(src.run?.context, {}).event, unsubscribe_url: '', now: app.now() });
  const text = renderSms(brand, body, ctx, { marketing: src.marketing });
  if (!text) return { action: 'fail', reason: 'the text message is empty' };
  const live = !!brand.live && ready && (!src.campaign || !!src.campaign.approved_live);
  if (src.campaign?.approved_live && !live) return { action: 'hold' };
  // Marketing texts only go out during the daytime window, in the recipient's own time zone (from the area code).
  // One that comes due at night there waits for their morning.
  if (live && src.marketing) { const until = quietUntil(brand, app.now(), profile.phone); if (until) return { action: 'hold', until }; }
  return { action: live ? 'send' : 'dry', sms: true, brand, profile, to: profile.phone, text, subject: preview(text) };
}

const SMS_CONFIRMS_PER_HOUR = 60;
// Someone asked for texts on a form or through the site API: one text asks them to reply YES, and nothing else is sent
// until they do. At most one a day per number, and a cap per brand, so nobody can use a form to flood a phone or run
// up the brand's texting bill. True when a question is on its way or already went to this number today.
export function askSmsConfirm(app, brand, profile) {
  if (profile.sms_status !== 'pending' || !profile.phone) return false;
  const now = app.now();
  const sent = (where, ...args) => app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE brand_id = ? AND channel = 'sms' AND kind = 'confirm' AND ${where}`, brand.id, ...args).n;
  // Already on its way, or went out in the last day. A test-mode one never reached the phone, so it does not count.
  if (sent(`to_phone = ? AND (status IN ('queued', 'sending') OR (status = 'sent' AND sent_at > ?))`, profile.phone, now - 86400e3)) return true;
  if (sent('created_at > ?', now - 3600e3) >= SMS_CONFIRMS_PER_HOUR) {
    // Too many this hour: no question goes, so nothing is left waiting for an answer that cannot come.
    app.db.run(`UPDATE profiles SET sms_status = 'none', sms_consent_source = '', sms_consent_at = NULL WHERE id = ? AND sms_status = 'pending'`, profile.id);
    return false;
  }
  return !!enqueue(app, { brand_id: brand.id, profile_id: profile.id, kind: 'confirm', channel: 'sms', to_email: profile.email, to_phone: profile.phone, text: smsConfirmText(brand) });
}

// One slow mail server must not hold up every brand: give up on a send after 90 seconds. It may still have gone out, so it is not retried.
const deadline = (promise, ms = 90e3) => { let t; return Promise.race([promise, new Promise((_, no) => { t = setTimeout(() => no(Object.assign(new Error('the sending service took longer than 90 seconds'), { ambiguous: true })), ms); })]).finally(() => clearTimeout(t)); };

// Per running app: "brand id:channel" -> { until, reason }, set when the sending service refuses the whole account.
const pausesOf = (app) => (app._pauses ||= new Map());
export const sendingPause = (app, brandId, channel = 'email') => { const p = pausesOf(app).get(brandId + ':' + channel); return p && p.until > app.now() ? p : null; };

const windowsOf = (app) => (app._windows ||= new Map()); // "brand id:channel" -> { start, count } : simple per-minute send budget

function budget(app, brand, channel = 'email') {
  const now = app.now();
  const key = brand.id + ':' + channel;
  const windows = windowsOf(app);
  let w = windows.get(key);
  if (!w || now - w.start >= 60e3) { w = { start: now, count: 0 }; windows.set(key, w); }
  const pace = channel === 'sms' ? smsSettings(brand).rate_per_min : Math.max(1, Number(brand.rate_per_min) || 30);
  return Math.max(0, pace - w.count);
}

async function deliver(app, msg) {
  if (app.cfg.holdSending) return 'skip'; // nothing leaves while sending is held; "Send test" is refused before it gets here
  const { db } = app;
  let plan;
  try { plan = prepare(app, msg); } catch (e) { plan = { action: 'fail', reason: 'could not build the email: ' + e.message }; }
  const now = app.now();
  // A demo shop's people are made up: nothing from it ever leaves, test emails included.
  if (plan.action === 'send' && plan.brand?.demo) plan = { action: 'skip', reason: 'demo shop, nothing is ever sent' };
  if (plan.action === 'hold') {
    db.run(`UPDATE messages SET send_after = ? WHERE id = ? AND status = 'queued'`, plan.until || now + 5 * 60e3, msg.id);
    return 'hold';
  }
  if (plan.action === 'skip' || plan.action === 'fail') {
    db.run(`UPDATE messages SET status = ?, reason = ? WHERE id = ? AND status = 'queued'`, plan.action === 'skip' ? 'skipped' : 'failed', plan.reason, msg.id);
    return plan.action;
  }
  if (plan.action === 'dry') {
    if (plan.sms && plan.to) db.run(`UPDATE messages SET to_phone = ? WHERE id = ? AND status = 'queued'`, plan.to, msg.id);
    db.run(`UPDATE messages SET status = 'dry', subject = ?, html = ?, text = ?, sent_at = ?, reason = ? WHERE id = ? AND status = 'queued'`,
      plan.subject, plan.html || '', plan.text, now, plan.sms ? (plan.brand.sms_provider === 'none' ? 'no texting service connected, nothing was sent' : 'brand is in test mode, nothing was sent') : 'brand is in test mode, nothing was emailed', msg.id);
    return 'dry';
  }
  if (plan.sms) return deliverSms(app, msg, plan);
  const provider = (app.providers || PROVIDERS)[plan.brand.provider];
  if (!provider) {
    db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ?`, `unknown sending service "${plan.brand.provider}"`, msg.id);
    return 'fail';
  }
  // Included sending: the domain must be verified and the brand's own, and the month's allowance not used up.
  let sendCfg = null;
  if (plan.brand.provider === 'managed') {
    const block = managedBlock(app, plan.brand, app.secrets.decrypt(plan.brand.provider_config));
    if (block) {
      if (block.fail || msg.kind === 'test') {
        db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ? AND status = 'queued'`, block.reason, msg.id);
        return 'fail';
      }
      db.run(`UPDATE messages SET reason = ?, send_after = ? WHERE id = ? AND status = 'queued'`, 'waiting: ' + block.reason, block.until, msg.id);
      noteStuck(app, plan.brand.id);
      return 'hold';
    }
    sendCfg = managedSendConfig(app);
    // On the shared address, replies always go to the brand's own inbox: never into the shared domain, never nowhere.
    if (app.secrets.decrypt(plan.brand.provider_config).shared) {
      const sd = app.cfg.managed.sharedDomain;
      const onShared = (a) => String(a || '').toLowerCase().split('@')[1] === sd;
      if (onShared(plan.replyTo)) plan.replyTo = '';
      if (!plan.replyTo && (!plan.brand.reply_to || onShared(plan.brand.reply_to))) {
        const why = 'Add the address where replies should go (Settings, Brand) so people can answer you.';
        if (msg.kind === 'test') { db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ? AND status = 'queued'`, why, msg.id); return 'fail'; }
        db.run(`UPDATE messages SET reason = ?, send_after = ? WHERE id = ? AND status = 'queued'`, 'waiting: ' + why, app.now() + 15 * 60e3, msg.id);
        return 'hold';
      }
    }
  }
  // The circuit breaker: too many bounces or spam reports stop marketing mail until someone resumes it.
  // Receipts and other order and account emails still go.
  if (msg.kind === 'campaign' && msg.campaign_id) {
    const c = db.get('SELECT * FROM campaigns WHERE id = ?', msg.campaign_id);
    if ((c?.status === 'sending' || c?.status === 'testing') && c.approved_live && checkCampaign(app, c)) {
      db.run(`UPDATE messages SET send_after = ? WHERE id = ? AND status = 'queued'`, app.now() + 6 * 3600e3, msg.id);
      return 'hold';
    }
  }
  if (plan.marketing) {
    const why = brandPaused(app, plan.brand);
    if (why) {
      db.run(`UPDATE messages SET reason = ?, send_after = ? WHERE id = ? AND status = 'queued'`, 'waiting: ' + why, app.now() + 6 * 3600e3, msg.id);
      return 'hold';
    }
  }
  // A send cut off by a restart may only go again through the same account, while Resend still remembers its key
  // (see recoverInterrupted). Checked here, at the moment of sending, since the brand could change in between.
  const mark = accountMark(app, plan.brand);
  if (msg.retry_until != null) {
    const why = app.now() > msg.retry_until ? 'held too long to send again safely' : msg.claim_mark !== mark ? 'the sending service or key has changed since' : '';
    if (why) {
      db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ? AND status = 'queued'`, `interrupted while sending and ${why}; not sent so nobody gets it twice`, msg.id);
      return 'fail';
    }
  }
  // Claim the row before the network call. If the process dies mid-send the row stays "sending" and is never retried blindly.
  // The claim records which account it went to, so a restart only resends through that same one.
  const claimed = db.run(`UPDATE messages SET status = 'sending', subject = ?, html = ?, text = ?, claim_mark = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued'`,
    plan.subject, plan.html, plan.text, mark, msg.id);
  if (!Number(claimed.changes)) return 'skip';
  const w = windowsOf(app).get(plan.brand.id + ':email');
  if (w) w.count++;
  let res;
  try {
    res = await deadline(provider.send(sendCfg || app.secrets.decrypt(plan.brand.provider_config), {
      from: fromHeader(plan.brand, plan.fromName), to: msg.to_email, replyTo: plan.replyTo || plan.brand.reply_to || '',
      subject: plan.subject, html: plan.html, text: plan.text, headers: plan.headers, idempotencyKey: msg.token,
    }));
    noteUsage(app, res?.usage);
    noteSent(app, plan.brand.id);
  } catch (e) {
    noteUsage(app, e.usage);
    // The person was erased while this was in flight: record nothing that could hold their details, and never retry.
    if (db.get('SELECT to_email AS v FROM messages WHERE id = ?', msg.id)?.v === '') {
      db.run(`UPDATE messages SET status = 'failed', reason = '' WHERE id = ?`, msg.id);
      return 'fail';
    }
    const attempts = msg.attempts + 1;
    const reason = String(e.message || e).slice(0, 500);
    if (e.ambiguous) {
      db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ?`, 'The connection dropped after the email was handed over, so it may or may not have arrived. Not retried, to avoid a duplicate. ' + reason, msg.id);
      return 'fail';
    }
    if (e.account && app.now() - msg.created_at < 3 * 86400e3) {
      // The sending service refused the whole account (wrong key, unverified domain, quota). Nothing was sent, so this
      // message and everyone behind it wait; the brand's queue pauses and tries again later. It gives up after three days.
      const wait = e.retryAfter || (/429/.test(reason) ? 60e3 : 15 * 60e3);
      pausesOf(app).set(plan.brand.id + ':email', { until: app.now() + wait, reason });
      db.run(`UPDATE messages SET status = 'queued', attempts = ?, reason = ?, send_after = ? WHERE id = ?`, msg.attempts, 'waiting: ' + reason, app.now() + wait, msg.id);
      noteStuck(app, plan.brand.id);
      app.log('sending paused for brand', plan.brand.id, reason);
      return 'retry';
    }
    // A sending service that is down or unreachable answers "not sent" for as long as the trouble lasts. The email keeps
    // its place and is tried again, at most every half hour, for about two days before it is given up on.
    if (e.permanent || attempts >= GIVE_UP_AFTER) {
      db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ?`, reason, msg.id);
      // A mail server that says the mailbox does not exist is a hard bounce: never try that address again.
      if (e.badAddress && msg.channel !== 'sms' && msg.to_email) {
        db.run(`INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,'bounce',?)`, msg.id, plan.brand.id, app.now());
        db.run(`UPDATE messages SET sent_at = ? WHERE id = ?`, app.now(), msg.id); // so the bounce counts toward the brand's numbers
        onReport(app, plan.brand.id, msg.campaign_id);
        suppress(app, plan.brand.id, msg.to_email, 'bounce');
      }
      return 'fail';
    }
    // A clear "did not send" answer from the service: safe to try again later.
    noteStuck(app, plan.brand.id);
    db.run(`UPDATE messages SET status = 'queued', reason = ?, send_after = ? WHERE id = ?`, 'will retry: ' + reason, app.now() + Math.min(2 ** Math.min(attempts, 5), 30) * 60e3, msg.id);
    return 'retry';
  }
  // From here the email is out. A failure to record that must never put it back in the queue.
  try {
    db.run(`UPDATE messages SET status = 'sent', sent_at = ?, provider = ?, provider_id = ?, reason = '' WHERE id = ?`, app.now(), plan.brand.provider, String(res?.id || ''), msg.id);
    if (plan.profile) {
      trackEvent(app, plan.brand.id, plan.profile.id, { name: 'Received Email', props: { subject: plan.subject, message_id: msg.id } }, { trigger: false });
    }
  } catch (e) {
    app.log('sent but could not record it; message stays marked "sending" and will not be retried', msg.id, e.message);
  }
  return 'sent';
}

async function deliverSms(app, msg, plan) {
  const { db } = app;
  const provider = (app.smsProviders || SMS_PROVIDERS)[plan.brand.sms_provider];
  if (!provider) {
    db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ?`, `unknown texting service "${plan.brand.sms_provider}"`, msg.id);
    return 'fail';
  }
  const claimed = db.run(`UPDATE messages SET status = 'sending', subject = ?, text = ?, to_phone = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued'`, plan.subject, plan.text, plan.to, msg.id);
  if (!Number(claimed.changes)) return 'skip';
  const w = windowsOf(app).get(plan.brand.id + ':sms');
  if (w) w.count++;
  let res;
  try {
    res = await provider.send(app.secrets.decrypt(plan.brand.sms_config), { to: plan.to, body: plan.text, statusCallback: app.cfg.isLocal ? '' : `${app.cfg.publicUrl}/hooks/twilio/${plan.brand.public_key}` });
  } catch (e) {
    // The person was erased while this was in flight: record nothing that could hold their details, and never retry.
    if (db.get('SELECT to_phone AS v FROM messages WHERE id = ?', msg.id)?.v === '') {
      db.run(`UPDATE messages SET status = 'failed', reason = '' WHERE id = ?`, msg.id);
      return 'fail';
    }
    const attempts = msg.attempts + 1;
    const reason = String(e.message || e).slice(0, 500);
    // The carrier says this number opted out or cannot get texts: remember that, so it is never tried again.
    if (plan.profile && DEAD_NUMBER_CODES.includes(e.code)) smsUnsubscribe(app, plan.profile, 'the carrier refused this number');
    if (e.ambiguous) {
      db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ?`, 'The connection dropped after the text was handed over, so it may or may not have arrived. Not retried, to avoid a duplicate. ' + reason, msg.id);
      return 'fail';
    }
    if (e.permanent || attempts >= 4) {
      db.run(`UPDATE messages SET status = 'failed', reason = ? WHERE id = ?`, reason, msg.id);
      return 'fail';
    }
    db.run(`UPDATE messages SET status = 'queued', reason = ?, send_after = ? WHERE id = ?`, 'will retry: ' + reason, app.now() + 2 ** attempts * 60e3, msg.id);
    return 'retry';
  }
  try {
    db.run(`UPDATE messages SET status = 'sent', sent_at = ?, provider = ?, provider_id = ?, reason = '' WHERE id = ?`, app.now(), plan.brand.sms_provider, String(res?.id || ''), msg.id);
    if (plan.profile) trackEvent(app, plan.brand.id, plan.profile.id, { name: 'Received Text', props: { text: plan.subject, message_id: msg.id } }, { trigger: false });
  } catch (e) {
    app.log('text sent but could not record it; message stays marked "sending" and will not be retried', msg.id, e.message);
  }
  return 'sent';
}

function hasExited(app, flow, run) {
  const after = parse(run.context, {})._eid;
  return after != null
    ? !!app.db.get('SELECT 1 AS x FROM events WHERE profile_id = ? AND name = ? AND id > ?', run.profile_id, flow.exit_event, after)
    : !!app.db.get('SELECT 1 AS x FROM events WHERE profile_id = ? AND name = ? AND ts > ?', run.profile_id, flow.exit_event, run.started_at);
}
export { hasExited };

// Tries before an email that the service keeps answering "not sent" for is marked failed: 2, 4, 8 and 16 minutes apart,
// then every 30 minutes, which comes to about two days.
const GIVE_UP_AFTER = 100;

let busy = false;
export async function tickSender(app) {
  // HOLD_SENDING=1: nothing leaves, live or practice, and everything waiting keeps its place. For looking over the
  // queue after a restore, before old mail can go out a second time.
  if (app.cfg.holdSending) return 0;
  if (busy) return 0;
  busy = true;
  let handled = 0;
  try {
    const now = app.now();
    for (const brand of app.db.all(`SELECT * FROM brands WHERE id IN (SELECT DISTINCT brand_id FROM messages WHERE status = 'queued' AND send_after <= ?)`, now)) {
      for (const channel of ['email', 'sms']) {
        const live = !!brand.live && (channel === 'sms' ? brand.sms_provider : brand.provider) !== 'none';
        if (live && sendingPause(app, brand.id, channel)) continue;
        // Circuit breaker on: campaign email waits in one step, so it cannot take the slots receipts and confirmations need.
        if (live && channel === 'email') {
          const why = brandPaused(app, brand);
          if (why) {
            const flows = app.db.all('SELECT * FROM flows WHERE brand_id = ?', brand.id).filter(isMarketing).map((f) => f.id);
            app.db.run(`UPDATE messages SET reason = ?, send_after = ? WHERE brand_id = ? AND channel = 'email' AND status = 'queued' AND send_after <= ?
              AND (campaign_id IS NOT NULL OR flow_id IN (${flows.map(() => '?').join(',') || 'NULL'}))`, 'waiting: ' + why, now + 6 * 3600e3, brand.id, now, ...flows);
          }
        }
        const pace = channel === 'sms' ? smsSettings(brand).rate_per_min : Math.max(1, Number(brand.rate_per_min) || 30);
        // Spread the minute's allowance over the worker's ticks, so the sending service never sees one big burst.
        const perTick = Math.max(1, Math.ceil(pace * Math.min(app.cfg.tickMs || 5000, 60e3) / 60e3));
        const room = live ? Math.min(budget(app, brand, channel), perTick) : 200; // practice runs are free
        if (!room) continue;
        // Mail held by a paused automation is left out, so it cannot crowd the queue.
        // One-at-a-time mail (welcomes, receipts, automation steps) goes ahead of campaign mail, so a big campaign cannot make it wait.
        const batch = app.db.all(`SELECT * FROM messages WHERE brand_id = ? AND channel = ? AND status = 'queued' AND send_after <= ?
            AND (flow_id IS NULL OR flow_id IN (SELECT id FROM flows WHERE status = 'live'))
            AND (campaign_id IS NULL OR campaign_id NOT IN (SELECT id FROM campaigns WHERE status = 'paused')) ORDER BY (campaign_id IS NOT NULL), send_after, id LIMIT ?`, brand.id, channel, now, Math.min(room, 200));
        for (const msg of batch) {
          if (app.stopping) return handled;
          // The campaign limit is reached: campaign mail keeps its place in line. It sorts last, so nothing else is behind it.
          if (live && channel === 'email' && msg.campaign_id && campaignWait(app)) break;
          await deliver(app, msg); handled++;
          // Give the web pages a turn, so the app stays responsive while a big campaign goes out.
          if (handled % 10 === 0) await new Promise((r) => setImmediate(r));
        }
      }
    }
  } finally {
    busy = false;
  }
  return handled;
}

// Once a day: drop the stored copy of old emails (the body is by far the biggest thing in the database). The subject, who it
// went to and what happened to it are kept. MESSAGE_KEEP_DAYS sets the age (default 365; 0 keeps everything).
let lastPrune = 0;
export function pruneBodies(app, days = Number(process.env.MESSAGE_KEEP_DAYS ?? 365)) {
  if (!(days > 0) || app.now() - lastPrune < 3600e3) return 0;
  lastPrune = app.now();
  const cutoff = app.now() - days * 86400e3;
  // Opens, clicks and delivery receipts older than that go too, a batch at a time. Each email keeps its own
  // opened/clicked marks, so reports and "skip people who never open" are unchanged. Bounces, spam reports
  // and unsubscribes are kept for good: they are few, and they decide who may be mailed.
  app.db.run(`DELETE FROM message_events WHERE id IN (SELECT id FROM message_events WHERE ts < ? AND type IN ('open', 'click', 'delivered') LIMIT 5000)`, cutoff);
  // Sign-up and reset links that were used or ran out over 30 days ago.
  const month = app.now() - 30 * 86400e3;
  app.db.run('DELETE FROM invites WHERE (used_at IS NOT NULL AND used_at < ?) OR expires_at < ?', month, month);
  return Number(app.db.run(`UPDATE messages SET html = '', text = CASE WHEN channel = 'sms' THEN text ELSE '' END
     WHERE id IN (SELECT id FROM messages WHERE created_at < ? AND html != '' ORDER BY created_at LIMIT 2000)`, cutoff).changes);
}

// On startup: anything left "sending" was interrupted mid-call, and we do not know if it went out.
// Email through Resend (the brand's own account or included sending) is safe to send again: every email carries its
// message token as Resend's Idempotency-Key, and Resend answers a repeat inside 24 hours without sending a second
// copy. The claim happened after send_after, so a send_after under 23 hours old keeps the retry inside that window.
// Anything else (your own mail server, texts, older claims) is marked failed, so nobody gets it twice.
// It must also have been claimed through the account the brand sends with now (the claim mark: service, key and
// endpoint, including the installation's own key for included sending). Anything sent through another service or
// key is never resent. The retry keeps a deadline 23 hours after it first came due, in its own column, and both are
// checked again at the moment of sending, since a pause or rate limit can hold it after the restart.
export function accountMark(app, brand) {
  const c = brand.provider === 'managed' ? managedSendConfig(app) : app.secrets.decrypt(brand.provider_config);
  return crypto.createHash('sha256').update(`${brand.id}|${brand.provider}|${c?.api_key || ''}|${c?.endpoint || ''}`).digest('hex').slice(0, 24);
}
export function recoverInterrupted(app) {
  const now = app.now();
  const { db } = app;
  let retried = 0;
  db.tx(() => {
    const rows = db.all(
      `SELECT m.id AS message_id, m.claim_mark, m.send_after, m.retry_until, b.id, b.provider, b.provider_config
         FROM messages m JOIN brands b ON b.id = m.brand_id
        WHERE m.status = 'sending' AND m.channel = 'email' AND m.token != '' AND m.claim_mark != ''`);
    for (const r of rows) {
      const until = r.retry_until ?? r.send_after + 23 * 3600e3;
      if (now > until || !['resend', 'managed'].includes(r.provider)) continue;
      if (r.claim_mark !== accountMark(app, r)) continue;
      retried += Number(db.run(`UPDATE messages SET status = 'queued', retry_until = ?, reason = 'interrupted by a restart; sent again with the same key, so it cannot arrive twice' WHERE id = ? AND status = 'sending'`,
        until, r.message_id).changes);
    }
  });
  const failed = Number(app.db.run(
    `UPDATE messages SET status = 'failed', reason = 'interrupted while sending; not retried so nobody gets it twice' WHERE status = 'sending'`).changes);
  return { retried, failed };
}

// The brand row plus its saved signatures, which signature blocks and {% signature %} tags read.
export function withSignatures(app, brand) {
  return { ...brand, signatures: app.db.all('SELECT id, name, html, is_default FROM signatures WHERE brand_id = ?', brand.id).map((s) => ({ ...s, is_default: !!s.is_default })) };
}

// One text to a number the owner types in, with sample details filled in. It really sends when a texting service is connected.
const HELD = 'Sending is on hold for this whole installation (HOLD_SENDING=1), so no test was sent. Remove that setting and restart to send again.';
export async function sendTestSms(app, brand, body, to, { marketing = true } = {}) {
  if (app.cfg.holdSending) throw Object.assign(new Error(HELD), { status: 409 });
  const phone = normPhone(to, smsSettings(brand).country);
  if (!phone) throw Object.assign(new Error('Enter the mobile number to text, with area code.'), { status: 400 });
  const ctx = contextFor(brand, { email: 'sam@example.com', first_name: 'Sam', last_name: 'Sample', props: {} }, { now: app.now() });
  const text = renderSms(brand, body, ctx, { marketing });
  if (!text) throw Object.assign(new Error('Write the text message first.'), { status: 400 });
  const id = enqueue(app, { brand_id: brand.id, kind: 'test', channel: 'sms', to_phone: phone, text });
  const result = await deliver(app, app.db.get('SELECT * FROM messages WHERE id = ?', id));
  return { result, message: app.db.get('SELECT id, status, reason FROM messages WHERE id = ?', id) };
}

export async function sendTest(app, brand, content, to, sampleProfile) {
  if (app.cfg.holdSending) throw Object.assign(new Error(HELD), { status: 409 });
  const profile = sampleProfile || { email: to, first_name: 'Sam', last_name: 'Sample', props: {} };
  const ctx = contextFor(brand, profile, { unsubscribe_url: `${app.cfg.publicUrl}/u/sample`, event: content.sample_event || {}, now: app.now(), products: samplePicker(app, brand) });
  const built = buildEmail(withSignatures(app, brand), content, ctx, { marketing: content.marketing !== false });
  // The test carries the email's own From name and reply-to, kept on the message so a retry uses them too.
  const id = enqueue(app, { brand_id: brand.id, kind: 'test', to_email: to, subject: '[Test] ' + built.subject, html: built.html, text: built.text, from_name: content.from_name || '', reply_to: content.reply_to || '' });
  const msg = app.db.get('SELECT * FROM messages WHERE id = ?', id);
  const result = await deliver(app, msg);
  return { result, message: app.db.get('SELECT id, status, reason FROM messages WHERE id = ?', id) };
}
