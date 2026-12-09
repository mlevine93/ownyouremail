// The circuit breaker: when too many emails bounce or get marked as spam, marketing mail stops until someone looks.
// Mailbox providers judge a sender by these two numbers. Gmail asks senders to keep spam reports under 0.1%, and a
// list where more than 2% of addresses no longer exist is a list that was bought, scraped or left to go stale.
// Order and account emails (receipts, sign-up confirmations, tests) keep going: they are expected, and pausing them
// would hurt the shop's own customers. Text messages are not affected.

export const BREAKER = {
  hardBounceRate: 0.02, minBounces: 3,
  complaintRate: 0.001, minComplaints: 2,
  minSent: 100, // fewer emails than this are too few to judge: one typo would be 1%
  days: 30,
};

// Real sends only: confirmation and test emails can be triggered by strangers typing made-up addresses into a form.
// An email your own mail server refused because the mailbox does not exist is counted as sent and bounced, and stays
// counted whatever happens to it later.
const REAL = `m.channel = 'email' AND m.kind NOT IN ('confirm', 'test')
  AND (m.status = 'sent' OR EXISTS (SELECT 1 FROM message_events x WHERE x.message_id = m.id AND x.type = 'bounce'))`;

// Hard bounces and spam reports among `sent` emails -> null, or the plain-words reason to stop.
export function verdict({ sent, bounces, complaints }, what = 'emails') {
  if (sent < BREAKER.minSent) return null;
  if (bounces >= BREAKER.minBounces && bounces / sent > BREAKER.hardBounceRate) {
    return `Marketing email is paused: ${bounces} of the last ${sent} ${what} went to addresses that do not exist (${pct(bounces / sent)}; the limit is ${pct(BREAKER.hardBounceRate)}). Remove old or mistyped addresses before you resume.`;
  }
  if (complaints >= BREAKER.minComplaints && complaints / sent > BREAKER.complaintRate) {
    return `Marketing email is paused: ${complaints} people marked ${what === 'emails' ? 'your emails' : 'this campaign'} as spam, out of ${sent} sent (${pct(complaints / sent)}; the limit is ${pct(BREAKER.complaintRate)}). Check who is on the list and that they asked to hear from you before you resume.`;
  }
  return null;
}
const pct = (x) => `${(x * 100).toFixed(x < 0.01 ? 2 : 1)}%`;

// The brand's numbers over the last 30 days, or since its last resume, whichever is shorter.
export function brandNumbers(app, brand) {
  const since = Math.max(app.now() - BREAKER.days * 86400e3, Number(brand.health_cleared_at) || 0);
  const sent = app.db.get(`SELECT COUNT(*) AS n FROM messages m WHERE m.brand_id = ? AND ${REAL} AND m.sent_at >= ?`, brand.id, since).n;
  const ev = app.db.get(`SELECT COUNT(DISTINCT CASE WHEN e.type = 'bounce' THEN e.message_id END) AS b, COUNT(DISTINCT CASE WHEN e.type = 'complaint' THEN e.message_id END) AS c
    FROM message_events e JOIN messages m ON m.id = e.message_id
    WHERE e.brand_id = ? AND e.type IN ('bounce', 'complaint') AND m.brand_id = ? AND ${REAL} AND m.sent_at >= ?`, brand.id, brand.id, since);
  return { sent, bounces: Number(ev.b) || 0, complaints: Number(ev.c) || 0, since };
}

// One campaign's numbers since it started (or since it was last resumed).
export function campaignNumbers(app, c) {
  const since = Number(c.resumed_at) || 0;
  const sent = app.db.get(`SELECT COUNT(*) AS n FROM messages m WHERE m.campaign_id = ? AND ${REAL} AND m.sent_at >= ?`, c.id, since).n;
  const ev = app.db.get(`SELECT COUNT(DISTINCT CASE WHEN e.type = 'bounce' THEN e.message_id END) AS b, COUNT(DISTINCT CASE WHEN e.type = 'complaint' THEN e.message_id END) AS c
    FROM message_events e JOIN messages m ON m.id = e.message_id
    WHERE m.campaign_id = ? AND e.type IN ('bounce', 'complaint') AND ${REAL} AND m.sent_at >= ?`, c.id, since);
  return { sent, bounces: Number(ev.b) || 0, complaints: Number(ev.c) || 0 };
}

// Work out a verdict, remembering an all-clear for up to a minute so a big send does not count the history for every
// email. An all-clear is only remembered while the numbers are far from the line: once there are enough bounces or
// reports to matter, every send is judged afresh, so the email that tips it over is the last one out.
function judge(app, key, numbers, what) {
  const cache = (app._breaker ||= new Map());
  const hit = cache.get(key);
  if (hit && app.now() - hit.at < 60e3) return null;
  const n = numbers();
  const why = verdict(n, what);
  const far = n.bounces < BREAKER.minBounces && n.complaints < BREAKER.minComplaints;
  if (!why && far) cache.set(key, { at: app.now() }); else cache.delete(key);
  return why;
}

// Is this brand's marketing mail stopped? A pause sticks until someone resumes it; it never lifts on its own.
export function brandPaused(app, brand) {
  if (brand.send_paused) return brand.send_paused;
  const why = judge(app, 'b' + brand.id, () => brandNumbers(app, brand));
  if (why) tripBrand(app, brand.id, why);
  return why;
}

// A new bounce or spam report: forget the remembered numbers and judge again now, both the brand and the campaign the
// email belonged to, so a limit crossed after the queue has drained still stops the next send.
export function onReport(app, brandId, campaignId = null) {
  app._breaker?.delete('b' + brandId);
  const brand = app.db.get('SELECT * FROM brands WHERE id = ?', brandId);
  if (brand) brandPaused(app, brand);
  if (campaignId) {
    app._breaker?.delete('c' + campaignId);
    const c = app.db.get(`SELECT * FROM campaigns WHERE id = ? AND status IN ('sending', 'testing') AND approved_live = 1 AND channel != 'sms'`, campaignId);
    if (c) checkCampaign(app, c);
  }
}

function tripBrand(app, brandId, why) {
  const r = app.db.run(`UPDATE brands SET send_paused = ?, send_paused_at = ? WHERE id = ? AND send_paused = ''`, why, app.now(), brandId);
  if (Number(r.changes)) {
    app.db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', brandId, 'sending.paused', why, app.now());
    app.log('sending paused for brand', brandId, why);
  }
}

// Called by the campaign worker for every campaign that is sending for real: stops a bad send early, before the
// whole list gets it, and holds everyone not yet sent to.
export function checkCampaign(app, c) {
  const why = judge(app, 'c' + c.id, () => campaignNumbers(app, c), 'emails in this campaign');
  if (!why) return null;
  const r = app.db.run(`UPDATE campaigns SET status = 'paused', paused_reason = ? WHERE id = ? AND status IN ('sending', 'testing')`, why, c.id);
  if (Number(r.changes)) {
    app.db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', c.brand_id, 'campaign.paused', `${c.name}: ${why}`, app.now());
    app.log('campaign paused', c.id, why);
  }
  return why;
}

export function resumeBrand(app, brandId) {
  app.db.run(`UPDATE brands SET send_paused = '', send_paused_at = NULL, health_cleared_at = ? WHERE id = ?`, app.now(), brandId);
  app._breaker?.delete('b' + brandId);
  // An automation email held for more than a day has gone stale (a cart reminder a week late): it is dropped, not sent.
  app.db.run(`UPDATE messages SET status = 'skipped', reason = 'held too long while sending was paused' WHERE brand_id = ? AND status = 'queued' AND flow_id IS NOT NULL
    AND reason LIKE 'waiting: Marketing email is paused%' AND created_at < ?`, brandId, app.now() - 86400e3);
  // The rest of the mail held by the pause goes on the next tick instead of waiting out its hold.
  app.db.run(`UPDATE messages SET send_after = ?, reason = '' WHERE brand_id = ? AND status = 'queued' AND reason LIKE 'waiting: Marketing email is paused%'`, app.now(), brandId);
}

// Where this brand's bounce and spam reports come from, so the owner knows whether the breaker can see anything.
//   on:      bounces and spam reports both arrive
//   partial: bounces are seen when the mail server refuses an address, but spam reports never arrive
//   off:     nothing arrives, so the breaker is blind
export function reportsStatus(app, brand, cfg) {
  if (brand.provider === 'managed') return app.cfg.managed?.webhookSecret ? 'on' : 'off';
  if (brand.provider === 'resend') return cfg.webhook_secret ? 'on' : 'off';
  if (brand.provider === 'smtp') return 'partial';
  return null;
}
