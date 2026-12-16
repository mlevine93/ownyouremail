// SQLite storage using Node's built-in driver. No native modules to install.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { CREDIT_SELECT } from './revenue.js';

// Each entry runs once, in order. Never edit an entry after release: add a new one.
export const MIGRATIONS = [
  `
  CREATE TABLE users(
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE sessions(
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);

  CREATE TABLE brands(
    id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    from_name TEXT NOT NULL DEFAULT '', from_email TEXT NOT NULL DEFAULT '', reply_to TEXT NOT NULL DEFAULT '',
    postal_address TEXT NOT NULL DEFAULT '', website TEXT NOT NULL DEFAULT '', logo_url TEXT NOT NULL DEFAULT '',
    theme TEXT NOT NULL DEFAULT '{}',
    provider TEXT NOT NULL DEFAULT 'none', provider_config TEXT NOT NULL DEFAULT '',
    live INTEGER NOT NULL DEFAULT 0, rate_per_min INTEGER NOT NULL DEFAULT 30,
    track_opens INTEGER NOT NULL DEFAULT 1, track_clicks INTEGER NOT NULL DEFAULT 1,
    public_key TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE api_keys(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL,
    created_at INTEGER NOT NULL, last_used_at INTEGER);

  CREATE TABLE profiles(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    email TEXT NOT NULL, first_name TEXT NOT NULL DEFAULT '', last_name TEXT NOT NULL DEFAULT '',
    props TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'none',
    consent_source TEXT NOT NULL DEFAULT '', consent_at INTEGER,
    token TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(brand_id, email));
  CREATE INDEX profiles_brand_status ON profiles(brand_id, status);

  CREATE TABLE lists(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
  CREATE TABLE list_members(
    list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    added_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(list_id, profile_id));
  CREATE INDEX list_members_profile ON list_members(profile_id);
  CREATE TABLE segments(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    name TEXT NOT NULL, rules TEXT NOT NULL DEFAULT '{"match":"all","conditions":[]}', created_at INTEGER NOT NULL);

  CREATE TABLE events(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    name TEXT NOT NULL, props TEXT NOT NULL DEFAULT '{}', value REAL, ts INTEGER NOT NULL, dedupe_key TEXT);
  CREATE UNIQUE INDEX events_dedupe ON events(brand_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
  CREATE INDEX events_profile ON events(profile_id, name, ts);
  CREATE INDEX events_brand ON events(brand_id, ts);

  CREATE TABLE templates(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    name TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', preheader TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'blocks', blocks TEXT NOT NULL DEFAULT '[]', html TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

  CREATE TABLE campaigns(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    name TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', preheader TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'blocks', blocks TEXT NOT NULL DEFAULT '[]', html TEXT NOT NULL DEFAULT '',
    audience TEXT NOT NULL DEFAULT '{"all":false,"lists":[],"segments":[],"exclude_lists":[],"exclude_segments":[]}',
    status TEXT NOT NULL DEFAULT 'draft',
    scheduled_at INTEGER, approved_at INTEGER, approved_live INTEGER NOT NULL DEFAULT 0, started_at INTEGER, finished_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

  CREATE TABLE flows(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', kind TEXT NOT NULL DEFAULT 'marketing',
    trigger_def TEXT NOT NULL DEFAULT '{}', reentry TEXT NOT NULL DEFAULT 'once', exit_event TEXT NOT NULL DEFAULT '',
    steps TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE flow_runs(
    id INTEGER PRIMARY KEY AUTOINCREMENT, flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
    brand_id INTEGER NOT NULL, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'active', step_id TEXT, next_at INTEGER,
    context TEXT NOT NULL DEFAULT '{}', started_at INTEGER NOT NULL, finished_at INTEGER,
    exit_reason TEXT NOT NULL DEFAULT '');
  CREATE INDEX flow_runs_due ON flow_runs(status, next_at);
  CREATE INDEX flow_runs_flow ON flow_runs(flow_id, profile_id);

  CREATE TABLE messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    profile_id INTEGER REFERENCES profiles(id) ON DELETE SET NULL,
    kind TEXT NOT NULL, campaign_id INTEGER, flow_id INTEGER, step_id TEXT, run_id INTEGER,
    to_email TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', html TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued', reason TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '', provider_id TEXT NOT NULL DEFAULT '',
    token TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, send_after INTEGER NOT NULL,
    sent_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
    opened_at INTEGER, clicked_at INTEGER, opens INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0);
  CREATE UNIQUE INDEX messages_campaign_once ON messages(campaign_id, profile_id) WHERE campaign_id IS NOT NULL;
  CREATE UNIQUE INDEX messages_flow_once ON messages(run_id, step_id) WHERE run_id IS NOT NULL;
  CREATE INDEX messages_queue ON messages(status, send_after);
  CREATE INDEX messages_brand ON messages(brand_id, created_at);
  CREATE INDEX messages_profile ON messages(profile_id);
  CREATE INDEX messages_provider ON messages(provider_id);
  CREATE TABLE message_events(
    id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    brand_id INTEGER NOT NULL, type TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL);
  CREATE INDEX message_events_msg ON message_events(message_id);

  CREATE TABLE suppressions(
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE, email TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL, PRIMARY KEY(brand_id, email));

  CREATE TABLE forms(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    name TEXT NOT NULL, config TEXT NOT NULL DEFAULT '{}', token TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL);

  CREATE TABLE audit(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL);
  `,
  `
  ALTER TABLE users ADD COLUMN name TEXT NOT NULL DEFAULT '';
  ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member';
  ALTER TABLE users ADD COLUMN all_brands INTEGER NOT NULL DEFAULT 0;
  UPDATE users SET role = 'owner', all_brands = 1 WHERE id = (SELECT MIN(id) FROM users);
  CREATE TABLE user_brands(
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    PRIMARY KEY(user_id, brand_id));
  CREATE TABLE invites(
    id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL DEFAULT '',
    all_brands INTEGER NOT NULL DEFAULT 0, brands TEXT NOT NULL DEFAULT '[]', created_by INTEGER,
    expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL);
  `,
  `
  CREATE TABLE signatures(
    id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    name TEXT NOT NULL, html TEXT NOT NULL DEFAULT '', is_default INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE INDEX signatures_brand ON signatures(brand_id);
  ALTER TABLE templates ADD COLUMN from_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE templates ADD COLUMN reply_to TEXT NOT NULL DEFAULT '';
  ALTER TABLE campaigns ADD COLUMN from_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE campaigns ADD COLUMN reply_to TEXT NOT NULL DEFAULT '';
  ALTER TABLE messages ADD COLUMN from_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE messages ADD COLUMN reply_to TEXT NOT NULL DEFAULT '';
  `,
  `
  ALTER TABLE profiles ADD COLUMN phone TEXT NOT NULL DEFAULT '';
  ALTER TABLE profiles ADD COLUMN sms_status TEXT NOT NULL DEFAULT 'none';
  ALTER TABLE profiles ADD COLUMN sms_consent_source TEXT NOT NULL DEFAULT '';
  ALTER TABLE profiles ADD COLUMN sms_consent_at INTEGER;
  CREATE INDEX profiles_phone ON profiles(brand_id, phone);
  ALTER TABLE brands ADD COLUMN sms_provider TEXT NOT NULL DEFAULT 'none';
  ALTER TABLE brands ADD COLUMN sms_config TEXT NOT NULL DEFAULT '';
  ALTER TABLE brands ADD COLUMN sms_settings TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'email';
  ALTER TABLE messages ADD COLUMN to_phone TEXT NOT NULL DEFAULT '';
  ALTER TABLE campaigns ADD COLUMN channel TEXT NOT NULL DEFAULT 'email';
  ALTER TABLE campaigns ADD COLUMN sms_body TEXT NOT NULL DEFAULT '';
  `,
  `
  CREATE INDEX messages_campaign_stats ON messages(campaign_id, status, opened_at, clicked_at) WHERE campaign_id IS NOT NULL;
  CREATE INDEX messages_flow_stats ON messages(flow_id, step_id, status, opened_at, clicked_at) WHERE flow_id IS NOT NULL;
  CREATE INDEX messages_brand_stats ON messages(brand_id, created_at, status, kind, opened_at, clicked_at);
  CREATE INDEX messages_bodies ON messages(created_at) WHERE html != '';
  CREATE INDEX flow_runs_profile ON flow_runs(profile_id, status);
  ALTER TABLE campaigns ADD COLUMN paused_reason TEXT NOT NULL DEFAULT '';
  CREATE TABLE sms_optouts(
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE, phone TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL, PRIMARY KEY(brand_id, phone));
  CREATE TABLE sms_inbound(
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE, sid TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY(brand_id, sid));
  `,
  `
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  `
  CREATE TABLE shopify_stores(
    brand_id INTEGER PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
    shop TEXT NOT NULL, config TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
    list_id INTEGER, state TEXT NOT NULL DEFAULT '', state_expires INTEGER,
    sync TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '',
    connected_at INTEGER, last_event_at INTEGER, updated_at INTEGER NOT NULL);
  CREATE UNIQUE INDEX shopify_stores_shop ON shopify_stores(shop);
  CREATE TABLE shopify_seen(id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
  `,
  `
  CREATE INDEX profiles_shopify_customer ON profiles(brand_id, json_extract(props, '$.shopify_customer_id'));
  ALTER TABLE flows ADD COLUMN resumed_at INTEGER;
  `,
  `
  ALTER TABLE brands ADD COLUMN send_paused TEXT NOT NULL DEFAULT '';
  ALTER TABLE brands ADD COLUMN send_paused_at INTEGER;
  ALTER TABLE brands ADD COLUMN health_cleared_at INTEGER;
  ALTER TABLE campaigns ADD COLUMN resumed_at INTEGER;
  CREATE INDEX message_events_brand ON message_events(brand_id, type);
  UPDATE messages SET sent_at = (SELECT MIN(e.ts) FROM message_events e WHERE e.message_id = messages.id AND e.type = 'bounce')
    WHERE status = 'failed' AND sent_at IS NULL AND EXISTS (SELECT 1 FROM message_events e WHERE e.message_id = messages.id AND e.type = 'bounce');
  UPDATE message_events SET type = 'soft_bounce' WHERE type = 'bounce'
    AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = message_events.message_id AND m.status = 'failed')
    AND NOT EXISTS (SELECT 1 FROM messages m JOIN suppressions s ON s.brand_id = m.brand_id AND s.email = m.to_email
      WHERE m.id = message_events.message_id AND s.reason = 'bounce' AND ABS(s.ts - message_events.ts) < 600000);
  `,
  `
  ALTER TABLE brands ADD COLUMN tracking_since INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE INDEX message_events_ts ON message_events(ts);
  `,
  `
  ALTER TABLE messages ADD COLUMN claim_mark TEXT NOT NULL DEFAULT '';
  ALTER TABLE messages ADD COLUMN retry_until INTEGER;
  `,
  `
  CREATE TABLE hosted_accounts(
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT UNIQUE NOT NULL, customer_id TEXT NOT NULL DEFAULT '',
    subscription_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
    user_id INTEGER UNIQUE REFERENCES users(id) ON DELETE SET NULL, invite_id INTEGER,
    status TEXT NOT NULL DEFAULT 'paid', checked_at INTEGER, claimed_at INTEGER, created_at INTEGER NOT NULL);
  CREATE TABLE hosted_brands(
    brand_id INTEGER PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES hosted_accounts(id) ON DELETE CASCADE);
  `,
  `
  CREATE TABLE order_credits(
    event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    message_id INTEGER, campaign_id INTEGER, flow_id INTEGER, step_id TEXT,
    value REAL NOT NULL, currency TEXT NOT NULL DEFAULT '', touch TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL);
  CREATE INDEX order_credits_campaign ON order_credits(campaign_id) WHERE campaign_id IS NOT NULL;
  CREATE INDEX order_credits_flow ON order_credits(flow_id, step_id) WHERE flow_id IS NOT NULL;
  CREATE INDEX order_credits_brand ON order_credits(brand_id, ts);
  INSERT OR IGNORE INTO order_credits(event_id, brand_id, message_id, campaign_id, flow_id, step_id, value, currency, touch, ts) ${CREDIT_SELECT};
  `,
  // When a shop's site last loaded the product-view script. Email links carry the visitor code only for shops that have it.
  `
  CREATE TABLE IF NOT EXISTS site_seen(brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE, host TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY(brand_id, host));
  `,
  // The shop's products, for product blocks in emails: from Shopify (with the products scope) and from product views.
  `
  CREATE TABLE IF NOT EXISTS products(brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE, product_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', image TEXT NOT NULL DEFAULT '', price REAL, currency TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active', source TEXT NOT NULL DEFAULT '', sold_30d INTEGER NOT NULL DEFAULT 0, shop_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
    PRIMARY KEY(brand_id, product_id));
  `,
  // A/B subject tests: a second subject, the share of the audience each subject is tried on, how long to wait, the winner.
  `
  ALTER TABLE campaigns ADD COLUMN subject_b TEXT NOT NULL DEFAULT '';
  ALTER TABLE campaigns ADD COLUMN ab_pct INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE campaigns ADD COLUMN ab_hours INTEGER NOT NULL DEFAULT 4;
  ALTER TABLE campaigns ADD COLUMN ab_winner TEXT NOT NULL DEFAULT '';
  ALTER TABLE campaigns ADD COLUMN ab_metric TEXT NOT NULL DEFAULT '';
  ALTER TABLE campaigns ADD COLUMN ab_rest TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE messages ADD COLUMN variant TEXT NOT NULL DEFAULT '';
  `,
  // Connected apps (Claude, ChatGPT and others) signing in with OAuth. A grant is one login allowing one app;
  // codes and tokens are stored only as hashes and go when the grant goes.
  `
  CREATE TABLE oauth_clients(id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE oauth_codes(code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, scope TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL);
  CREATE TABLE oauth_grants(id INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, scope TEXT NOT NULL, redirect_uri TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_used_at INTEGER);
  CREATE TABLE oauth_tokens(token_hash TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL);
  CREATE INDEX oauth_tokens_grant ON oauth_tokens(grant_id);
  `,
  // Assistant keys: a login makes one for Claude Code or any screen that asks for an API key.
  // The key itself is not stored, only its hash. It sees the same brands as that login.
  `
  CREATE TABLE connector_keys(
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL, scope TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used_at INTEGER);
  CREATE INDEX connector_keys_user ON connector_keys(user_id);
  `,
  // Back in stock: who asked to hear about which sold-out product (variant_id '' = any variant), and when they were told.
  `
  CREATE TABLE restock_waits(id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, product_id TEXT NOT NULL, variant_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, notified_at INTEGER, UNIQUE(profile_id, product_id, variant_id));
  CREATE INDEX restock_waits_product ON restock_waits(brand_id, product_id);
  `,
  // A demo shop of made-up people (server/demo.js). It can never leave test mode.
  `
  ALTER TABLE brands ADD COLUMN demo INTEGER NOT NULL DEFAULT 0;
  `,
  // Own Your Replies (server/replies.js, docs/REPLIES.md): connections from Own Your Post, offer pages, double opt-in
  // attempts and the credit each confirmed sign-up gives one offer. Codes, tokens and nonces are stored as hashes or
  // sealed. A person is "new" to a brand once, ever (reply_credits_new_once); an offer counts a person once.
  `
  CREATE TABLE reply_pair_codes(id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT UNIQUE NOT NULL,
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE, list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    run_automations INTEGER NOT NULL DEFAULT 0, created_by INTEGER, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL);
  CREATE TABLE reply_grants(id INTEGER PRIMARY KEY AUTOINCREMENT, key_id TEXT UNIQUE NOT NULL, secret TEXT NOT NULL DEFAULT '',
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE, list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    run_automations INTEGER NOT NULL DEFAULT 0, peer_origin TEXT NOT NULL, peer_workspace_id TEXT NOT NULL, peer_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', created_by INTEGER, created_at INTEGER NOT NULL, confirmed_at INTEGER, revoked_at INTEGER, last_used_at INTEGER);
  CREATE INDEX reply_grants_brand ON reply_grants(brand_id);
  CREATE TABLE reply_nonces(grant_id INTEGER NOT NULL REFERENCES reply_grants(id) ON DELETE CASCADE, nonce TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY(grant_id, nonce));
  CREATE INDEX reply_nonces_ts ON reply_nonces(ts);
  CREATE TABLE reply_campaigns(id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT UNIQUE NOT NULL, public_token TEXT UNIQUE NOT NULL,
    grant_id INTEGER NOT NULL REFERENCES reply_grants(id) ON DELETE CASCADE, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE, destination_id TEXT NOT NULL, revision INTEGER NOT NULL,
    idem_key TEXT NOT NULL, request_digest TEXT NOT NULL, name TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    resource_url TEXT NOT NULL DEFAULT '', signup_text TEXT NOT NULL DEFAULT '', signup_on INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(grant_id, idem_key), UNIQUE(grant_id, destination_id, revision));
  CREATE INDEX reply_campaigns_brand ON reply_campaigns(brand_id, id);
  CREATE TABLE reply_attempts(id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL REFERENCES reply_campaigns(id) ON DELETE CASCADE,
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE, list_id INTEGER NOT NULL,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, token_hash TEXT UNIQUE NOT NULL,
    consent_text TEXT NOT NULL, consent_version TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER);
  CREATE INDEX reply_attempts_campaign ON reply_attempts(campaign_id, status);
  CREATE INDEX reply_attempts_profile ON reply_attempts(profile_id);
  CREATE TABLE reply_credits(id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    campaign_id INTEGER NOT NULL REFERENCES reply_campaigns(id) ON DELETE CASCADE, attempt_id INTEGER NOT NULL,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('new','returning')), ts INTEGER NOT NULL,
    UNIQUE(campaign_id, profile_id));
  CREATE UNIQUE INDEX reply_credits_new_once ON reply_credits(brand_id, profile_id) WHERE kind = 'new';
  `,
];

export function openDb(file = ':memory:') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const version = raw.prepare('PRAGMA user_version').get().user_version;
  if (version > MIGRATIONS.length) { raw.close(); throw new Error('This database was made by a newer version of the app. Update the app; do not run an older copy on it.'); }
  for (let i = version; i < MIGRATIONS.length; i++) {
    raw.exec('BEGIN');
    try {
      raw.exec(MIGRATIONS[i]);
      raw.exec(`PRAGMA user_version = ${i + 1}`);
      raw.exec('COMMIT');
    } catch (e) {
      raw.exec('ROLLBACK');
      throw e;
    }
  }
  const cache = new Map();
  const stmt = (sql) => {
    let s = cache.get(sql);
    if (!s) { s = raw.prepare(sql); cache.set(sql, s); }
    return s;
  };
  // node:sqlite rejects undefined and booleans, so normalise them here.
  const fix = (p) => p.map((v) => (v === undefined ? null : v === true ? 1 : v === false ? 0 : v));
  let depth = 0;
  return {
    raw,
    get: (sql, ...p) => stmt(sql).get(...fix(p)),
    all: (sql, ...p) => stmt(sql).all(...fix(p)),
    run: (sql, ...p) => stmt(sql).run(...fix(p)),
    insert: (sql, ...p) => Number(stmt(sql).run(...fix(p)).lastInsertRowid),
    tx(fn) {
      if (depth) return fn();
      raw.exec('BEGIN IMMEDIATE'); // if this fails (database busy), nothing was started and the count below stays right
      depth++;
      try { const r = fn(); raw.exec('COMMIT'); return r; }
      catch (e) { raw.exec('ROLLBACK'); throw e; }
      finally { depth--; }
    },
    close: () => raw.close(),
  };
}

export const parse = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
