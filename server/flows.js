// Automations. A flow is a trigger plus a tree of steps: email, delay, split (yes / no branches).
// A run is one person's trip through one flow. Runs are advanced by the worker tick, so a restart loses nothing.
import { parse } from './db.js';
import { evaluate, cleanRules } from './rules.js';
import { enqueue, hasExited } from './sender.js';
import { rand } from './crypto.js';
import { cleanBlocks } from './render.js';
import { cleanSmsBody } from './sms.js';
import { flowRevenue } from './revenue.js';

const UNIT = { minutes: 60e3, hours: 3600e3, days: 86400e3, weeks: 604800e3 };
// Where a run waits out a final wait step. Real step ids are letters, digits, "_" and "-" only, so this can never be one.
const END_WAIT = ':end-wait';

// Locate a step anywhere in the tree and work out what comes after it.
export function findStep(steps, id, parentNext = null) {
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const next = i + 1 < steps.length ? steps[i + 1].id : parentNext;
    if (s.id === id) return { step: s, next };
    if (s.type === 'split') {
      const r = findStep(s.yes || [], id, next) || findStep(s.no || [], id, next);
      if (r) return r;
    }
  }
  return null;
}

export function walkSteps(steps, fn) {
  for (const s of steps || []) {
    fn(s);
    if (s.type === 'split') { walkSteps(s.yes, fn); walkSteps(s.no, fn); }
  }
}

// Which channels an automation uses, and whether a person can get marketing on at least one of them.
export function flowChannels(steps) {
  const set = new Set();
  walkSteps(steps, (s) => { if (s.type === 'email') set.add('email'); else if (s.type === 'sms') set.add('sms'); });
  return set;
}
export const canReceive = (profile, channels) =>
  (channels.has('email') && profile.status === 'subscribed') || (channels.has('sms') && ['subscribed', 'pending'].includes(profile.sms_status) && !!profile.phone);

// A per-email reply-to address: kept only when it looks like one address, so it can never add headers.
export const cleanReplyTo = (v) => { const e = String(v || '').trim().toLowerCase().slice(0, 254); return /^[^\s@<>",;]+@[^\s@<>",;]+\.[a-z]{2,}$/.test(e) ? e : ''; };

// Normalise whatever the editor sends so the engine never meets a malformed step.
export function cleanSteps(steps, depth = 0, seen = new Set()) {
  if (!Array.isArray(steps) || depth > 4) return [];
  return steps.slice(0, 40).map((s) => {
    let id = typeof s?.id === 'string' && /^[\w-]{4,40}$/.test(s.id) && !seen.has(s.id) ? s.id : 's_' + rand(6);
    seen.add(id);
    if (s?.type === 'delay') {
      return { id, type: 'delay', amount: Math.max(0, Math.min(10000, Number(s.amount) || 0)), unit: UNIT[s.unit] ? s.unit : 'days' };
    }
    if (s?.type === 'split') {
      return { id, type: 'split', label: String(s.label || '').slice(0, 120), rules: cleanRules(s.rules), yes: cleanSteps(s.yes, depth + 1, seen), no: cleanSteps(s.no, depth + 1, seen) };
    }
    if (s?.type === 'sms') return { id, type: 'sms', name: String(s.name || '').slice(0, 120), body: cleanSmsBody(s.body) };
    return {
      id, type: 'email', name: String(s?.name || '').slice(0, 120), from_name: String(s?.from_name || '').replace(/["\r\n<>]/g, '').trim().slice(0, 120),
      reply_to: cleanReplyTo(s?.reply_to),
      subject: String(s?.subject || '').slice(0, 300), preheader: String(s?.preheader || '').slice(0, 300),
      mode: s?.mode === 'html' ? 'html' : 'blocks', blocks: cleanBlocks(s?.blocks), html: String(s?.html || '').slice(0, 400000),
    };
  });
}

export function cleanTrigger(t) {
  if (t?.type === 'list_join') return { type: 'list_join', list_id: Number(t.list_id) || 0 };
  if (t?.type === 'event') return { type: 'event', event: String(t.event || '').trim().slice(0, 120), filter: cleanRules(t.filter) };
  return {};
}

// Called whenever a person joins a list or does something. Starts a run in each live flow that matches.
// Events that mean someone is still shopping. Email about them is marketing, whatever the automation is set to.
export const BACK_IN_STOCK = 'Back in Stock';
export const MARKETING_EVENTS = ['Started Checkout', 'Checkout Started', 'Added to Cart', 'Viewed Product', 'Active on Site', BACK_IN_STOCK];
// Someone who asked to hear when an item is back, with no marketing consent on file, still gets that alert (with its
// unsubscribe link). Only the first email of that one trip: the sender checks that part.
export const askedFor = (profile, ctx) => !!ctx?._asked && profile.status === 'none';
// "Order and account" email skips the unsubscribe link and reaches people who unsubscribed, so it may only answer something
// the person did as a customer. A sign-up or a shopping reminder is marketing, even in an automation saved before this rule.
export function isMarketing(flow) {
  if (flow.kind !== 'transactional') return true;
  const t = parse(flow.trigger_def, {});
  return t.type === 'list_join' || (t.type === 'event' && MARKETING_EVENTS.includes(t.event));
}

export function triggerFlows(app, brandId, profileId, trig) {
  const flows = app.db.all(`SELECT * FROM flows WHERE brand_id = ? AND status = 'live'`, brandId);
  if (!flows.length) return 0;
  const profile = app.db.get('SELECT * FROM profiles WHERE id = ? AND brand_id = ?', profileId, brandId);
  if (!profile) return 0;
  // A trip that starts in test mode stays a practice run: it must not carry on to real people once the brand goes live.
  const practice = !app.db.get('SELECT live FROM brands WHERE id = ?', brandId)?.live;
  let started = 0;
  // A request is for one alert: only the first automation it starts may email someone without consent.
  let asked = !!trig.asked && trig.name === BACK_IN_STOCK;
  for (const f of flows) {
    const t = parse(f.trigger_def, {});
    if (t.type !== trig.type) continue;
    if (t.type === 'event' && t.event !== trig.name) continue;
    if (t.type === 'list_join' && Number(t.list_id) !== Number(trig.list_id)) continue;
    const ctx = { event: trig.props || {} };
    if (asked) ctx._asked = 1;
    if (t.filter && !evaluate(app, profile, t.filter, ctx)) continue;
    // Marketing automations only take in people who can receive marketing, so a "once" run is never used up on someone it cannot email.
    const steps = parse(f.steps, []);
    if (isMarketing(f) && !canReceive(profile, flowChannels(steps)) && !(askedFor(profile, ctx) && flowChannels(steps).has('email'))) continue;
    // once: one trip ever. one_at_a_time: again only after the last trip ended. always: every trigger gets its own trip.
    if (f.reentry === 'once' && app.db.get('SELECT 1 AS x FROM flow_runs WHERE flow_id = ? AND profile_id = ?', f.id, profileId)) continue;
    if (f.reentry !== 'always' && app.db.get(`SELECT 1 AS x FROM flow_runs WHERE flow_id = ? AND profile_id = ? AND status = 'active'`, f.id, profileId)) continue;
    if (!steps.length) continue;
    const now = app.now();
    // Remember the newest event at the start, so "stop when they do X" only counts things that happen afterwards.
    ctx._eid = app.db.get('SELECT COALESCE(MAX(id), 0) AS id FROM events').id;
    if (practice) ctx._test = 1;
    app.db.run(
      `INSERT INTO flow_runs(flow_id, brand_id, profile_id, status, step_id, next_at, context, started_at) VALUES(?,?,?,'active',?,?,?,?)`,
      f.id, brandId, profileId, steps[0].id, now, JSON.stringify(ctx), now);
    if (ctx._asked) asked = false;
    started++;
  }
  return started;
}

function advance(app, run) {
  const { db } = app;
  const now = app.now();
  const flow = db.get('SELECT * FROM flows WHERE id = ?', run.flow_id);
  const profile = db.get('SELECT * FROM profiles WHERE id = ?', run.profile_id);
  const finish = (status, reason = '') =>
    db.run('UPDATE flow_runs SET status = ?, exit_reason = ?, finished_at = ?, step_id = NULL, next_at = NULL WHERE id = ?', status, reason, now, run.id);
  if (!flow || !profile) return finish('exited', 'flow or person no longer exists');
  const steps = parse(flow.steps, []);
  const ctx = parse(run.context, {});
  const channels = flowChannels(steps);
  // When this step was really due. After a long pause it can be weeks ago, which lets the sender drop it as stale.
  const due = Math.min(now, Number(run.next_at) || now);
  let stepId = run.step_id;
  for (let guard = 0; guard < 200; guard++) {
    if (!stepId || stepId === END_WAIT) return finish('done');
    if (flow.exit_event && hasExited(app, flow, run)) {
      return finish('exited', `did "${flow.exit_event}"`);
    }
    if (isMarketing(flow) && !canReceive(profile, channels) && !askedFor(profile, ctx)) return finish('exited', ['unsubscribed', 'bounced', 'complained'].includes(profile.status) ? profile.status : 'can no longer be reached');
    const found = findStep(steps, stepId);
    if (!found) return finish('exited', 'step was removed from the flow');
    const { step, next } = found;
    if (step.type === 'delay') {
      const ms = Math.max(0, Number(step.amount) || 0) * (UNIT[step.unit] || UNIT.days);
      // A wait at the very end keeps the person in until it is over, so "one at a time" really means a quiet spell.
      if (!next && !ms) return finish('done');
      db.run('UPDATE flow_runs SET step_id = ?, next_at = ? WHERE id = ?', next || END_WAIT, now + ms, run.id);
      return;
    }
    if (step.type === 'email') {
      enqueue(app, { brand_id: flow.brand_id, profile_id: profile.id, kind: 'flow', flow_id: flow.id, step_id: step.id, run_id: run.id, to_email: profile.email, send_after: due });
      stepId = next;
    } else if (step.type === 'sms') {
      enqueue(app, { brand_id: flow.brand_id, profile_id: profile.id, kind: 'flow', channel: 'sms', flow_id: flow.id, step_id: step.id, run_id: run.id, to_email: profile.email, to_phone: profile.phone, send_after: due });
      stepId = next;
    } else if (step.type === 'split') {
      const branch = evaluate(app, profile, step.rules, ctx) ? step.yes : step.no;
      stepId = branch?.length ? branch[0].id : next;
    } else {
      stepId = next;
    }
  }
  return finish('exited', 'flow is too long or loops');
}

// Move every due run forward. Runs in paused or draft flows simply wait; they resume when the flow goes live again.
export function tickFlows(app, limit = 300) {
  const runs = app.db.all(
    `SELECT r.* FROM flow_runs r JOIN flows f ON f.id = r.flow_id
      WHERE r.status = 'active' AND r.next_at <= ? AND f.status = 'live' ORDER BY r.next_at LIMIT ?`, app.now(), limit);
  for (const run of runs) {
    try {
      app.db.tx(() => advance(app, run));
    } catch (e) {
      app.log('flow run failed', run.id, e.message);
      app.db.run('UPDATE flow_runs SET next_at = ? WHERE id = ?', app.now() + 5 * 60e3, run.id);
    }
  }
  return runs.length;
}

// Per-step counts for the flow editor.
export function flowStats(app, flow) {
  const rows = app.db.all(
    `SELECT step_id,
            SUM(status IN ('sent','dry')) AS sent, SUM(status = 'dry') AS dry, SUM(status = 'queued') AS queued,
            SUM(status = 'skipped') AS skipped, SUM(status = 'failed') AS failed,
            SUM(opened_at IS NOT NULL) AS opened, SUM(clicked_at IS NOT NULL) AS clicked
       FROM messages WHERE flow_id = ? GROUP BY step_id`, flow.id);
  const waiting = app.db.all(`SELECT step_id, COUNT(*) AS n FROM flow_runs WHERE flow_id = ? AND status = 'active' GROUP BY step_id`, flow.id);
  const runs = app.db.get(
    `SELECT COUNT(*) AS total, SUM(status = 'active') AS active, SUM(status = 'done') AS done, SUM(status = 'exited') AS exited FROM flow_runs WHERE flow_id = ?`, flow.id);
  return { steps: Object.fromEntries(rows.map((r) => [r.step_id, r])), waiting: Object.fromEntries(waiting.map((w) => [w.step_id, w.n])), runs, money: flowRevenue(app, flow) };
}
