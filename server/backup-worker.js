// Takes one backup on its own thread with its own database connection, so copying a big database never
// pauses sending or the pages. Started by runBackupInBackground in backup.js.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { takeBackup } from './backup.js';

const { dbFile, dataDir, root, now, needKey } = workerData;
let db;
try {
  db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout = 15000');
  const made = takeBackup({ vacuumInto: (file) => db.prepare('VACUUM INTO ?').run(file), dataDir, root, now, needKey });
  parentPort.postMessage({ ok: true, made });
} catch (e) {
  parentPort.postMessage({ ok: false, message: String(e?.message || e), status: e?.status || 0 });
} finally {
  try { db?.close(); } catch {}
}
