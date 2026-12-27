// Everything the signed-in owner can do. Every brand route is under /api/admin/b/:bid and only touches that brand's rows.
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './http.js';
import { parse } from './db.js';
import { rand, sha } from './crypto.js';
import { upsertProfile, addToList, trackEvent, unsubscribe, getProfile, normEmail, validEmail } from './audience.js';
import { cleanRules, matchProfiles } from './rules.js';
import { cleanSteps, cleanTrigger, flowStats, walkSteps, cleanReplyTo, findStep, MARKETING_EVENTS } from './flows.js';
import { cleanAudience, audienceProfiles, campaignStats } from './campaigns.js';
import { BREAKER, brandNumbers, brandPaused, resumeBrand, reportsStatus } from './breaker.js';
import { buildEmail, contextFor, themeOf, cleanBlocks, renameSignatureTags, renameInBlocks, DEFAULT_THEME } from './render.js';
import { cleanRichHtml, cleanSigName } from '../web/richtext.js';
import { PROVIDERS, sendTest, sendTestSms, withSignatures, sendingPause } from './sender.js';
import { SMS_PROVIDERS, smsSettings, smsSegments, renderSms, cleanSmsBody, normPhone } from './sms.js';
import { smsUnsubscribe } from './audience.js';
import { previewImport, importPeopleInChunks, importSuppressions, toCsv } from './csv.js';
import { checkDomain } from './dns-check.js';
import { POPUP_SHOW } from './site.js';
import { productPicker, samplePicker } from './products.js';
import { lintCampaign, checkCampaignBeforeSend, readCampaign } from './linter.js';
import { RECIPES } from './recipes.js';
import { brandRevenue } from './revenue.js';
import { campaignLimits, saveCampaignLimits, campaignWait, emailsUsed } from './limits.js';
const SHOPIFY_EVENTS = ['Placed Order', 'Started Checkout'];
import { exportBrand, importBrand } from './portable.js';
import { repliesAdminRoutes } from './replies.js';
import { makeDemoShop } from './demo.js';
import { canSeeBrand, grantBrand } from './accounts.js';
import { canAddBrand, isHostedCustomer, ownBrand, brandSuspended } from './hosted.js';
import { managedOn, sharedOn, sharedAddress, sharedConfig, sharedPause, limitFor, listDomains, sendingDomain, createDomain, getDomain, verifyDomain, deleteDomain, sentThisMonth, accountSentThisMonth } from './managed.js';
import { backupsDir, listBackups, runBackupInBackground, backupKeep, sendNewestBackup, backupLinkInfo, createBackupLink, cancelBackupLink } from './backup.js';

const DAY = 86400e3;
const REENTRY = ['once', 'one_at_a_time', 'always'];
const str = (v, max = 300) => String(v ?? '').slice(0, max);
const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'brand';

export { cleanBlocks };
const cleanFromName = (v) => str(v, 120).replace(/["\r\n<>]/g, '').trim();
const cleanContent = (b) => ({
  subject: str(b.subject), preheader: str(b.preheader), mode: b.mode === 'html' ? 'html' : 'blocks',
  from_name: cleanFromName(b.from_name), reply_to: cleanReplyTo(b.reply_to),
  blocks: cleanBlocks(typeof b.blocks === 'string' ? parse(b.blocks, []) : b.blocks), html: str(b.html, 400000),
});

function brandOut(app, b) {
  const cfg = app.secrets.decrypt(b.provider_config);
  const secretKeys = PROVIDERS[b.provider]?.secret || [];
  const shown = {};
  for (const [k, v] of Object.entries(cfg)) shown[k] = secretKeys.includes(k) || k === 'webhook_secret' ? '' : v;
  return {
    ...b, theme: themeOf(b), live: !!b.live, track_opens: !!b.track_opens, track_clicks: !!b.track_clicks,
    provider_config: shown, has_secret: secretKeys.some((k) => !!cfg[k]), has_webhook_secret: !!cfg.webhook_secret,
    bounce_reports: reportsStatus(app, b, cfg),
    webhook_url: `${app.cfg.publicUrl}/hooks/${b.provider === 'none' || b.provider === 'managed' ? 'resend' : b.provider}/${b.public_key}`,
    ...(b.provider === 'managed' ? { managed_usage: (({ shared }) => ({ sent: shared ? sentThisMonth(app, b.id) : accountSentThisMonth(app, b.id), limit: limitFor(app, { shared }) }))(app.secrets.decrypt(b.provider_config) || {}) } : {}),
    ...smsOut(app, b),
  };
}

function smsOut(app, b) {
  const cfg = app.secrets.decrypt(b.sms_config);
  const secret = SMS_PROVIDERS[b.sms_provider]?.secret || [];
  return {
    sms_provider: b.sms_provider || 'none', sms_settings: smsSettings(b), has_sms_secret: secret.some((k) => !!cfg[k]),
    sms_config: Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, secret.includes(k) ? '' : v])),
    sms_webhook_url: `${app.cfg.publicUrl}/hooks/twilio/${b.public_key}`,
  };
}

const flowOut = (f) => ({ ...f, trigger: parse(f.trigger_def, {}), steps: parse(f.steps, []), trigger_def: undefined });
const campaignOut = (c) => ({ ...c, blocks: parse(c.blocks, []), audience: cleanAudience(parse(c.audience, {})) });
// A/B subject test settings: the second subject, the share each subject is tried on (0 = off, at most 50), the wait in hours.
const cleanAb = (b, c = {}) => ({
  subject_b: str(b.subject_b ?? c.subject_b ?? '', 300).replace(/[\r\n]+/g, ' '),
  ab_pct: Math.max(0, Math.min(50, Math.round(Number(b.ab_pct ?? c.ab_pct) || 0))),
  ab_hours: Math.max(1, Math.min(48, Math.round(Number(b.ab_hours ?? c.ab_hours) || 4))),
});
const templateOut = (t) => ({ ...t, blocks: parse(t.blocks, []) });
const profileOut = (p) => ({ ...p, props: parse(p.props, {}), token: undefined });

export function adminRoutes(r, app) {
  const { db } = app;
  const A = '/api/admin';
  const B = `${A}/b/:bid`;
  // Put a brand on the shared address: its own <slug>@<shared domain>, replies to a real person's inbox.
  const userEmail = (user) => (user?.user_id ? db.get('SELECT email FROM users WHERE id = ?', user.user_id)?.email : '') || '';
  const useShared = (brandId, slug, user) => {
    const cur = db.get('SELECT provider, provider_config FROM brands WHERE id = ?', brandId);
    const old = cur?.provider === 'managed' ? app.secrets.decrypt(cur.provider_config) : {};
    // Reports for mail sent through the brand's own account before the switch still arrive signed with its old secret.
    const prior = cur && cur.provider !== 'none' ? app.secrets.decrypt(cur.provider_config) : {};
    const next = old.shared ? old : { ...sharedConfig(slug), ...(prior.webhook_secret ? { webhook_secret: prior.webhook_secret } : {}) };
    db.run('UPDATE brands SET provider = ?, provider_config = ?, from_email = ? WHERE id = ?', 'managed', app.secrets.encrypt(next), sharedAddress(app, slug), brandId);
    const to = userEmail(user);
    if (to) db.run(`UPDATE brands SET reply_to = ? WHERE id = ? AND reply_to = ''`, to, brandId);
    audit(brandId, 'managed.shared_on', sharedAddress(app, slug));
  };
  const own = (table, id, brandId) => db.get(`SELECT * FROM ${table} WHERE id = ? AND brand_id = ?`, Number(id) || 0, brandId) || fail(404, 'Not found.');
  const audit = (brandId, action, detail = '') => db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)', brandId, action, str(detail, 500), app.now());

  // ---- brands ----
  r.get(`${A}/brands`, ({ user }) => ({
    brands: db.all('SELECT * FROM brands ORDER BY name').filter((b) => canSeeBrand(app, user, b.id)).map((b) => {
      const s = db.get(`SELECT COUNT(*) AS people, SUM(status = 'subscribed') AS subscribed FROM profiles WHERE brand_id = ?`, b.id);
      const m = db.get(`SELECT SUM(status = 'sent') AS sent, SUM(status = 'dry') AS dry, SUM(status = 'queued') AS queued, SUM(status = 'failed') AS failed
                          FROM messages WHERE brand_id = ? AND created_at >= ? AND kind != 'test'`, b.id, app.now() - 30 * DAY);
      const flows = db.get(`SELECT COUNT(*) AS n FROM flows WHERE brand_id = ? AND status = 'live'`, b.id).n;
      return { ...brandOut(app, b), stats: { people: s.people, subscribed: s.subscribed || 0, sent: m.sent || 0, dry: m.dry || 0, queued: m.queued || 0, failed: m.failed || 0, live_flows: flows } };
    }),
    sms_providers: Object.fromEntries(Object.entries(SMS_PROVIDERS).map(([k, p]) => [k, { label: p.label, fields: p.fields, secret: p.secret }])),
    public_url: app.cfg.publicUrl, local: app.cfg.isLocal && !app.cfg.allowLocalLive, providers: Object.fromEntries(Object.entries(PROVIDERS).filter(([, p]) => !p.managed || managedOn(app)).map(([k, p]) => [k, { label: p.label, fields: p.fields, secret: p.secret, managed: !!p.managed }])),
    managed: managedOn(app) ? { limit: app.cfg.managed.limit, ...(sharedOn(app) ? { shared: { domain: app.cfg.managed.sharedDomain, limit: app.cfg.managed.sharedLimit } } : {}) } : null,
    default_theme: DEFAULT_THEME,
  }));

  r.post(`${A}/brands`, ({ body, user }) => {
    // The owner, or a paying hosted customer up to their plan's number of brands. Each brand gets its own month of
    // included emails, so a team member making brands would hand out more sending.
    if (!canAddBrand(app, user)) fail(403, isHostedCustomer(app, user) ? `Your plan covers ${app.cfg.hosted.brandLimit} brands. Email hello@ownyouremail.io if you need more.` : 'Only the owner can do that.');
    const name = str(body.name, 80).trim() || fail(400, 'Give the brand a name.');
    let slug = slugify(body.slug || name);
    for (let i = 2; db.get('SELECT 1 AS x FROM brands WHERE slug = ?', slug); i++) slug = `${slugify(body.slug || name)}-${i}`;
    const fromEmail = normEmail(body.from_email);
    if (fromEmail && !validEmail(fromEmail)) fail(400, 'The From address does not look right.');
    const id = db.insert(
      'INSERT INTO brands(slug, name, from_name, from_email, reply_to, postal_address, website, theme, public_key, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      slug, name, str(body.from_name || name, 120), fromEmail, '', str(body.postal_address, 400), str(body.website, 300),
      JSON.stringify(body.theme && typeof body.theme === 'object' ? body.theme : {}), 'pk_' + rand(15), app.now());
    db.run('INSERT INTO lists(brand_id, name, description, created_at) VALUES(?,?,?,?)', id, 'Newsletter', 'People who asked for email updates.', app.now());
    audit(id, 'brand.create', name);
    // With a shared address on offer, a new brand can send at once: no DNS, no account. Replies go to whoever made it.
    if (sharedOn(app) && !fromEmail) useShared(id, slug, user);
    grantBrand(app, user, id);
    ownBrand(app, user, id);
    return { brand: brandOut(app, db.get('SELECT * FROM brands WHERE id = ?', id)) };
  });

  r.get(B, ({ brand }) => ({ brand: brandOut(app, brand) }));

  // Copy a brand's setup (no people, no keys) to another install.
  r.get(`${B}/export`, ({ brand, res }) => {
    const body = JSON.stringify(exportBrand(app, brand.id), null, 1);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${brand.slug}.mailroom.json"`, 'Cache-Control': 'no-store' });
    res.end(body);
    audit(brand.id, 'brand.export');
    return null;
  });
  r.post(`${A}/brands/demo`, ({ user }) => { const out = makeDemoShop(app); grantBrand(app, user, out.id); return out; }, { owner: true });
  r.post(`${A}/brands/import`, ({ body, user }) => { const out = importBrand(app, body); grantBrand(app, user, out.id); return out; }, { big: true, owner: true });

  r.patch(B, ({ brand, body }) => {
    const next = { ...brand };
    for (const [k, max] of [['name', 80], ['from_name', 120], ['postal_address', 400], ['website', 300], ['logo_url', 1000]]) if (body[k] != null) next[k] = str(body[k], max).trim();
    if (next.website && !/^https?:\/\//i.test(next.website)) next.website = 'https://' + next.website.replace(/^\/+/, '');
    if (!next.name) fail(400, 'A brand needs a name.');
    for (const k of ['from_email', 'reply_to']) {
      if (body[k] == null) continue;
      const e = normEmail(body[k]);
      if (e && !validEmail(e)) fail(400, `${k === 'from_email' ? 'The From address' : 'The reply-to address'} does not look right.`);
      // Addresses on the shared domain belong to their brands: a brand may only use its own.
      if (e && sharedOn(app) && e.split('@')[1] === app.cfg.managed.sharedDomain && (k === 'reply_to' || e !== sharedAddress(app, brand.slug))) {
        fail(400, k === 'reply_to' ? 'Replies need to go to an inbox you read, such as your own email address.' : `On the shared address your From address is ${sharedAddress(app, brand.slug)}.`);
      }
      next[k] = e;
    }
    if (body.reply_to != null && !next.reply_to && brand.live && brand.provider === 'managed' && app.secrets.decrypt(brand.provider_config).shared) fail(400, 'Replies need somewhere to go while you are live. Enter your own email address.');
    if (next.logo_url && !/^https:\/\//i.test(next.logo_url)) fail(400, 'The logo must be an https:// image link so it shows in inboxes.');
    if (body.theme && typeof body.theme === 'object') next.theme = JSON.stringify(themeOf({ theme: { ...parse(brand.theme, {}), ...body.theme } }));
    if (body.rate_per_min != null) next.rate_per_min = Math.max(1, Math.min(600, Number(body.rate_per_min) || 30));
    if (body.track_opens != null) next.track_opens = body.track_opens ? 1 : 0;
    if (body.track_clicks != null) next.track_clicks = body.track_clicks ? 1 : 0;
    if (body.provider != null) {
      if (body.provider !== 'none' && !PROVIDERS[body.provider]) fail(400, 'Unknown sending service.');
      if (body.provider === 'managed' && !managedOn(app)) fail(400, 'Unknown sending service.');
      if (brand.provider === 'managed' && body.provider !== 'managed' && isPaused(brand.id)) fail(400, PAUSED_TEXT);
      if (body.provider === 'managed' && brand.provider !== 'managed') fail(400, 'Set up your sending address first: enter it under "Own Your Email sends it for you".');
      if (brand.provider === 'managed' && body.provider !== 'managed' && app.secrets.decrypt(brand.provider_config).domain_id) fail(400, 'Remove your included-sending domain first (the Remove button under it), then pick another service.');
    }
    if (body.provider != null && body.provider !== 'managed') {
      const old = brand.provider === body.provider ? app.secrets.decrypt(brand.provider_config) : {};
      const cfg = { ...(old.webhook_secret ? { webhook_secret: old.webhook_secret } : {}) };
      const p = PROVIDERS[body.provider];
      for (const f of (p?.fields || []).filter((x) => !p.secret.includes(x))) {
        const v = body.provider_config?.[f];
        cfg[f] = v != null && String(v) !== '' ? str(v, 500).trim() : old[f] ?? '';
      }
      // Otherwise someone could point the saved password at a mail server they run and read it there.
      const sameTarget = (p?.fields || []).filter((x) => !p.secret.includes(x)).every((x) => String(cfg[x] ?? '') === String(old[x] ?? ''));
      for (const f of p?.secret || []) {
        const v = body.provider_config?.[f];
        if (v != null && String(v) !== '') cfg[f] = str(v, 500).trim();
        else if (sameTarget && old[f]) cfg[f] = old[f];
        else if (old[f]) fail(400, 'You changed where mail is sent, so enter the password or key again.');
      }
      if (!sameTarget && old.webhook_secret && !body.provider_config?.webhook_secret) delete cfg.webhook_secret;
      if (body.provider_config?.webhook_secret) cfg.webhook_secret = str(body.provider_config.webhook_secret, 200).trim();
      // Browsers can autofill a saved sign-in password into these boxes. Refuse anything that is not shaped like the real thing.
      if (body.provider_config?.webhook_secret && !/^whsec_[A-Za-z0-9+/=]{20,}$/.test(cfg.webhook_secret)) {
        fail(400, 'That webhook signing secret does not look right. Copy it from the webhook page in Resend; it starts with whsec_.');
      }
      if (body.provider === 'smtp') {
        // A mail server setting must point at a real mail server, never at this machine or a private network next to it.
        const host = String(cfg.host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
        const privateHost = !host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local') || !host.includes('.') && !host.includes(':')
          || /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || /^(::1|fe80:|fc|fd)/.test(host);
        if (privateHost && process.env.ALLOW_PRIVATE_SMTP !== '1') fail(400, 'Enter your mail provider\'s server name, such as smtp.gmail.com. Private and local addresses are not allowed.');
        if (![25, 465, 587, 2525].includes(Number(cfg.port)) && process.env.ALLOW_PRIVATE_SMTP !== '1') fail(400, 'Use port 465 or 587 (or 25 or 2525 if your provider says so).');
      }
      if (body.provider === 'resend' && !cfg.api_key) fail(400, 'Paste your Resend API key first. It starts with re_.');
      if (body.provider === 'resend' && body.provider_config?.api_key && !/^re_\S+$/.test(cfg.api_key)) {
        fail(400, 'That Resend API key does not look right. Resend keys start with re_.');
      }
      next.provider = body.provider;
      next.provider_config = body.provider === 'none' ? '' : app.secrets.encrypt(cfg);
    }
    if (body.sms_provider != null) {
      if (body.sms_provider !== 'none' && !SMS_PROVIDERS[body.sms_provider]) fail(400, 'Unknown texting service.');
      const p = SMS_PROVIDERS[body.sms_provider];
      const old = brand.sms_provider === body.sms_provider ? app.secrets.decrypt(brand.sms_config) : {};
      const cfg = {};
      for (const f of (p?.fields || []).filter((x) => !p.secret.includes(x))) {
        const v = body.sms_config?.[f];
        cfg[f] = v != null && String(v) !== '' ? str(v, 200).trim() : old[f] ?? '';
      }
      // A saved token is only reused for the same account, so it cannot be pointed somewhere else and read there.
      const sameAccount = String(cfg.account_sid ?? '') === String(old.account_sid ?? '');
      for (const f of p?.secret || []) {
        const v = body.sms_config?.[f];
        if (v != null && String(v) !== '') cfg[f] = str(v, 200).trim();
        else if (sameAccount && old[f]) cfg[f] = old[f];
        else fail(400, 'Enter the Twilio Auth Token.');
      }
      if (p) {
        if (!/^AC[0-9a-f]{32}$/i.test(cfg.account_sid)) fail(400, 'That Account SID does not look right. It starts with AC and is 34 characters long.');
        if (!/^[0-9a-f]{32}$/i.test(cfg.auth_token)) fail(400, 'That Auth Token does not look right. Copy it from the Twilio console; it is 32 characters long.');
        if (!/^MG[0-9a-f]{32}$/i.test(cfg.from)) {
          cfg.from = normPhone(cfg.from, smsSettings({ sms_settings: body.sms_settings || brand.sms_settings }).country);
          if (!cfg.from) fail(400, 'Enter the Twilio phone number texts are sent from (with area code), or a Messaging Service SID starting with MG.');
        }
      }
      next.sms_provider = body.sms_provider;
      next.sms_config = p ? app.secrets.encrypt(cfg) : '';
    }
    if (body.sms_settings && typeof body.sms_settings === 'object') next.sms_settings = JSON.stringify(smsSettings({ sms_settings: { ...parse(brand.sms_settings, {}), ...body.sms_settings } }));
    if (next.provider === 'none' && next.sms_provider === 'none') { if (brand.live) audit(brand.id, 'brand.test_mode', 'no sending service left'); next.live = 0; }
    if (body.live != null) {
      if (body.live) {
        if (brand.demo) fail(400, 'This is a demo shop full of made-up people, so it stays in test mode.');
        if (brandSuspended(app, brand.id)) fail(402, 'This plan has ended, so the brand stays in test mode. Email hello@ownyouremail.io to start it again.');
        if (next.provider === 'none' && next.sms_provider === 'none') fail(400, 'Connect a sending service before going live.');
        if (next.provider !== 'none' && !next.from_email) fail(400, 'Add a From address before going live.');
        if (next.provider !== 'none' && !next.postal_address) fail(400, 'Add your postal address before going live. Marketing email must show one.');
        if (next.provider === 'managed' && app.secrets.decrypt(next.provider_config).shared) {
          if (!sharedOn(app)) fail(400, 'The shared sending address is switched off on this copy. Set up your own address under Sending.');
          if (String(next.from_email || '') !== sharedAddress(app, next.slug)) fail(400, `Your From address must be ${sharedAddress(app, next.slug)} before going live.`);
          if (!next.reply_to) fail(400, 'Add the address where replies should go (your own email is fine), then go live.');
        } else if (next.provider === 'managed') {
          const m = app.secrets.decrypt(next.provider_config);
          if (m.status !== 'verified') fail(400, 'Your sending domain is not verified yet. Add the DNS records shown under Sending, press "Check again", then go live.');
          if (String(next.from_email || '').split('@')[1] !== m.domain) fail(400, `Your From address must end in @${m.domain} before going live.`);
        }
        if (app.cfg.isLocal && !app.cfg.allowLocalLive) fail(400, 'This copy is running on your own computer, so unsubscribe links would not work for other people. Put it online (set PUBLIC_URL) before going live.');
      }
      next.live = body.live ? 1 : 0;
      if (!!brand.live !== !!next.live) audit(brand.id, next.live ? 'brand.live' : 'brand.test_mode');
      // Practice trips through automations end at go-live, so nobody gets step 2 of a series whose step 1 was only a test copy.
      if (next.live && !brand.live) {
        // Runs saved before practice runs were marked are caught by their start time: after the brand last went into test mode.
        const since = db.get(`SELECT MAX(ts) AS t FROM audit WHERE brand_id = ? AND action = 'brand.test_mode'`, brand.id)?.t ?? brand.created_at;
        const practice = `brand_id = ? AND status IN ('active', 'done') AND (json_extract(context, '$._test') = 1 OR (json_extract(context, '$._test') IS NULL AND started_at >= ?))`;
        // A finished practice trip can still have its last email waiting in the queue, so that is dropped too.
        db.run(`UPDATE messages SET status = 'skipped', reason = 'started in test mode' WHERE brand_id = ? AND status = 'queued' AND run_id IN (SELECT id FROM flow_runs WHERE ${practice})`, brand.id, brand.id, since);
        db.run(`UPDATE flow_runs SET context = json_set(context, '$._test', 1) WHERE ${practice}`, brand.id, since);
        db.run(`UPDATE flow_runs SET status = 'exited', finished_at = ?, next_at = NULL, exit_reason = 'started in test mode' WHERE status = 'active' AND brand_id = ? AND json_extract(context, '$._test') = 1`, app.now(), brand.id);
      }
    }
    db.run(
      `UPDATE brands SET name=?, from_name=?, from_email=?, reply_to=?, postal_address=?, website=?, logo_url=?, theme=?, provider=?, provider_config=?, live=?, rate_per_min=?, track_opens=?, track_clicks=?, sms_provider=?, sms_config=?, sms_settings=? WHERE id=?`,
      next.name, next.from_name, next.from_email, next.reply_to, next.postal_address, next.website, next.logo_url, next.theme, next.provider, next.provider_config,
      next.live, next.rate_per_min, next.track_opens, next.track_clicks, next.sms_provider, next.sms_config, next.sms_settings, brand.id);
    // Opens and clicks only count from the moment tracking is back on; earlier sends could not record them.
    if (!(brand.track_opens || brand.track_clicks) && (next.track_opens || next.track_clicks)) db.run('UPDATE brands SET tracking_since = ? WHERE id = ?', app.now(), brand.id);
    return { brand: brandOut(app, db.get('SELECT * FROM brands WHERE id = ?', brand.id)) };
  });

  r.delete(B, ({ brand, body }) => {
    if (str(body.confirm).trim() !== brand.name) fail(400, 'Type the brand name exactly to delete it.');
    db.tx(() => {
      db.run('DELETE FROM brands WHERE id = ?', brand.id);
      // The brand's history can name the people on it, so it goes too; invites stop pointing at it.
      db.run('DELETE FROM audit WHERE brand_id = ?', brand.id);
      db.run(`DELETE FROM shopify_seen WHERE id LIKE ?`, `${brand.id}:%`);
      for (const i of db.all(`SELECT id, brands FROM invites WHERE brands != '[]'`)) {
        const kept = parse(i.brands, []).filter((x) => Number(x) !== brand.id);
        db.run('UPDATE invites SET brands = ? WHERE id = ?', JSON.stringify(kept), i.id);
      }
    });
    audit(null, 'brand.delete', brand.name);
    return { ok: true };
  }, { owner: true });

  r.get(`${B}/dns`, async ({ brand, query }) => checkDomain(brand.from_email, str(query.get('selector'), 40)));

  r.get(`${B}/keys`, ({ brand }) => ({ keys: db.all('SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE brand_id = ? ORDER BY id DESC', brand.id), public_key: brand.public_key,
    site_script: `${app.cfg.publicUrl}/s/${brand.public_key}.js`,
    last_view_at: db.get(`SELECT MAX(ts) AS t FROM events WHERE brand_id = ? AND name = 'Viewed Product'`, brand.id)?.t || null }));
  r.post(`${B}/keys`, ({ brand, body }) => {
    const key = 'mr_' + rand(30);
    db.run('INSERT INTO api_keys(brand_id, name, prefix, key_hash, created_at) VALUES(?,?,?,?,?)', brand.id, str(body.name, 80) || 'Website', key.slice(0, 9), sha(key), app.now());
    audit(brand.id, 'key.create', str(body.name, 80));
    return { key };
  }, { owner: true, customerOk: true });
  r.delete(`${B}/keys/:id`, ({ brand, params }) => { db.run('DELETE FROM api_keys WHERE id = ? AND brand_id = ?', Number(params.id) || 0, brand.id); return { ok: true }; }, { owner: true, customerOk: true });

  // ---- dashboard ----
  r.get(`${B}/dashboard`, ({ brand }) => {
    const now = app.now();
    const since = now - 30 * DAY;
    const m = db.get(
      `SELECT SUM(status = 'sent') AS sent, SUM(status = 'sent' AND channel = 'email') AS sent_email, SUM(status = 'dry') AS dry, SUM(status = 'queued') AS queued, SUM(status = 'failed') AS failed, SUM(status = 'skipped') AS skipped,
              SUM(status = 'sent' AND opened_at IS NOT NULL) AS opened, SUM(status = 'sent' AND clicked_at IS NOT NULL) AS clicked
         FROM messages WHERE brand_id = ? AND created_at >= ? AND kind != 'test'`, brand.id, since);
    const p = db.get(`SELECT COUNT(*) AS total, SUM(status = 'subscribed') AS subscribed, SUM(created_at >= ?) AS fresh FROM profiles WHERE brand_id = ?`, since, brand.id);
    const unsub = db.get(`SELECT COUNT(*) AS n FROM events WHERE brand_id = ? AND name = 'Unsubscribed' AND ts >= ?`, brand.id, since).n;
    const daily = db.all(
      `SELECT CAST(COALESCE(sent_at, created_at) / 86400000 AS INTEGER) AS day, SUM(status = 'sent') AS sent, SUM(status = 'dry') AS dry
         FROM messages WHERE brand_id = ? AND COALESCE(sent_at, created_at) >= ? AND kind != 'test' AND status IN ('sent','dry') GROUP BY day ORDER BY day`, brand.id, since);
    const recent = db.all(
      `SELECT e.name, e.ts, e.value, p.email, p.id AS profile_id FROM events e JOIN profiles p ON p.id = e.profile_id WHERE e.brand_id = ? ORDER BY e.ts DESC, e.id DESC LIMIT 12`, brand.id);
    // What owners ask first: money from email each day, list growth each day, and which emails earned the most.
    const firstDay = (Math.floor(now / DAY) - 29) * DAY; // the 30 calendar days the charts draw
    const moneyDaily = db.all(`SELECT CAST(ts / 86400000 AS INTEGER) AS day, SUM(value) AS revenue, COUNT(*) AS orders FROM order_credits WHERE brand_id = ? AND ts >= ? GROUP BY day`, brand.id, firstDay);
    // By the day they said yes to email, counting people still subscribed.
    const joinDaily = db.all(`SELECT CAST(consent_at / 86400000 AS INTEGER) AS day, COUNT(*) AS n FROM profiles WHERE brand_id = ? AND consent_at >= ? AND status = 'subscribed' GROUP BY day`, brand.id, firstDay);
    const top = db.all(
      `SELECT o.campaign_id, o.flow_id, COALESCE(c.name, f.name, '') AS name, SUM(o.value) AS revenue, COUNT(*) AS orders
         FROM order_credits o LEFT JOIN campaigns c ON c.id = o.campaign_id LEFT JOIN flows f ON f.id = o.flow_id
        WHERE o.brand_id = ? AND o.ts >= ? GROUP BY o.campaign_id, o.flow_id ORDER BY revenue DESC LIMIT 5`, brand.id, since);
    const counts = {
      lists: db.get('SELECT COUNT(*) AS n FROM lists WHERE brand_id = ?', brand.id).n,
      flows: db.get('SELECT COUNT(*) AS n FROM flows WHERE brand_id = ?', brand.id).n,
      live_flows: db.get(`SELECT COUNT(*) AS n FROM flows WHERE brand_id = ? AND status = 'live'`, brand.id).n,
      active_runs: db.get(`SELECT COUNT(*) AS n FROM flow_runs WHERE brand_id = ? AND status = 'active'`, brand.id).n,
      campaigns: db.get('SELECT COUNT(*) AS n FROM campaigns WHERE brand_id = ?', brand.id).n,
      // A campaign counts as written once it has been approved, as a practice run or for real. A blank draft does not.
      approved_campaigns: db.get('SELECT COUNT(*) AS n FROM campaigns WHERE brand_id = ? AND approved_at IS NOT NULL', brand.id).n,
    };
    return {
      messages: m, people: p, unsubscribed: unsub, daily, recent, counts, money_daily: moneyDaily, join_daily: joinDaily, top, today: Math.floor(now / DAY), money: brandRevenue(app, brand.id, since),
      checklist: [
        { key: 'identity', done: !!(brand.from_email && brand.postal_address), label: 'Add your From address and postal address', to: 'settings' },
        { key: 'people', done: p.total > 0, label: 'Bring in your people', to: 'people' },
        { key: 'flow', done: counts.flows > 0, label: 'Set up your first automation', to: 'flows' },
        { key: 'provider', done: brand.provider !== 'none' && (brand.provider !== 'managed' || app.secrets.decrypt(brand.provider_config).shared || app.secrets.decrypt(brand.provider_config).status === 'verified'), label: 'Connect a sending service', to: 'settings' },
        { key: 'live', done: !!brand.live, label: 'Switch from test mode to live', to: 'settings' },
      ],
    };
  });

  // ---- people ----
  r.get(`${B}/profiles`, ({ brand, query }) => {
    const page = Math.max(1, Number(query.get('page')) || 1);
    const size = 50;
    const q = str(query.get('q'), 100).trim().toLowerCase();
    const status = str(query.get('status'), 20);
    const listId = Number(query.get('list')) || 0;
    const segId = Number(query.get('segment')) || 0;
    if (segId) {
      const seg = own('segments', segId, brand.id);
      let rows = matchProfiles(app, brand.id, parse(seg.rules, {}));
      if (q) rows = rows.filter((p) => `${p.email} ${p.first_name} ${p.last_name}`.toLowerCase().includes(q));
      if (status) rows = rows.filter((p) => p.status === status);
      rows.reverse();
      return { total: rows.length, page, size, rows: rows.slice((page - 1) * size, page * size).map(profileOut) };
    }
    const where = ['p.brand_id = ?'];
    const args = [brand.id];
    if (q) { where.push(`(p.email LIKE ? ESCAPE '\\' OR p.first_name LIKE ? ESCAPE '\\' OR p.last_name LIKE ? ESCAPE '\\' OR p.phone LIKE ? ESCAPE '\\')`); const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`; args.push(like, like, like, like); }
    if (status) { where.push('p.status = ?'); args.push(status); }
    if (listId) { where.push('p.id IN (SELECT profile_id FROM list_members WHERE list_id = ?)'); args.push(listId); }
    const total = db.get(`SELECT COUNT(*) AS n FROM profiles p WHERE ${where.join(' AND ')}`, ...args).n;
    const rows = db.all(`SELECT p.* FROM profiles p WHERE ${where.join(' AND ')} ORDER BY p.id DESC LIMIT ? OFFSET ?`, ...args, size, (page - 1) * size);
    return { total, page, size, rows: rows.map(profileOut) };
  });

  r.post(`${B}/profiles`, ({ brand, body }) => {
    const { profile, created } = db.tx(() => {
      const res = upsertProfile(app, brand.id, { email: body.email, first_name: body.first_name, last_name: body.last_name, props: body.props, phone: body.phone },
        { consent: body.consent === true, source: str(body.consent_source, 200) || 'added by hand', sms_consent: body.sms_consent === true, sms_source: 'added by hand', country: smsSettings(brand).country });
      for (const id of Array.isArray(body.lists) ? body.lists : []) addToList(app, brand.id, Number(id), res.profile.id, { source: 'added by hand', trigger: body.trigger_flows !== false });
      return res;
    });
    return { profile: profileOut(profile), created };
  });

  r.get(`${B}/profiles/:id`, ({ brand, params }) => {
    const p = own('profiles', params.id, brand.id);
    return {
      profile: profileOut(p),
      suppressed: !!db.get('SELECT 1 AS x FROM suppressions WHERE brand_id = ? AND email = ?', brand.id, p.email),
      lists: db.all('SELECT l.id, l.name, m.added_at, m.source FROM list_members m JOIN lists l ON l.id = m.list_id WHERE m.profile_id = ? ORDER BY l.name', p.id),
      events: db.all('SELECT id, name, props, value, ts FROM events WHERE profile_id = ? ORDER BY ts DESC, id DESC LIMIT 100', p.id).map((e) => ({ ...e, props: parse(e.props, {}) })),
      messages: db.all('SELECT id, kind, channel, subject, status, reason, created_at, sent_at, opened_at, clicked_at FROM messages WHERE profile_id = ? ORDER BY id DESC LIMIT 50', p.id),
      runs: db.all('SELECT r.id, r.status, r.started_at, r.next_at, r.exit_reason, f.name AS flow_name, f.id AS flow_id FROM flow_runs r JOIN flows f ON f.id = r.flow_id WHERE r.profile_id = ? ORDER BY r.id DESC LIMIT 30', p.id),
    };
  });

  r.patch(`${B}/profiles/:id`, ({ brand, params, body }) => {
    const p = own('profiles', params.id, brand.id);
    if (body.status === 'unsubscribed') unsubscribe(app, p, 'changed by owner');
    else if (body.status === 'subscribed') {
      if (['bounced', 'complained'].includes(p.status)) fail(400, 'This address bounced or reported spam, so it stays off the list.');
      // "No more email" is the person's own choice, so only they can undo it.
      if (p.status === 'unsubscribed') fail(400, 'This person unsubscribed. Only they can sign back up: with the button on their unsubscribe page, or the link in any email you already sent them.');
      db.run(`UPDATE profiles SET status = 'subscribed', consent_source = ?, consent_at = ?, updated_at = ? WHERE id = ?`, 'confirmed by owner', app.now(), app.now(), p.id);
      audit(brand.id, 'profile.subscribed_by_owner', `#${p.id} was ${p.status}`);
    }
    if (body.phone != null) {
      const phone = String(body.phone).trim() ? normPhone(body.phone, smsSettings(brand).country) : '';
      if (String(body.phone).trim() && !phone) fail(400, 'That mobile number does not look right. Use the full number with area code.');
      // A different number has not agreed to anything yet.
      if (phone !== p.phone) db.run(`UPDATE profiles SET phone = ?, sms_status = 'none', sms_consent_source = '', sms_consent_at = NULL WHERE id = ?`, phone, p.id);
    }
    const cur = getProfile(app, brand.id, p.id);
    if (body.sms_status === 'unsubscribed') smsUnsubscribe(app, cur, 'changed by owner');
    else if (body.sms_status === 'subscribed') {
      if (!cur.phone) fail(400, 'Add their mobile number first.');
      if (cur.sms_status === 'unsubscribed') fail(400, 'This person opted out of texts. Only they can opt back in, by texting START to your number.');
      if (normPhone(body.sms_phone, smsSettings(brand).country) !== cur.phone) fail(409, 'Their mobile number changed while you were looking at it. Reload the page and check the number first.');
      db.run(`UPDATE profiles SET sms_status = 'subscribed', sms_consent_source = ?, sms_consent_at = ?, updated_at = ? WHERE id = ?`, 'confirmed by owner', app.now(), app.now(), p.id);
    }
    const props = body.props && typeof body.props === 'object' ? JSON.stringify(Object.fromEntries(Object.entries(body.props).slice(0, 100).map(([k, v]) => [str(k, 80), str(v, 2000)]).filter(([k]) => k))) : p.props;
    db.run('UPDATE profiles SET first_name = ?, last_name = ?, props = ?, updated_at = ? WHERE id = ?',
      body.first_name != null ? str(body.first_name, 120) : p.first_name, body.last_name != null ? str(body.last_name, 120) : p.last_name, props, app.now(), p.id);
    return { profile: profileOut(getProfile(app, brand.id, p.id)) };
  });

  // Erasure: removes the person, their history and the copies of emails sent to them.
  r.delete(`${B}/profiles/:id`, ({ brand, params }) => {
    const p = own('profiles', params.id, brand.id);
    db.tx(() => {
      // Their details go, but a "do not email me" must outlive the deletion, or a later import would sign them up again.
      if (p.status === 'unsubscribed') db.run('INSERT OR IGNORE INTO suppressions(brand_id, email, reason, ts) VALUES(?,?,?,?)', brand.id, p.email, 'unsubscribed', app.now());
      // Copies of their emails go. Sent mail keeps an empty row (no address, no content) so the month's count and
      // the shared address's bounce and spam figures cannot be reset by deleting people.
      db.run(`DELETE FROM messages WHERE profile_id = ? AND status NOT IN ('sent', 'sending')`, p.id);
      // Clicked links can carry their address too, and old links stop recording anything new.
      db.run("UPDATE message_events SET url = '' WHERE message_id IN (SELECT id FROM messages WHERE profile_id = ?)", p.id);
      db.run(`UPDATE messages SET profile_id = NULL, to_email = '', to_phone = '', subject = '', html = '', text = '', reason = '', token = 'erased:' || lower(hex(randomblob(16))) WHERE profile_id = ?`, p.id);
      db.run('DELETE FROM profiles WHERE id = ?', p.id);
    });
    audit(brand.id, 'profile.delete', `#${p.id}`);
    return { ok: true };
  });

  r.post(`${B}/profiles/:id/events`, ({ brand, params, body }) => {
    const p = own('profiles', params.id, brand.id);
    return trackEvent(app, brand.id, p.id, { name: body.name, props: body.props, value: body.value });
  });
  r.post(`${B}/profiles/:id/lists`, ({ brand, params, body }) => {
    const p = own('profiles', params.id, brand.id);
    return { added: addToList(app, brand.id, Number(body.list_id), p.id, { source: 'added by hand', trigger: body.trigger_flows !== false }) };
  });
  r.delete(`${B}/profiles/:id/lists/:lid`, ({ brand, params }) => {
    const p = own('profiles', params.id, brand.id);
    own('lists', params.lid, brand.id);
    db.run('DELETE FROM list_members WHERE list_id = ? AND profile_id = ?', Number(params.lid), p.id);
    return { ok: true };
  });

  r.get(`${B}/profiles.csv`, ({ brand, res }) => {
    const rows = db.all('SELECT * FROM profiles WHERE brand_id = ? ORDER BY id', brand.id);
    const keys = [...new Set(rows.flatMap((p) => Object.keys(parse(p.props, {}))))].slice(0, 200);
    const out = [['Email', 'First Name', 'Last Name', 'Status', 'Consent Source', 'Created', 'Phone', 'Text Consent', ...keys]];
    // Blocked addresses export as "suppressed", so importing this file somewhere else keeps them blocked.
    const blocked = new Set(db.all('SELECT email FROM suppressions WHERE brand_id = ?', brand.id).map((x) => x.email));
    for (const p of rows) { const props = parse(p.props, {}); out.push([p.email, p.first_name, p.last_name, blocked.has(p.email) && !['bounced', 'complained'].includes(p.status) ? 'suppressed' : p.status, p.consent_source, new Date(p.created_at).toISOString(), p.phone, p.phone ? p.sms_status : '', ...keys.map((k) => props[k] ?? '')]); }
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${brand.slug}-people.csv"`, 'Cache-Control': 'no-store' });
    res.end(toCsv(out));
    audit(brand.id, 'profiles.export', `${rows.length} people`);
    return null;
  });

  r.post(`${B}/import/preview`, ({ body }) => previewImport(app, str(body.csv, 20e6)), { big: true });
  r.post(`${B}/import`, async ({ brand, body }) => {
    if (body.list_id) own('lists', body.list_id, brand.id);
    const result = await importPeopleInChunks(app, brand.id, str(body.csv, 20e6), {
      list_id: Number(body.list_id) || 0, consent: body.consent === true, consent_source: str(body.consent_source, 200) || 'import',
      mapping: body.mapping, meanings: body.meanings, no_optouts: body.no_optouts === true, trigger_flows: body.trigger_flows === true, sms_consent: body.sms_consent === true, country: smsSettings(brand).country,
    });
    audit(brand.id, 'profiles.import', JSON.stringify({ ...result, invalid_rows: undefined }));
    return result;
  }, { big: true });
  r.get(`${B}/suppressions`, ({ brand }) => ({ rows: db.all('SELECT email, reason, ts FROM suppressions WHERE brand_id = ? ORDER BY ts DESC LIMIT 500', brand.id), total: db.get('SELECT COUNT(*) AS n FROM suppressions WHERE brand_id = ?', brand.id).n }));
  r.post(`${B}/suppressions/import`, ({ brand, body }) => ({ added: importSuppressions(app, brand.id, str(body.text, 5e6)) }), { big: true });

  // ---- lists and segments ----
  r.get(`${B}/lists`, ({ brand }) => ({
    lists: db.all(
      `SELECT l.*, (SELECT COUNT(*) FROM list_members m WHERE m.list_id = l.id) AS members,
              (SELECT COUNT(*) FROM list_members m JOIN profiles p ON p.id = m.profile_id WHERE m.list_id = l.id AND p.status = 'subscribed') AS subscribed,
              (SELECT COUNT(*) FROM list_members m JOIN profiles p ON p.id = m.profile_id WHERE m.list_id = l.id AND p.sms_status = 'subscribed' AND p.phone != '') AS sms_subscribed
         FROM lists l WHERE l.brand_id = ? ORDER BY l.name`, brand.id),
    segments: db.all('SELECT * FROM segments WHERE brand_id = ? ORDER BY name', brand.id).map((s) => ({ ...s, rules: parse(s.rules, {}) })),
  }));
  r.post(`${B}/lists`, ({ brand, body }) => ({ id: db.insert('INSERT INTO lists(brand_id, name, description, created_at) VALUES(?,?,?,?)', brand.id, str(body.name, 120).trim() || fail(400, 'Name the list.'), str(body.description, 300), app.now()) }));
  r.patch(`${B}/lists/:id`, ({ brand, params, body }) => {
    const l = own('lists', params.id, brand.id);
    db.run('UPDATE lists SET name = ?, description = ? WHERE id = ?', str(body.name ?? l.name, 120).trim() || l.name, str(body.description ?? l.description, 300), l.id);
    return { ok: true };
  });
  r.delete(`${B}/lists/:id`, ({ brand, params }) => {
    const l = own('lists', params.id, brand.id);
    const used = db.all('SELECT name, trigger_def FROM flows WHERE brand_id = ?', brand.id).find((f) => { const t = parse(f.trigger_def, {}); return t.type === 'list_join' && Number(t.list_id) === l.id; });
    if (used) fail(400, `The automation "${used.name}" starts from this list. Change or delete that first.`);
    db.run('DELETE FROM lists WHERE id = ?', l.id);
    return { ok: true };
  });
  r.post(`${B}/segments/preview`, ({ brand, body }) => {
    const rows = matchProfiles(app, brand.id, cleanRules(body.rules));
    return { count: rows.length, subscribed: rows.filter((p) => p.status === 'subscribed').length, sample: rows.slice(-8).reverse().map((p) => ({ id: p.id, email: p.email, first_name: p.first_name })) };
  });
  r.post(`${B}/segments`, ({ brand, body }) => ({ id: db.insert('INSERT INTO segments(brand_id, name, rules, created_at) VALUES(?,?,?,?)', brand.id, str(body.name, 120).trim() || fail(400, 'Name the segment.'), JSON.stringify(cleanRules(body.rules)), app.now()) }));
  r.patch(`${B}/segments/:id`, ({ brand, params, body }) => {
    const s = own('segments', params.id, brand.id);
    db.run('UPDATE segments SET name = ?, rules = ? WHERE id = ?', str(body.name ?? s.name, 120).trim() || s.name, body.rules ? JSON.stringify(cleanRules(body.rules)) : s.rules, s.id);
    return { ok: true };
  });
  r.delete(`${B}/segments/:id`, ({ brand, params }) => { db.run('DELETE FROM segments WHERE id = ?', own('segments', params.id, brand.id).id); return { ok: true }; });
  r.get(`${B}/event-names`, ({ brand }) => ({ names: db.all('SELECT name, COUNT(*) AS n, MAX(ts) AS last FROM events WHERE brand_id = ? GROUP BY name ORDER BY n DESC LIMIT 200', brand.id) }));
  r.get(`${B}/prop-names`, ({ brand }) => {
    const names = new Set();
    for (const p of db.all('SELECT props FROM profiles WHERE brand_id = ? ORDER BY id DESC LIMIT 500', brand.id)) for (const k of Object.keys(parse(p.props, {}))) names.add(k);
    return { names: [...names].sort() };
  });

  // ---- content: preview, test, templates ----
  r.post(`${B}/render`, ({ brand, body }) => {
    const sample = body.profile_id ? own('profiles', body.profile_id, brand.id) : { email: 'sam@example.com', first_name: 'Sam', last_name: 'Sample', props: {} };
    const event = body.sample_event && typeof body.sample_event === 'object' ? body.sample_event : {};
    // Previewed as a real person, product blocks show what that person would get; otherwise sample products.
    const products = body.profile_id ? productPicker(app, brand, sample.id, event) : samplePicker(app, brand);
    const ctx = contextFor(brand, sample, { unsubscribe_url: `${app.cfg.publicUrl}/u/sample`, event, now: app.now(), products });
    return buildEmail(withSignatures(app, brand), cleanContent(body.content || {}), ctx, { marketing: body.marketing !== false });
  });
  // ---- included sending: the brand's own domain on the install's sending account ----
  const managedState = (cfg) => ({ domain: cfg.domain || '', status: cfg.status || '', records: cfg.records || [] });
  const needManaged = () => { if (!managedOn(app)) fail(404, 'Not found.'); };
  const saveManaged = (brandId, cfg, extra = {}) => {
    db.run('UPDATE brands SET provider = ?, provider_config = ? WHERE id = ?', 'managed', app.secrets.encrypt(cfg), brandId);
    if (extra.from_email) db.run('UPDATE brands SET from_email = ? WHERE id = ?', extra.from_email, brandId);
  };
  // A slow answer from the sending service is saved only if the brand still uses that same domain, re-read now.
  const saveIfSame = (brandId, domainId, next) => {
    const b = db.get('SELECT provider, provider_config FROM brands WHERE id = ?', brandId);
    const cur = b?.provider === 'managed' ? app.secrets.decrypt(b.provider_config) : {};
    if (cur.domain_id === domainId) saveManaged(brandId, { ...cur, status: next.status, records: next.records });
  };
  r.get(`${B}/managed-domain`, async ({ brand }) => {
    needManaged();
    const cfg = brand.provider === 'managed' ? app.secrets.decrypt(brand.provider_config) : {};
    const sharedOffer = sharedOn(app) ? { domain: app.cfg.managed.sharedDomain, address: sharedAddress(app, brand.slug), limit: app.cfg.managed.sharedLimit } : null;
    if (cfg.shared) {
      const paused = !sharedOn(app) ? 'The shared sending address is switched off on this copy. Set up your own address below.' : sharedPause(app, brand.id, cfg);
      return { domain: null, shared: true, from_email: sharedOn(app) ? sharedAddress(app, cfg.local) : brand.from_email, reply_to: brand.reply_to, limit: limitFor(app, cfg), sent_this_month: sentThisMonth(app, brand.id), paused, shared_offer: sharedOffer };
    }
    if (!cfg.domain_id) return { domain: null, limit: app.cfg.managed.limit, shared_offer: sharedOffer };
    const d = await getDomain(app, cfg.domain_id);
    const next = { ...cfg, status: d.status, records: d.records };
    saveIfSame(brand.id, cfg.domain_id, next);
    return { ...managedState(next), limit: app.cfg.managed.limit, sent_this_month: accountSentThisMonth(app, brand.id) };
  });
  // A paused brand stays on the shared address until the owner resumes it, so switching away and back cannot clear a pause.
  const PAUSED_TEXT = 'Sending is paused for review. Ask the owner of this Own Your Email to resume it first.';
  // Checks the saved pause and the live numbers, so a brand that just crossed the line cannot slip away before a send notices.
  const isPaused = (brandId) => {
    const b = db.get('SELECT provider, provider_config FROM brands WHERE id = ?', brandId);
    if (b?.provider !== 'managed') return false;
    const cfg = app.secrets.decrypt(b.provider_config);
    return !!(cfg.paused || (cfg.shared && sharedOn(app) && sharedPause(app, brandId, cfg)));
  };
  const notPaused = (brand) => { if (isPaused(brand.id)) fail(400, PAUSED_TEXT); };
  // One domain change per brand at a time, so two quick clicks cannot leave a domain nobody can remove.
  const busy = new Set();
  const oneAtATime = async (brandId, fn) => {
    if (busy.has(brandId)) fail(409, 'A sending domain change is already under way. Wait a moment and refresh.');
    busy.add(brandId);
    try { return await fn(); } finally { busy.delete(brandId); }
  };
  r.post(`${B}/managed-domain`, ({ brand, body }) => oneAtATime(brand.id, async () => {
    needManaged();
    notPaused(brand);
    if (brand.provider === 'managed' && app.secrets.decrypt(brand.provider_config).domain_id) fail(409, 'This brand already has a sending domain. Remove it first to use a different one.');
    const want = sendingDomain(body.address || body.domain);
    if (!want) fail(400, 'Enter the address your emails should come from, such as hello@mail.yourbusiness.com.');
    const sd = app.cfg.managed.sharedDomain;
    // Nothing under the install's own web address: that would let one brand send in Own Your Email's name.
    const root = sd ? (sd.split('.').length >= 3 ? sd.split('.').slice(1).join('.') : sd) : '';
    if (root && (want.domain === root || want.domain.endsWith('.' + root))) fail(400, 'That domain belongs to Own Your Email. Enter an address on your own web address, such as hello@mail.yourbusiness.com.');
    const d = await createDomain(app, want.domain);
    // A pause saved while the sending service was answering wins: undo the new domain instead of erasing the pause.
    if (isPaused(brand.id)) { await deleteDomain(app, d.id).catch(() => {}); fail(400, PAUSED_TEXT); }
    // Reports for mail sent before the switch still arrive signed with the brand's old secret.
    const before = db.get('SELECT provider, provider_config FROM brands WHERE id = ?', brand.id);
    const oldSecret = before.provider !== 'none' && before.provider_config ? app.secrets.decrypt(before.provider_config).webhook_secret : '';
    const cfg = { domain_id: d.id, domain: d.name, status: d.status, records: d.records, ...(oldSecret ? { webhook_secret: oldSecret } : {}) };
    saveManaged(brand.id, cfg, { from_email: want.from });
    audit(brand.id, 'managed.domain_added', d.name);
    return { ...managedState(cfg), from_email: want.from || brand.from_email, limit: app.cfg.managed.limit };
  }), { limit: [20, 3600e3] });
  r.post(`${B}/managed-shared`, ({ brand, user }) => {
    if (!sharedOn(app)) fail(404, 'Not found.');
    if (brand.provider === 'managed' && app.secrets.decrypt(brand.provider_config).domain_id) fail(409, 'Remove your own sending domain first (the Remove button under it), then switch to the shared address.');
    useShared(brand.id, brand.slug, user);
    return { ok: true, from_email: sharedAddress(app, brand.slug) };
  });
  // The install's owner looked at a paused brand and lets it send again; bounces and reports are counted afresh from now.
  r.post(`${B}/managed-shared/resume`, ({ brand }) => {
    const cfg = brand.provider === 'managed' ? app.secrets.decrypt(brand.provider_config) : {};
    if (!cfg.shared) fail(400, 'This brand is not on the shared address.');
    const { paused, paused_at, ...rest } = cfg;
    db.run('UPDATE brands SET provider_config = ? WHERE id = ?', app.secrets.encrypt({ ...rest, cleared_at: app.now() }), brand.id);
    // Mail held by the pause goes on the next tick instead of waiting out its hold.
    db.run(`UPDATE messages SET send_after = ?, reason = '' WHERE brand_id = ? AND status = 'queued' AND reason LIKE 'waiting: Sending is paused%'`, app.now(), brand.id);
    audit(brand.id, 'managed.shared_resumed');
    return { ok: true };
  }, { owner: true });
  // The campaign limit, shared by every brand on this copy.
  const limitsOut = () => { const used = emailsUsed(app); const n = (x) => (Number.isFinite(x) ? x : null); return { ...campaignLimits(app), used_today: n(used.day), used_this_month: n(used.month) }; };
  r.get(`${A}/campaign-limits`, limitsOut, { owner: true });
  r.post(`${A}/campaign-limits`, ({ body }) => {
    for (const k of ['daily', 'monthly']) if (!Number.isInteger(body[k]) || body[k] < 0) fail(400, 'Use whole numbers. 0 means no limit.');
    const v = saveCampaignLimits(app, body);
    audit(null, 'campaign_limits', `${v.daily} a day, ${v.monthly} a month`);
    return limitsOut();
  }, { owner: true });
  // The owner's one-time setup of the shared domain on the install's sending account: shows the DNS records to add once.
  r.get(`${A}/shared-domain`, async () => {
    if (!sharedOn(app)) fail(404, 'Not found.');
    const name = app.cfg.managed.sharedDomain;
    const list = await listDomains(app);
    const found = list.find((d) => d.name === name);
    return found ? await getDomain(app, found.id) : { name, status: 'not_added', records: [] };
  }, { owner: true });
  r.post(`${A}/shared-domain`, async () => {
    if (!sharedOn(app)) fail(404, 'Not found.');
    const name = app.cfg.managed.sharedDomain;
    const found = (await listDomains(app)).find((d) => d.name === name);
    const d = found ? await verifyDomain(app, found.id) : await createDomain(app, name);
    audit(null, 'managed.shared_domain', `${name} ${d.status}`);
    return d;
  }, { owner: true, limit: [30, 3600e3] });
  r.post(`${B}/managed-domain/verify`, async ({ brand }) => {
    needManaged();
    const cfg = brand.provider === 'managed' ? app.secrets.decrypt(brand.provider_config) : {};
    if (!cfg.domain_id) fail(400, 'There is no sending domain to check yet.');
    const d = await verifyDomain(app, cfg.domain_id);
    const next = { ...cfg, status: d.status, records: d.records };
    saveIfSame(brand.id, cfg.domain_id, next);
    return { ...managedState(next), limit: app.cfg.managed.limit };
  }, { limit: [60, 3600e3] });
  r.delete(`${B}/managed-domain`, ({ brand }) => oneAtATime(brand.id, async () => {
    needManaged();
    notPaused(brand);
    // Only included sending is removed here; a brand that has since moved to its own service is left alone.
    if (brand.provider !== 'managed') fail(409, 'This brand no longer uses included sending. Refresh the page.');
    const cfg = app.secrets.decrypt(brand.provider_config);
    if (cfg.domain_id) await deleteDomain(app, cfg.domain_id);
    // With no way to send, the brand goes back to test mode (unless texts still have their own service).
    db.run(`UPDATE brands SET provider = 'none', provider_config = '', live = CASE WHEN sms_provider = 'none' THEN 0 ELSE live END WHERE id = ? AND provider = 'managed'`, brand.id);
    if (cfg.domain) audit(brand.id, 'managed.domain_removed', cfg.domain);
    return { ok: true };
  }));

  r.post(`${B}/test-send`, async ({ brand, body }) => {
    const to = normEmail(body.to);
    if (!validEmail(to)) fail(400, 'Enter the address to send the test to.');
    const content = { ...cleanContent(body.content || {}), marketing: body.marketing !== false, sample_event: body.sample_event && typeof body.sample_event === 'object' ? body.sample_event : {} };
    if (!content.subject.trim()) fail(400, 'Add a subject line first.');
    if (body.content?.reply_to && !content.reply_to) fail(400, 'The reply-to address does not look right.');
    audit(brand.id, 'test.send', to);
    return sendTest(app, brand, content, to);
  }, { limit: [30, 3600e3] });

  // ---- images for emails: kept on this server's disk and served from its public address ----
  r.post(`${B}/uploads`, ({ brand, body }) => {
    if (!app.cfg.dataDir) fail(400, 'This copy has no folder to keep images in.');
    let data;
    try { data = Buffer.from(String(body.data || '').replace(/^data:[^,]*,/, ''), 'base64'); } catch { fail(400, 'That file could not be read.'); }
    if (!data.length) fail(400, 'Choose an image first.');
    if (data.length > 1.4 * 1024 * 1024) fail(400, 'That image is over 1.4 MB. Make it smaller first: emails with heavy images load slowly and can be cut off.');
    // The file's own first bytes decide what it is, never its name.
    const hex = data.subarray(0, 12).toString('hex');
    const ext = hex.startsWith('89504e470d0a1a0a') ? 'png' : hex.startsWith('ffd8ff') ? 'jpg' : hex.startsWith('47494638') ? 'gif' : hex.startsWith('52494646') && hex.slice(16, 24) === '57454250' ? 'webp' : '';
    if (!ext) fail(400, 'Use a PNG, JPG, GIF or WebP image.');
    const dir = path.join(app.cfg.dataDir, 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    const name = `${rand(18)}.${ext}`;
    fs.writeFileSync(path.join(dir, name), data);
    audit(brand.id, 'image.upload', `${name} ${data.length} bytes`);
    return { url: `${app.cfg.publicUrl}/i/${name}`, local: app.cfg.isLocal };
  }, { limit: [60, 3600e3] });

  // ---- text messages: preview and test ----
  r.post(`${B}/sms-preview`, ({ brand, body }) => {
    const ctx = contextFor(brand, { email: 'sam@example.com', first_name: 'Sam', last_name: 'Sample', props: {} }, { event: body.sample_event && typeof body.sample_event === 'object' ? body.sample_event : {}, now: app.now() });
    const text = renderSms(brand, str(body.body, 2000), ctx, { marketing: body.marketing !== false });
    return { text, ...smsSegments(text) };
  });
  r.post(`${B}/test-sms`, async ({ brand, body }) => {
    audit(brand.id, 'test.sms', '');
    return sendTestSms(app, brand, str(body.body, 2000), body.to, { marketing: body.marketing !== false });
  }, { limit: [10, 60e3] });

  r.get(`${B}/templates`, ({ brand }) => ({ templates: db.all('SELECT * FROM templates WHERE brand_id = ? ORDER BY updated_at DESC', brand.id).map(templateOut) }));
  const checkReplyTo = (body) => { if (body.reply_to && !cleanReplyTo(body.reply_to)) fail(400, 'The reply-to address does not look right.'); };
  r.post(`${B}/templates`, ({ brand, body }) => {
    checkReplyTo(body);
    const c = cleanContent(body);
    return { id: db.insert('INSERT INTO templates(brand_id, name, subject, preheader, mode, blocks, html, from_name, reply_to, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      brand.id, str(body.name, 120).trim() || 'Untitled email', c.subject, c.preheader, c.mode, JSON.stringify(c.blocks), c.html, c.from_name, c.reply_to, app.now(), app.now()) };
  });
  r.patch(`${B}/templates/:id`, ({ brand, params, body }) => {
    const t = own('templates', params.id, brand.id);
    checkReplyTo(body);
    const c = cleanContent({ ...templateOut(t), ...body });
    db.run('UPDATE templates SET name = ?, subject = ?, preheader = ?, mode = ?, blocks = ?, html = ?, from_name = ?, reply_to = ?, updated_at = ? WHERE id = ?',
      str(body.name ?? t.name, 120).trim() || t.name, c.subject, c.preheader, c.mode, JSON.stringify(c.blocks), c.html, c.from_name, c.reply_to, app.now(), t.id);
    return { ok: true };
  });
  r.delete(`${B}/templates/:id`, ({ brand, params }) => { db.run('DELETE FROM templates WHERE id = ?', own('templates', params.id, brand.id).id); return { ok: true }; });

  // ---- saved signatures ----
  const sigOut = (s) => ({ id: s.id, name: s.name, html: s.html, is_default: !!s.is_default, updated_at: s.updated_at });
  let brandIdOf = 0;
  const sigBody = (body, old = {}) => {
    const name = cleanSigName(body.name ?? old.name);
    if (!name) fail(400, 'Name the signature.');
    const html = cleanRichHtml(str(body.html ?? old.html ?? '', 50000));
    // Names pick a signature in {% signature "Name" %}, so two must never share one.
    if (db.all('SELECT id, name FROM signatures WHERE brand_id = ?', brandIdOf).some((s) => s.id !== old.id && s.name.toLowerCase() === name.toLowerCase())) fail(400, `There is already a signature called "${name}".`);
    return { name, html };
  };
  const makeDefault = (brandId, id) => { db.run('UPDATE signatures SET is_default = 0 WHERE brand_id = ?', brandId); db.run('UPDATE signatures SET is_default = 1 WHERE id = ? AND brand_id = ?', id, brandId); };
  r.get(`${B}/signatures`, ({ brand }) => ({ signatures: db.all('SELECT * FROM signatures WHERE brand_id = ? ORDER BY is_default DESC, name', brand.id).map(sigOut) }));
  r.post(`${B}/signatures`, ({ brand, body }) => {
    if (db.get('SELECT COUNT(*) AS n FROM signatures WHERE brand_id = ?', brand.id).n >= 50) fail(400, 'A brand can keep up to 50 signatures.');
    brandIdOf = brand.id;
    const s = sigBody(body);
    return db.tx(() => {
      const id = db.insert('INSERT INTO signatures(brand_id, name, html, is_default, created_at, updated_at) VALUES(?,?,?,0,?,?)', brand.id, s.name, s.html, app.now(), app.now());
      // The first signature becomes the default, so a signature block works straight away.
      if (body.is_default || !db.get('SELECT 1 AS x FROM signatures WHERE brand_id = ? AND is_default = 1', brand.id)) makeDefault(brand.id, id);
      return { id };
    });
  });
  r.patch(`${B}/signatures/:id`, ({ brand, params, body }) => {
    const old = own('signatures', params.id, brand.id);
    brandIdOf = brand.id;
    const s = sigBody(body, old);
    const before = db.all('SELECT id, name FROM signatures WHERE brand_id = ?', brand.id);
    db.tx(() => {
      db.run('UPDATE signatures SET name = ?, html = ?, updated_at = ? WHERE id = ?', s.name, s.html, app.now(), old.id);
      if (s.name !== old.name) {
        // Emails that name this signature in a tag keep working after the rename.
        for (const table of ['templates', 'campaigns']) {
          for (const e of db.all(`SELECT id, blocks, html FROM ${table} WHERE brand_id = ?`, brand.id)) {
            const blocks = JSON.stringify(renameInBlocks(parse(e.blocks, []), before, old.id, s.name));
            const html = renameSignatureTags(e.html, before, old.id, s.name);
            if (blocks !== e.blocks || html !== e.html) db.run(`UPDATE ${table} SET blocks = ?, html = ? WHERE id = ?`, blocks, html, e.id);
          }
        }
        for (const f of db.all('SELECT id, steps FROM flows WHERE brand_id = ?', brand.id)) {
          const steps = parse(f.steps, []);
          walkSteps(steps, (x) => { if (x.type === 'email') { x.blocks = renameInBlocks(x.blocks || [], before, old.id, s.name); x.html = renameSignatureTags(x.html, before, old.id, s.name); } });
          const next = JSON.stringify(steps);
          if (next !== f.steps) db.run('UPDATE flows SET steps = ? WHERE id = ?', next, f.id);
        }
      }
      if (body.is_default === true) makeDefault(brand.id, old.id);
    });
    return { ok: true };
  });
  r.delete(`${B}/signatures/:id`, ({ brand, params }) => {
    const s = own('signatures', params.id, brand.id);
    db.tx(() => {
      db.run('DELETE FROM signatures WHERE id = ?', s.id);
      if (s.is_default) { const next = db.get('SELECT id FROM signatures WHERE brand_id = ? ORDER BY name LIMIT 1', brand.id); if (next) makeDefault(brand.id, next.id); }
    });
    return { ok: true };
  });

  // ---- the circuit breaker ----
  // The brand's bounce and spam numbers, the limits, and whether reports can arrive at all.
  r.get(`${B}/health`, ({ brand }) => {
    if (brand.live) brandPaused(app, brand);
    brand = db.get('SELECT * FROM brands WHERE id = ?', brand.id);
    const n = brandNumbers(app, brand);
    return { ...n, paused: brand.send_paused || '', paused_at: brand.send_paused_at || null, limits: BREAKER, reports: reportsStatus(app, brand, app.secrets.decrypt(brand.provider_config)) };
  });
  r.post(`${B}/health/resume`, ({ brand }) => {
    if (!brand.send_paused) fail(400, 'Sending is not paused.');
    resumeBrand(app, brand.id);
    audit(brand.id, 'sending.resumed', brand.send_paused);
    return { ok: true };
  });

  // ---- campaigns ----
  r.get(`${B}/campaigns`, ({ brand }) => ({
    campaigns: db.all('SELECT * FROM campaigns WHERE brand_id = ? ORDER BY id DESC', brand.id).map((c) => ({ ...campaignOut(c), html: undefined, blocks: undefined, stats: campaignStats(app, c.id) })),
  }));
  r.post(`${B}/campaigns`, ({ brand, body }) => {
    checkReplyTo(body);
    let c = cleanContent(body);
    if (body.template_id) { const t = own('templates', body.template_id, brand.id); c = cleanContent(templateOut(t)); }
    const ab = cleanAb(body);
    return { id: db.insert('INSERT INTO campaigns(brand_id, name, subject, preheader, mode, blocks, html, from_name, reply_to, audience, created_at, updated_at, channel, sms_body, subject_b, ab_pct, ab_hours) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      brand.id, str(body.name, 120).trim() || 'Untitled campaign', c.subject, c.preheader, c.mode, JSON.stringify(c.blocks), c.html, c.from_name, c.reply_to, JSON.stringify(cleanAudience(body.audience)), app.now(), app.now(),
      body.channel === 'sms' ? 'sms' : 'email', cleanSmsBody(body.sms_body), ab.subject_b, ab.ab_pct, ab.ab_hours) };
  });
  r.get(`${B}/campaigns/:id`, ({ brand, params }) => {
    const c = own('campaigns', params.id, brand.id);
    const aud = audienceProfiles(app, brand.id, c.audience, c.channel);
    const pause = sendingPause(app, brand.id, c.channel === 'sms' ? 'sms' : 'email');
    // shortcut: the list shows the first 500 by email, the count is always exact; page it if audiences that big need browsing.
    const who = [...aud.eligible].sort((a, b) => String(a.email).localeCompare(String(b.email))).slice(0, 500)
      .map((p) => ({ id: p.id, name: [p.first_name, p.last_name].filter(Boolean).join(' '), email: p.email, phone: c.channel === 'sms' ? p.phone : undefined }));
    return { campaign: campaignOut(c), stats: campaignStats(app, c.id), audience: { eligible: aud.eligible.length, total: aud.total, left_out: aud.left_out, unengaged: aud.unengaged, who },
      paused: pause ? { until: pause.until, reason: pause.reason } : null,
      limit_wait: brand.live && c.channel !== 'sms' && ['sending', 'testing'].includes(c.status) ? campaignWait(app) : null,
      send_paused: db.get('SELECT send_paused FROM brands WHERE id = ?', brand.id).send_paused };
  });
  // The pre-send check shown on the review screen. Stops block approval; warnings are advice.
  r.get(`${B}/campaigns/:id/check`, async ({ brand, params }) => checkCampaignBeforeSend(app, brand, own('campaigns', params.id, brand.id)));
  // Claude's read of the email. Asked for on its own, so a slow answer never holds up the review.
  r.get(`${B}/campaigns/:id/read`, async ({ brand, params }) => ({ problems: await readCampaign(app, brand, own('campaigns', params.id, brand.id)) }));
  r.patch(`${B}/campaigns/:id`, ({ brand, params, body }) => {
    const c = own('campaigns', params.id, brand.id);
    if (c.status !== 'draft') fail(400, 'This campaign is already approved. Cancel it to edit.');
    checkReplyTo(body);
    const n = cleanContent({ ...campaignOut(c), ...body });
    db.run('UPDATE campaigns SET name = ?, subject = ?, preheader = ?, mode = ?, blocks = ?, html = ?, from_name = ?, reply_to = ?, audience = ?, updated_at = ?, sms_body = ? WHERE id = ?',
      str(body.name ?? c.name, 120).trim() || c.name, n.subject, n.preheader, n.mode, JSON.stringify(n.blocks), n.html, n.from_name, n.reply_to,
      JSON.stringify(cleanAudience(body.audience ?? parse(c.audience, {}))), app.now(), body.sms_body != null ? cleanSmsBody(body.sms_body) : c.sms_body, c.id);
    const ab = cleanAb(body, c);
    db.run('UPDATE campaigns SET subject_b = ?, ab_pct = ?, ab_hours = ? WHERE id = ?', ab.subject_b, ab.ab_pct, ab.ab_hours, c.id);
    return { ok: true };
  });
  r.post(`${B}/campaigns/:id/approve`, ({ brand, params, body }) => {
    const c = own('campaigns', params.id, brand.id);
    if (c.status !== 'draft') fail(400, 'This campaign was already approved.');
    const sms = c.channel === 'sms';
    if (sms) {
      if (!c.sms_body.trim()) fail(400, 'Write the text message first.');
      if (brand.live && brand.sms_provider === 'none') fail(400, 'Connect a texting service in Settings first. (In test mode you can practise without one.)');
    } else {
      if (!c.subject.trim()) fail(400, 'Add a subject line first.');
      if (hasPlaceholder(c) || (c.ab_pct > 0 && PLACEHOLDER.test(c.subject_b))) fail(400, 'This email still has placeholder text in [brackets]. Replace it with your own words.');
      if (!brand.from_email) fail(400, 'Add a From address in Settings first.');
      if (!brand.postal_address.trim()) fail(400, 'Add your postal address in Settings first.');
      if (brand.live && brand.provider === 'none') fail(400, 'Connect a sending service in Settings first. (In test mode you can practise without one.)');
      const { stops } = lintCampaign(app, brand, c);
      if (stops.length) fail(400, stops[0].text);
    }
    const aud =audienceProfiles(app, brand.id, c.audience, c.channel);
    if (!aud.eligible.length) fail(400, sms ? 'Nobody in this audience has agreed to get texts yet.' : 'Nobody in this audience can receive marketing email yet.');
    if (Number(body.expected) !== aud.eligible.length) fail(409, `The audience changed: it is now ${aud.eligible.length} people. Review and approve again.`);
    const when = body.when === 'now' || !body.when ? app.now() : Number(body.when);
    if (!Number.isFinite(when) || when < app.now() - 60e3) fail(400, 'Pick a send time in the future.');
    db.run(`UPDATE campaigns SET status = 'scheduled', approved_at = ?, approved_live = ?, scheduled_at = ?, updated_at = ? WHERE id = ?`, app.now(), brand.live ? 1 : 0, when, app.now(), c.id);
    audit(brand.id, 'campaign.approve', `${c.name} -> ${aud.eligible.length} people, ${brand.live ? 'LIVE' : 'test mode'}`);
    return { ok: true, recipients: aud.eligible.length, live: !!brand.live };
  });
  r.post(`${B}/campaigns/:id/cancel`, ({ brand, params }) => {
    const c = own('campaigns', params.id, brand.id);
    if (c.status === 'scheduled') db.run(`UPDATE campaigns SET status = 'draft', approved_at = NULL, scheduled_at = NULL WHERE id = ?`, c.id);
    else if (c.status === 'sending' || c.status === 'paused' || c.status === 'testing') {
      db.tx(() => {
        db.run(`UPDATE messages SET status = 'skipped', reason = 'campaign cancelled' WHERE campaign_id = ? AND status = 'queued'`, c.id);
        db.run(`UPDATE campaigns SET status = 'cancelled', finished_at = ? WHERE id = ?`, app.now(), c.id);
      });
    } else fail(400, 'Nothing to cancel.');
    audit(brand.id, 'campaign.cancel', c.name);
    return { ok: true };
  });
  // A campaign the circuit breaker stopped: the owner has looked and wants the rest to go. Its numbers start again from now,
  // so it is stopped again if the rest of the list behaves the same way.
  r.post(`${B}/campaigns/:id/resume`, ({ brand, params }) => {
    const c = own('campaigns', params.id, brand.id);
    if (c.status !== 'paused') fail(400, 'This campaign is not paused.');
    db.tx(() => {
      // A subject test stopped before its winner was picked goes back to testing; its wait starts again.
      db.run(`UPDATE campaigns SET status = ?, paused_reason = '', resumed_at = ? WHERE id = ?`, !c.ab_winner && db.get(`SELECT 1 AS x FROM messages WHERE campaign_id = ? AND variant = 'A' LIMIT 1`, c.id) ? 'testing' : 'sending', app.now(), c.id);
      db.run(`UPDATE messages SET send_after = ? WHERE campaign_id = ? AND status = 'queued'`, app.now(), c.id);
    });
    audit(brand.id, 'campaign.resume', c.name);
    return { ok: true };
  });
  // People whose message failed (a wrong key, a full quota) get another try. Nobody who already got it is sent it again.
  r.post(`${B}/campaigns/:id/retry-failed`, ({ brand, params }) => {
    const c = own('campaigns', params.id, brand.id);
    if (c.status === 'paused') fail(400, 'This campaign is paused. Resume it first.');
    if (!['sent', 'sending', 'testing'].includes(c.status)) fail(400, 'Only a campaign that has started can be retried.');
    const n = db.tx(() => {
      const r = db.run(`UPDATE messages SET status = 'queued', attempts = 0, reason = 'retried by owner', send_after = ? WHERE campaign_id = ? AND status = 'failed' AND reason NOT LIKE '%may or may not have arrived%' AND reason NOT LIKE 'interrupted%'
        AND id NOT IN (SELECT message_id FROM message_events WHERE type = 'bounce')`, app.now(), c.id);
      // A subject test stays in testing, so its winner still goes out.
      if (Number(r.changes) && c.status !== 'testing') db.run(`UPDATE campaigns SET status = 'sending', finished_at = NULL WHERE id = ?`, c.id);
      return Number(r.changes);
    });
    audit(brand.id, 'campaign.retry_failed', `${c.name}: ${n}`);
    return { retried: n };
  });
  r.post(`${B}/campaigns/:id/duplicate`, ({ brand, params }) => {
    const c = own('campaigns', params.id, brand.id);
    return { id: db.insert('INSERT INTO campaigns(brand_id, name, subject, preheader, mode, blocks, html, from_name, reply_to, audience, created_at, updated_at, channel, sms_body, subject_b, ab_pct, ab_hours) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      brand.id, str(c.name + ' (copy)', 120), c.subject, c.preheader, c.mode, c.blocks, c.html, c.from_name, c.reply_to, c.audience, app.now(), app.now(), c.channel, c.sms_body, c.subject_b, c.ab_pct, c.ab_hours) };
  });
  r.delete(`${B}/campaigns/:id`, ({ brand, params }) => {
    const c = own('campaigns', params.id, brand.id);
    if (['scheduled', 'sending', 'paused', 'testing'].includes(c.status)) fail(400, 'Cancel the campaign before deleting it.');
    db.run('DELETE FROM campaigns WHERE id = ?', c.id);
    return { ok: true };
  });

  // ---- flows ----
  // Starter automations ship with [bracketed] prompts. They must never reach a real inbox.
  const PLACEHOLDER = /\[(Write|Subject|Tell|Answer|Say|Your|Add|Describe|Share|Remind|Offer|Explain|Ask|Thank|One more)\b[^\]\n]*\]/;
  const hasPlaceholder = (c) => PLACEHOLDER.test(c.subject || '') || (c.mode === 'html' ? PLACEHOLDER.test(c.html || '')
    : (Array.isArray(c.blocks) ? c.blocks : parse(c.blocks, [])).some((b) => PLACEHOLDER.test(`${b.text || ''} ${String(b.rich || '').replace(/<[^>]+>/g, ' ')} ${b.label || ''}`)));
  const flowProblems = (brand, f) => {
    const t = parse(f.trigger_def, {});
    const steps = parse(f.steps, []);
    const out = [];
    if (t.type === 'list_join') { if (!db.get('SELECT 1 AS x FROM lists WHERE id = ? AND brand_id = ?', t.list_id, brand.id)) out.push('Choose the list that starts this automation.'); }
    else if (t.type === 'event') { if (!t.event) out.push('Choose the event that starts this automation.'); }
    else out.push('Choose what starts this automation.');
    let emails = 0; let texts = 0;
    walkSteps(steps, (s) => {
      if (s.type === 'email') {
        emails++;
        if (!s.subject.trim()) out.push(`The email "${s.name || 'untitled'}" has no subject line.`);
        else if (hasPlaceholder(s)) out.push(`The email "${s.name || s.subject}" still has placeholder text in [brackets]. Replace it with your own words.`);
      }
      if (s.type === 'sms') { texts++; if (!String(s.body || '').trim()) out.push(`The text "${s.name || 'untitled'}" is empty.`); else if (PLACEHOLDER.test(s.body)) out.push(`The text "${s.name || 'untitled'}" still has placeholder text in [brackets].`); }
    });
    if (!emails && !texts) out.push('Add at least one email or text.');
    if (emails && !brand.from_email) out.push('Add a From address in Settings.');
    if (emails && f.kind === 'marketing' && !brand.postal_address.trim()) out.push('Add your postal address in Settings.');
    // "Order and account" email skips the unsubscribe link and reaches people who unsubscribed, so it may only answer
    // something the person did as a customer, never a sign-up or a shopping reminder.
    if (f.kind === 'transactional' && t.type === 'list_join') out.push('Joining a list starts marketing email. Set "Kind of message" to Marketing.');
    if (f.kind === 'transactional' && t.type === 'event' && MARKETING_EVENTS.includes(t.event)) out.push(`"${t.event}" starts a shopping reminder, which is marketing. Set "Kind of message" to Marketing.`);
    return out;
  };
  r.get(`${B}/flows`, ({ brand }) => ({
    flows: db.all('SELECT * FROM flows WHERE brand_id = ? ORDER BY id DESC', brand.id).map((f) => {
      const o = flowOut(f);
      let emails = 0;
      walkSteps(o.steps, (s) => { if (s.type === 'email' || s.type === 'sms') emails++; });
      const st = flowStats(app, f);
      return { ...o, steps: undefined, emails, stats: st.runs, money: st.money };
    }),
    recipes: (() => {
      // Orders and checkouts arrive on their own once Shopify is connected.
      const shop = !!db.get(`SELECT 1 AS x FROM shopify_stores WHERE brand_id = ? AND status = 'connected'`, brand.id);
      // An event that has already arrived at least once needs nothing more set up.
      const arrived = (e) => !!db.get('SELECT 1 AS x FROM events WHERE brand_id = ? AND name = ? LIMIT 1', brand.id, e);
      return RECIPES.map((x) => { const t = x.build().trigger; return { key: x.key, name: x.name, about: x.about, needs_site: t?.type === 'event' && !(shop && SHOPIFY_EVENTS.includes(t.event)) && !arrived(t.event) }; });
    })(),
  }));
  r.post(`${B}/flows`, ({ brand, body }) => {
    const recipe = RECIPES.find((x) => x.key === body.recipe);
    const src = recipe ? recipe.build() : body;
    // A starter that begins with "joins a list" starts from the brand's first list, so it works straight away.
    if (recipe && src.trigger?.type === 'list_join' && !src.trigger.list_id) src.trigger.list_id = db.get('SELECT id FROM lists WHERE brand_id = ? ORDER BY id LIMIT 1', brand.id)?.id || 0;
    return { id: db.insert('INSERT INTO flows(brand_id, name, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      brand.id, str(body.name || src.name, 120).trim() || 'Untitled automation', src.kind === 'transactional' ? 'transactional' : 'marketing',
      JSON.stringify(cleanTrigger(src.trigger)), REENTRY.includes(src.reentry) ? src.reentry : 'once', str(src.exit_event, 120), JSON.stringify(cleanSteps(src.steps)), app.now(), app.now()) };
  });
  r.get(`${B}/flows/:id`, ({ brand, params }) => {
    const f = own('flows', params.id, brand.id);
    return { flow: flowOut(f), stats: flowStats(app, f), problems: flowProblems(brand, f) };
  });
  r.patch(`${B}/flows/:id`, ({ brand, params, body }) => {
    const f = own('flows', params.id, brand.id);
    // A mistyped reply-to is refused, not quietly dropped.
    const checkSteps = (steps, depth = 0) => {
      if (!Array.isArray(steps) || depth > 6) return;
      for (const s of steps) {
        if (!s || typeof s !== 'object') continue;
        if (s.type === 'email' && String(s.reply_to || '').trim() && !cleanReplyTo(s.reply_to)) fail(400, `The reply-to address in "${str(s.name || s.subject, 60) || 'an email'}" does not look right.`);
        if (s.type === 'split') { checkSteps(s.yes, depth + 1); checkSteps(s.no, depth + 1); }
      }
    };
    checkSteps(body.steps);
    if (body.steps) {
      const oldSteps = parse(f.steps, []);
      const kept = new Set(); walkSteps(cleanSteps(body.steps), (x) => kept.add(x.id));
      // cleanSteps keeps existing ids, so "kept" is exactly the steps that survive this save.
      for (const run of db.all(`SELECT id, step_id FROM flow_runs WHERE flow_id = ? AND status = 'active' AND step_id IS NOT NULL`, f.id)) {
        let id = run.step_id;
        for (let guard = 0; id && !kept.has(id) && guard < 100; guard++) id = findStep(oldSteps, id)?.next || null;
        if (id !== run.step_id) db.run('UPDATE flow_runs SET step_id = ? WHERE id = ?', id, run.id); // null means "finished" on the next tick
      }
    }
    db.run('UPDATE flows SET name = ?, kind = ?, trigger_def = ?, reentry = ?, exit_event = ?, steps = ?, updated_at = ? WHERE id = ?',
      str(body.name ?? f.name, 120).trim() || f.name, body.kind ? (body.kind === 'transactional' ? 'transactional' : 'marketing') : f.kind,
      body.trigger ? JSON.stringify(cleanTrigger(body.trigger)) : f.trigger_def, REENTRY.includes(body.reentry) ? body.reentry : f.reentry,
      body.exit_event != null ? str(body.exit_event, 120).trim() : f.exit_event, body.steps ? JSON.stringify(cleanSteps(body.steps)) : f.steps, app.now(), f.id);
    const saved = db.get('SELECT * FROM flows WHERE id = ?', f.id);
    const problems = flowProblems(brand, saved);
    // An edit that breaks a live automation pauses it, instead of letting it misfire.
    if (saved.status === 'live' && problems.length) db.run(`UPDATE flows SET status = 'paused' WHERE id = ?`, f.id);
    return { flow: flowOut(db.get('SELECT * FROM flows WHERE id = ?', f.id)), problems };
  });
  r.post(`${B}/flows/:id/status`, ({ brand, params, body }) => {
    const f = own('flows', params.id, brand.id);
    const status = ['live', 'paused', 'draft'].includes(body.status) ? body.status : fail(400, 'Unknown status.');
    if (status === 'live') { const problems = flowProblems(brand, f); if (problems.length) fail(400, problems[0]); }
    // When a paused automation comes back, mail it held for more than a day is dropped (see sender.js), so note the moment.
    db.run('UPDATE flows SET status = ?, updated_at = ?, resumed_at = ? WHERE id = ?', status, app.now(), status === 'live' && f.status !== 'live' ? app.now() : f.resumed_at, f.id);
    audit(brand.id, 'flow.' + status, `${f.name} (${brand.live ? 'brand LIVE' : 'brand in test mode'})`);
    return { ok: true };
  });
  r.get(`${B}/flows/:id/runs`, ({ brand, params }) => ({
    runs: db.all('SELECT r.id, r.status, r.step_id, r.next_at, r.started_at, r.finished_at, r.exit_reason, p.email, p.id AS profile_id FROM flow_runs r JOIN profiles p ON p.id = r.profile_id WHERE r.flow_id = ? ORDER BY r.id DESC LIMIT 100', own('flows', params.id, brand.id).id),
  }));
  r.post(`${B}/flows/:id/duplicate`, ({ brand, params }) => {
    const f = own('flows', params.id, brand.id);
    return { id: db.insert('INSERT INTO flows(brand_id, name, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      brand.id, str(f.name + ' (copy)', 120), f.kind, f.trigger_def, f.reentry, f.exit_event, JSON.stringify(cleanSteps(parse(f.steps, []).map(function reid(s) { return { ...s, id: undefined, yes: s.yes?.map(reid), no: s.no?.map(reid) }; }))), app.now(), app.now()) };
  });
  r.delete(`${B}/flows/:id`, ({ brand, params }) => {
    const f = own('flows', params.id, brand.id);
    db.tx(() => { db.run(`UPDATE messages SET status = 'skipped', reason = 'automation deleted' WHERE flow_id = ? AND status = 'queued'`, f.id); db.run('DELETE FROM flows WHERE id = ?', f.id); });
    audit(brand.id, 'flow.delete', f.name);
    return { ok: true };
  });

  // ---- outbox ----
  r.get(`${B}/messages`, ({ brand, query }) => {
    const page = Math.max(1, Number(query.get('page')) || 1);
    const size = 50;
    const where = ['m.brand_id = ?'];
    const args = [brand.id];
    const status = str(query.get('status'), 20);
    const kind = str(query.get('kind'), 20);
    if (status) { where.push('m.status = ?'); args.push(status); }
    if (kind) { where.push('m.kind = ?'); args.push(kind); }
    if (['email', 'sms'].includes(query.get('channel'))) { where.push('m.channel = ?'); args.push(query.get('channel')); }
    if (Number(query.get('campaign'))) { where.push('m.campaign_id = ?'); args.push(Number(query.get('campaign'))); }
    if (Number(query.get('flow'))) { where.push('m.flow_id = ?'); args.push(Number(query.get('flow'))); }
    const total = db.get(`SELECT COUNT(*) AS n FROM messages m WHERE ${where.join(' AND ')}`, ...args).n;
    const rows = db.all(
      `SELECT m.id, m.kind, m.channel, m.to_phone, m.to_email, m.subject, m.status, m.reason, m.created_at, m.send_after, m.sent_at, m.opened_at, m.clicked_at, m.profile_id, m.campaign_id, m.flow_id,
              c.name AS campaign_name, f.name AS flow_name
         FROM messages m LEFT JOIN campaigns c ON c.id = m.campaign_id AND c.brand_id = m.brand_id LEFT JOIN flows f ON f.id = m.flow_id AND f.brand_id = m.brand_id
        WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT ? OFFSET ?`, ...args, size, (page - 1) * size);
    return { total, page, size, rows };
  });
  r.get(`${B}/messages/:id`, ({ brand, params }) => {
    const m = own('messages', params.id, brand.id);
    // Take the tracking pixel out, so reading an email here is never counted as the recipient opening it.
    m.html = String(m.html || '').replace(/<img\b[^>]*\/t\/o\/[^>]*>/gi, '');
    return { message: { ...m, token: undefined }, events: db.all('SELECT type, url, ts FROM message_events WHERE message_id = ? ORDER BY ts DESC LIMIT 100', m.id) };
  });
  r.post(`${B}/messages/:id/cancel`, ({ brand, params }) => {
    const m = own('messages', params.id, brand.id);
    return { cancelled: Number(db.run(`UPDATE messages SET status = 'skipped', reason = 'cancelled by owner' WHERE id = ? AND status = 'queued'`, m.id).changes) > 0 };
  });

  // ---- sign-up forms ----
  const formOut = (f) => ({ ...f, config: parse(f.config, {}), url: `${app.cfg.publicUrl}/f/${f.token}` });
  const cleanForm = (c = {}) => ({
    headline: str(c.headline, 120), text: str(c.text, 400), button: str(c.button, 40) || 'Sign up', success: str(c.success, 300) || 'You are on the list.',
    double_optin: c.double_optin !== false && c.double_optin !== 'false', ask_name: !!c.ask_name, consent_text: str(c.consent_text, 300), ask_phone: !!c.ask_phone, sms_consent_text: str(c.sms_consent_text, 400),
    // Shown once someone has signed up (after they confirm, when confirming is on). Create the code itself in Shopify.
    discount_code: str(c.discount_code, 40).trim(),
    // A pop-up on the shop's own site, drawn by the site script. Only the newest form with it on is used.
    popup: {
      on: !!c.popup?.on, show: POPUP_SHOW.includes(c.popup?.show) ? c.popup.show : 'delay',
      delay: Math.max(0, Math.min(120, Math.round(Number(c.popup?.delay ?? 8)) || 0)),
      again: Math.max(1, Math.min(90, Math.round(Number(c.popup?.again ?? 14)) || 14)),
      teaser: str(c.popup?.teaser, 40).trim(),
    },
  });
  r.get(`${B}/forms`, ({ brand }) => ({ forms: db.all('SELECT f.*, l.name AS list_name FROM forms f JOIN lists l ON l.id = f.list_id WHERE f.brand_id = ? ORDER BY f.id DESC', brand.id).map(formOut) }));
  r.post(`${B}/forms`, ({ brand, body }) => {
    const l = own('lists', body.list_id, brand.id);
    return { id: db.insert('INSERT INTO forms(brand_id, list_id, name, config, token, created_at) VALUES(?,?,?,?,?,?)', brand.id, l.id, str(body.name, 120).trim() || 'Sign-up form', JSON.stringify(cleanForm(body.config)), rand(12), app.now()) };
  });
  r.patch(`${B}/forms/:id`, ({ brand, params, body }) => {
    const f = own('forms', params.id, brand.id);
    const listId = body.list_id ? own('lists', body.list_id, brand.id).id : f.list_id;
    db.run('UPDATE forms SET name = ?, list_id = ?, config = ? WHERE id = ?', str(body.name ?? f.name, 120).trim() || f.name, listId, JSON.stringify(cleanForm({ ...parse(f.config, {}), ...(body.config || {}) })), f.id);
    return { ok: true };
  });
  r.delete(`${B}/forms/:id`, ({ brand, params }) => { db.run('DELETE FROM forms WHERE id = ?', own('forms', params.id, brand.id).id); return { ok: true }; });
  // ---- Own Your Replies: connections from Own Your Post and their offer pages (replies.js) ----
  repliesAdminRoutes(r, app, B);

  r.get(`${B}/audit`, ({ brand }) => ({ rows: db.all('SELECT action, detail, ts FROM audit WHERE brand_id = ? ORDER BY id DESC LIMIT 100', brand.id) }));

  // ---- backups (owner only: a backup holds every brand's people, the saved sending keys and the key that unlocks them) ----
  const backupRows = () => listBackups(backupsDir(app.cfg), { sizes: true }).map((b) => ({ name: b.name, at: new Date(b.at).toISOString(), size: b.size }));
  const backupStatus = () => ({
    daily: app.cfg.backupDaily === true, keep: backupKeep(app.cfg),
    last_error: app.backupError ? { at: new Date(app.backupError.at).toISOString(), message: app.backupError.message } : null,
    backups: app.cfg.dataDir ? backupRows() : [],
    link: backupLinkInfo(app),
  });
  r.get(`${A}/backups`, () => backupStatus(), { owner: true });
  r.post(`${A}/backups`, async () => {
    let made;
    try { made = await runBackupInBackground(app); } catch (e) { fail(e.status || 500, e.status ? e.message : 'The backup could not be taken. The reason is shown under "last error".'); }
    return { ok: true, backup: { name: made.name, at: new Date(made.at).toISOString(), people: made.people }, ...backupStatus() };
  }, { owner: true, limit: [12, 3600e3] });
  // The newest backup as one .tar.gz file: the database copy, secret.key and uploads. Streamed, never cached.
  r.get(`${A}/backups/latest.tar.gz`, async ({ res }) => {
    if ((await sendNewestBackup(app, res)) === 'none') fail(404, 'There is no backup yet. Take one first.');
    return null;
  }, { owner: true, limit: [12, 3600e3] });
  // The backup link: one private address a scheduled job can use to fetch the newest backup without signing in.
  // The address is given once, here. Making a new one stops the old one.
  r.post(`${A}/backups/link`, () => { const made = createBackupLink(app); app.log('backup link created'); return made; }, { owner: true, limit: [12, 3600e3] });
  r.delete(`${A}/backups/link`, () => { cancelBackupLink(app); app.log('backup link cancelled'); return { ok: true }; }, { owner: true });
}
