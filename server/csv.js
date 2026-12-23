// CSV in and out, plus the people importer.
import { upsertProfile, addToList, normEmail, validEmail, suppress, smsUnsubscribe, smsOptOutNumber } from './audience.js';
import { normPhone } from './sms.js';
import { MEANINGS, readImport } from './import-reader.js';

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

// Cells that start with = + - @ can run as formulas when the file is opened in a spreadsheet. Neutralise them.
const safeCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (rows) => rows.map((r) => r.map(safeCell).join(',')).join('\r\n') + '\r\n';

const SMS_STOP = /^(unsubscribed|optout|optedout|stop|stopped|suppressed)$/;
const SMS_OUT = /^(unsubscribed|optout|optedout|stop|stopped|suppressed|no|false|0|none|neversubscribed)$/;
const BLOCKED_WORDS = /^(suppressed|cleaned|bounced|hardbounce|spam|complained|complaint|markedasspam|reportedspam|invalid)$/;

const wordOf = (v) => String(v ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
// What a consent word means when nobody has said otherwise. Anything unknown is "none": kept, never emailed marketing.
const plainMeaning = (w) => (/^(subscribed|yes|true|1|optin|optedin)$/.test(w) ? 'subscribed' : BLOCKED_WORDS.test(w) ? 'blocked' : /^(unsubscribed|no|false|0|optout|optedout)$/.test(w) ? 'unsubscribed' : 'none');

const guess = (header) => {
  const h = header.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  if (/^(e ?mail|email address)$/.test(h)) return 'email';
  if (/^(first ?name|given name)$/.test(h)) return 'first_name';
  if (/^(last ?name|surname|family name)$/.test(h)) return 'last_name';
  if (/^(email marketing consent|consent|status|subscription status|email consent|subscribed|opted in|opt in|accepts marketing|accepts email marketing|email status|email subscription status)$/.test(h)) return 'consent';
  if (/^(phone|phone number|mobile|mobile number|mobile phone|cell|cell phone)$/.test(h)) return 'phone';
  if (/^(sms marketing consent|sms consent|text consent|text marketing consent)$/.test(h)) return 'sms_consent';
  return 'prop';
};

export async function previewImport(app, csv) {
  const rows = parseCsv(csv);
  if (!rows.length) return { headers: [], mapping: [], sample: [], values: [], count: 0 };
  const headers = rows[0].map((h) => h.trim());
  const mapping = headers.map(guess);
  // The different words in each column, so the owner can see and settle what each one means before anything is saved.
  // A column with too many to list (dates, notes) gets one answer, '*', for any value at all.
  const values = headers.map((_, i) => {
    const found = new Map();
    for (let r = 1; r < rows.length && found.size <= 20; r++) {
      const value = (rows[r][i] ?? '').trim(); const word = wordOf(value);
      if (!value || found.has(word)) continue;
      // "yes" under "Unsubscribed" is an opt-out, so a bare yes or no is only taken at face value under a header we know.
      const unclear = mapping[i] !== 'consent' && /^(yes|no|true|false|1|0)$/.test(word);
      const meaning = unclear ? '' : plainMeaning(word);
      found.set(word, { word, value, meaning, sure: !unclear && (meaning !== 'none' || word === 'neversubscribed') });
    }
    return found.size > 20 ? [{ word: '*', value: '', meaning: '', sure: false }] : [...found.values()];
  });
  return readImport(app, { headers, mapping, sample: rows.slice(1, 6), values, count: rows.length - 1 }, (i) => values[i]);
}

// options: { list_id, consent: bool (these people opted in), consent_source, mapping: ['email','first_name','prop','skip',...], trigger_flows }
// meanings: { [column number]: { [word]: one of MEANINGS } }, as the owner confirmed them; '*' covers any other value.
// A consent column in the file wins per row: subscribed stays subscribed, unsubscribed stays unsubscribed.
export function importPeople(app, brandId, csv, options = {}) {
  const job = prepareImport(app, brandId, csv, options);
  app.db.tx(() => { for (let r = 1; r < job.rows.length; r++) job.row(r); });
  return job.result;
}

// The same import, saved 2,000 rows at a time with a pause between, so a big file never holds up sending or
// other pages. Every row is an upsert, so if it stops partway, running the same file again finishes the job.
export async function importPeopleInChunks(app, brandId, csv, options = {}, size = 2000) {
  const job = prepareImport(app, brandId, csv, options);
  // A repeated address whose later row opts out (unsubscribed, bounced, STOP) is settled only when that later row is
  // read. Saved in batches, the sender could reach them in between, so such a file is saved in one go instead.
  if (job.laterOptOut()) return importPeople(app, brandId, csv, options);
  for (let start = 1; start < job.rows.length; start += size) {
    app.db.tx(() => { for (let r = start; r < Math.min(start + size, job.rows.length); r++) job.row(r); });
    if (start + size < job.rows.length) await new Promise((ok) => setImmediate(ok));
  }
  return job.result;
}

function prepareImport(app, brandId, csv, options) {
  const rows = parseCsv(csv);
  if (rows.length < 2) throw Object.assign(new Error('That file has no rows under the header line.'), { status: 400 });
  if (rows.length > 200001) throw Object.assign(new Error('Import up to 200,000 people at a time.'), { status: 400 });
  const headers = rows[0].map((h) => h.trim());
  const mapping = Array.isArray(options.mapping) && options.mapping.length === headers.length ? options.mapping : headers.map(guess);
  const emailCol = mapping.indexOf('email');
  if (emailCol < 0) throw Object.assign(new Error('Pick which column holds the email address.'), { status: 400 });
  // No column says who opted out, yet everyone is about to be subscribed: the owner has to have looked.
  const unread = headers.filter((_, i) => ['prop', 'skip'].includes(mapping[i]));
  if (unread.length && !options.no_optouts && ((options.consent && !mapping.includes('consent')) || (options.sms_consent && !mapping.includes('sms_consent')))) {
    throw Object.assign(new Error(`Check that none of these columns say who unsubscribed, then confirm it: ${unread.slice(0, 10).join(', ')}${unread.length > 10 ? '…' : ''}`), { status: 400 });
  }
  const consentCols = mapping.flatMap((m, i) => (m === 'consent' ? [i] : []));
  // What a row says about email consent, or null when it says nothing. With several columns, the strictest wins.
  const consentOf = (row) => {
    let worst = -1;
    for (const i of consentCols) {
      if (!(row[i] ?? '').trim()) continue;
      const word = wordOf(row[i]); const said = options.meanings?.[i];
      const own = said && Object.hasOwn(said, word) ? MEANINGS.indexOf(said[word]) : -1;
      // An answer for "anything filled in" never softens a word that plainly says they opted out.
      worst = Math.max(worst, own >= 0 ? own : Math.max(MEANINGS.indexOf(said?.['*']), said?.['*'] && plainMeaning(word) === 'none' ? -1 : MEANINGS.indexOf(plainMeaning(word))));
    }
    return worst > 0 ? MEANINGS[worst] : null;
  };
  const result = { created: 0, updated: 0, invalid: 0, duplicates: 0, added_to_list: 0, unsubscribed_kept: 0, blocked: 0, bad_phones: 0, invalid_rows: [] };
  const seen = new Set();
  const source = String(options.consent_source || 'import').slice(0, 200);
  const row1 = (r) => {
      const row = rows[r];
      const email = normEmail(row[emailCol]);
      if (!validEmail(email)) { result.invalid++; if (result.invalid_rows.length < 20) result.invalid_rows.push(r + 1); return; }
      if (seen.has(email)) {
        // A repeated address is skipped, unless the repeat says it bounced or complained: that always wins.
        const again = consentOf(row);
        if (again === 'blocked') { suppress(app, brandId, email, 'imported'); result.blocked++; }
        // A repeat that says "unsubscribed" wins too: an opt-out anywhere in the file is kept.
        else if (again === 'unsubscribed') { upsertProfile(app, brandId, { email }, { status: 'unsubscribed', source }); result.unsubscribed_kept++; }
        const si = mapping.indexOf('sms_consent'); const pi = mapping.indexOf('phone');
        const sw = si >= 0 ? wordOf(row[si]) : '';
        if (SMS_OUT.test(sw)) {
          const person = app.db.get('SELECT * FROM profiles WHERE brand_id = ? AND email = ?', brandId, email);
          if (SMS_STOP.test(sw) && pi >= 0) smsOptOutNumber(app, brandId, normPhone(row[pi], options.country), 'imported');
          if (['subscribed', 'pending'].includes(person?.sms_status)) { if (SMS_STOP.test(sw)) smsUnsubscribe(app, person, 'imported as opted out'); else app.db.run(`UPDATE profiles SET sms_status = 'none', sms_consent_source = '', sms_consent_at = NULL WHERE id = ?`, person.id); }
        }
        result.duplicates++; return;
      }
      seen.add(email);
      const data = { email, props: {} };
      const fileStatus = consentOf(row);
      let smsYes = null;
      let smsStop = false;
      let smsNo = false;
      mapping.forEach((m, i) => {
        const v = (row[i] ?? '').trim();
        if (!v) return;
        if (m === 'first_name' || m === 'last_name') data[m] = v;
        else if (m === 'phone') { if (normPhone(v, options.country)) data.phone = v; else result.bad_phones++; }
        else if (m === 'sms_consent') { const w = wordOf(v); smsYes = /^(subscribed|yes|true|1|optin|optedin)$/.test(w); smsStop = SMS_STOP.test(w); smsNo = SMS_OUT.test(w) && !smsStop; }
        else if (m === 'prop') data.props[headers[i]] = v;
      });
      const status = fileStatus === 'unsubscribed' || fileStatus === 'blocked' ? 'unsubscribed' : fileStatus === 'subscribed' || (fileStatus === null && options.consent) ? 'subscribed' : 'none';
      if (status === 'unsubscribed') result.unsubscribed_kept++;
      // Agreement to texts only counts for a valid number in this same row.
      const { profile, created } = upsertProfile(app, brandId, data, { status, source, sms_consent: !!data.phone && (smsYes === null ? !!options.sms_consent : smsYes), sms_source: source, country: options.country });
      // A row that says this number opted out is an opt-out, including for someone already on file.
      if (smsStop) { if (data.phone) smsOptOutNumber(app, brandId, normPhone(data.phone, options.country), 'imported'); if (profile.phone) smsUnsubscribe(app, profile, 'imported as opted out'); }
      // "no" means they have not agreed: an agreement already on file ends, without the permanence of a STOP.
      else if (smsNo && ['subscribed', 'pending'].includes(profile.sms_status)) app.db.run(`UPDATE profiles SET sms_status = 'none', sms_consent_source = '', sms_consent_at = NULL WHERE id = ?`, profile.id);
      created ? result.created++ : result.updated++;
      if (fileStatus === 'blocked') { suppress(app, brandId, email, 'imported'); result.blocked++; }
      if (options.list_id && addToList(app, brandId, Number(options.list_id), profile.id, { source, trigger: !!options.trigger_flows })) result.added_to_list++;
  };
  const laterOptOut = () => {
    const si = mapping.indexOf('sms_consent');
    if (!consentCols.length && si < 0) return false;
    const word = (row, i) => (i >= 0 ? wordOf(row[i]) : '');
    const pi = mapping.indexOf('phone');
    const firstSeen = new Set(), phonesSeen = new Set();
    for (let r = 1; r < rows.length; r++) {
      const email = normEmail(rows[r][emailCol]);
      // A texting opt-out belongs to the number, so a STOP on a number an earlier row (any email) gave counts too.
      const phone = pi >= 0 ? normPhone(rows[r][pi], options.country) : '';
      if (phone && phonesSeen.has(phone) && SMS_OUT.test(word(rows[r], si))) return true;
      if (phone) phonesSeen.add(phone);
      if (!firstSeen.has(email)) { firstSeen.add(email); continue; }
      if (['blocked', 'unsubscribed'].includes(consentOf(rows[r])) || SMS_OUT.test(word(rows[r], si))) return true;
    }
    return false;
  };
  return { rows, result, row: row1, laterOptOut };
}

// One address per line (or a CSV with an email column): addresses that must never be mailed.
export function importSuppressions(app, brandId, text) {
  let n = 0;
  app.db.tx(() => {
    for (const row of parseCsv(text)) {
      const email = row.map(normEmail).find(validEmail);
      if (email) { suppress(app, brandId, email, 'imported'); n++; }
    }
  });
  return n;
}
