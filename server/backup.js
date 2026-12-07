// Backups: one complete, checked copy of the data in a dated folder, taken while the app runs.
// The worker takes one a day into <data folder>/backups and keeps the newest few; the owner can download the newest as one file.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';

const NAME = /^backup-(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})$/;
const HOUR = 3600e3;
// Written last, inside the folder: only a folder holding it is a finished, checked backup.
const DONE = 'backup-complete';
const DAY = 24 * HOUR;

export const backupsDir = (cfg) => path.join(cfg.dataDir, 'backups');
const stampOf = (ms) => new Date(ms).toISOString().replace(/[:T]/g, '-').slice(0, 19);
const timeOf = (name) => { const m = NAME.exec(name); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0; };

function folderSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += folderSize(p); else if (e.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

// Finished backups in a folder, newest first. A copy still being written has a different name and is never listed.
export function listBackups(root, { sizes = false } = {}) {
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && NAME.test(e.name) && fs.existsSync(path.join(root, e.name, DONE))).map((e) => e.name); } catch { return []; }
  return names.map((name) => ({ name, at: timeOf(name), ...(sizes ? { size: folderSize(path.join(root, name)) } : {}) })).sort((a, b) => b.at - a.at);
}

// Writes one backup folder under `root` and returns it only after the copy has passed its integrity check.
// `vacuumInto(file)` must write a complete copy of the live database to `file` (SQLite's VACUUM INTO).
// `needKey`: the key the app is running with, when it comes from secret.key. A copy whose key file is missing or different could not unlock the saved keys.
export function takeBackup({ vacuumInto, dataDir, root, now = Date.now(), needKey = null }) {
  const name = `backup-${stampOf(now)}`;
  const dir = path.join(root, name);
  // Each writer gets its own working folder, so two backups started together cannot touch each other's files.
  const tmp = `${dir}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.partial`;
  if (fs.existsSync(dir)) throw Object.assign(new Error('A backup was taken a moment ago. Wait a second and try again.'), { status: 409 });
  fs.mkdirSync(tmp, { recursive: true });
  try {
    // VACUUM INTO writes one complete file, including changes still sitting in the write-ahead log.
    vacuumInto(path.join(tmp, 'mailroom.db'));
    // The copy must not carry the backup link: restoring an old backup would otherwise bring a cancelled link back to life.
    const strip = new DatabaseSync(path.join(tmp, 'mailroom.db'));
    try {
      // Only an older database, which has no settings table, may skip this. Any other failure stops the backup.
      if (strip.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get()) strip.prepare("DELETE FROM settings WHERE key = 'backup_link'").run();
    } finally { strip.close(); }
    const key = path.join(dataDir, 'secret.key');
    const hasKey = fs.existsSync(key);
    if (hasKey) fs.copyFileSync(key, path.join(tmp, 'secret.key'));
    // Checked on the copy itself, so what is compared is exactly what the backup holds.
    if (needKey !== null && (!needKey || !hasKey || fs.readFileSync(path.join(tmp, 'secret.key'), 'utf8').trim() !== needKey)) throw new Error('secret.key is missing or was changed, so this backup could not unlock the saved keys. Put the original secret.key back (the newest backup has it). Older backups were kept.');
    const uploads = path.join(dataDir, 'uploads');
    if (fs.existsSync(uploads)) fs.cpSync(uploads, path.join(tmp, 'uploads'), { recursive: true });
    const check = new DatabaseSync(path.join(tmp, 'mailroom.db'), { readOnly: true });
    let ok; let people;
    try {
      ok = check.prepare('PRAGMA integrity_check').get().integrity_check;
      people = check.prepare('SELECT COUNT(*) AS n FROM profiles').get().n;
    } finally { check.close(); }
    if (ok !== 'ok') throw new Error('The copy did not pass its integrity check.');
    // The folder gets its real name only now, so anything listed as a backup is complete and checked.
    fs.writeFileSync(path.join(tmp, DONE), `${new Date(now).toISOString()}
`);
    if (fs.existsSync(dir)) throw Object.assign(new Error('A backup was taken a moment ago. Wait a second and try again.'), { status: 409 });
    fs.renameSync(tmp, dir);
    return { name, dir, at: timeOf(name), people, hasKey };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// Removes all but the newest `keep` backups. Called only after a new one has passed its check.
export function pruneBackups(root, keep, skip = new Map()) {
  const removed = [];
  for (const b of listBackups(root).slice(Math.max(1, keep))) {
    if (skip.has(b.name)) continue; // being downloaded right now
    fs.rmSync(path.join(root, b.name), { recursive: true, force: true });
    removed.push(b.name);
  }
  return removed;
}

export const backupKeep = (cfg) => { const n = Math.floor(Number(cfg.backupKeep)); return n >= 1 && n <= 60 ? n : 7; };

// One backup into the app's own backups folder, then the old ones are cleared. Used by the daily job and the "run one now" button.
const backupArgs = (app) => ({ dataDir: app.cfg.dataDir, root: backupsDir(app.cfg), now: app.now(), needKey: app.cfg.keyInFile === true ? app.cfg.secret : null });
const noFolder = () => Object.assign(new Error('This copy has no data folder to keep backups in.'), { status: 400 });
function backupDone(app, made) {
  const removed = pruneBackups(backupsDir(app.cfg), backupKeep(app.cfg), app._backupReading);
  app.backupError = null;
  app.log(`backup taken: ${made.name}, ${made.people} people${removed.length ? `; ${removed.length} older backup(s) removed` : ''}`);
  return made;
}
function backupFailed(app, e) {
  if (e.status !== 409) { app.backupError = { at: app.now(), message: String(e.message || e).slice(0, 300) }; app.log('backup failed', e.stack || e.message); }
  throw e;
}

export function runBackup(app) {
  if (!app.cfg.dataDir) throw noFolder();
  try {
    return backupDone(app, takeBackup({ vacuumInto: (file) => app.db.raw.prepare('VACUUM INTO ?').run(file), ...backupArgs(app) }));
  } catch (e) { return backupFailed(app, e); }
}

// The same backup, taken on a separate thread so the server keeps working while a big database is copied.
// Only one runs at a time; a second call while one is under way gets the same result.
export function runBackupInBackground(app) {
  if (app._backupRunning) return app._backupRunning;
  if (!app.cfg.dataDir) return Promise.reject(noFolder());
  const dbFile = app.cfg.dbFile;
  if (!dbFile || dbFile === ':memory:') return Promise.resolve().then(() => runBackup(app));
  const p = new Promise((ok, no) => {
    const w = new Worker(new URL('./backup-worker.js', import.meta.url), { workerData: { dbFile, ...backupArgs(app) } });
    let settled = false;
    w.once('message', (m) => { settled = true; if (m.ok) ok(m.made); else no(Object.assign(new Error(m.message), m.status ? { status: m.status } : {})); });
    w.once('error', (e) => { settled = true; no(e); });
    w.once('exit', (code) => { if (!settled) no(new Error(`The backup thread stopped (code ${code}).`)); });
  }).then((made) => backupDone(app, made)).catch((e) => backupFailed(app, e)).finally(() => { app._backupRunning = null; });
  app._backupRunning = p;
  return p;
}

// Called on every worker tick. Looks at most once an hour; takes a backup when the newest one is a day old or there is none.
// A failure is recorded and tried again at the next hourly look. It never stops the worker.
export function tickBackup(app, { background = false } = {}) {
  if (app.cfg.backupDaily !== true || !app.cfg.dataDir) return null;
  const now = app.now();
  if (app._backupLooked !== undefined && now - app._backupLooked < HOUR) return null;
  app._backupLooked = now;
  const root = backupsDir(app.cfg);
  try {
    // Leftovers from a copy that was cut off mid-write (a restart, a full disk). One from the last day may still be in use by the backup command.
    for (const e of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (!e.endsWith('.partial')) continue;
      const p = path.join(root, e);
      if (now - fs.statSync(p).mtimeMs > DAY) fs.rmSync(p, { recursive: true, force: true });
    }
    const newest = listBackups(root)[0];
    if (newest && now - newest.at < DAY) return null;
    // The running server copies on a separate thread; runBackupInBackground records its own failures.
    if (background) { runBackupInBackground(app).catch(() => {}); return null; }
    return runBackup(app);
  } catch (e) {
    // runBackup records its own failures; this covers the folder itself being unreadable.
    if (!app.backupError || app.backupError.at !== now) { app.backupError = { at: now, message: String(e.message || e).slice(0, 300) }; app.log('backup check failed', e.message); }
    return null;
  }
}

export const lastBackupAt = (app) => (app.cfg.dataDir ? listBackups(backupsDir(app.cfg))[0]?.at || null : null);

// ---- one .tar.gz of a backup folder, streamed (never held in memory whole) ----
function tarHeader(name, size, mtime) {
  // The size field holds 11 octal digits. A larger file would be recorded with the wrong length, so refuse it.
  if (size > 0o77777777777) throw new Error(`A file in the backup is too large for one archive (8 GB or more): ${name}`);
  let file = name; let prefix = '';
  if (Buffer.byteLength(file) > 100) {
    // The format allows a long path to be split at a slash into a 155-byte folder part and a 100-byte file part.
    const cut = name.lastIndexOf('/', 155);
    prefix = name.slice(0, cut); file = name.slice(cut + 1);
    if (cut < 1 || Buffer.byteLength(prefix) > 155 || Buffer.byteLength(file) > 100) throw new Error(`A file name in the backup is too long to archive: ${name}`);
  }
  const h = Buffer.alloc(512);
  h.write(file, 0, 100, 'utf8');
  h.write('0000600\0', 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  h.write(Math.floor(mtime / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write('0', 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

function filesUnder(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...filesUnder(p, r)); else if (e.isFile()) out.push({ file: p, rel: r });
  }
  return out;
}

async function* tarChunks(dir, top) {
  for (const f of filesUnder(dir)) {
    const st = fs.statSync(f.file);
    yield tarHeader(`${top}/${f.rel}`, st.size, st.mtimeMs);
    let seen = 0;
    for await (const chunk of fs.createReadStream(f.file, { end: st.size ? st.size - 1 : 0, highWaterMark: 256 * 1024 })) {
      if (!st.size) break;
      seen += chunk.length;
      yield chunk;
    }
    if (seen !== st.size) throw new Error('A backup file changed while it was being read.');
    const pad = (512 - (st.size % 512)) % 512;
    if (pad) yield Buffer.alloc(pad);
  }
  yield Buffer.alloc(1024);
}

// Streams `dir` as a gzipped tar into `out` (an HTTP response or a file). Entries sit under one top folder named after the backup.
export const streamTarGz = (dir, out, top = path.basename(dir)) => pipeline(Readable.from(tarChunks(dir, top), { objectMode: false }), zlib.createGzip({ level: 6 }), out);

// ---- sending the newest backup as one file (used by the signed-in download and by the backup link) ----
// Answers 'none' when there is no finished backup (nothing has been sent), 'sent' after a complete download, 'cut' when it broke off partway.
export async function sendNewestBackup(app, res, headers = {}) {
  const newest = app.cfg.dataDir ? listBackups(backupsDir(app.cfg))[0] : null;
  if (!newest) return 'none';
  // While it is being read, a newer backup must not clear it away.
  const reading = (app._backupReading ||= new Map());
  reading.set(newest.name, (reading.get(newest.name) || 0) + 1);
  res.writeHead(200, {
    'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="ownyouremail-${newest.name}.tar.gz"`,
    'Cache-Control': 'no-store, private', Pragma: 'no-cache', ...headers,
  });
  let result = 'sent';
  try { await streamTarGz(path.join(backupsDir(app.cfg), newest.name), res, newest.name); app.log('backup downloaded', newest.name); }
  catch (e) { result = 'cut'; app.log('backup download cut short', e.message); res.destroy(); }
  finally { const n = reading.get(newest.name) - 1; if (n > 0) reading.set(newest.name, n); else reading.delete(newest.name); }
  return result;
}

// ---- the backup link: one secret that downloads the newest backup without signing in ----
// The secret travels in a request header, never in the address, so it does not end up in a host's request logs.
// Only a hash of the link's secret part is kept, so the address cannot be read back out of the database or out of a backup.
const LINK_KEY = 'backup_link';
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const NO_LINK = sha('no backup link has been made');

function linkRow(app) {
  const row = app.db.get('SELECT value FROM settings WHERE key = ?', LINK_KEY);
  if (!row) return null;
  try { const v = JSON.parse(row.value); return v && typeof v.hash === 'string' ? v : null; } catch { return null; }
}
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
export function backupLinkInfo(app) {
  const v = linkRow(app);
  return v ? { created_at: iso(v.created_at), last_used_at: iso(v.last_used_at) } : null;
}
// Makes a new link and replaces any older one. The full address exists only in the value returned here.
export function createBackupLink(app) {
  const token = crypto.randomBytes(32).toString('base64url');
  const created = app.now();
  app.db.run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', LINK_KEY, JSON.stringify({ hash: sha(token).toString('hex'), created_at: created, last_used_at: null }));
  // The part after # is the secret. Browsers and well-behaved tools never send a # part to the server.
  return { url: `${app.cfg.publicUrl}/backup/latest.tar.gz#${token}`, created_at: iso(created) };
}
export function cancelBackupLink(app) { app.db.run('DELETE FROM settings WHERE key = ?', LINK_KEY); }
// The stored hash when the secret is the current link's, otherwise null. A missing link is compared against a fixed value, so every wrong guess takes the same path.
export function backupLinkMatches(app, token) {
  const v = linkRow(app);
  const valid = !!v && /^[0-9a-f]{64}$/.test(v.hash);
  const same = crypto.timingSafeEqual(sha(token), valid ? Buffer.from(v.hash, 'hex') : NO_LINK);
  return same && valid ? v.hash : null;
}
// Only the link that authorized the download is marked: one replaced meanwhile keeps its own record.
export function markBackupLinkUsed(app, hash) {
  const v = linkRow(app);
  if (v && v.hash === hash) app.db.run('UPDATE settings SET value = ? WHERE key = ?', JSON.stringify({ ...v, last_used_at: app.now() }), LINK_KEY);
}
