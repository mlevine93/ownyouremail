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
      const send = (p, variant = '') => enqueue(app, { brand_id: c.brand_id, profile_id: p.id, kind: 'campaign', channel: c.channel === 'sms' ? 'sms' : 'email', campaign_id: c.id, to_email: p.email, to_phone: c.channel === 'sms' ? p.phone : '', variant });
      const n = abGroupSize(c, eligible.length);
      if (n) {
        // An A/B subject test: a random group gets each subject, queued in turn so a slow send pace reaches both
        // alike. Everyone else is saved to get the winner; the measure is fixed now so a settings change cannot flip it.
        const order = eligible.map((p) => [Math.random(), p]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
        for (let i = 0; i < n; i++) { send(order[i], 'A'); send(order[n + i], 'B'); }
        const metric = db.get('SELECT track_opens FROM brands WHERE id = ?', c.brand_id)?.track_opens ? 'opened' : 'clicked';
        db.run(`UPDATE campaigns SET status = 'testing', started_at = ?, ab_metric = ?, ab_rest = ? WHERE id = ?`, now, metric, JSON.stringify(order.slice(2 * n).map((p) => p.id)), c.id);
        return;
      }
      for (const p of eligible) send(p);
      db.run(`UPDATE campaigns SET status = 'sending', started_at = ? WHERE id = ?`, now, c.id);
    });
  }
  for (const c of db.all(`SELECT * FROM campaigns WHERE status IN ('sending', 'testing')`)) {
    const left = db.get(`SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ? AND status IN ('queued','sending')`, c.id).n;
    // Stop a real email send early if it is bouncing or being reported as spam. One with nobody left is simply finished.
    if (left && c.approved_live && c.channel !== 'sms' && checkCampaign(app, c)) continue;
    // The wait starts once both test groups are out, so a slow pace cannot cut the second subject's time short.
    if (c.status === 'testing') { if (!left && now >= abDeadline(app, c)) pickWinner(app, c); continue; }
    if (!left) db.run(`UPDATE campaigns SET status = 'sent', finished_at = ? WHERE id = ?`, now, c.id);
  }
}

// How many people try each subject: ab_pct of the audience per subject, and at least 20 each, or there is no test
// (with fewer, one open decides the winner).
export const AB_MIN_GROUP = 20;
export function abGroupSize(c, total) {
  if (c.channel === 'sms' || !String(c.subject_b || '').trim() || !(c.ab_pct > 0)) return 0;
  const n = Math.floor(total * Math.min(c.ab_pct, 50) / 100);
  return n >= AB_MIN_GROUP ? n : 0;
}

// The winner has the higher open rate (click rate when opens are not tracked); a tie goes to the first subject.
// Then everyone else in the audience, as it is now, gets the winning subject.
function abResults(app, c) {
  const rows = app.db.all(`SELECT variant, SUM(status IN ('sent','dry')) AS sent, SUM(opened_at IS NOT NULL) AS opened, SUM(clicked_at IS NOT NULL) AS clicked
    FROM messages WHERE campaign_id = ? AND variant IN ('A','B') GROUP BY variant`, c.id);
  const out = { A: { sent: 0, opened: 0, clicked: 0 }, B: { sent: 0, opened: 0, clicked: 0 } };
  for (const r of rows) out[r.variant] = { sent: r.sent || 0, opened: r.opened || 0, clicked: r.clicked || 0 };
  return out;
}
// When the winner is picked: ab_hours after the last test email went out (or after a resume, if later).
export function abDeadline(app, c) {
  const last = app.db.get(`SELECT MAX(sent_at) AS t FROM messages WHERE campaign_id = ? AND variant IN ('A','B')`, c.id)?.t;
  return Math.max(Number(last || 0), Number(c.resumed_at || c.started_at || 0)) + c.ab_hours * 3600e3;
}
function pickWinner(app, c) {
  const { db } = app;
  const r = abResults(app, c);
  if (!r.A.sent && !r.B.sent) {
    // Nobody got either subject, so there is nothing to compare. Stop and let the owner look, rather than guess.
    db.run(`UPDATE campaigns SET status = 'paused', paused_reason = ? WHERE id = ? AND status = 'testing'`,
      'Subject test paused: none of the test emails went out, so there is no winner yet. Check the Outbox for why, fix it, then resume.', c.id);
    return;
  }
  const by = c.ab_metric === 'clicked' ? 'clicked' : 'opened';
  const rate = (v) => (r[v].sent ? r[v][by] / r[v].sent : 0);
  const winner = rate('B') > rate('A') ? 'B' : 'A';
  db.tx(() => {
    if (db.get('SELECT status FROM campaigns WHERE id = ?', c.id)?.status !== 'testing') return;
    // Only the people saved at the start, and only those still eligible now (anyone who unsubscribed is left out).
    const rest = new Set(JSON.parse(c.ab_rest || '[]'));
    const { eligible } = audienceProfiles(app, c.brand_id, c.audience, c.channel);
    // 'A+' / 'B+': the winner's subject, kept apart from the test groups in the results.
    for (const p of eligible.filter((x) => rest.has(x.id))) enqueue(app, { brand_id: c.brand_id, profile_id: p.id, kind: 'campaign', channel: 'email', campaign_id: c.id, to_email: p.email, variant: winner + '+' });
    db.run(`UPDATE campaigns SET status = 'sending', ab_winner = ? WHERE id = ?`, winner, c.id);
    db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', c.brand_id, 'campaign.ab_winner',
      `${c.name}: subject ${winner} won (${by} A ${r.A[by]}/${r.A.sent}, B ${r.B[by]}/${r.B.sent})`, app.now());
  });
}
export { abResults };

export function campaignStats(app, campaignId) {
  const s = app.db.get(
    `SELECT COUNT(*) AS total, SUM(status = 'sent') AS sent, SUM(status = 'dry') AS dry, SUM(status = 'queued') AS queued,
            SUM(status = 'skipped') AS skipped, SUM(status = 'failed') AS failed,
            SUM(opened_at IS NOT NULL) AS opened, SUM(clicked_at IS NOT NULL) AS clicked
       FROM messages WHERE campaign_id = ?`, campaignId);
  const c = app.db.get('SELECT * FROM campaigns WHERE id = ?', campaignId);
  const tested = c && app.db.get(`SELECT 1 AS x FROM messages WHERE campaign_id = ? AND variant = 'A' LIMIT 1`, c.id);
  // People saved for the winner who have not been queued yet (the test is running or paused before its winner).
  const holding = tested && !c.ab_winner && ['testing', 'paused'].includes(c.status);
  const busy = c && app.db.get(`SELECT 1 AS x FROM messages WHERE campaign_id = ? AND status IN ('queued','sending') LIMIT 1`, c.id);
  return { ...s, money: c ? campaignRevenue(app, c) : { revenue: 0, orders: 0, currency: '' }, ab: tested ? abResults(app, c) : null,
    ab_waiting: holding ? JSON.parse(c.ab_rest || '[]').length : 0, ab_until: c?.status === 'testing' && !busy ? abDeadline(app, c) : null };
}
