// What needs a person: email that has stopped going out, and backups that have stopped. Read by the health page, which
// anyone can open, so it says what is wrong in general words. Never a brand, an address or the service's own message.
import { lastBackupAt } from './backup.js';

const STUCK_AFTER = 15 * 60e3; // a refusal that clears itself sooner is not worth waking anyone
const BACKUP_LATE = 36 * 3600e3;

// Called when a brand's email has to wait because of the sending service or its setup, and when one gets through.
// Kept in memory: after a restart the next refused email starts the clock again.
export function noteStuck(app, brandId) { const s = (app._stuck ||= new Map()); if (!s.has(brandId)) s.set(brandId, app.now()); }
export function noteSent(app, brandId) { app._stuck?.delete(brandId); }

export function problems(app) {
  const now = app.now();
  const out = [];
  if (app.cfg.holdSending) out.push({ code: 'held', text: 'All sending is on hold (HOLD_SENDING=1).' });
  // Only while something is still waiting: mail that was cancelled is no longer stuck.
  const stuck = [...(app._stuck || [])].some(([id, since]) => now - since >= STUCK_AFTER && app.db.get(
    `SELECT 1 AS x FROM messages m JOIN brands b ON b.id = m.brand_id WHERE m.brand_id = ? AND b.live = 1 AND m.channel = 'email' AND m.status = 'queued'
       AND (m.reason LIKE 'waiting: %' OR m.reason LIKE 'will retry: %') LIMIT 1`, id));
  if (stuck) out.push({ code: 'sending_stuck', text: 'Email is waiting because the sending service is not taking it. The Outbox shows why.' });
  // Emails refused for good do not wait, they fail. The last three in a day all failing means nothing is getting out.
  // Confirmations and tests are left out: strangers can cause those by typing made-up addresses into a form.
  const failing = app.db.all('SELECT id FROM brands WHERE live = 1').some((b) => {
    const last = app.db.all(`SELECT status FROM messages WHERE brand_id = ? AND created_at >= ? AND channel = 'email' AND kind IN ('campaign', 'flow') AND attempts > 0 AND status IN ('sent', 'failed') ORDER BY created_at DESC, id DESC LIMIT 3`, b.id, now - 86400e3);
    return last.length === 3 && last.every((m) => m.status === 'failed');
  });
  if (failing) out.push({ code: 'sending_failing', text: 'The last few emails all failed to send. The Outbox shows why.' });
  if (app.db.get(`SELECT 1 AS x FROM brands WHERE live = 1 AND send_paused != '' LIMIT 1`)) out.push({ code: 'marketing_paused', text: 'Marketing email is paused after too many bounces or spam reports.' });
  if (app.db.get(`SELECT 1 AS x FROM campaigns c JOIN brands b ON b.id = c.brand_id WHERE c.status = 'paused' AND b.live = 1 LIMIT 1`)) out.push({ code: 'campaign_stopped', text: 'A campaign stopped itself and is waiting for someone to look.' });
  if (app.cfg.backupDaily === true && app.cfg.dataDir) {
    let last = null;
    try { last = lastBackupAt(app); } catch { /* an unreadable folder shows up as backupError */ }
    if (app.backupError || (last && now - last > BACKUP_LATE)) out.push({ code: 'backup_failed', text: 'The daily backup is not working.' });
  }
  return out;
}
