// Logins: one owner, any number of members. Members see every brand or only the ones they are given.
// People join through a one-time invite link the owner copies and sends; a forgotten password gets a one-time reset link.
import { fail } from './http.js';
import { rand, sha, hashPassword } from './crypto.js';
import { normEmail, validEmail } from './audience.js';
import { claimHosted } from './hosted.js';

const DAY = 86400e3;
const str = (v, max) => String(v ?? '').slice(0, max);

export function canSeeBrand(app, user, brandId) {
  if (!user) return false;
  if (user.role === 'owner' || user.all_brands) return true;
  return !!app.db.get('SELECT 1 AS x FROM user_brands WHERE user_id = ? AND brand_id = ?', user.user_id, brandId);
}

// Someone who makes or imports a brand can always see it.
export function grantBrand(app, user, brandId) {
  if (user && user.role !== 'owner' && !user.all_brands) app.db.run('INSERT OR IGNORE INTO user_brands(user_id, brand_id) VALUES(?,?)', user.user_id, brandId);
}

function brandIds(app, ids) {
  const want = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  return want.filter((id) => app.db.get('SELECT 1 AS x FROM brands WHERE id = ?', id));
}

export function accountRoutes(r, app, { startSession, password }) {
  const { db } = app;
  const OWNER = { owner: true };
  const audit = (action, detail) => db.run('INSERT INTO audit(brand_id, action, detail, ts) VALUES(NULL,?,?,?)', action, str(detail, 500), app.now());
  const userOut = (u) => ({
    id: u.id, email: u.email, name: u.name, role: u.role, all_brands: !!u.all_brands, created_at: u.created_at,
    brands: db.all('SELECT brand_id FROM user_brands WHERE user_id = ? ORDER BY brand_id', u.id).map((b) => b.brand_id),
  });
  const member = (id) => {
    const u = db.get('SELECT * FROM users WHERE id = ?', Number(id) || 0) || fail(404, 'That login does not exist.');
    if (u.role === 'owner') fail(400, 'The owner login cannot be changed here. Use Change password in Settings.');
    return u;
  };
  const link = (token) => `${app.cfg.publicUrl}/?signin#/join/${token}`;
  const makeLink = (kind, fields, ttl) => {
    const token = rand(24);
    db.run('INSERT INTO invites(token_hash, kind, user_id, name, all_brands, brands, created_by, expires_at, created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      sha(token), kind, fields.user_id ?? null, fields.name || '', fields.all_brands ? 1 : 0, JSON.stringify(fields.brands || []), fields.created_by, app.now() + ttl, app.now());
    return { link: link(token), expires_at: app.now() + ttl };
  };

  r.get('/api/admin/users', ({ user }) => ({
    me: user.user_id,
    users: db.all('SELECT * FROM users ORDER BY id').map(userOut),
    invites: db.all(`SELECT id, kind, user_id, name, all_brands, brands, expires_at, created_at FROM invites WHERE used_at IS NULL AND expires_at > ? ORDER BY id DESC`, app.now())
      .map((i) => ({ ...i, all_brands: !!i.all_brands, brands: JSON.parse(i.brands || '[]') })),
  }), OWNER);

  r.post('/api/admin/invites', ({ body, user }) => {
    const out = makeLink('join', { name: str(body.name, 80).trim(), all_brands: body.all_brands === true, brands: brandIds(app, body.brands), created_by: user.user_id }, 7 * DAY);
    audit('login.invite', str(body.name, 80));
    return out;
  }, OWNER);

  r.delete('/api/admin/invites/:id', ({ params }) => {
    db.run('DELETE FROM invites WHERE id = ? AND used_at IS NULL', Number(params.id) || 0);
    return { ok: true };
  }, OWNER);

  r.patch('/api/admin/users/:id', ({ params, body }) => {
    const u = member(params.id);
    db.tx(() => {
      if (body.name != null) db.run('UPDATE users SET name = ? WHERE id = ?', str(body.name, 80).trim(), u.id);
      if (body.all_brands != null) db.run('UPDATE users SET all_brands = ? WHERE id = ?', body.all_brands === true ? 1 : 0, u.id);
      if (body.brands != null) {
        db.run('DELETE FROM user_brands WHERE user_id = ?', u.id);
        for (const id of brandIds(app, body.brands)) db.run('INSERT INTO user_brands(user_id, brand_id) VALUES(?,?)', u.id, id);
      }
    });
    audit('login.access', u.email);
    return { user: userOut(db.get('SELECT * FROM users WHERE id = ?', u.id)) };
  }, OWNER);

  r.delete('/api/admin/users/:id', ({ params }) => {
    const u = member(params.id);
    db.run('DELETE FROM users WHERE id = ?', u.id); // sessions and brand access go with it
    db.run('DELETE FROM invites WHERE user_id = ? AND used_at IS NULL', u.id);
    audit('login.remove', u.email);
    return { ok: true };
  }, OWNER);

  r.post('/api/admin/users/:id/reset', ({ params, user }) => {
    const u = member(params.id);
    db.run(`DELETE FROM invites WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL`, u.id);
    audit('login.reset_link', u.email);
    return makeLink('reset', { user_id: u.id, name: u.name, created_by: user.user_id }, DAY);
  }, OWNER);

  // ---- the person opening the link ----
  const live = (token) => db.get('SELECT * FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?', sha(String(token || '')), app.now());
  const gone = () => fail(410, 'This link has expired or was already used. Ask for a new one.');

  r.get('/api/invite/:token', ({ params }) => {
    const i = live(params.token) || gone();
    const u = i.user_id ? db.get('SELECT email, name FROM users WHERE id = ?', i.user_id) : null;
    return { kind: i.kind, name: u?.name || i.name, email: u?.email || '' };
  }, { public: true, limit: [30, 15 * 60e3] });

  r.post('/api/invite/:token', async ({ params, body, res }) => {
    live(params.token) || gone();
    const pass = await hashPassword(password(body.password));
    // The link is looked up again inside the transaction, since it may have been used while the password was hashing.
    return db.tx(() => { const i = live(params.token) || gone();
    let userId;
    if (i.kind === 'reset') {
      userId = i.user_id;
      if (!db.get('SELECT 1 AS x FROM users WHERE id = ?', userId)) gone();
      db.run('UPDATE users SET pass_hash = ? WHERE id = ?', pass, userId);
      db.run('DELETE FROM sessions WHERE user_id = ?', userId); // anyone signed in with the old password is signed out
    } else {
      const email = normEmail(body.email);
      if (!validEmail(email)) fail(400, 'Enter your email address.');
      if (db.get('SELECT 1 AS x FROM users WHERE email = ?', email)) fail(409, 'That email already has a login. Sign in instead, or ask for a password reset link.');
      userId = db.insert('INSERT INTO users(email, pass_hash, name, role, all_brands, created_at) VALUES(?,?,?,?,?,?)',
        email, pass, str(body.name || i.name, 80).trim(), 'member', i.all_brands, app.now());
      for (const id of brandIds(app, JSON.parse(i.brands || '[]'))) db.run('INSERT OR IGNORE INTO user_brands(user_id, brand_id) VALUES(?,?)', userId, id);
      // A paid sign-up: this login now owns that hosted account, unless the plan ended before the login was made.
      if (!claimHosted(app, i.id, userId)) fail(402, 'This plan has ended. Email hello@ownyouremail.io to start it again.');
    }
    // Single use: claim the link in the same transaction that uses it.
    if (!Number(db.run('UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL', app.now(), i.id).changes)) gone();
    audit(i.kind === 'reset' ? 'login.password_reset' : 'login.joined', String(userId));
    return { ok: true, csrf: startSession(res, userId) };
    });
  }, { public: true, limit: [20, 15 * 60e3] });
}
