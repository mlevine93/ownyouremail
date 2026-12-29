// The campaign limit: campaigns stop for the day (or month) once the whole copy has sent this many emails, so a big send
// cannot use up a sending plan that everyday email (welcomes, receipts, tests) and other apps on the same account need.
// Off until the owner sets it in Settings. Days and months are UTC, as Resend counts them.
import { monthStart, nextMonthStart } from './managed.js';

const DAY = 86400e3;
const KEY = 'campaign_limits';
const dayStart = (now) => Math.floor(now / DAY) * DAY;
const whole = (v) => Math.max(0, Math.min(1e7, Math.floor(Number(v) || 0)));

export function campaignLimits(app) {
  let v = {};
  try { v = JSON.parse(app.db.get('SELECT value FROM settings WHERE key = ?', KEY)?.value || '{}') || {}; } catch { /* reads as off */ }
  return { daily: whole(v.daily), monthly: whole(v.monthly) };
}
export function saveCampaignLimits(app, v) {
  const next = { daily: whole(v?.daily), monthly: whole(v?.monthly) };
  app.db.run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', KEY, JSON.stringify(next));
  return next;
}

// What the sending service says the account has used, other apps included. Kept in memory: the next send reports it again.
export function noteUsage(app, usage) {
  if (!usage) return;
  const at = app.now();
  if (usage.day != null) app._usedDay = { at, n: usage.day };
  if (usage.month != null) app._usedMonth = { at, n: usage.month };
}

// Every email this copy sent, all brands, all kinds; or the service's own count when that is higher.
// shortcut: one total even if brands use separate sending accounts, which can only hold campaigns back too early.
export function emailsUsed(app) {
  const now = app.now();
  const count = (since) => app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE channel = 'email' AND ((status = 'sent' AND sent_at >= ?) OR status = 'sending')`, since).n;
  const reported = (r, since) => (r && r.at >= since ? r.n : 0);
  return { day: Math.max(count(dayStart(now)), reported(app._usedDay, dayStart(now))), month: Math.max(count(monthStart(now)), reported(app._usedMonth, monthStart(now))) };
}

// null when campaigns may send now, or { until, reason }.
export function campaignWait(app) {
  const { daily, monthly } = campaignLimits(app);
  if (!daily && !monthly) return null;
  const used = emailsUsed(app);
  const say = (limit, span) => `Campaigns stop at ${limit.toLocaleString('en-US')} emails a ${span} across all brands, to leave room for everyday email.`;
  if (monthly && used.month >= monthly) return { until: nextMonthStart(app.now()), reason: say(monthly, 'month') };
  if (daily && used.day >= daily) return { until: dayStart(app.now()) + DAY, reason: say(daily, 'day') };
  return null;
}

// How many days a campaign to `people` needs from `start`, counting today: 1 means it can finish the same day.
// Mail already waiting from other campaigns goes first. Other email uses the same room, so this is the soonest.
export function campaignDays(app, people, start = app.now()) {
  const { daily, monthly } = campaignLimits(app);
  if (!daily && !monthly) return 1;
  const used = emailsUsed(app);
  let left = people + app.db.get(`SELECT COUNT(*) AS n FROM messages m JOIN brands b ON b.id = m.brand_id WHERE m.status = 'queued' AND m.channel = 'email' AND m.campaign_id IS NOT NULL AND b.live = 1`).n;
  let day = dayStart(start);
  const today = dayStart(app.now());
  let month = monthStart(day);
  let monthRoom = monthly ? monthly - (month === monthStart(today) ? used.month : 0) : Infinity;
  for (let n = 1; n <= 3650; n++, day += DAY) {
    if (monthStart(day) !== month) { month = monthStart(day); monthRoom = monthly || Infinity; }
    const send = Math.max(0, Math.min(left, monthRoom, daily ? daily - (day === today ? used.day : 0) : Infinity));
    left -= send; monthRoom -= send;
    if (left <= 0) return n;
  }
  return 3650;
}
