import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { hashPassword, verifyPassword, needsRehash } from '../server/crypto.js';

// The format every login used before 0.7.5: scrypt at Node's default cost, scrypt$<salt>$<hash>.
const oldHash = (pw) => { const salt = crypto.randomBytes(16); return `scrypt$${salt.toString('base64')}$${crypto.scryptSync(pw, salt, 64).toString('base64')}`; };

test('0.7.5: passwords are stored at the stronger cost, and old ones still work', async () => {
  const h = await hashPassword('a long password');
  assert.match(h, /^scrypt\$17\$8\$1\$/);
  assert.equal(await verifyPassword('a long password', h), true);
  assert.equal(await verifyPassword('a long passworD', h), false);
  assert.equal(needsRehash(h), false);
  const old = oldHash('a long password');
  assert.equal(await verifyPassword('a long password', old), true);
  assert.equal(await verifyPassword('wrong', old), false);
  assert.equal(needsRehash(old), true);
  for (const bad of ['', 'scrypt$', 'bcrypt$x$y', 'scrypt$99$8$1$AAAA$AAAA', 'scrypt$17$8$1$$']) assert.equal(await verifyPassword('x', bad), false, bad);
});

test('0.7.5: signing in with an old-format password upgrades it once; a wrong password changes nothing', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oye-pw-'));
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: path.join(dataDir, 'mailroom.db'), trustProxy: false, dataDir };
  const inst = createApp(cfg, { db: openDb(cfg.dbFile), now: () => Date.UTC(2026, 0, 1), log: () => {} });
  const { app } = inst;
  try {
    const old = oldHash('a long password');
    app.db.run(`INSERT INTO users(email, pass_hash, name, role, all_brands, created_at) VALUES('owner@example.com', ?, 'Owner', 'owner', 1, 0)`, old);
    const { port } = await inst.start();
    const login = (password) => fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password }) }).then((r) => r.status);
    const stored = () => app.db.get('SELECT pass_hash FROM users').pass_hash;

    assert.equal(await login('not it'), 401);
    assert.equal(stored(), old);
    assert.equal(await login('a long password'), 200);
    const upgraded = stored();
    assert.match(upgraded, /^scrypt\$17\$8\$1\$/);
    assert.equal(await login('a long password'), 200);
    assert.equal(stored(), upgraded, 'already strong: left alone');
    assert.equal(await login(undefined), 401);
    assert.equal(await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'nobody@example.com', password: 'a long password' }) }).then((r) => r.status), 401);
  } finally {
    await inst.stop().catch(() => {}); app.db.close(); fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
