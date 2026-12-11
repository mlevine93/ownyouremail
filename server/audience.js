// People, lists, events and consent. Every function is scoped to one brand.
import { rand } from './crypto.js';
import { parse } from './db.js';
import { triggerFlows, flowChannels, canReceive, isMarketing } from './flows.js';
import { normPhone, homeNumber } from './sms.js';
import { creditOrder } from './revenue.js';

export const normEmail = (e) => String(e || '').trim().toLowerCase();
export const validEmail = (e) => e.length <= 254 && /^[^\s@<>(),;:"\\]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(e);

// Statuses: subscribed (may get marketing), none (no marketing consent on record; transactional only),
// unsubscribed, bounced, complained.
const BLOCKED = ['bounced', 'complained'];

function cleanProps(props) {
  const out = {};
  if (!props || typeof props !== 'object') return out;
  for (const [k, v] of Object.entries(props).slice(0, 100)) {
    const key = String(k).trim().slice(0, 80);
    if (!key || v == null || typeof v === 'object') continue;
    out[key] = typeof v === 'string' ? v.slice(0, 2000) : v;
  }
  return out;
}

export const getProfile = (app, brandId, id) => app.db.get('SELECT * FROM profiles WHERE id = ? AND brand_id = ?', id, brandId);
export const isSuppressed = (app, brandId, email) => !!app.db.get('SELECT 1 AS x FROM suppressions WHERE brand_id = ? AND email = ?', brandId, email);

// Create or update a person. consent: true means they asked for marketing email just now (form, checkout tick box).
// resubscribe: true only when the person themself opted back in.
// Work out the phone number and text-message consent to store. Consent belongs to one number: a new number starts without it.
// sms_consent: true means the person asked for texts just now, on a form that said so.
// sms_confirm: true when the number came from a stranger-facing place (a sign-up form, the site API). Anyone can type
// anyone's number there, so the person is only asked ('pending') until they reply YES to the text that asks them.
// How long an automation text waits for someone to reply YES before it is dropped.
export const SMS_CONFIRM_WAIT = 86400e3;
export const smsOptedOut = (app, brandId, phone) => !!phone && !!app.db.get('SELECT 1 AS x FROM sms_optouts WHERE brand_id = ? AND phone = ?', brandId, phone);

function smsState(app, brandId, existing, data, { sms_consent = false, sms_confirm = false, sms_source = '', country = '1', now }) {
  const given = data.phone != null && String(data.phone).trim() !== '';
  const phone = given ? normPhone(data.phone, country) : existing?.phone || '';
  if (given && !phone) throw Object.assign(new Error('That mobile number does not look right. Use the full number with area code.'), { status: 400 });
  let status = existing?.sms_status || 'none';
  let src = existing?.sms_consent_source || ''; let at = existing?.sms_consent_at ?? null;
  if (existing && phone !== existing.phone) { status = 'none'; src = ''; at = null; }
  // Agreement names one number, so it only counts when that number came with it; it never attaches to a number already on file.
  // A number that must confirm by text gets the question only at home: texts abroad are where paid-text fraud lives.
  const askable = !sms_confirm || homeNumber(phone, country);
  if (sms_consent && given && phone && askable && (status === 'none' || (status === 'pending' && !sms_confirm))) {
    status = sms_confirm ? 'pending' : 'subscribed'; src = String(sms_source || 'api').slice(0, 200); at = now;
  }
  // A STOP from this number stands whoever's record it sits on. Only the person texting START undoes it, never a form or an import.
  if (smsOptedOut(app, brandId, phone)) { status = 'unsubscribed'; }
  return { phone, status, src, at };
}

export function upsertProfile(app, brandId, data, { consent = false, source = '', resubscribe = false, status = null, sms_consent = false, sms_confirm = false, sms_source = '', country = '1' } = {}) {
  const email = normEmail(data.email);
  if (!validEmail(email)) throw Object.assign(new Error('That email address does not look right.'), { status: 400 });
  const now = app.now();
  const existing = app.db.get('SELECT * FROM profiles WHERE brand_id = ? AND email = ?', brandId, email);
  const suppressed = isSuppressed(app, brandId, email);
  const sms = smsState(app, brandId, existing, data, { sms_consent, sms_confirm, sms_source: sms_source || source, country, now });
  if (!existing) {
    let st = status || (consent ? 'subscribed' : 'none');
    if (suppressed && st === 'subscribed') st = 'none';
    const id = app.db.insert(
      `INSERT INTO profiles(brand_id, email, first_name, last_name, props, status, consent_source, consent_at, token, created_at, updated_at, phone, sms_status, sms_consent_source, sms_consent_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      brandId, email, String(data.first_name || '').slice(0, 120), String(data.last_name || '').slice(0, 120),
      JSON.stringify(cleanProps(data.props)), st, st === 'subscribed' ? String(source).slice(0, 200) : '',
      st === 'subscribed' ? now : null, rand(18), data.created_at || now, now, sms.phone, sms.status, sms.src, sms.at);
    return { profile: getProfile(app, brandId, id), created: true };
  }
  const props = { ...parse(existing.props, {}), ...cleanProps(data.props) };
  let st = existing.status;
  if (status && !BLOCKED.includes(existing.status)) {
    // An imported status never downgrades protection: unsubscribed stays unsubscribed unless import says subscribed AND it was 'none'.
    if (status === 'unsubscribed') st = 'unsubscribed';
    else if (status === 'subscribed' && existing.status === 'none') st = 'subscribed';
  } else if (consent && !suppressed) {
    if (existing.status === 'none') st = 'subscribed';
    else if (existing.status === 'unsubscribed' && resubscribe) st = 'subscribed';
  }
  const gained = st === 'subscribed' && existing.status !== 'subscribed';
  app.db.run(
    `UPDATE profiles SET first_name = ?, last_name = ?, props = ?, status = ?, consent_source = ?, consent_at = ?, updated_at = ?, phone = ?, sms_status = ?, sms_consent_source = ?, sms_consent_at = ? WHERE id = ?`,
    data.first_name != null && data.first_name !== '' ? String(data.first_name).slice(0, 120) : existing.first_name,
    data.last_name != null && data.last_name !== '' ? String(data.last_name).slice(0, 120) : existing.last_name,
    JSON.stringify(props), st, gained ? String(source).slice(0, 200) : existing.consent_source,
    gained ? now : existing.consent_at, now, sms.phone, sms.status, sms.src, sms.at, existing.id);
  return { profile: getProfile(app, brandId, existing.id), created: false };
}

export function addToList(app, brandId, listId, profileId, { source = '', trigger = true } = {}) {
  const list = app.db.get('SELECT id FROM lists WHERE id = ? AND brand_id = ?', listId, brandId);
  if (!list) throw Object.assign(new Error('List not found.'), { status: 404 });
  const r = app.db.run('INSERT OR IGNORE INTO list_members(list_id, profile_id, added_at, source) VALUES(?,?,?,?)', listId, profileId, app.now(), String(source).slice(0, 200));
  const added = Number(r.changes) > 0;
  if (added && trigger) triggerFlows(app, brandId, profileId, { type: 'list_join', list_id: listId });
  return added;
}

// Record something a person did. dedupe_key makes retried webhooks safe: the same key is stored once.
export function trackEvent(app, brandId, profileId, { name, props = {}, value = null, ts = null, dedupe_key = null }, { trigger = true, asked = false } = {}) {
  const n = String(name || '').trim().slice(0, 120);
  if (!n) throw Object.assign(new Error('Event name is required.'), { status: 400 });
  const when = Number.isFinite(Number(ts)) && Number(ts) > 0 ? Number(ts) : app.now();
  const p = props && typeof props === 'object' && !Array.isArray(props) ? props : {};
  const json = JSON.stringify(p);
  if (json.length > 16000) throw Object.assign(new Error('The event details are too large (16,000 characters at most).'), { status: 400 });
  // The event and the automations it ends are saved together, so a crash can't leave a stopped run with mail still queued.
  const id = app.db.tx(() => {
    const r = app.db.run(
      'INSERT OR IGNORE INTO events(brand_id, profile_id, name, props, value, ts, dedupe_key) VALUES(?,?,?,?,?,?,?)',
      brandId, profileId, n, json, value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value),
      when, dedupe_key ? String(dedupe_key).slice(0, 200) : null);
    if (Number(r.changes) === 0) return null;
    const eid = Number(r.lastInsertRowid);
    exitOn(app, profileId, n, eid, when);
    if (n === 'Placed Order') creditOrder(app, eid);
    return eid;
  });
  if (id == null) return { recorded: false };
  // asked: only restock.js sets it, for a real waiting-list request (see askedFor in flows.js).
  const started = trigger ? triggerFlows(app, brandId, profileId, { type: 'event', name: n, props: p, asked: !!asked }) : 0;
  return { recorded: true, id, started };
}

// An automation whose "stops when" event just happened ends now, with what it had waiting, instead of at its next step.
// The rule is the sender's own (hasExited): an event recorded after the one that started the run, or after the run began.
// Runs this same event starts are created afterwards, so they are not touched.
function exitOn(app, profileId, name, eventId, when) {
  const runs = app.db.all(`SELECT r.id, r.context, r.started_at, f.exit_event FROM flow_runs r JOIN flows f ON f.id = r.flow_id
    WHERE r.profile_id = ? AND r.status = 'active' AND f.exit_event = ?`, profileId, name);
  const now = app.now();
  for (const run of runs) {
    const after = parse(run.context, {})._eid;
    if (after != null ? !(eventId > Number(after)) : !(when > run.started_at)) continue;
    const reason = `did "${run.exit_event}"`;
    app.db.run(`UPDATE flow_runs SET status = 'exited', exit_reason = ?, finished_at = ?, step_id = NULL, next_at = NULL WHERE id = ?`, reason, now, run.id);
    app.db.run(`UPDATE messages SET status = 'skipped', reason = ? WHERE run_id = ? AND status = 'queued'`, reason, run.id);
  }
}

// Stop anything still on its way to this person.
function cancelPending(app, profileId, reason, { marketingOnly, channel = 'email' }) {
  const now = app.now();
  if (marketingOnly) {
    // Only this channel's waiting messages are cancelled: opting out of email does not opt someone out of texts, or the reverse.
    app.db.run(
      `UPDATE messages SET status = 'skipped', reason = ? WHERE profile_id = ? AND status = 'queued' AND channel = ?
         AND (kind = 'campaign' OR (kind = 'flow' AND flow_id IN (SELECT id FROM flows WHERE kind = 'marketing')))`, reason, profileId, channel);
    // They leave a marketing automation only when it has nothing left that they can receive.
    const person = app.db.get('SELECT * FROM profiles WHERE id = ?', profileId);
    for (const run of app.db.all(
      `SELECT r.id, f.steps FROM flow_runs r JOIN flows f ON f.id = r.flow_id WHERE r.profile_id = ? AND r.status = 'active' AND f.kind = 'marketing'`, profileId)) {
      if (person && canReceive(person, flowChannels(parse(run.steps, [])))) continue;
      app.db.run(`UPDATE flow_runs SET status = 'exited', exit_reason = ?, finished_at = ?, next_at = NULL WHERE id = ?`, reason, now, run.id);
    }
  } else {
    app.db.run(`UPDATE messages SET status = 'skipped', reason = ? WHERE profile_id = ? AND status = 'queued'`, reason, profileId);
    app.db.run(`UPDATE flow_runs SET status = 'exited', exit_reason = ?, finished_at = ?, next_at = NULL WHERE profile_id = ? AND status = 'active'`, reason, now, profileId);
  }
}

export function unsubscribe(app, profile, source = 'link') {
  if (profile.status === 'unsubscribed') return false;
  app.db.tx(() => {
    if (!BLOCKED.includes(profile.status)) app.db.run(`UPDATE profiles SET status = 'unsubscribed', updated_at = ? WHERE id = ?`, app.now(), profile.id);
    cancelPending(app, profile.id, 'unsubscribed', { marketingOnly: true });
    trackEvent(app, profile.brand_id, profile.id, { name: 'Unsubscribed', props: { source } }, { trigger: false });
  });
  return true;
}

export function resubscribe(app, profile, source = 'resubscribe page') {
  if (profile.status !== 'unsubscribed' || isSuppressed(app, profile.brand_id, profile.email)) return false;
  app.db.run(`UPDATE profiles SET status = 'subscribed', consent_source = ?, consent_at = ?, updated_at = ? WHERE id = ?`, source, app.now(), app.now(), profile.id);
  return true;
}

// ---- text messages ----
// STOP means stop: no further texts of any kind go to this number from this brand, and waiting ones are cancelled.
export function smsUnsubscribe(app, profile, source = 'replied STOP') {
  if (profile.phone) smsOptOutNumber(app, profile.brand_id, profile.phone, source);
  if (profile.sms_status === 'unsubscribed') return false;
  app.db.tx(() => {
    app.db.run(`UPDATE profiles SET sms_status = 'unsubscribed', updated_at = ? WHERE id = ?`, app.now(), profile.id);
    app.db.run(`UPDATE messages SET status = 'skipped', reason = 'opted out of texts' WHERE profile_id = ? AND status = 'queued' AND channel = 'sms'`, profile.id);
    cancelPending(app, profile.id, 'opted out of texts', { marketingOnly: true, channel: 'sms' });
    trackEvent(app, profile.brand_id, profile.id, { name: 'Opted Out of Texts', props: { source } }, { trigger: false });
  });
  return true;
}
// Only the person can undo their own STOP, by texting START.
export function smsResubscribe(app, profile, source = 'replied START') {
  if (profile.sms_status !== 'unsubscribed' || !profile.phone) return false;
  app.db.run('DELETE FROM sms_optouts WHERE brand_id = ? AND phone = ?', profile.brand_id, profile.phone);
  app.db.run(`UPDATE profiles SET sms_status = 'subscribed', sms_consent_source = ?, sms_consent_at = ?, updated_at = ? WHERE id = ?`, source, app.now(), app.now(), profile.id);
  return true;
}
// The person replied YES (or START) to the text asking them to confirm: now they get marketing texts.
// Automation texts that were waiting for the answer go straight away.
export function smsConfirm(app, profile) {
  if (profile.sms_status !== 'pending' || !profile.phone) return false;
  const now = app.now();
  const r = app.db.run(`UPDATE profiles SET sms_status = 'subscribed', sms_consent_source = ?, sms_consent_at = ?, updated_at = ? WHERE id = ? AND sms_status = 'pending' AND phone = ?`,
    `${profile.sms_consent_source || 'signed up'}, confirmed by text`.slice(0, 200), now, now, profile.id, profile.phone);
  if (!Number(r.changes)) return false;
  const flows = app.db.all('SELECT * FROM flows WHERE brand_id = ?', profile.brand_id).filter(isMarketing).map((f) => f.id);
  if (flows.length) {
    const held = `profile_id = ? AND channel = 'sms' AND kind = 'flow' AND status = 'queued' AND flow_id IN (${flows.map(() => '?').join(',')})`;
    // Held longer than the day it waits: the YES came too late for it.
    app.db.run(`UPDATE messages SET status = 'skipped', reason = 'did not reply YES to the confirmation text' WHERE ${held} AND created_at < ?`, profile.id, ...flows, now - SMS_CONFIRM_WAIT);
    // Held for the answer (a hold is 15 minutes at a time): goes now. Later steps and retries keep their own time.
    app.db.run(`UPDATE messages SET send_after = ? WHERE ${held} AND send_after > ? AND send_after <= ?`, now, profile.id, ...flows, now, now + 15 * 60e3);
  }
  trackEvent(app, profile.brand_id, profile.id, { name: 'Confirmed Texts', props: { phone: profile.phone } });
  return true;
}
// Remember that this number said STOP, whether or not anyone on file has it right now.
export function smsOptOutNumber(app, brandId, phone, reason = 'replied STOP') {
  if (phone) app.db.run('INSERT OR IGNORE INTO sms_optouts(brand_id, phone, reason, ts) VALUES(?,?,?,?)', brandId, phone, String(reason).slice(0, 60), app.now());
}
export const profilesByPhone = (app, brandId, phone) => (phone ? app.db.all('SELECT * FROM profiles WHERE brand_id = ? AND phone = ?', brandId, phone) : []);

// Hard bounce or spam complaint: never mail this address again from this brand, by any path.
export function suppress(app, brandId, email, reason) {
  const e = normEmail(email);
  if (!e) return;
  const status = reason === 'complaint' ? 'complained' : reason === 'bounce' ? 'bounced' : null;
  app.db.tx(() => {
    app.db.run('INSERT OR IGNORE INTO suppressions(brand_id, email, reason, ts) VALUES(?,?,?,?)', brandId, e, String(reason).slice(0, 60), app.now());
    const p = app.db.get('SELECT * FROM profiles WHERE brand_id = ? AND email = ?', brandId, e);
    if (!p) return;
    if (status) app.db.run('UPDATE profiles SET status = ?, updated_at = ? WHERE id = ?', status, app.now(), p.id);
    cancelPending(app, p.id, reason, { marketingOnly: false });
    trackEvent(app, brandId, p.id, { name: reason === 'complaint' ? 'Marked as Spam' : reason === 'bounce' ? 'Bounced' : 'Suppressed', props: {} }, { trigger: false });
  });
}
