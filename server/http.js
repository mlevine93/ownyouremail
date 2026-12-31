// A very small HTTP layer: router, body parsing, cookies, static files, rate limiting.
import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const fail = (status, message) => { throw new HttpError(status, message); };

export function createRouter() {
  const routes = [];
  const add = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, opts, pattern });
  };
  return {
    get: (p, h, o) => add('GET', p, h, o), post: (p, h, o) => add('POST', p, h, o),
    patch: (p, h, o) => add('PATCH', p, h, o), delete: (p, h, o) => add('DELETE', p, h, o), options: (p, h, o) => add('OPTIONS', p, h, o),
    match(method, pathname) {
      for (const r of routes) {
        if (r.method !== method) continue;
        const m = r.re.exec(pathname);
        if (!m) continue;
        const params = {};
        try { r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); } catch { continue; }
        return { handler: r.handler, opts: r.opts, params, pattern: r.pattern };
      }
      return null;
    },
  };
}

export function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'That upload is too large.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function parseBody(req, limit) {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const raw = await readBody(req, limit);
  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (!raw.length) return { __raw: raw };
  if (type.includes('application/json')) {
    try {
      const v = JSON.parse(raw.toString('utf8'));
      if (v && typeof v === 'object' && !Array.isArray(v)) { Object.defineProperty(v, '__raw', { value: raw, enumerable: false }); return v; }
      return { __raw: raw };
    } catch { fail(400, 'That request was not valid JSON.'); }
  }
  if (type.includes('application/x-www-form-urlencoded')) {
    const out = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
    Object.defineProperty(out, '__raw', { value: raw, enumerable: false });
    return out;
  }
  return { __raw: raw };
}

export function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function clientIp(req, trustProxy) {
  if (trustProxy) {
    // The proxy in front of us appends the address it saw, so the LAST entry is the one a visitor cannot forge.
    const parts = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

// Fixed-window limiter kept in memory. Good enough for one process; it resets on restart.
export function createLimiter() {
  const hits = new Map();
  let swept = 0;
  return (key, max, windowMs, now = Date.now()) => {
    if (hits.size > 5000 && now - swept > 60e3) { swept = now; for (const [k, v] of hits) if (now - v.start > v.windowMs) hits.delete(k); }
    let h = hits.get(key);
    if (!h || now - h.start > windowMs) { h = { start: now, count: 0, windowMs }; hits.set(key, h); }
    h.count++;
    return h.count <= max;
  };
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2',
};

export function serveStatic(root, pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(root, rel);
  if (file !== root && !file.startsWith(root + path.sep)) return false;
  let stat;
  try { stat = fs.statSync(file); } catch { return false; }
  if (!stat.isFile()) return false;
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'Content-Length': stat.size });
  fs.createReadStream(file).pipe(res);
  return true;
}

// HEAD must send the same headers as GET and no body. Handlers still write as usual; this drops the bytes.
export function omitBody(res) {
  const end = res.end.bind(res);
  res.write = (chunk, encoding, cb) => {
    const done = typeof chunk === 'function' ? chunk : typeof encoding === 'function' ? encoding : cb;
    if (typeof done === 'function') done();
    return true;
  };
  res.end = (chunk, encoding, cb) => {
    const done = typeof chunk === 'function' ? chunk : typeof encoding === 'function' ? encoding : cb;
    return end(done);
  };
}

export function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

// Public pages (unsubscribe, confirm) run no scripts and load nothing from elsewhere, unless a page asks for more.
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'self'; base-uri 'none'";
export function sendHtml(res, status, html, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': PAGE_CSP, ...headers });
  res.end(html);
}
