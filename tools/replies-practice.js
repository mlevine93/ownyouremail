// Own Your Replies practice copy: a throwaway Own Your Email on this computer with one made-up brand, for trying the
// Replies feature with Own Your Post's practice mode (docs/REPLIES.md, "Try it on your computer").
//
//   node tools/replies-practice.js            start (keeps the practice data between runs)
//   node tools/replies-practice.js --reset    wipe the practice data first
//
// Everything here is local and fake: the data lives in ./data-replies-practice (never your real data folder), the
// only login is practice-owner@example.test, no sending service is set up, and a localhost install keeps every brand
// in test mode, so confirmation emails are written to the Outbox and never sent. Listens on 127.0.0.1 only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, loadConfig } from '../server/index.js';
import { hashPassword } from '../server/crypto.js';
import { addToList, upsertProfile } from '../server/audience.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data-replies-practice');
const EMAIL = 'practice-owner@example.test';
const PASSWORD = 'practice-only-password';

if (process.argv.includes('--reset')) fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

const cfg = loadConfig({ PORT: process.env.PORT || '4455', MAILROOM_DATA: DATA, HOST: '127.0.0.1', BACKUP_DAILY: 'off', TICK_MS: '2000' });
if (!cfg.isLocal) throw new Error('The practice copy only runs at a localhost address.');
const inst = createApp(cfg);
const { db } = inst.app;

if (!db.get('SELECT 1 AS x FROM users LIMIT 1')) {
  const now = Date.now();
  const user = db.insert(`INSERT INTO users(email, pass_hash, name, role, all_brands, created_at) VALUES(?,?,?,'owner',1,?)`, EMAIL, await hashPassword(PASSWORD), 'Practice owner', now);
  // demo = 1: the brand can never leave test mode, whatever else is set.
  const brand = db.insert(
    `INSERT INTO brands(slug, name, from_name, from_email, reply_to, postal_address, website, theme, public_key, created_at, demo)
     VALUES('jacks-cookies', 'Jack''s Cookies', 'Jack''s Cookies', 'hello@example.com', 'hello@example.com', '100 Example Street, Springfield, USA', 'https://www.example.com', '{}', 'pk_practicejacks0001', ?, 1)`, now);
  db.run(`INSERT INTO lists(brand_id, name, description, created_at) VALUES(?, 'Cookie Club', 'People who asked for pickup dates and new flavors.', ?)`, brand, now);
  // Two made-up people already on the list, so "Already subscribed" has someone to count.
  const list = db.get(`SELECT id FROM lists WHERE brand_id = ? AND name = 'Cookie Club'`, brand).id;
  for (const email of ['ava.alder@example.com', 'ben.birch@example.com']) {
    const { profile } = upsertProfile(inst.app, brand, { email }, { consent: true, source: 'practice data' });
    addToList(inst.app, brand, list, profile.id, { source: 'practice data', trigger: false });
  }
  db.run('INSERT INTO user_brands(user_id, brand_id) VALUES(?,?)', user, brand);
}

inst.server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${cfg.port} is in use. Try PORT=4456 node tools/replies-practice.js` : e.message); process.exit(1); });
await inst.start();
console.log(`Own Your Email practice copy: ${cfg.publicUrl}`);
console.log(`  Sign in: ${EMAIL} / ${PASSWORD}`);
console.log(`  Data: ${DATA} (delete it, or start with --reset, to begin again)`);
const bye = () => inst.stop().finally(() => process.exit(0));
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
