// One rule engine, used by segments, flow trigger filters and flow splits.
// rules = { match: 'all' | 'any', conditions: [ ... ] }
//   { type: 'prop',  field: 'email' | 'first_name' | 'last_name' | 'status' | 'created_at' | 'props.<key>' | 'event.<key>', op, value }
//   { type: 'list',  op: 'in' | 'not_in', list_id }
//   { type: 'event', name, op: 'at_least' | 'at_most' | 'never', count, days }   (days 0 = all time)
import { parse } from './db.js';

const DAY = 86400e3;

const toTime = (v) => {
  if (v == null || v === '') return NaN;
  if (typeof v === 'number') return v;
  const n = Number(v);
  return Number.isFinite(n) && String(v).trim() !== '' ? n : Date.parse(String(v));
};

export function compare(v, op, value, now) {
  const s = v == null ? '' : String(v).trim().toLowerCase();
  const t = value == null ? '' : String(value).trim().toLowerCase();
  switch (op) {
    case 'eq': return s === t;
    case 'neq': return s !== t;
    case 'contains': return t !== '' && s.includes(t);
    case 'not_contains': return t === '' || !s.includes(t);
    case 'starts': return t !== '' && s.startsWith(t);
    case 'ends': return t !== '' && s.endsWith(t);
    case 'set': return s !== '';
    case 'unset': return s === '';
    case 'gt': return s !== '' && Number(v) > Number(value);
    case 'gte': return s !== '' && Number(v) >= Number(value);
    case 'lt': return s !== '' && Number(v) < Number(value);
    case 'lte': return s !== '' && Number(v) <= Number(value);
    case 'in_last_days': { const ts = toTime(v); return Number.isFinite(ts) && ts >= now - Number(value) * DAY && ts <= now; }
    case 'not_in_last_days': { const ts = toTime(v); return !Number.isFinite(ts) || ts < now - Number(value) * DAY; }
    default: return false;
  }
}

function fieldValue(profile, field, ctx) {
  const f = String(field || '');
  if (f.startsWith('props.')) {
    const props = typeof profile.props === 'string' ? parse(profile.props, {}) : profile.props || {};
    return props[f.slice(6)];
  }
  if (f.startsWith('event.')) return ctx?.event?.[f.slice(6)];
  if (['email', 'first_name', 'last_name', 'status', 'created_at', 'consent_source'].includes(f)) return profile[f];
  return undefined;
}

function test(app, profile, c, ctx) {
  const now = app.now();
  const pre = ctx?.pre?.get(c);
  if (c.type === 'list') {
    const inList = pre ? pre.has(profile.id) : !!app.db.get('SELECT 1 AS x FROM list_members WHERE list_id = ? AND profile_id = ?', Number(c.list_id) || 0, profile.id);
    return c.op === 'not_in' ? !inList : inList;
  }
  if (c.type === 'event') {
    const since = Number(c.days) > 0 ? now - Number(c.days) * DAY : 0;
    const n = pre ? pre.get(profile.id) || 0 : app.db.get('SELECT COUNT(*) AS n FROM events WHERE profile_id = ? AND name = ? AND ts >= ?', profile.id, String(c.name || ''), since).n;
    const count = Math.max(0, Number(c.count) || 0);
    if (c.op === 'never') return n === 0;
    if (c.op === 'at_most') return n <= count;
    return n >= Math.max(1, count);
  }
  return compare(fieldValue(profile, c.field, ctx), c.op, c.value, now);
}

export function evaluate(app, profile, rules, ctx = {}) {
  const conditions = rules?.conditions || [];
  if (!conditions.length) return true;
  return rules.match === 'any'
    ? conditions.some((c) => test(app, profile, c, ctx))
    : conditions.every((c) => test(app, profile, c, ctx));
}

// Every profile of a brand that matches. List and event conditions are looked up once for the whole brand
// (one query per condition) instead of once per person, so a big list costs a few queries, not one per person.
export function matchProfiles(app, brandId, rules) {
  const { db } = app;
  const now = app.now();
  const pre = new Map();
  for (const c of rules?.conditions || []) {
    if (c.type === 'list') {
      pre.set(c, new Set(db.all('SELECT m.profile_id AS id FROM list_members m JOIN profiles p ON p.id = m.profile_id WHERE m.list_id = ? AND p.brand_id = ?', Number(c.list_id) || 0, brandId).map((r) => r.id)));
    } else if (c.type === 'event') {
      const since = Number(c.days) > 0 ? now - Number(c.days) * DAY : 0;
      pre.set(c, new Map(db.all('SELECT e.profile_id AS id, COUNT(*) AS n FROM events e JOIN profiles p ON p.id = e.profile_id WHERE p.brand_id = ? AND e.name = ? AND e.ts >= ? GROUP BY e.profile_id', brandId, String(c.name || ''), since).map((r) => [r.id, r.n])));
    }
  }
  const out = [];
  for (const p of db.all('SELECT * FROM profiles WHERE brand_id = ? ORDER BY id', brandId)) {
    if (evaluate(app, p, rules, { pre })) out.push(p);
  }
  return out;
}

export function cleanRules(rules) {
  const r = rules && typeof rules === 'object' ? rules : {};
  const conditions = (Array.isArray(r.conditions) ? r.conditions : []).slice(0, 25).map((c) => {
    if (c?.type === 'list') return { type: 'list', op: c.op === 'not_in' ? 'not_in' : 'in', list_id: Number(c.list_id) || 0 };
    if (c?.type === 'event') {
      return {
        type: 'event', name: String(c.name || '').slice(0, 120),
        op: ['at_least', 'at_most', 'never'].includes(c.op) ? c.op : 'at_least',
        count: Math.max(0, Math.min(100000, Number(c.count) || 0)), days: Math.max(0, Math.min(3650, Number(c.days) || 0)),
      };
    }
    return { type: 'prop', field: String(c?.field || 'email').slice(0, 120), op: String(c?.op || 'eq').slice(0, 20), value: String(c?.value ?? '').slice(0, 300) };
  });
  return { match: r.match === 'any' ? 'any' : 'all', conditions };
}
