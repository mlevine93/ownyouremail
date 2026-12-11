// A demo shop full of made-up people, emails and orders, for screen recordings and walkthroughs.
// Everything is fake: names come from short lists, every address ends in @example.com (a domain set aside
// so mail to it never reaches anyone), and the brand is flagged demo, so it can never leave test mode.
import { rand } from './crypto.js';
import { cleanSteps, cleanTrigger } from './flows.js';
import { creditOrder } from './revenue.js';
import { RECIPES } from './recipes.js';

const DAY = 86400000;
const FIRST = ['Ava', 'Ben', 'Cora', 'Dev', 'Ella', 'Finn', 'Gia', 'Hugo', 'Ivy', 'Jude', 'Kai', 'Lena', 'Milo', 'Nora', 'Owen', 'Pia', 'Quinn', 'Rosa', 'Sam', 'Tess', 'Uma', 'Vic', 'Wren', 'Zoe'];
const LAST = ['Alder', 'Birch', 'Cobb', 'Dale', 'Ember', 'Frost', 'Grove', 'Hale', 'Lark', 'Moss', 'North', 'Pike', 'Reed', 'Stone', 'Vale', 'West'];
const CANDLES = ['Cedar & Smoke', 'Sea Salt & Fig', 'Orchard Pear', 'Winter Pine', 'Amber Fireside', 'Lemon Verbena'];
const CAMPAIGNS = [
  [58, 'Fall scents are here', 'Four new candles, poured this week'],
  [47, 'Behind the pour', 'How one candle goes from wax to wick'],
  [36, 'Free shipping weekend', 'Every order ships free through Sunday'],
  [24, 'New: Cedar & Smoke', 'Our most asked-for scent is back'],
  [13, 'Gift guide: under $40', 'Twelve candles for everyone on your list'],
  [4, 'Last week for holiday orders', 'Order by Friday to get it in time'],
];
const DEMO_RECIPES = ['welcome', 'abandoned', 'thank-you', 'winback-orders'];

// Same shop every time: a small seeded random number maker.
function seeded(seed) { return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648); }

// Email steps at the top level of a flow, in order (the demo writes history for these only).
const emailSteps = (steps) => steps.filter((s) => !['delay', 'split', 'sms'].includes(s.type));

export function makeDemoShop(app) {
  const { db } = app;
  const now = app.now();
  const r = seeded(20261211);
  const pick = (a) => a[Math.floor(r() * a.length)];
  return db.tx(() => {
    let slug = 'demo-juniper-pine';
    for (let i = 2; db.get('SELECT 1 AS x FROM brands WHERE slug = ?', slug); i++) slug = `demo-juniper-pine-${i}`;
    const brandId = db.insert(
      `INSERT INTO brands(slug, name, from_name, from_email, reply_to, postal_address, website, theme, public_key, created_at, demo)
       VALUES(?,?,?,?,?,?,?,?,?,?,1)`,
      slug, 'Juniper & Pine Candle Co. (demo)', 'Juniper & Pine', 'hello@example.com', 'hello@example.com',
      '100 Example Street, Springfield, USA', 'https://www.example.com', '{}', 'pk_' + rand(15), now - 130 * DAY);
    const listId = db.insert('INSERT INTO lists(brand_id, name, description, created_at) VALUES(?,?,?,?)', brandId, 'Newsletter', 'People who asked for email updates.', now - 130 * DAY);
    const vipId = db.insert('INSERT INTO lists(brand_id, name, description, created_at) VALUES(?,?,?,?)', brandId, 'Candle Club', 'Customers with three or more orders.', now - 130 * DAY);

    const flows = {};
    for (const key of DEMO_RECIPES) {
      const src = RECIPES.find((x) => x.key === key).build();
      if (src.trigger?.type === 'list_join') src.trigger.list_id = listId;
      const steps = cleanSteps(src.steps);
      const id = db.insert('INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        brandId, src.name, key === 'winback-orders' ? 'draft' : 'live', src.kind, JSON.stringify(cleanTrigger(src.trigger)), src.reentry, src.exit_event || '', JSON.stringify(steps), now - 125 * DAY, now - 125 * DAY);
      flows[key] = { id, emails: emailSteps(steps) };
    }

    const people = [];
    for (let i = 0; i < 420; i++) {
      const first = pick(FIRST), last = pick(LAST);
      // More sign-ups lately, so the list grows the way a healthy shop's does.
      const joined = now - Math.floor(Math.pow(r(), 1.4) * 120 * DAY) - Math.floor(r() * DAY);
      const roll = r();
      const status = roll < 0.05 ? 'unsubscribed' : roll < 0.09 ? 'none' : 'subscribed';
      const email = `${first}.${last}.${i}@example.com`.toLowerCase();
      const id = db.insert(`INSERT INTO profiles(brand_id, email, first_name, last_name, status, consent_source, consent_at, token, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`, brandId, email, first, last, status, status === 'none' ? '' : 'Website sign-up form', status === 'none' ? null : joined, rand(24), joined, joined);
      if (status !== 'none') db.run('INSERT INTO list_members(list_id, profile_id, added_at, source) VALUES(?,?,?,?)', listId, id, joined, 'form');
      // People who unsubscribed did so at some point after joining, and get nothing after it.
      const left = status === 'unsubscribed' ? joined + Math.floor(r() * (now - joined)) : Infinity;
      people.push({ id, email, first, status, joined, left, orders: 0 });
    }

    const event = (p, name, ts, props = {}, value = null) =>
      db.insert('INSERT INTO events(brand_id, profile_id, name, props, value, ts) VALUES(?,?,?,?,?,?)', brandId, p.id, name, JSON.stringify(props), value, ts);
    const order = (p, ts) => {
      if (ts > now) return 0;
      const items = pick(CANDLES);
      const value = Math.round((24 + r() * 62) * 100) / 100;
      creditOrder(app, event(p, 'Placed Order', ts, { currency: 'USD', items }, value));
      p.orders++;
      return ts;
    };
    // One sent email with its opens and clicks. Returns when they clicked, or 0.
    const email = (p, ts, subject, link, openP = 0.45, clickP = 0.14) => {
      if (ts > now) return 0;
      let opened = r() < openP ? ts + Math.floor(r() * 20 * 3600000) : null;
      let clicked = opened && r() < clickP ? opened + Math.floor(r() * 600000) : null;
      if (opened > now) opened = clicked = null; // not opened yet
      if (clicked > now) clicked = null;
      const id = db.insert(`INSERT INTO messages(brand_id, profile_id, kind, campaign_id, flow_id, step_id, run_id, to_email, subject, status, token, created_at, send_after, sent_at, opened_at, clicked_at, opens, clicks)
        VALUES(?,?,?,?,?,?,?,?,?,'sent',?,?,?,?,?,?,?,?)`, brandId, p.id, link.kind, link.campaign_id || null, link.flow_id || null, link.step_id || null, link.run_id || null,
        p.email, subject, rand(24), ts, ts, ts, opened, clicked, opened ? 1 + Math.floor(r() * 3) : 0, clicked ? 1 : 0);
      if (opened && opened <= now) db.run('INSERT INTO message_events(message_id, brand_id, type, ts) VALUES(?,?,?,?)', id, brandId, 'open', opened);
      if (clicked && clicked <= now) db.run('INSERT INTO message_events(message_id, brand_id, type, url, ts) VALUES(?,?,?,?,?)', id, brandId, 'click', 'https://www.example.com/shop', clicked);
      return clicked && clicked <= now ? clicked : 0;
    };
    const run = (flowKey, p, start) => db.insert(`INSERT INTO flow_runs(flow_id, brand_id, profile_id, status, context, started_at, finished_at) VALUES(?,?,?,'done','{}',?,?)`,
      flows[flowKey].id, brandId, p.id, start, Math.min(now, start + 5 * DAY));
    const flowEmails = (key, p, start, gaps, subjects) => {
      // Only trips already over, and only to people still on the list then, so every run marked done really is.
      if (start + Math.max(...gaps) * DAY > Math.min(now, p.left)) return [];
      const runId = run(key, p, start);
      return flows[key].emails.map((s, i) => email(p, start + gaps[i] * DAY, s.subject || subjects[i], { kind: 'flow', flow_id: flows[key].id, step_id: s.id, run_id: runId }, 0.58, 0.2));
    };

    // Welcome series for everyone who signed up, then orders some of them place.
    for (const p of people.filter((x) => x.status !== 'none')) {
      for (const clicked of flowEmails('welcome', p, p.joined + 60000, [0, 3, 5], ['Welcome to Juniper & Pine', 'How we pour our candles', 'Your first-order gift'])) {
        if (clicked && r() < 0.22) order(p, clicked + Math.floor(r() * DAY));
      }
    }

    // Campaigns: each one to the people subscribed on the day it went out.
    for (const [ago, subject, preheader] of CAMPAIGNS) {
      const sentAt = now - ago * DAY + 10 * 3600000;
      const cid = db.insert(`INSERT INTO campaigns(brand_id, name, subject, preheader, mode, html, audience, status, approved_at, started_at, finished_at, created_at, updated_at)
        VALUES(?,?,?,?,'html',?,?,'sent',?,?,?,?,?)`, brandId, subject, subject, preheader, `<p>${preheader}.</p>`,
        JSON.stringify({ all: false, lists: [listId], segments: [], exclude_lists: [], exclude_segments: [] }), sentAt - DAY, sentAt, sentAt + 3600000, sentAt - 3 * DAY, sentAt);
      for (const p of people) {
        if (p.status === 'none' || p.joined > sentAt || p.left < sentAt) continue;
        const clicked = email(p, sentAt, subject, { kind: 'campaign', campaign_id: cid }, 0.41, 0.12);
        if (clicked && r() < 0.2) order(p, clicked + Math.floor(r() * 2 * DAY));
      }
    }

    // Abandoned checkouts in the last 60 days: two reminders, and some come back to buy.
    for (const p of people) {
      if (r() > 0.12) continue;
      const started = Math.max(p.joined + 3600000, now - Math.floor(r() * 60 * DAY));
      event(p, 'Started Checkout', started, { items: pick(CANDLES), currency: 'USD' }, 40);
      if (p.status !== 'subscribed') continue;
      const clicks = flowEmails('abandoned', p, started, [0.04, 1], ['Still thinking it over?', 'Your cart is waiting']);
      const back = clicks.find(Boolean);
      if (back && r() < 0.45) order(p, back + 3600000);
    }

    // Orders that came from elsewhere (search, Instagram, word of mouth), so email's share is honest.
    for (const p of people) if (r() < 0.25) order(p, Math.max(p.joined, now - Math.floor(r() * 90 * DAY)));

    // Thank-you emails two days after each order, and the Candle Club for repeat buyers.
    for (const o of db.all(`SELECT e.profile_id, e.ts FROM events e WHERE e.brand_id = ? AND e.name = 'Placed Order'`, brandId)) {
      const p = people.find((x) => x.id === o.profile_id);
      if (p.status === 'subscribed') flowEmails('thank-you', p, o.ts, [2], ['Thanks for your order']);
    }
    for (const p of people) if (p.orders >= 3) db.run('INSERT OR IGNORE INTO list_members(list_id, profile_id, added_at, source) VALUES(?,?,?,?)', vipId, p.id, now - 10 * DAY, 'demo');

    // A trickle of browsing and the unsubscribes, so the activity feed looks alive.
    for (const p of people.filter((x) => x.status === 'unsubscribed')) event(p, 'Unsubscribed', p.left);
    for (let i = 0; i < 160; i++) event(pick(people), 'Viewed Product', now - Math.floor(r() * 14 * DAY), { name: pick(CANDLES) });

    db.run(`INSERT INTO audit(brand_id, action, detail, ts) VALUES(?,?,?,?)`, brandId, 'brand.demo', 'Demo shop created', now);
    return { id: brandId };
  });
}
