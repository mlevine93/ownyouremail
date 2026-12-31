import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';

async function start(landing) {
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 'test-secret', isLocal: false, setupToken: 'setup-code', tickMs: 1e9, dbFile: ':memory:', trustProxy: false, dataDir: '', landing };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => Date.UTC(2026, 0, 1), log: () => {} });
  const { port } = await inst.start();
  return { inst, base: `http://127.0.0.1:${port}`, get: (p) => fetch(`http://127.0.0.1:${port}${p}`) };
}

test('the landing page is off unless LANDING turns it on', async () => {
  const off = await start('');
  try {
    for (const p of ['/welcome', '/landing.css', '/landing.js', '/landing.html', '/welcome/shots/home.jpg', '/og.png', '/favicon.svg', '/llms.txt', '/guides/move-from-klaviyo', '/klaviyo-calculator', '/klaviyo-calculator.js']) assert.equal((await off.get(p)).status, 404, p);
    assert.equal((await off.get('/')).status, 200, 'the app itself still loads');
  } finally { await off.inst.stop(); }

  const on = await start('on');
  try {
    const page = await on.get('/welcome');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.equal(page.headers.get('x-robots-tag'), null);
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline|https:/);
    const js = await (await on.get('/landing.js')).text();
    assert.match(js, /location\.replace\('\/\?signin' \+ location\.hash\)/, 'older invite links are passed on to the app');
    const html = await page.text();
    assert.match(html, /Own Your Email/);
    const shots = [...html.matchAll(/<img [^>]*>/g)].map((m) => [/src="([^"]+)"/.exec(m[0])?.[1], /alt="([^"]+)"/.exec(m[0])?.[1]]);
    assert.equal(shots.length, 3);
    for (const [src, alt] of shots) { assert.ok(alt, 'every picture is described'); assert.equal((await on.get(src)).status, 200, src); }
    // Structured data for search and answer engines: a data block, never run, so the strict policy still holds.
    const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.equal(ld.length, 1);
    const graph = JSON.parse(ld[0][1])['@graph'];
    assert.deepEqual(graph.map((n) => n['@type']), ['Organization', 'SoftwareApplication', 'FAQPage']);
    const visible = [...html.matchAll(/<summary>(.*?)<\/summary>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
    assert.deepEqual(graph[2].mainEntity.map((q) => q.name), visible, 'the FAQ data matches the questions on the page');
    for (const q of graph[2].mainEntity) assert.ok(html.replace(/<[^>]+>/g, '').includes(q.acceptedAnswer.text), q.name);
    assert.deepEqual(graph[1].offers.map((o) => o.price), ['0', '9', '99'], 'prices match the pricing section');
    assert.doesNotMatch(html.replace('<script src="/landing.js"></script>', '').replace(ld[0][0], ''), /<script|<style| style=| on[a-z]+=/, 'one script file and nothing inline, so the strict policy holds');
    assert.doesNotMatch(html, /\bAI\b/);
    assert.equal((await on.get('/landing.css')).status, 200);
    assert.equal((await on.get('/landing.html')).status, 404, 'one address only');
    assert.equal((await on.get('/welcome/shots/home.jpg')).status, 200);
    assert.equal((await on.get('/welcome/shots/home-phone.jpg')).status, 200, 'the phone pictures are served too');
    assert.equal((await on.get('/welcome/shots/people.jpg')).status, 404, 'only the listed pictures');
    assert.equal((await on.get('/welcome/shots/..%2F..%2Fpackage.json')).status, 404);
    // The comparison page: same strict rules, its own script file, and search files only when the page is fully on.
    for (const p of ['/klaviyo-alternative', '/mailchimp-alternative', '/omnisend-alternative']) {
      const cmp = await on.get(p);
      assert.equal(cmp.status, 200, p);
      const cmpHtml = await cmp.text();
      assert.doesNotMatch(cmpHtml.replace('<script src="/landing.js"></script>', '').replace('<script src="/klaviyo.js"></script>', ''), /<script|<style| style=| on[a-z]+=/, p);
      assert.doesNotMatch(cmpHtml, /\bAI\b/, p);
      assert.match(cmpHtml, new RegExp(`<link rel="canonical" href="https://ownyouremail.io${p}">`), p);
      const tool = p.slice(1).split('-')[0];
      assert.match(cmpHtml.match(/<h1>(.*?)<\/h1>/)[1].toLowerCase(), new RegExp(`${tool} alternative`), `${p}: the headline names the search people type`);
    }
    assert.equal((await on.get('/klaviyo.js')).status, 200);
    const calc = await on.get('/klaviyo-calculator');
    assert.equal(calc.status, 200);
    const calcHtml = await calc.text();
    assert.match(calcHtml, /<link rel="canonical" href="https:\/\/ownyouremail.io\/klaviyo-calculator">/);
    assert.match(calcHtml, /<script type="module" src="\/klaviyo-calculator.js"><\/script>/);
    assert.doesNotMatch(calcHtml.replace('<script src="/landing.js"></script>', '').replace('<script type="module" src="/klaviyo-calculator.js"></script>', ''), /<script|<style| style=| on[a-z]+=/);
    assert.doesNotMatch(calcHtml, /\bAI\b/);
    assert.doesNotMatch(calcHtml, /[\u2013\u2014;]/);
    assert.match(calcHtml, /Join the waitlist/);
    assert.match(calcHtml, /Own Your Email's hosted plan is waitlist only right now/);
    assert.match(calcHtml, /Not comparable/);
    assert.match(calcHtml, /Run it yourself for free/);
    assert.match(calcHtml, /href="\/klaviyo-alternative"/);
    assert.match(await (await on.get('/welcome')).text(), /href="\/klaviyo-calculator"/);
    assert.match(await (await on.get('/klaviyo-alternative')).text(), /href="\/klaviyo-calculator"/);
    assert.equal((await on.get('/klaviyo-calculator.js')).status, 200);
    // Guides: same strict rules; their only inline block is an Article data block, which is never run.
    for (const p of ['/guides/klaviyo-active-profiles', '/guides/move-from-klaviyo']) {
      const g = await on.get(p);
      assert.equal(g.status, 200, p);
      const gHtml = await g.text();
      const block = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(gHtml);
      const article = JSON.parse(block[1]);
      assert.equal(article['@type'], 'Article', p);
      assert.equal(article.url, `https://ownyouremail.io${p}`, p);
      assert.match(gHtml, new RegExp(`<title>${article.headline.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</title>`), p);
      assert.doesNotMatch(gHtml.replace('<script src="/landing.js"></script>', '').replace(block[0], ''), /<script|<style| style=| on[a-z]+=/, p);
      assert.doesNotMatch(gHtml, /\bAI\b/, p);
      assert.match(gHtml, new RegExp(`<link rel="canonical" href="https://ownyouremail.io${p}">`), p);
      assert.match(await (await on.get('/welcome')).text(), new RegExp(`href="${p}"`), `the home page links to ${p}`);
    }
    assert.equal((await on.get('/guides/nope')).status, 404);
    // Share previews: every public page names the same absolute 1200x630 picture, and it is served as a PNG.
    for (const p of ['/welcome', '/klaviyo-alternative', '/klaviyo-calculator', '/mailchimp-alternative', '/omnisend-alternative', '/guides/klaviyo-active-profiles', '/guides/move-from-klaviyo']) {
      const h = await (await on.get(p)).text();
      for (const tag of ['og:title', 'og:description', 'og:type', 'og:site_name', 'og:image:width', 'og:image:height', 'og:image:alt', 'twitter:title', 'twitter:description']) assert.match(h, new RegExp(`<meta (property|name)="${tag}" content="[^"]+">`), `${p} ${tag}`);
      assert.match(h, new RegExp(`<meta property="og:url" content="https://ownyouremail.io${p}">`), p);
      assert.match(h, /<meta property="og:image" content="https:\/\/ownyouremail\.io\/og\.png">/, p);
      assert.match(h, /<meta name="twitter:card" content="summary_large_image">/, p);
      assert.match(h, /<meta name="twitter:image" content="https:\/\/ownyouremail\.io\/og\.png">/, p);
    }
    for (const p of ['/welcome', '/klaviyo-alternative', '/klaviyo-calculator', '/mailchimp-alternative', '/omnisend-alternative']) assert.match(await (await on.get(p)).text(), /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/, p);
    const icon = await on.get('/favicon.svg');
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get('content-type'), 'image/svg+xml');
    assert.match(await icon.text(), /^<svg [^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    const llms = await on.get('/llms.txt');
    assert.equal(llms.status, 200);
    const llmsText = await llms.text();
    assert.match(llmsText, /^# Own Your Email\r?\n\r?\n> /, 'llmstxt.org shape: a title, then a one-line summary');
    assert.match(llmsText, /\$9 a month/);
    assert.match(llmsText, /20,000 emails a month/);
    const og = await on.get('/og.png');
    assert.equal(og.status, 200);
    assert.equal(og.headers.get('content-type'), 'image/png');
    const png = Buffer.from(await og.arrayBuffer());
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630], 'the share picture is 1200x630');
    const robots = await (await on.get('/robots.txt')).text();
    assert.match(robots, /Sitemap: https:\/\/ownyouremail\.io\/sitemap\.xml/);
    assert.doesNotMatch(robots, /Disallow: \/\s*$/m, 'page styles and scripts stay crawlable');
    assert.match(await (await on.get('/sitemap.xml')).text(), /klaviyo-alternative[\s\S]*klaviyo-calculator[\s\S]*mailchimp-alternative[\s\S]*omnisend-alternative[\s\S]*guides\/klaviyo-active-profiles[\s\S]*guides\/move-from-klaviyo/);
    assert.match(await (await on.get('/llms.txt')).text(), /klaviyo-calculator/);
    assert.match(await (await on.get('/')).text(), /<div id="app"|<body/i, '"/" is still the app');
  } finally { await on.inst.stop(); }

  const review = await start('review');
  try {
    for (const p of ['/welcome', '/landing.css', '/welcome/shots/home.jpg']) {
      const r = await review.get(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get('x-robots-tag'), 'noindex', p);
    }
  } finally { await review.inst.stop(); }
});

test('with the landing page on, a signed-out visitor to / is sent to it; /?signin and review mode still open the app', async () => {
  const on = await start('on');
  try {
    const home = await fetch(on.base + '/', { redirect: 'manual' });
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), '/welcome');
    assert.equal((await fetch(on.base + '/?signin', { redirect: 'manual' })).status, 200);
    assert.equal((await fetch(on.base + '/', { redirect: 'manual', headers: { cookie: 'mailroom_session=anything' } })).status, 200);
  } finally { await on.inst.stop(); }
  const review = await start('review');
  try { assert.equal((await fetch(review.base + '/', { redirect: 'manual' })).status, 200); } finally { await review.inst.stop(); }
});
