// Included sending: the install's own Resend account sends for every brand that chooses it, so a hosted customer never
// needs a Resend account of their own. Each brand still sends only from its own verified domain.
// Nothing here exists unless MANAGED_RESEND_KEY is set; a self-hosted copy behaves exactly as before.
import crypto from 'node:crypto';

export const managedOn = (app) => !!app.cfg.managed?.key;
// Needs the webhook too: without bounce and spam reports the shared domain could not protect itself.
export const sharedOn = (app) => managedOn(app) && !!app.cfg.managed.sharedDomain && !!app.cfg.managed.webhookSecret;
// Every brand on the shared domain gets its own address, made from its slug (unique, lowercase letters, digits and dashes).
export const sharedAddress = (app, slug) => `${String(slug || '').toLowerCase()}@${app.cfg.managed.sharedDomain}`;
export const sharedConfig = (slug) => ({ shared: true, local: String(slug || '').toLowerCase() });
// The month's allowance: brands on the shared address get the smaller one, because they all share one reputation.
export const limitFor = (app, cfg) => (cfg?.shared ? app.cfg.managed?.sharedLimit : app.cfg.managed?.limit) ?? 0;
const apiBase = (app) => String(app.cfg.managed.api || 'https://api.resend.com').replace(/\/+$/, '');

export function managedConfig(env) {
  const key = String(env.MANAGED_RESEND_KEY || '').trim();
  if (!key) return null;
  const limit = env.MANAGED_MONTHLY_LIMIT === undefined || env.MANAGED_MONTHLY_LIMIT === '' ? 20000 : Math.max(0, Math.floor(Number(env.MANAGED_MONTHLY_LIMIT) || 0));
  // The shared address: a domain the install owns and has verified on its own sending account, so a brand can send
  // the minute it is created, from <brand>@<shared domain>, with no DNS of its own. Off unless MANAGED_SHARED_DOMAIN is set.
  const shared = String(env.MANAGED_SHARED_DOMAIN || '').trim().toLowerCase().replace(/\.$/, '');
  const sharedDomain = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(shared) ? shared : '';
  const sharedLimit = env.MANAGED_SHARED_LIMIT === undefined || env.MANAGED_SHARED_LIMIT === '' ? 1000 : Math.max(0, Math.floor(Number(env.MANAGED_SHARED_LIMIT) || 0));
  return {
    key, webhookSecret: String(env.MANAGED_WEBHOOK_SECRET || '').trim(), limit, sharedDomain, sharedLimit,
    region: String(env.MANAGED_REGION || 'us-east-1').trim() || 'us-east-1',
  };
}

// One call to Resend with the install's key. Errors come back in plain words; the key never leaves the server.
async function call(app, method, path, body) {
  let res;
  try {
    res = await fetch(apiBase(app) + path, {
      method, headers: { Authorization: `Bearer ${app.cfg.managed.key}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw Object.assign(new Error('Could not reach the sending service. Try again in a minute.'), { status: 502, cause: e });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(String(data.message || data.name || `the sending service said no (${res.status})`)), { status: res.status, upstream: true });
  return data;
}

// "hello@mail.shop.com", "mail.shop.com" or "shop.com" -> the domain to send from. A bare domain gets "mail." in front:
// a subdomain keeps marketing mail apart from the business's everyday email and its reputation.
export function sendingDomain(input) {
  const raw = String(input || '').trim().toLowerCase();
  const at = raw.lastIndexOf('@');
  const local = at > 0 ? raw.slice(0, at) : '';
  let domain = (at >= 0 ? raw.slice(at + 1) : raw).replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return null;
  if (domain.split('.').length === 2) domain = 'mail.' + domain;
  if (local && !/^[a-z0-9._%+-]{1,64}$/.test(local)) return null;
  return { domain, from: local ? `${local}@${domain}` : '' };
}

const recordsOut = (records) => (Array.isArray(records) ? records : []).map((r) => ({
  record: String(r.record || ''), type: String(r.type || ''), name: String(r.name || ''), value: String(r.value || ''),
  priority: r.priority ?? null, status: String(r.status || ''),
}));

export async function createDomain(app, name) {
  try {
    const d = await call(app, 'POST', '/domains', { name, region: app.cfg.managed.region });
    return { id: String(d.id), name: String(d.name || name), status: String(d.status || 'not_started'), records: recordsOut(d.records) };
  } catch (e) {
    // "A domain can only be active on one Resend team at a time" (Resend's docs). Someone else already holds this one.
    if (e.upstream && /already|exists|registered|in use|another/i.test(e.message)) {
      throw Object.assign(new Error(`${name} is already set up with another sending account. Use a different subdomain, such as news.${name.split('.').slice(-2).join('.')}.`), { status: 409 });
    }
    if (e.upstream) throw Object.assign(new Error(`The sending service refused ${name}: ${e.message}`), { status: 400 });
    throw e;
  }
}
export async function getDomain(app, id) {
  const d = await call(app, 'GET', `/domains/${encodeURIComponent(id)}`);
  return { id: String(d.id || id), name: String(d.name || ''), status: String(d.status || ''), records: recordsOut(d.records) };
}
export async function listDomains(app) {
  const d = await call(app, 'GET', '/domains');
  return (Array.isArray(d.data) ? d.data : []).map((x) => ({ id: String(x.id), name: String(x.name || '').toLowerCase(), status: String(x.status || '') }));
}
export async function verifyDomain(app, id) { await call(app, 'POST', `/domains/${encodeURIComponent(id)}/verify`); return getDomain(app, id); }
export async function deleteDomain(app, id) {
  try { await call(app, 'DELETE', `/domains/${encodeURIComponent(id)}`); } catch (e) { if (e.status !== 404) throw e; }
}

// ---- the monthly allowance ----
export const monthStart = (now) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
export const nextMonthStart = (now) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
// Emails still on their way count too, so two sends racing for the last email of the month cannot both go.
const COUNTED = `channel = 'email' AND ((provider = 'managed' AND status = 'sent' AND sent_at >= ?) OR status = 'sending')`;
export const sentThisMonth = (app, brandId) => app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE brand_id = ? AND ${COUNTED}`, brandId, monthStart(app.now())).n;
// The plan's allowance is shared by every brand on one hosted account; a brand outside any hosted account counts alone.
export const accountSentThisMonth = (app, brandId) => app.db.get(
  `SELECT COUNT(*) AS n FROM messages WHERE brand_id IN (SELECT ? UNION SELECT brand_id FROM hosted_brands WHERE account_id = (SELECT account_id FROM hosted_brands WHERE brand_id = ?)) AND ${COUNTED}`,
  brandId, brandId, monthStart(app.now())).n;
export const usedUpText = (limit, account = true) => `This month's ${limit.toLocaleString('en-US')} included emails${account ? ' (shared by all your brands)' : ''} are used up. Sending resumes on the 1st.`;

// Can this brand send through the included service right now? Returns null, or { reason, until } to wait, or { reason, fail }.
export function managedBlock(app, brand, cfg) {
  if (!managedOn(app)) return { reason: 'Included sending is not available on this copy of Own Your Email. Connect your own sending service in Settings.', fail: true };
  if (cfg.shared) {
    if (!sharedOn(app)) return { reason: 'The shared sending address is switched off on this copy. Set up your own address under Settings, Sending.', fail: true };
    const own = sharedAddress(app, cfg.local);
    if (String(brand.from_email || '').toLowerCase() !== own) return { reason: `Your From address must be ${own}. Change it back in Settings.`, until: app.now() + 15 * 60e3 };
    const paused = sharedPause(app, brand.id, cfg);
    if (paused) return { reason: paused, until: app.now() + 6 * 3600e3 };
    const sl = limitFor(app, cfg);
    if (sl && sentThisMonth(app, brand.id) >= sl) return { reason: usedUpText(sl, false), until: nextMonthStart(app.now()) };
    const al = app.cfg.managed.limit;
    if (al && accountSentThisMonth(app, brand.id) >= al) return { reason: usedUpText(al), until: nextMonthStart(app.now()) };
    return null;
  }
  if (!cfg.domain_id || cfg.status !== 'verified') return { reason: 'Your sending domain is not verified yet. Add the DNS records shown in Settings, then press "Check again".', until: app.now() + 15 * 60e3 };
  const fromDomain = String(brand.from_email || '').toLowerCase().split('@')[1] || '';
  if (fromDomain !== String(cfg.domain || '').toLowerCase()) return { reason: `Your From address must end in @${cfg.domain} to use included sending. Change it in Settings.`, until: app.now() + 15 * 60e3 };
  const limit = app.cfg.managed.limit;
  if (limit && accountSentThisMonth(app, brand.id) >= limit) return { reason: usedUpText(limit), until: nextMonthStart(app.now()) };
  return null;
}

// One brand's bounces and spam reports would hurt every brand on the shared address, so a brand whose mail is being
// rejected or reported is held until the install's owner looks. Confirmation and test emails are left out: strangers can
// trigger those by typing made-up addresses into a public form, and that must not pause the brand. Counted over the last 30 days, once there is enough mail to judge.
export const SHARED_HEALTH = { minSent: 50, bounceRate: 0.05, complaintRate: 0.003 };
// The owner's "resume" starts the count again from that moment (cfg.cleared_at). Reports are counted against the
// emails they are about, so a late report on mail sent before the resume does not count again.
export function sharedHealth(app, brandId, cfg = {}) {
  const since = Math.max(app.now() - 30 * 86400e3, Number(cfg.cleared_at) || 0);
  const sent = app.db.get(`SELECT COUNT(*) AS n FROM messages WHERE brand_id = ? AND provider = 'managed' AND status = 'sent' AND kind NOT IN ('confirm', 'test') AND sent_at >= ?`, brandId, since).n;
  if (sent < SHARED_HEALTH.minSent) return null;
  const ev = app.db.get(`SELECT SUM(e.type = 'bounce') AS b, SUM(e.type = 'complaint') AS c FROM message_events e JOIN messages m ON m.id = e.message_id
    WHERE m.brand_id = ? AND m.provider = 'managed' AND m.status = 'sent' AND m.kind NOT IN ('confirm', 'test') AND m.sent_at >= ?`, brandId, since);
  const b = Number(ev.b) || 0; const c = Number(ev.c) || 0;
  if (b / sent > SHARED_HEALTH.bounceRate) return `Sending is paused: ${b} of your last ${sent} emails bounced. Remove old or mistyped addresses, then contact support to resume.`;
  if (c / sent > SHARED_HEALTH.complaintRate) return `Sending is paused: ${c} people marked your emails as spam. Contact support to resume.`;
  return null;
}

// A pause sticks until the install's owner resumes it: once seen it is saved, and it never lifts on its own as old mail ages out.
export function sharedPause(app, brandId, cfg) {
  if (cfg.paused) return cfg.paused;
  const health = sharedHealth(app, brandId, cfg);
  if (health) app.db.run('UPDATE brands SET provider_config = ? WHERE id = ?', app.secrets.encrypt({ ...cfg, paused: health, paused_at: app.now() }), brandId);
  return health;
}

export const managedSendConfig = (app) => ({ api_key: app.cfg.managed.key, endpoint: apiBase(app) + '/emails' });

// ---- webhooks: the same Svix signature Resend uses everywhere ----
export function svixValid(secret, headers, raw, nowSeconds) {
  const id = String(headers['svix-id'] || '');
  const ts = String(headers['svix-timestamp'] || '');
  if (!secret || !id || !ts || Math.abs(nowSeconds - Number(ts)) > 300) return false;
  const want = crypto.createHmac('sha256', Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64')).update(`${id}.${ts}.${raw.toString('utf8')}`).digest();
  return String(headers['svix-signature'] || '').split(' ').some((part) => {
    const got = Buffer.from(part.split(',')[1] || '', 'base64');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  });
}

// Webhooks are delivered at least once. A delivery already handled in the last day is answered without acting again.
export function seenBefore(app, id) {
  const seen = (app._svixSeen ||= new Map());
  const now = app.now();
  if (seen.size > 20000) for (const [k, t] of seen) if (now - t > 86400e3) seen.delete(k);
  if (seen.has(id)) return true;
  seen.set(id, now);
  return false;
}
