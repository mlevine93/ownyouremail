import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { matchProfiles, evaluate } from '../server/rules.js';

test('0.7.5: a segment over 20,000 people is worked out in a few queries and matches the person-by-person answer', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oye-scale-'));
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: path.join(dataDir, 'mailroom.db'), trustProxy: false, dataDir };
  const now = Date.UTC(2026, 0, 1);
  const { app } = createApp(cfg, { db: openDb(cfg.dbFile), now: () => now, log: () => {} });
  try {
    const { db } = app;
    const b = db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('a','A','A','a@a.test','1 Main St','none',0,'pk',600,?)`, now);
    const other = db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('b','B','B','b@b.test','1 Main St','none',0,'pk2',600,?)`, now);
    const list = db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'VIP', ?)`, b, now);
    db.tx(() => {
      for (let i = 0; i < 20000; i++) {
        const id = db.insert(`INSERT INTO profiles(brand_id, email, status, token, created_at, updated_at) VALUES(?,?,?,?,?,?)`, b, `p${i}@x.test`, i % 3 ? 'subscribed' : 'none', `t${i}`, now, now);
        if (i % 2) db.run('INSERT INTO list_members(list_id, profile_id, added_at) VALUES(?,?,?)', list, id, now);
        for (let k = 0; k < i % 4; k++) db.run(`INSERT INTO events(brand_id, profile_id, name, ts) VALUES(?,?,'Placed Order',?)`, b, id, now - (k * 20 + 1) * 86400e3);
      }
      // Another brand's person in the same list id space must never count.
      const o = db.insert(`INSERT INTO profiles(brand_id, email, status, token, created_at, updated_at) VALUES(?,?,?,?,?,?)`, other, 'o@x.test', 'subscribed', 'to', now, now);
      db.run(`INSERT INTO events(brand_id, profile_id, name, ts) VALUES(?,?,'Placed Order',?)`, other, o, now);
    });
    const rules = { match: 'all', conditions: [
      { type: 'list', op: 'in', list_id: list },
      { type: 'event', name: 'Placed Order', op: 'at_least', count: 2, days: 30 },
      { type: 'prop', field: 'status', op: 'eq', value: 'subscribed' },
    ] };
    const t0 = performance.now();
    const fast = matchProfiles(app, b, rules).map((p) => p.id);
    const ms = performance.now() - t0;
    const slow = db.all('SELECT * FROM profiles WHERE brand_id = ? ORDER BY id', b).filter((p) => evaluate(app, p, rules)).map((p) => p.id);
    assert.deepEqual(fast, slow);
    assert.ok(fast.length > 1000, `expected a real match, got ${fast.length}`);
    assert.ok(ms < 3000, `took ${Math.round(ms)} ms`);
    const anyRules = { match: 'any', conditions: [{ type: 'list', op: 'not_in', list_id: list }, { type: 'event', name: 'Placed Order', op: 'never', count: 0, days: 0 }] };
    assert.deepEqual(matchProfiles(app, b, anyRules).map((p) => p.id), db.all('SELECT * FROM profiles WHERE brand_id = ? ORDER BY id', b).filter((p) => evaluate(app, p, anyRules)).map((p) => p.id));
  } finally {
    app.db.close(); fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('0.7.5: a big import is saved in batches and gives the same result as one pass', async () => {
  const { importPeopleInChunks } = await import('../server/csv.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oye-imp-'));
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: path.join(dataDir, 'mailroom.db'), trustProxy: false, dataDir };
  const { app } = createApp(cfg, { db: openDb(cfg.dbFile), now: () => Date.UTC(2026, 0, 1), log: () => {} });
  try {
    const b = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('a','A','A','a@a.test','1 Main St','none',0,'pk',600,0)`);
    const lines = ['email,first_name,consent'];
    for (let i = 0; i < 5000; i++) lines.push(`p${i}@x.test,P${i},${i % 10 ? 'yes' : 'unsubscribed'}`);
    lines.push('p1@x.test,Again,yes', 'not-an-email,X,yes');
    let yielded = 0; const timer = setInterval(() => yielded++, 0);
    const r = await importPeopleInChunks(app, b, lines.join('\n'), { consent: false }, 1000);
    clearInterval(timer);
    assert.equal(r.created, 5000); assert.equal(r.duplicates, 1); assert.equal(r.invalid, 1); assert.equal(r.unsubscribed_kept, 500);
    assert.equal(app.db.get(`SELECT COUNT(*) AS n FROM profiles WHERE brand_id = ? AND status = 'subscribed'`, b).n, 4500);
    assert.ok(yielded > 0, 'other work got a turn between batches');
  } finally { app.db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
test('0.7.5: old opens, clicks and receipts are trimmed; bounces, unsubscribes and each email\'s own marks stay', async () => {
  const { pruneBodies } = await import('../server/sender.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oye-trim-'));
  const now = Date.UTC(2030, 0, 1);
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: path.join(dataDir, 'mailroom.db'), trustProxy: false, dataDir };
  const { app } = createApp(cfg, { db: openDb(cfg.dbFile), now: () => now, log: () => {} });
  try {
    const { db } = app;
    const b = db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('a','A','A','a@a.test','1 Main St','none',0,'pk',600,0)`);
    const p = db.insert(`INSERT INTO profiles(brand_id, email, status, token, created_at, updated_at) VALUES(?,?,?,?,?,?)`, b, 'p@x.test', 'subscribed', 't1', 0, 0);
    const old = now - 400 * 86400e3; const recent = now - 10 * 86400e3;
    const m = db.insert(`INSERT INTO messages(brand_id, profile_id, kind, channel, to_email, status, token, created_at, send_after, opened_at, clicked_at) VALUES(?,?,'campaign','email','p@x.test','sent','tok',?,?,?,?)`, b, p, old, old, old, old);
    for (const [type, ts] of [['open', old], ['click', old], ['delivered', old], ['bounce', old], ['unsubscribe', old], ['open', recent]]) db.run('INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,?,?)', m, b, type, ts);
    db.run(`INSERT INTO invites(token_hash, kind, created_at, expires_at, used_at) VALUES('h1','join',?,?,?)`, old, old + 7 * 86400e3, old + 86400e3);
    db.run(`INSERT INTO invites(token_hash, kind, created_at, expires_at) VALUES('h2','join',?,?)`, now, now + 7 * 86400e3);
    pruneBodies(app, 365);
    assert.deepEqual(db.all('SELECT type FROM message_events ORDER BY id').map((r) => r.type), ['bounce', 'unsubscribe', 'open']);
    assert.deepEqual(db.all('SELECT token_hash FROM invites').map((r) => r.token_hash), ['h2']);
    const msg = db.get('SELECT opened_at, clicked_at FROM messages WHERE id = ?', m);
    assert.equal(msg.opened_at, old); assert.equal(msg.clicked_at, old);
  } finally { app.db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
test('0.7.5: a batched import with a later opt-out for a repeated address is saved in one go', async () => {
  const { importPeopleInChunks } = await import('../server/csv.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oye-imp2-'));
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: path.join(dataDir, 'mailroom.db'), trustProxy: false, dataDir };
  const { app } = createApp(cfg, { db: openDb(cfg.dbFile), now: () => Date.UTC(2026, 0, 1), log: () => {} });
  try {
    const b = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('a','A','A','a@a.test','1 Main St','none',0,'pk',600,0)`);
    const lines = ['email,consent', 'a@x.test,yes', 'b@x.test,yes', 'c@x.test,yes', 'd@x.test,yes', 'a@x.test,bounced', 'b@x.test,unsubscribed'];
    let txs = 0, depth = 0; const tx = app.db.tx; app.db.tx = (fn) => { if (!depth) txs++; depth++; try { return tx(fn); } finally { depth--; } };
    const r = await importPeopleInChunks(app, b, lines.join('\n'), {}, 2);
    app.db.tx = tx;
    assert.equal(txs, 1, 'one transaction, not three batches');
    assert.equal(r.created, 4); assert.equal(r.blocked, 1); assert.equal(r.unsubscribed_kept, 1);
    assert.equal(app.db.get(`SELECT status FROM profiles WHERE email = 'b@x.test'`).status, 'unsubscribed');
    assert.ok(app.db.get(`SELECT 1 AS x FROM suppressions WHERE email = 'a@x.test'`));
  } finally { app.db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
test('0.7.5: a texting STOP on a number an earlier row gave, under another email, also saves in one go', async () => {
  const { importPeopleInChunks } = await import('../server/csv.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oye-imp3-'));
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'x', tickMs: 1e9, dbFile: path.join(dataDir, 'mailroom.db'), trustProxy: false, dataDir };
  const { app } = createApp(cfg, { db: openDb(cfg.dbFile), now: () => Date.UTC(2026, 0, 1), log: () => {} });
  try {
    const b = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('a','A','A','a@a.test','1 Main St','none',0,'pk',600,0)`);
    const lines = ['email,phone,sms_consent', 'a@x.test,732-555-0100,yes', 'b@x.test,,', 'c@x.test,,', 'd@x.test,(732) 555-0100,stop'];
    let txs = 0, depth = 0; const tx = app.db.tx; app.db.tx = (fn) => { if (!depth) txs++; depth++; try { return tx(fn); } finally { depth--; } };
    await importPeopleInChunks(app, b, lines.join('\n'), {}, 2);
    app.db.tx = tx;
    assert.equal(txs, 1);
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM sms_optouts WHERE brand_id = ?', b).n, 1, 'the number is on the do-not-text list, which the sender checks');
  } finally { app.db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});