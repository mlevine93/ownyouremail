// Money made per email. An order ("Placed Order" with a value) is credited to the last campaign or automation
// email the buyer opened or clicked in the 5 days before buying, the same rule Klaviyo uses by default.
// Practice-run (test mode) and test emails never earn credit. Each order is credited once, when it is recorded,
// and the credit is kept: it does not change when old open and click records are cleared after a year.
// Opens and clicks in the first 2 minutes after sending do not earn credit: mail security scanners follow links and
// Apple Mail loads images as the email arrives, usually before a person has seen it. They still show in open and click counts.
export const WINDOW_DAYS = 5;
const WINDOW_MS = WINDOW_DAYS * 86400000;
export const SCANNER_MS = 120000;

// Shared with the database migration that credits orders recorded before this existed.
export const CREDIT_SELECT = `
  SELECT o.id, o.brand_id, t.message_id, m.campaign_id, m.flow_id, m.step_id, o.value,
         COALESCE(json_extract(o.props, '$.currency'), ''), t.type, o.ts
    FROM events o
    JOIN message_events t ON t.id = (
      SELECT me.id FROM message_events me JOIN messages mm ON mm.id = me.message_id
       WHERE mm.profile_id = o.profile_id AND mm.brand_id = o.brand_id AND mm.status = 'sent'
         AND mm.kind IN ('campaign', 'flow') AND mm.channel = 'email'
         AND me.type IN ('open', 'click') AND me.ts <= o.ts AND me.ts >= o.ts - ${WINDOW_MS}
         AND me.ts >= COALESCE(mm.sent_at, 0) + ${SCANNER_MS}
       ORDER BY me.ts DESC, me.id DESC LIMIT 1)
    JOIN messages m ON m.id = t.message_id
   WHERE o.name = 'Placed Order' AND o.value > 0`;

const INSERT = `INSERT OR IGNORE INTO order_credits(event_id, brand_id, message_id, campaign_id, flow_id, step_id, value, currency, touch, ts)`;

// Called when an order is recorded. Returns true when an email got the credit.
export function creditOrder(app, eventId) {
  return Number(app.db.run(`${INSERT} ${CREDIT_SELECT} AND o.id = ?`, eventId).changes) > 0;
}

// The currency of the orders being added up: the one they share, 'mixed' when they differ, '' when unknown.
const oneCurrency = (rows) => {
  const set = new Set(rows.map((r) => r.c || ''));
  return set.size > 1 ? 'mixed' : [...set][0] || '';
};
const credited = (app, where, ...args) => oneCurrency(app.db.all(`SELECT DISTINCT currency AS c FROM order_credits WHERE ${where}`, ...args));

const sums = (row) => ({ revenue: Math.round((row?.revenue || 0) * 100) / 100, orders: row?.orders || 0 });

export function campaignRevenue(app, campaign) {
  return { ...sums(app.db.get('SELECT SUM(value) AS revenue, COUNT(*) AS orders FROM order_credits WHERE campaign_id = ?', campaign.id)),
    currency: credited(app, 'campaign_id = ?', campaign.id) };
}

export function flowRevenue(app, flow) {
  const steps = app.db.all('SELECT step_id, SUM(value) AS revenue, COUNT(*) AS orders FROM order_credits WHERE flow_id = ? GROUP BY step_id', flow.id);
  const total = steps.reduce((a, s) => ({ revenue: a.revenue + (s.revenue || 0), orders: a.orders + s.orders }), { revenue: 0, orders: 0 });
  return { ...sums(total), currency: credited(app, 'flow_id = ?', flow.id),
    steps: Object.fromEntries(steps.map((s) => [s.step_id, { ...sums(s), currency: credited(app, 'flow_id = ? AND step_id IS ?', flow.id, s.step_id) }])) };
}

// Orders since a time: all of them, and the part credited to email.
export function brandRevenue(app, brandId, since) {
  const all = app.db.get(`SELECT SUM(value) AS revenue, COUNT(*) AS orders FROM events WHERE brand_id = ? AND name = 'Placed Order' AND value > 0 AND ts >= ?`, brandId, since);
  const email = app.db.get('SELECT SUM(value) AS revenue, COUNT(*) AS orders FROM order_credits WHERE brand_id = ? AND ts >= ?', brandId, since);
  const allCur = oneCurrency(app.db.all(`SELECT DISTINCT COALESCE(json_extract(props, '$.currency'), '') AS c FROM events
    WHERE brand_id = ? AND name = 'Placed Order' AND value > 0 AND ts >= ?`, brandId, since));
  const emailCur = credited(app, 'brand_id = ? AND ts >= ?', brandId, since);
  return { email: { ...sums(email), currency: emailCur }, all: { ...sums(all), currency: allCur }, currency: emailCur };
}
