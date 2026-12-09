// One-off sends to lists and segments. A campaign only goes out after an explicit approve step.
import { parse } from './db.js';
import { matchProfiles } from './rules.js';
import { enqueue } from './sender.js';
import { checkCampaign } from './breaker.js';
import { campaignRevenue } from './revenue.js';

export function cleanAudience(a) {
  const ids = (v, max = 50) => (Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, max) : []);
  const days = Math.floor(Number(a?.joined_days));
  return {
    all: !!a?.all, lists: ids(a?.lists), segments: ids(a?.segments), exclude_lists: ids(a?.exclude_lists), exclude_segments: ids(a?.exclude_segments),
    // Hand-picked people, and everyone who joined in the last N days.
    people: ids(a?.people, 500), joined_days: days >= 1 && days <= 365 ? days : 0,
    // Email only: skip people who have stopped opening (see unengagedIds).
    skip_unengaged: a?.skip_unengaged === true,
  };
}

// Who would get this campaign right now. Only people with marketing consent, never suppressed addresses.
export function audienceProfiles(app, brandId, audienceJson, channel = 'email') {
  const a = cleanAudience(typeof audienceJson === 'string' ? parse(audienceJson, {}) : audienceJson);
  const { db } = app;
  const pick = new Map();
  const add = (rows) => { for (const p of rows) pick.set(p.id, p); };
  if (a.all) add(db.all('SELECT * FROM profiles WHERE brand_id = ?', brandId));
  for (const id of a.lists) {
    add(db.all('SELECT p.* FROM profiles p JOIN list_members m ON m.profile_id = p.id JOIN lists l ON l.id = m.list_id WHERE l.id = ? AND l.brand_id = ?', id, brandId));
  }
  for (const id of a.segments) {
    const s = db.get('SELECT * FROM segments WHERE id = ? AND brand_id = ?', id, brandId);
    if (s) add(matchProfiles(app, brandId, parse(s.rules, {})));
  }
  for (let i = 0; i < a.people.length; i += 400) {
    const chunk = a.people.slice(i, i + 400);
    add(db.all(`SELECT * FROM profiles WHERE brand_id = ? AND id IN (${chunk.map(() => '?').join(',')})`, brandId, ...chunk));
  }
  if (a.joined_days) add(db.all('SELECT * FROM profiles WHERE brand_id = ? AND created_at >= ?', brandId, app.now() - a.joined_days * 86400e3));
  for (const id of a.exclude_lists) {
    for (const r of db.all('SELECT m.profile_id FROM list_members m JOIN lists l ON l.id = m.list_id WHERE l.id = ? AND l.brand_id = ?', id, brandId)) pick.delete(r.profile_id);
  }
  for (const id of a.exclude_segments) {
    const s = db.get('SELECT * FROM segments WHERE id = ? AND brand_id = ?', id, brandId);
    if (s) for (const p of matchProfiles(app, brandId, parse(s.rules, {}))) pick.delete(p.id);
  }
  // People picked by name are never taken out by "leave some people out": picking them is the more specific choice.
  for (let i = 0; i < a.people.length; i += 400) {
    const chunk = a.people.slice(i, i + 400);
    add(db.all(`SELECT * FROM profiles WHERE brand_id = ? AND id IN (${chunk.map(() => '?').join(',')})`, brandId, ...chunk));
  }
  const suppressed = new Set(db.all('SELECT email FROM suppressions WHERE brand_id = ?', brandId).map((r) => r.email));
  const all = [...pick.values()];
  const phones = new Set();
  let eligible = channel === 'sms'
    // Two people on file with the same number still get one text between them.
    ? all.filter((p) => p.sms_status === 'subscribed' && !!p.phone && !phones.has(p.phone) && phones.add(p.phone))
    : all.filter((p) => p.status === 'subscribed' && !suppressed.has(p.email));
  // Leaving out people who never open. Ones picked by name are kept: picking them is the more specific choice.
  let skipped = 0;
  let unengagedLeftOut = false;
  if (channel !== 'sms' && a.skip_unengaged) {
    const brand = db.get('SELECT id, track_opens, track_clicks, tracking_since FROM brands WHERE id = ?', brandId);
    if (brand && canJudgeEngagement(brand)) {
      unengagedLeftOut = true;
      const quiet = unengagedIds(app, brand);
      const named = new Set(a.people);
      const kept = eligible.filter((p) => !quiet.has(p.id) || named.has(p.id));
      skipped = eligible.length - kept.length;
      eligible = kept;
    }
  }
  return { eligible, total: all.length, left_out: all.length - eligible.length, unengaged: skipped, unengaged_left_out: unengagedLeftOut };
}

// Someone counts as not engaging when they joined over 30 days ago, were sent at least 5 emails in the last
// 120 days, and opened or clicked none of them. Only emails sent while tracking was on count.
export const UNENGAGED = { days: 120, minEmails: 5, graceDays: 30 };

// Opens and clicks are only recorded when tracking is on. With both off, everyone would look unengaged.
export const canJudgeEngagement = (brand) => !!(brand.track_opens || brand.track_clicks);

export function unengagedIds(app, brand) {
  if (!canJudgeEngagement(brand)) return new Set();
  const now = app.now();
  const rows = app.db.all(
    `SELECT m.profile_id AS id FROM messages m JOIN profiles p ON p.id = m.profile_id
      WHERE m.brand_id = ? AND m.channel = 'email' AND m.kind IN ('campaign', 'flow') AND m.status = 'sent' AND m.sent_at >= ? AND p.created_at < ?
      GROUP BY m.profile_id
     HAVING COUNT(*) >= ? AND SUM(m.opened_at IS NOT NULL OR m.clicked_at IS NOT NULL) = 0`,
    brand.id, Math.max(now - UNENGAGED.days * 86400e3, Number(brand.tracking_since) || 0), now - UNENGAGED.graceDays * 86400e3, UNENGAGED.minEmails);
  return new Set(rows.map((r) => r.id));
}

// Turn approved, due campaigns into queued messages, and close out the ones that have finished.
export function tickCampaigns(app) {
  const { db } = app;
  const now = app.now();
  for (const c of db.all(`SELECT * FROM campaigns WHERE status = 'scheduled' AND approved_at IS NOT NULL AND scheduled_at <= ?`, now)) {
    const brand = db.get('SELECT live FROM brands WHERE id = ?', c.brand_id);
    if (!brand || !!brand.live !== !!c.approved_live) {
      // It was approved as a test run and the brand has since gone live (or the reverse). That needs a fresh look.
      db.run(`UPDATE campaigns SET status = 'draft', approved_at = NULL, scheduled_at = NULL WHERE id = ?`, c.id);
      db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', c.brand_id, 'campaign.unapproved', `${c.name}: the brand switched between test mode and live after approval`, now);
      continue;
    }
    db.tx(() => {
      const { eligible } = audienceProfiles(app, c.brand_id, c.audience, c.channel);
      for (const p of eligible) enqueue(app, { brand_id: c.brand_id, profile_id: p.id, kind: 'campaign', channel: c.channel === 'sms' ? 'sms' : 'email', campaign_id: c.id, to_email: p.email, to_phone: c.channel === 'sms' ? p.phone : '' });
      db.run(`UPDATE campaigns SET status = 'sending', started_at = ? WHERE id = ?`, now, c.id);
    });
  }
  for (const c of db.all(`SELECT * FROM campaigns WHERE status = 'sending'`)) {
    const left = db.get(`SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ? AND status IN ('queued','sending')`, c.id).n;
    // Stop a real email send early if it is bouncing or being reported as spam. One with nobody left is simply finished.
    if (left && c.approved_live && c.channel !== 'sms' && checkCampaign(app, c)) continue;
    if (!left) db.run(`UPDATE campaigns SET status = 'sent', finished_at = ? WHERE id = ?`, now, c.id);
  }
}

export function campaignStats(app, campaignId) {
  const s = app.db.get(
    `SELECT COUNT(*) AS total, SUM(status = 'sent') AS sent, SUM(status = 'dry') AS dry, SUM(status = 'queued') AS queued,
            SUM(status = 'skipped') AS skipped, SUM(status = 'failed') AS failed,
            SUM(opened_at IS NOT NULL) AS opened, SUM(clicked_at IS NOT NULL) AS clicked
       FROM messages WHERE campaign_id = ?`, campaignId);
  const c = app.db.get('SELECT id, brand_id FROM campaigns WHERE id = ?', campaignId);
  return { ...s, money: c ? campaignRevenue(app, c) : { revenue: 0, orders: 0, currency: '' } };
}
