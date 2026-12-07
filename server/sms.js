// Text messages (SMS). Shares the outbox, test mode, approval step and automations with email.
// Consent for texts is separate from consent for email and belongs to one phone number.
import crypto from 'node:crypto';
import { parse } from './db.js';
import { renderTags } from './render.js';
import { AREA_CODE_ZONES } from './area-codes.js';

// Numbers are kept in international form (+15551234567). A bare 10-digit number is read as the brand's home country.
export function normPhone(value, country = '1') {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  const cc = String(country || '1').replace(/\D/g, '') || '1';
  let out = '';
  if (raw.startsWith('+')) out = digits;
  else if (raw.startsWith('00')) out = digits.slice(2);
  else if (cc === '1') out = digits.length === 10 ? '1' + digits : digits.length === 11 && digits.startsWith('1') ? digits : '';
  else out = digits.startsWith(cc) && digits.length > 10 ? digits : cc + digits.replace(/^0+/, '');
  if (cc === '1' && out.startsWith('1') && !/^1[2-9]\d{2}[2-9]\d{6}$/.test(out)) return '';
  return /^[1-9]\d{7,14}$/.test(out) ? '+' + out : '';
}

const GSM = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
const GSM_DOUBLE = new Set('^{}\\[~]|€');
// How carriers bill a text: 160 plain characters, or 70 when it holds an emoji or other special character; longer texts are split.
export function smsSegments(text) {
  const s = String(text ?? '');
  let units = 0; let unicode = false;
  for (const ch of s) {
    if (GSM.has(ch)) units += 1;
    else if (GSM_DOUBLE.has(ch)) units += 2;
    else { unicode = true; break; }
  }
  if (unicode) { units = s.length; return { chars: units, unicode, segments: units <= 70 ? (units ? 1 : 0) : Math.ceil(units / 67) }; }
  return { chars: units, unicode, segments: units <= 160 ? (units ? 1 : 0) : Math.ceil(units / 153) };
}

export const MAX_SMS = 1200;
export const cleanSmsBody = (v) => String(v ?? '').replace(/\r\n?/g, '\n').slice(0, MAX_SMS);

// Fill in personal details. A marketing text always says who it is from and how to stop, as carriers and US law expect.
export function renderSms(brand, body, ctx, { marketing = true } = {}) {
  let text = renderTags(cleanSmsBody(body), ctx, { escape: false }).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return '';
  if (marketing) {
    const name = String(brand.name || '').trim();
    if (name && !text.toLowerCase().includes(name.toLowerCase())) text = `${name}: ${text}`;
    if (!/\bstop\b/i.test(text)) text += '\nReply STOP to opt out';
  }
  return text.slice(0, 1600);
}

// Is this a number in the brand's home country? +1 is shared by the US, Canada and many Caribbean islands, whose
// numbers are a favourite of paid-text fraud, so those area codes do not count as home.
const NANP_ABROAD = new Set(['242', '246', '264', '268', '284', '345', '441', '473', '649', '658', '664', '721', '758', '767', '784', '809', '829', '849', '868', '869', '876']);
export function homeNumber(phone, country = '1') {
  const p = String(phone || '');
  if (!p.startsWith('+' + country)) return false;
  return country !== '1' || !NANP_ABROAD.has(p.slice(2, 5));
}

// How often the brand texts, in the words it registered with the carriers ("Up to 4 msgs/month"). Carriers compare
// the confirmation text, the sign-up form and the registration, so each brand sets its own. One line, no full stop.
export const SMS_FREQUENCY_DEFAULT = 'Msg frequency varies';
export const SMS_FREQUENCY_MAX = 40;
export function cleanFrequency(v) {
  // Cut by character, not by UTF-16 unit, so an emoji at the limit is dropped whole instead of split in half.
  const s = Array.from(String(v ?? '').replace(/\s+/g, ' ').trim()).slice(0, SMS_FREQUENCY_MAX).join('').replace(/[.\s]+$/, '');
  return s || SMS_FREQUENCY_DEFAULT;
}

// The one text a person gets after asking for texts on a form, before anything else is sent.
export const smsConfirmText = (brand) =>
  `${String(brand.name || '').trim() || 'Hi'}: Reply YES to get our marketing texts. ${smsSettings(brand).frequency}. Msg & data rates may apply. Reply HELP for help, STOP to opt out.`;

export const SMS_DEFAULTS = { timezone: 'America/New_York', start: 9, end: 20, country: '1', rate_per_min: 30, frequency: SMS_FREQUENCY_DEFAULT };
export function smsSettings(brand) {
  const s = typeof brand?.sms_settings === 'string' ? parse(brand.sms_settings, {}) : brand?.sms_settings || {};
  const hour = (v, d) => (Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 24 && v !== '' && v != null ? Number(v) : d);
  let timezone = SMS_DEFAULTS.timezone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: String(s.timezone || '') }); if (s.timezone) timezone = String(s.timezone); } catch { /* keep the default */ }
  let start = hour(s.start, SMS_DEFAULTS.start); let end = hour(s.end, SMS_DEFAULTS.end);
  if (end <= start) { start = SMS_DEFAULTS.start; end = SMS_DEFAULTS.end; }
  return {
    timezone, start, end, country: String(s.country || SMS_DEFAULTS.country).replace(/\D/g, '').slice(0, 4) || '1',
    rate_per_min: Math.max(1, Math.min(600, Number(s.rate_per_min) || SMS_DEFAULTS.rate_per_min)),
    frequency: cleanFrequency(s.frequency),
  };
}

// The time zone(s) a number's area code covers, or null when the area code does not tell us (another country,
// a non-geographic code like 800, or a malformed number). Split area codes give every zone they cover.
export function recipientZones(phone) {
  const p = String(phone || '');
  if (!/^\+1\d{10}$/.test(p)) return null;
  return AREA_CODE_ZONES.get(p.slice(2, 5)) || null;
}

const zoneClock = new Map();
function clockFor(zone) {
  if (!zoneClock.has(zone)) zoneClock.set(zone, new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23', timeZoneName: 'longOffset' }));
  return zoneClock.get(zone);
}
// Local wall-clock minutes since midnight, and the zone's offset from UTC in minutes, at time t.
function localClock(zone, t) {
  const parts = clockFor(zone).formatToParts(new Date(t));
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(get('timeZoneName'));
  return {
    minutes: (Number(get('hour')) % 24) * 60 + Number(get('minute')),
    offset: m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0,
  };
}

// The first moment at or after t when the start..end window is open in one time zone.
function nextOpen(zone, t, start, end) {
  const cur = localClock(zone, t).minutes;
  if (cur >= start * 60 && cur < end * 60) return t;
  const isOpen = (x) => { const m = localClock(zone, x).minutes; return m >= start * 60 && m < end * 60; };
  const at = t - (t % 60e3) + (cur < start * 60 ? start * 60 - cur : 24 * 60 - cur + start * 60) * 60e3;
  // On the days clocks change, wall-clock minutes are not elapsed minutes: land on the opening hour exactly,
  // unless that hour does not exist that day (then the first real minute after it).
  const drift = localClock(zone, at).minutes - start * 60;
  if (drift && Math.abs(drift) <= 180) {
    const fixed = at - drift * 60e3;
    if (fixed > t && isOpen(fixed)) return fixed;
  }
  return at;
}

// The first moment the window is open in every zone at once, or null if the zones never overlap within two days.
function commonOpening(zones, now, start, end) {
  let t = now;
  for (let i = 0; i < 12 && t - now <= 48 * 3600e3; i++) {
    const next = Math.max(...zones.map((z) => nextOpen(z, t, start, end)));
    if (next === t) return t;
    t = next;
  }
  return null;
}

// 0 when a marketing text may go out now; otherwise the time the next sending window opens.
// The window is read in the recipient's own time zone, taken from their area code. When the area code covers
// more than one zone, the text waits until it is daytime in all of them. If the hours are too short to be open in
// all of them at once, it goes when the window opens in the westernmost zone, so nobody gets it before the start
// hour. Numbers whose area code says nothing (other countries, 800-style numbers) use the brand's time zone.
export function quietUntil(brand, now, phone = '') {
  const s = smsSettings(brand);
  const zones = recipientZones(phone);
  let at;
  if (zones) {
    at = commonOpening(zones, now, s.start, s.end);
    if (at === null) {
      const west = zones.reduce((a, z) => (localClock(z, now).offset < localClock(a, now).offset ? z : a));
      at = nextOpen(west, now, s.start, s.end);
    }
  } else {
    at = nextOpen(s.timezone, now, s.start, s.end);
  }
  return at === now ? 0 : at;
}

// ---- Twilio (plain HTTPS, no package) ----
export async function sendTwilio(cfg, m) {
  const sid = String(cfg.account_sid || '').trim();
  if (!/^AC[0-9a-f]{32}$/i.test(sid)) throw Object.assign(new Error('The Twilio Account SID does not look right (it starts with AC).'), { permanent: true });
  const from = String(cfg.from || '').trim();
  const body = new URLSearchParams({ To: m.to, Body: m.body });
  if (/^MG[0-9a-f]{32}$/i.test(from)) body.set('MessagingServiceSid', from); else body.set('From', from);
  if (m.statusCallback) body.set('StatusCallback', m.statusCallback);
  let res;
  try {
    res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST', body, signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${cfg.auth_token || ''}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    });
  } catch (e) {
    // A timeout after the request left may still have been accepted. Twilio has no idempotency key, so do not retry blindly.
    // Only "could not even connect" is safe to retry. Anything else may have reached Twilio, which has no way to refuse a repeat.
    const code = e.cause?.code || e.code || '';
    throw Object.assign(new Error('Could not reach Twilio: ' + (e.cause?.message || e.message || e)), { ambiguous: !['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code) });
  }
  let data = {};
  try { data = await res.json(); } catch { /* not JSON */ }
  if (res.ok) return { id: data.sid || '' };
  const err = new Error(`Twilio said no (${res.status}${data.code ? ', code ' + data.code : ''}): ${String(data.message || 'no details').slice(0, 300)}`);
  err.code = Number(data.code) || 0;
  err.permanent = res.status < 500 && res.status !== 429;
  throw err;
}

// Twilio signs each webhook: HMAC-SHA1 over the full URL followed by every form field (sorted by name), keyed with the auth token.
export function twilioSignatureOk(authToken, url, params, signature) {
  if (!authToken || !signature) return false;
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  const want = crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest();
  let got;
  try { got = Buffer.from(String(signature), 'base64'); } catch { return false; }
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

export const SMS_PROVIDERS = {
  twilio: { label: 'Twilio', fields: ['account_sid', 'auth_token', 'from'], secret: ['auth_token'], send: sendTwilio },
};

// The words carriers treat as opt-out, opt-in and help. Matched on the whole reply, ignoring case and punctuation.
const word = (body) => String(body ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');
export const isStop = (body) => ['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'optout', 'revoke'].includes(word(body));
export const isStart = (body) => ['start', 'unstop', 'yes', 'subscribe', 'optin'].includes(word(body));
export const isHelp = (body) => ['help', 'info'].includes(word(body));
// Twilio error codes that mean "this number can never get texts from us": opted out at the carrier, landline, not a real number.
export const DEAD_NUMBER_CODES = [21610, 21614, 21211, 21217, 30005, 30006];
