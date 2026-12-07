// The email editor's output: rich text cleaning, fonts and sizes, signatures, per-email sender settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { upsertProfile, addToList } from '../server/audience.js';
import { tickFlows, cleanSteps } from '../server/flows.js';
import { tickCampaigns } from '../server/campaigns.js';
import { tickSender } from '../server/sender.js';
import { buildEmail, contextFor, cleanBlocks, themeOf } from '../server/render.js';
import { cleanRichHtml, markdownToRich, safeHref } from '../web/richtext.js';
import { exportBrand, importBrand } from '../server/portable.js';

function setup({ live = true } = {}) {
  let clock = Date.UTC(2026, 0, 1);
  const sent = [];
  const cfg = { port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 's', isLocal: false, setupToken: 'code', tickMs: 1e9, dbFile: ':memory:' };
  const inst = createApp(cfg, { db: openDb(':memory:'), now: () => clock, log: () => {},
    providers: { fake: { send: async (_c, m) => { sent.push(m); return { id: 'p' + sent.length }; } } } });
  const { app } = inst;
  const brandId = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, reply_to, postal_address, provider, live, rate_per_min, public_key, created_at) VALUES('a','Acme','Acme Shop','hi@acme.test','help@acme.test','1 Main St','fake',?,600,'pk',1)`, live ? 1 : 0);
  const listId = app.db.insert(`INSERT INTO lists(brand_id, name, created_at) VALUES(?, 'Leads', 1)`, brandId);
  return { inst, app, brandId, listId, sent, run: async () => { tickCampaigns(app); tickFlows(app); await tickSender(app); } };
}
const brandRow = (theme = {}, extra = {}) => ({ name: 'Acme', postal_address: '1 Main St', theme: JSON.stringify(theme), logo_url: '', ...extra });
const ctxFor = (brand) => contextFor(brand, { email: 'a@b.co', first_name: 'Ann', props: '{}' }, { unsubscribe_url: 'https://x/u/1' });

test('rich text cleaner: keeps formatting people pick, removes anything that could run or track', () => {
  const dirty = `<meta charset="utf-8"><style>p{color:red}</style><p onclick="steal()" style="font-family: &quot;Times New Roman&quot;, Times, serif; font-size: 13pt; color: rgb(10, 20, 30); position: fixed; background: url(https://evil.test/x.gif)">
    Hi <b>bold</b> <i>it</i> <u>under</u> <strike>gone</strike> {{ first_name|default:"there" }}
    <font face="Georgia" size="5" color="#ff0000">old font tag</font>
    <a href="javascript:alert(1)">bad</a> <a href="  JaVaScRiPt:alert(1)">bad2</a> <a href="data:text/html,x">bad3</a>
    <a href="{{ brand.website }}" onmouseover="x()">ok</a> <a href="mailto:hi@acme.test">mail</a> <a href="www.acme.test">bare</a>
    <img src="https://evil.test/pixel.gif" onerror="x()"><script>alert(1)</script><iframe src="https://evil.test"></iframe><svg><script>1</script></svg>
    <o:p></o:p><ul><li>one</li><li>two</ul><span style="font-size:20px;expression(alert(1))">x</span><span style="font-size: 9999em">y</span></p><div>unclosed <strong>tags`;
  const out = cleanRichHtml(dirty);
  assert.ok(!/script|onclick|onerror|onmouseover|iframe|<img|<svg|<style|<meta|javascript|data:|url\(|position|expression|o:p/i.test(out), out);
  assert.match(out, /font-family:'Times New Roman', Times, serif/);
  assert.match(out, /font-size:13pt/);
  assert.match(out, /color:rgb\(10, 20, 30\)/);
  assert.match(out, /<strong>bold<\/strong> <em>it<\/em> <u>under<\/u> <s>gone<\/s>/);
  assert.match(out, /\{\{ first_name\|default:"there" \}\}/, 'merge tags survive untouched');
  assert.match(out, /<span style="font-family:Georgia;color:#ff0000;font-size:18pt">old font tag<\/span>/);
  assert.match(out, /<a href="\{\{ brand.website \}\}">ok<\/a>/);
  assert.match(out, /<a href="mailto:hi@acme.test">mail<\/a>/);
  assert.match(out, /<a href="https:\/\/www.acme.test">bare<\/a>/);
  assert.equal((out.match(/<a>/g) || []).length, 3, 'script links lose their href');
  assert.match(out, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(out, /<span style="font-size:20px">x<\/span><span>y<\/span>/, 'bad style values are dropped one by one');
  assert.match(out, /<div>unclosed <strong>tags<\/strong><\/div>$/, 'open tags are closed');
  assert.equal(cleanRichHtml(out), out, 'cleaning twice changes nothing');
  assert.equal(safeHref('vbscript:x'), '');
  assert.equal(cleanRichHtml('<p title="a&quot; onclick=&quot;x">t</p>'), '<p>t</p>');
  assert.equal(cleanRichHtml('<a href="https://x.test/?a=1&amp;b=&quot;2">q</a>'), '<a href="https://x.test/?a=1&amp;b=&quot;2">q</a>', 'attribute values are escaped again on the way out');
});

test('old "**bold**" text blocks convert to rich text that renders the same words', () => {
  const rich = markdownToRich('Hi **there** {{ first_name|default:"you" }},\n\nSee [the shop](https://acme.test).\nSecond line');
  assert.equal(rich, '<p>Hi <strong>there</strong> {{ first_name|default:"you" }},</p><p>See <a href="https://acme.test">the shop</a>.<br>Second line</p>');
});

test('rendered email: brand default font and size, Times New Roman, rich blocks, link color, plain-text version', () => {
  const brand = brandRow({ font: '"Times New Roman", Times, serif', font_size: 14, link: '#aa0000' });
  const { html, text } = buildEmail(brand, { subject: 'S', blocks: [
    { type: 'text', rich: '<p>Hello <span style="font-size:20pt">{{ first_name }}</span>, <a href="https://acme.test/x">shop</a></p><ul><li>Item</li></ul>' },
  ] }, ctxFor(brand));
  assert.match(html, /font-family:'Times New Roman', Times, serif;font-size:18.7px/, 'brand size in points, written as pixels');
  assert.ok(!/style="[^"]*font-family:"/.test(html), 'a quoted font name never ends the style attribute early');
  assert.match(html, /<p style="margin:0 0 16px">Hello <span style="font-size:20pt">Ann<\/span>/);
  assert.match(html, /<a href="https:\/\/acme.test\/x" style="color:#aa0000;text-decoration:underline">shop<\/a>/);
  assert.match(html, /<ul style="margin:0 0 16px;padding-left:24px"><li>Item<\/li><\/ul>/);
  assert.match(text, /Hello Ann, shop \(https:\/\/acme.test\/x\)/);
  // A brand that never set a size keeps the 16px every email used before.
  assert.match(buildEmail(brandRow(), { subject: 'S', blocks: [] }, ctxFor(brandRow())).html, /font-size:16px;line-height:1.6/);
  assert.equal(themeOf({ theme: { font_size: 500 } }).font_size, 36);
  assert.equal(themeOf({ theme: { font_size: 'x' } }).font_size, 12);
  // Rich text is cleaned at send time too, whatever reached the database.
  const sneaky = buildEmail(brand, { subject: 'S', blocks: [{ type: 'text', rich: '<p onclick="x()">a<script>alert(1)</script></p>' }] }, ctxFor(brand)).html;
  assert.ok(!/onclick|<script/.test(sneaky));
});

test('image width and position, button and line colors, heading color', () => {
  const brand = brandRow();
  const { html } = buildEmail(brand, { subject: 'S', blocks: [
    { type: 'image', src: 'https://acme.test/a.png', width: 9999, align: 'right' },
    { type: 'button', label: 'Go', url: 'https://acme.test', color: '#123456', text_color: '#fedcba' },
    { type: 'divider', color: '#00ff00' }, { type: 'heading', text: 'Hi', color: '#333333' },
    { type: 'button', label: 'Bad', url: 'https://acme.test', color: 'red;background:url(x)' },
  ] }, ctxFor(brand));
  assert.match(html, /width="536" style="display:block;width:536px;max-width:100%;height:auto;border:0;margin:0 0 0 auto;/);
  assert.match(html, /background:#123456/); assert.match(html, /color:#fedcba/);
  assert.match(html, /border-top:1px solid #00ff00/); assert.match(html, /color:#333333;text-align:left/);
  assert.ok(!/url\(x\)/.test(html));
  const blocks = cleanBlocks([{ type: 'button', color: 'javascript:x', text_color: '#fff' }, { type: 'text', rich: '<p onclick=x>a</p>' }, { type: 'signature', signature_id: '7' }]);
  assert.deepEqual(blocks, [{ type: 'button', text_color: '#fff' }, { type: 'text', rich: '<p>a</p>' }, { type: 'signature', signature_id: 7 }]);
});

test('signatures: block picks the chosen or default one, {% signature %} works in pasted HTML, missing ones vanish quietly', () => {
  const signatures = [{ id: 1, name: 'Owner', html: '<p><b>Pat</b><br>Owner</p>', is_default: true }, { id: 2, name: 'Team', html: '<p>The team<script>x</script></p>', is_default: false }];
  const brand = brandRow({}, { signatures });
  const html = buildEmail(brand, { subject: 'S', blocks: [{ type: 'signature', signature_id: 0 }, { type: 'signature', signature_id: 2 }, { type: 'signature', signature_id: 99 }] }, ctxFor(brand)).html;
  assert.equal((html.match(/<strong>Pat<\/strong>/g) || []).length, 2, 'default for 0 and for a deleted id');
  assert.match(html, /The team/); assert.ok(!/<script/.test(html));
  const pasted = buildEmail(brand, { subject: 'S', mode: 'html', html: '<html><body><p>Hi</p>{% signature "team" %}{% signature %}{% signature "Nobody" %}</body></html>' }, ctxFor(brand)).html;
  assert.match(pasted, /<p>Hi<\/p><p style="margin:0">The team<\/p><p style="margin:0"><strong>Pat<\/strong><br>Owner<\/p><center>/);
  assert.ok(!/signature/.test(pasted));
  const none = buildEmail(brandRow(), { subject: 'S', blocks: [{ type: 'signature' }] }, ctxFor(brandRow())).html;
  assert.ok(!/signature/.test(none));
  assert.match(buildEmail(brand, { subject: 'S', blocks: [{ type: 'signature' }] }, ctxFor(brand)).text, /Pat\nOwner/);
});

test('http: signatures per brand, default handling, cleaned on save; templates and campaigns keep sender settings', async () => {
  const t = setup();
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  const base = `http://127.0.0.1:${addr.port}`;
  let cookie = ''; let csrf = '';
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const json = await r.json().catch(() => null);
    if (json?.csrf) csrf = json.csrf;
    return { status: r.status, json };
  };
  try {
    await call('POST', '/api/setup', { email: 'own@x.co', password: 'owner password 1', setup_token: 'code' });
    const B = `/api/admin/b/${t.brandId}`;
    const other = (await call('POST', '/api/admin/brands', { name: 'Other', from_email: 'o@other.test' })).json.brand.id;

    assert.equal((await call('POST', `${B}/signatures`, { name: ' ', html: '<p>x</p>' })).status, 400);
    const a = (await call('POST', `${B}/signatures`, { name: 'Owner', html: '<p><b>Pat</b><img src=x onerror=alert(1)></p>' })).json.id;
    const b = (await call('POST', `${B}/signatures`, { name: 'Team', html: '<p>Team</p>' })).json.id;
    let list = (await call('GET', `${B}/signatures`)).json.signatures;
    assert.deepEqual(list.map((s) => [s.name, s.is_default]), [['Owner', true], ['Team', false]], 'the first one becomes the default');
    assert.equal(list[0].html, '<p><strong>Pat</strong></p>', 'cleaned before it is stored');
    await call('PATCH', `${B}/signatures/${b}`, { is_default: true, html: '<p>Team 2</p>' });
    list = (await call('GET', `${B}/signatures`)).json.signatures;
    assert.deepEqual(list.map((s) => [s.name, s.is_default, s.html]), [['Team', true, '<p>Team 2</p>'], ['Owner', false, '<p><strong>Pat</strong></p>']]);
    assert.equal((await call('PATCH', `/api/admin/b/${other}/signatures/${a}`, { name: 'Stolen' })).status, 404, 'another brand cannot touch it');
    assert.equal((await call('GET', `/api/admin/b/${other}/signatures`)).json.signatures.length, 0);
    await call('DELETE', `${B}/signatures/${b}`);
    list = (await call('GET', `${B}/signatures`)).json.signatures;
    assert.deepEqual(list.map((s) => [s.name, s.is_default]), [['Owner', true]], 'deleting the default promotes another');

    // The preview uses the brand's signatures.
    const pre = await call('POST', `${B}/render`, { content: { subject: 'S', blocks: [{ type: 'signature' }] } });
    assert.match(pre.json.html, /<strong>Pat<\/strong>/);

    // Templates: rich text cleaned on save; From name and reply-to kept; a bad reply-to refused.
    const tpl = (await call('POST', `${B}/templates`, { name: 'T', from_name: 'Pat "at" Acme\r\nBcc: x', reply_to: 'pat@acme.test', blocks: [{ type: 'text', rich: '<p>Hi<script>x</script></p>' }] })).json.id;
    let saved = (await call('GET', `${B}/templates`)).json.templates.find((x) => x.id === tpl);
    assert.equal(saved.from_name, 'Pat at AcmeBcc: x', 'quotes and line breaks are removed from the From name');
    assert.equal(saved.reply_to, 'pat@acme.test');
    assert.deepEqual(saved.blocks, [{ type: 'text', rich: '<p>Hi</p>' }]);
    assert.equal((await call('PATCH', `${B}/templates/${tpl}`, { reply_to: 'not an address' })).status, 400);
    assert.equal((await call('PATCH', `${B}/templates/${tpl}`, { reply_to: 'a@b.co, c@d.co' })).status, 400, 'one address only');
    await call('PATCH', `${B}/templates/${tpl}`, { reply_to: '' });
    saved = (await call('GET', `${B}/templates`)).json.templates.find((x) => x.id === tpl);
    assert.equal(saved.reply_to, '');

    // A campaign made from it carries the sender settings, and they reach the sending service.
    await call('PATCH', `${B}/templates/${tpl}`, { reply_to: 'pat@acme.test', subject: 'News' });
    const camp = (await call('POST', `${B}/campaigns`, { name: 'C', template_id: tpl })).json.id;
    const c = (await call('GET', `${B}/campaigns/${camp}`)).json.campaign;
    assert.equal(c.from_name, 'Pat at AcmeBcc: x'); assert.equal(c.reply_to, 'pat@acme.test');
    const dup = (await call('POST', `${B}/campaigns/${camp}/duplicate`)).json.id;
    assert.equal((await call('GET', `${B}/campaigns/${dup}`)).json.campaign.reply_to, 'pat@acme.test');
    upsertProfile(t.app, t.brandId, { email: 'reader@x.co' }, { consent: true });
    await call('PATCH', `${B}/campaigns/${camp}`, { audience: { all: true, lists: [], segments: [], exclude_lists: [], exclude_segments: [] } });
    assert.equal((await call('POST', `${B}/campaigns/${camp}/approve`, { when: 'now', expected: 1 })).status, 200);
    await t.run(); await t.run();
    const m = t.sent.find((x) => x.to === 'reader@x.co');
    assert.ok(m, 'campaign was sent');
    assert.equal(m.from, '"Pat at AcmeBcc: x" <hi@acme.test>');
    assert.equal(m.replyTo, 'pat@acme.test');

    // A test send uses the email's own sender settings too.
    const ts = await call('POST', `${B}/test-send`, { to: 'me@x.co', content: { subject: 'Hi', from_name: 'Just Pat', reply_to: 'pat@acme.test', blocks: [] } });
    assert.equal(ts.json.message.status, 'sent');
    const tm = t.sent.find((x) => x.to === 'me@x.co');
    assert.equal(tm.from, 'Just Pat <hi@acme.test>'); assert.equal(tm.replyTo, 'pat@acme.test');
    assert.equal((await call('POST', `${B}/test-send`, { to: 'me@x.co', content: { subject: 'Hi', reply_to: 'nope' } })).status, 400);
  } finally { t.inst.server.close(); }
});

test('automation email: per-email reply-to wins over the brand one; brand reply-to used otherwise', async () => {
  const t = setup();
  const steps = cleanSteps([
    { type: 'email', subject: 'One', reply_to: 'Owner@Acme.test', blocks: [{ type: 'text', rich: '<p>a</p>' }] },
    { type: 'email', subject: 'Two', reply_to: 'bad\r\nBcc: x@y.z', blocks: [{ type: 'text', rich: '<p>b</p>' }] },
  ]);
  assert.equal(steps[0].reply_to, 'owner@acme.test'); assert.equal(steps[1].reply_to, '');
  t.app.db.insert(`INSERT INTO flows(brand_id, name, status, kind, trigger_def, reentry, exit_event, steps, created_at, updated_at) VALUES(?,?,'live','marketing',?,'once','',?,1,1)`,
    t.brandId, 'F', JSON.stringify({ type: 'list_join', list_id: t.listId }), JSON.stringify(steps));
  const p = upsertProfile(t.app, t.brandId, { email: 'kid@x.co' }, { consent: true }).profile;
  addToList(t.app, t.brandId, p.id, t.listId);
  for (let i = 0; i < 4; i++) await t.run();
  assert.deepEqual(t.sent.map((m) => [m.subject, m.replyTo]), [['One', 'owner@acme.test'], ['Two', 'help@acme.test']]);
});

test('brand file carries signatures and template sender settings', () => {
  const t = setup();
  t.app.db.run(`INSERT INTO signatures(brand_id, name, html, is_default, created_at, updated_at) VALUES(?, 'Owner', '<p>Pat</p>', 1, 1, 1)`, t.brandId);
  t.app.db.run(`INSERT INTO templates(brand_id, name, from_name, reply_to, blocks, created_at, updated_at) VALUES(?, 'T', 'Pat', 'pat@acme.test', '[{"type":"signature"}]', 1, 1)`, t.brandId);
  const file = JSON.parse(JSON.stringify(exportBrand(t.app, t.brandId)));
  file.signatures.push({ name: 'Sneaky', html: '<p onclick="x()">S</p>', is_default: true });
  const r = importBrand(t.app, file);
  const sigs = t.app.db.all('SELECT name, html, is_default FROM signatures WHERE brand_id = ? ORDER BY id', r.id);
  assert.deepEqual(sigs.map((s) => ({ ...s })), [{ name: 'Owner', html: '<p>Pat</p>', is_default: 1 }, { name: 'Sneaky', html: '<p>S</p>', is_default: 0 }], 'one default only, cleaned');
  const tpl = t.app.db.get('SELECT from_name, reply_to FROM templates WHERE brand_id = ?', r.id);
  assert.deepEqual({ ...tpl }, { from_name: 'Pat', reply_to: 'pat@acme.test' });
});

test('review fixes: no signature HTML inside attributes, hidden script links, slow input, embed, plain-text signatures', () => {
  const signatures = [{ id: 1, name: 'Owner', html: '<p>Pat "the baker"</p>', is_default: true }];
  const brand = brandRow({}, { signatures });
  const ctx = contextFor(brand, { email: 'a@b.co', first_name: 'Ann', props: JSON.stringify({ url: 'java\tscript:alert(1)', url2: ' JAVASCRIPT:alert(1)' }) }, { unsubscribe_url: 'https://x/u/1' });
  const { html, text } = buildEmail(brand, { subject: 'S', blocks: [
    { type: 'text', rich: '<p><a href="{% signature %}" title="{% signature %}">x</a> {% signature %}</p>' },
    { type: 'text', rich: '<p><a href="{{ props.url }}">a</a><a href="{{ props.url2 }}">b</a></p>' },
    { type: 'html', html: '<p>Bye</p>{% signature "Owner" %}' },
  ] }, ctx);
  assert.match(html, /<a href="\{% signature %\}" title="\{% signature %\}"/, 'tags inside attributes are left as written');
  assert.match(html, /<\/a> <p style="margin:0">Pat "the baker"<\/p>/);
  assert.ok(!/script:/i.test(html.replace(/\{%[^%]*%\}/g, '')), 'merged-in script links are neutered even with a tab or spaces in them');
  assert.match(text, /Bye\n\nPat "the baker"/, 'the plain-text version gets the signature too');
  assert.ok(!/\{% signature/.test(text.replace(/x \(\{% signature %\}\)/, '')));

  const nasty = '<a ' + 'b="'.repeat(20000) + '<p x=' + "'".repeat(20000);
  const t0 = Date.now(); cleanRichHtml(nasty); cleanRichHtml('<p ' + 'a=b '.repeat(50000)); cleanRichHtml('<'.repeat(100000) + 'p');
  assert.ok(Date.now() - t0 < 1000, 'odd input is cleaned quickly');
  assert.equal(cleanRichHtml('<p>a<embed src="x.swf">b</p><p>c</p>'), '<p>ab</p><p>c</p>', 'an embed does not swallow the text after it');
  assert.equal(cleanRichHtml('<p>1 < 2 and 3 > 2</p>'), '<p>1 &lt; 2 and 3 &gt; 2</p>');
});

test('review fixes: create refuses a bad reply-to, test sends keep their sender on the message, imported signature blocks follow their signature', async () => {
  const t = setup();
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  const base = `http://127.0.0.1:${addr.port}`;
  let cookie = ''; let csrf = '';
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const json = await r.json().catch(() => null);
    if (json?.csrf) csrf = json.csrf;
    return { status: r.status, json };
  };
  try {
    await call('POST', '/api/setup', { email: 'own@x.co', password: 'owner password 1', setup_token: 'code' });
    const B = `/api/admin/b/${t.brandId}`;
    assert.equal((await call('POST', `${B}/templates`, { name: 'T', reply_to: 'nope' })).status, 400);
    assert.equal((await call('POST', `${B}/campaigns`, { name: 'C', reply_to: 'nope' })).status, 400);
    const s1 = (await call('POST', `${B}/signatures`, { name: 'Default one', html: '<p>D</p>' })).json.id;
    const s2 = (await call('POST', `${B}/signatures`, { name: 'The "Team"', html: '<p>T</p>' })).json.id;
    assert.equal((await call('GET', `${B}/signatures`)).json.signatures.find((s) => s.id === s2).name, 'The Team', 'quotes would break {% signature "Name" %}');
    await call('POST', `${B}/test-send`, { to: 'me@x.co', content: { subject: 'Hi', from_name: 'Pat', reply_to: 'pat@acme.test', blocks: [] } });
    const row = t.app.db.get(`SELECT from_name, reply_to FROM messages WHERE kind = 'test'`);
    assert.deepEqual({ ...row }, { from_name: 'Pat', reply_to: 'pat@acme.test' }, 'a retry rebuilds the test from this row');

    await call('POST', `${B}/templates`, { name: 'Uses team', blocks: [{ type: 'signature', signature_id: s2 }] });
    const file = JSON.parse(JSON.stringify(exportBrand(t.app, t.brandId)));
    file.flows = [{ name: 'F', kind: 'marketing', trigger: { type: 'event', event: 'X' }, reentry: 'once', exit_event: '', steps: [{ type: 'email', subject: 'S', blocks: [{ type: 'signature', signature_id: s2 }, { type: 'signature', signature_id: 999 }] }] }];
    const r = importBrand(t.app, file);
    const newTeam = t.app.db.get(`SELECT id FROM signatures WHERE brand_id = ? AND name = 'The Team'`, r.id).id;
    assert.notEqual(newTeam, s2);
    const tpl = JSON.parse(t.app.db.get(`SELECT blocks FROM templates WHERE brand_id = ? AND name = 'Uses team'`, r.id).blocks);
    assert.equal(tpl[0].signature_id, newTeam);
    const steps = JSON.parse(t.app.db.get('SELECT steps FROM flows WHERE brand_id = ?', r.id).steps);
    assert.deepEqual(steps[0].blocks.map((b) => b.signature_id), [newTeam, 0], 'unknown ids fall back to the default');
    assert.ok(s1);
  } finally { t.inst.server.close(); }
});

test('review fixes 2: quoted ">" in attributes, odd character codes, &colon;, CDATA, self-closing svg, flow reply-to', () => {
  const signatures = [{ id: 1, name: 'Owner', html: '<p>Pat</p>', is_default: true }];
  const brand = brandRow({}, { signatures });
  const pasted = buildEmail(brand, { subject: 'S', mode: 'html', html: '<body><a title="a > b {% signature %}" href="https://x.test">x</a> {% signature %}<a href="&#99999999;javascript:x">y</a><a href="javascript&colon;alert(1)">z</a><a href="jav&#x09;ascript:alert(1)">w</a><img src="data:image/png;base64,AAAA"></body>' }, ctxFor(brand)).html;
  assert.match(pasted, /title="a > b \{% signature %\}"/, 'a tag inside a quoted attribute stays as written');
  assert.match(pasted, /<\/a> <p style="margin:0">Pat<\/p>/);
  assert.equal((pasted.match(/href="#"/g) || []).length, 3, 'hidden script links are neutered and nothing throws');
  assert.match(pasted, /src="data:image\/png/, 'inline images in pasted HTML are left alone');
  const t0 = Date.now(); cleanRichHtml('<![CDATA['.repeat(30000)); cleanRichHtml('<?'.repeat(60000));
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(cleanRichHtml('<p>a<svg/>b</p>'), '<p>ab</p>');
});

test('review fixes 2: duplicate signature names and a mistyped automation reply-to are refused', async () => {
  const t = setup();
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  const base = `http://127.0.0.1:${addr.port}`;
  let cookie = ''; let csrf = '';
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const json = await r.json().catch(() => null);
    if (json?.csrf) csrf = json.csrf;
    return { status: r.status, json };
  };
  try {
    await call('POST', '/api/setup', { email: 'own@x.co', password: 'owner password 1', setup_token: 'code' });
    const B = `/api/admin/b/${t.brandId}`;
    const a = (await call('POST', `${B}/signatures`, { name: 'Owner', html: '<p>a</p>' })).json.id;
    assert.equal((await call('POST', `${B}/signatures`, { name: 'owner', html: '<p>b</p>' })).status, 400);
    const b = (await call('POST', `${B}/signatures`, { name: 'Team', html: '<p>b</p>' })).json.id;
    assert.equal((await call('PATCH', `${B}/signatures/${b}`, { name: 'OWNER' })).status, 400);
    assert.equal((await call('PATCH', `${B}/signatures/${a}`, { name: 'Owner', html: '<p>a2</p>' })).status, 200, 'keeping its own name is fine');
    const other = (await call('POST', '/api/admin/brands', { name: 'Other', from_email: 'o@other.test' })).json.brand.id;
    assert.equal((await call('POST', `/api/admin/b/${other}/signatures`, { name: 'Owner', html: '<p>c</p>' })).status, 200, 'names only clash within a brand');
    const flow = t.app.db.insert(`INSERT INTO flows(brand_id, name, created_at, updated_at) VALUES(?, 'F', 1, 1)`, t.brandId);
    const bad = await call('PATCH', `${B}/flows/${flow}`, { steps: [{ type: 'split', rules: {}, yes: [{ type: 'email', subject: 'Hi', reply_to: 'not-an-address' }], no: [] }] });
    assert.equal(bad.status, 400);
    assert.equal((await call('PATCH', `${B}/flows/${flow}`, { steps: [{ type: 'email', subject: 'Hi', reply_to: 'ok@acme.test' }] })).status, 200);
  } finally { t.inst.server.close(); }
});

test('sending settings refuse a Resend key or webhook secret that is not shaped right (an autofilled password, say)', async () => {
  const t = setup();
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  const base = `http://127.0.0.1:${addr.port}`;
  let cookie = ''; let csrf = '';
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const json = await r.json().catch(() => null);
    if (json?.csrf) csrf = json.csrf;
    return { status: r.status, json };
  };
  try {
    await call('POST', '/api/setup', { email: 'own@x.co', password: 'owner password 1', setup_token: 'code' });
    const B = `/api/admin/b/${t.brandId}`;
    const stored = () => t.app.secrets.decrypt(t.app.db.get('SELECT provider_config FROM brands WHERE id = ?', t.brandId).provider_config);
    const bad = await call('PATCH', B, { provider: 'resend', provider_config: { api_key: 'owner password 1' } });
    assert.equal(bad.status, 400); assert.match(bad.json.error, /re_/);
    assert.equal((await call('PATCH', B, { provider: 'resend', provider_config: { api_key: ' re_good_key_123 ' } })).status, 200);
    assert.equal(stored().api_key, 're_good_key_123');
    const badHook = await call('PATCH', B, { provider: 'resend', provider_config: { webhook_secret: 'owner password 1' } });
    assert.equal(badHook.status, 400); assert.match(badHook.json.error, /whsec_/);
    assert.equal(stored().webhook_secret, undefined, 'a refused secret is not saved');
    assert.equal((await call('PATCH', B, { provider: 'resend', provider_config: { webhook_secret: 'whsec_short' } })).status, 400);
    const good = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    const ok = await call('PATCH', B, { provider: 'resend', provider_config: { webhook_secret: good } });
    assert.equal(ok.status, 200); assert.equal(ok.json.brand.has_webhook_secret, true);
    assert.equal(stored().webhook_secret, good); assert.equal(stored().api_key, 're_good_key_123', 'the saved key is kept');
    assert.equal((await call('PATCH', B, { provider: 'smtp', provider_config: { host: 'smtp.example.test', port: '465', secure: 'tls', user: 'u', pass: 'any password works for smtp' } })).status, 200, 'SMTP passwords have no fixed shape');
  } finally { t.inst.server.close(); }
});

test('review fixes 3: padded character codes, duplicate names on import, malformed flow steps', async () => {
  const brand = brandRow();
  const html = buildEmail(brand, { subject: 'S', mode: 'html', html: '<a href="&#0000000000106;avascript:alert(1)">a</a><a href="&#x00000000006A;avascript:x">b</a><a href="&#99999999999;x">c</a>' }, ctxFor(brand)).html;
  assert.equal((html.match(/href="#"/g) || []).length, 2);
  assert.match(html, /href="&#99999999999;x"/, 'an impossible code is not a script link');

  const t = setup();
  const file = JSON.parse(JSON.stringify(exportBrand(t.app, t.brandId)));
  file.signatures = [{ id: 1, name: 'Owner', html: '<p>a</p>' }, { id: 2, name: 'owner', html: '<p>b</p>' }];
  const r = importBrand(t.app, file);
  assert.deepEqual(t.app.db.all('SELECT name FROM signatures WHERE brand_id = ? ORDER BY id', r.id).map((s) => s.name), ['Owner', 'owner (2)']);

  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  const base = `http://127.0.0.1:${addr.port}`;
  let cookie = ''; let csrf = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const json = await res.json().catch(() => null);
    if (json?.csrf) csrf = json.csrf;
    return { status: res.status, json };
  };
  try {
    await call('POST', '/api/setup', { email: 'own@x.co', password: 'owner password 1', setup_token: 'code' });
    const flow = t.app.db.insert(`INSERT INTO flows(brand_id, name, created_at, updated_at) VALUES(?, 'F', 1, 1)`, t.brandId);
    assert.equal((await call('PATCH', `/api/admin/b/${t.brandId}/flows/${flow}`, { steps: [null, { type: 'split', yes: 'x', no: null }] })).status, 200);
  } finally { t.inst.server.close(); }
});

// Second review of the editor (after 5acdb12).
test('review 2: quoted merge-tag fallbacks inside links', () => {
  const brand = brandRow();
  const link = cleanBlocks([{ type: 'text', rich: '<p><a href="{{ props.page|default:&quot;https://example.org/offer?a=1&amp;b=2&quot; }}">x</a></p>' }]);
  const missing = buildEmail(brand, { subject: 'S', blocks: link }, ctxFor(brand));
  assert.match(missing.html, /href="https:\/\/example\.org\/offer\?a=1&amp;b=2"/);
  assert.match(missing.text, /x \(https:\/\/example\.org\/offer\?a=1&b=2\)/);
  const filled = buildEmail(brand, { subject: 'S', blocks: link }, contextFor(brand, { email: 'a@b.co', props: '{"page":"https://p.test/?q=\\"1"}' }, {}));
  assert.match(filled.html, /href="https:\/\/p\.test\/\?q=&quot;1"/, 'values are still escaped');
  const typed = buildEmail(brand, { subject: 'S', blocks: cleanBlocks([{ type: 'text', rich: '<a href="{{ props.page|default:"https://example.org/raw" }}">x</a>' }]) }, ctxFor(brand));
  assert.match(typed.html, /href="https:\/\/example\.org\/raw"/, 'raw quotes typed in the HTML view work too');
  const button = buildEmail(brand, { subject: 'S', blocks: [{ type: 'button', label: 'Go', url: '{{ props.page|default:"https://example.org/b" }}' }] }, ctxFor(brand));
  assert.match(button.html, /href="https:\/\/example\.org\/b"/, 'buttons had the same problem');
  const evil = buildEmail(brand, { subject: 'S', blocks: cleanBlocks([{ type: 'text', rich: '<a href="{{ props.page|default:&quot;javascript:alert(1)&quot; }}">x</a>' }]) }, ctxFor(brand));
  assert.ok(!/javascript:/i.test(evil.html));
});

test('review 2: an address without a site is refused, never turned into a made-up host', () => {
  for (const bad of ['/offers/spring', 'offers/spring', './x', '../x', '?a=1']) assert.equal(safeHref(bad), '', bad);
  assert.equal(safeHref('acme.test/spring'), 'https://acme.test/spring');
  assert.equal(safeHref('//cdn.acme.test/x'), 'https://cdn.acme.test/x');
  assert.equal(safeHref('localhost:3000'), '', 'unknown schemes stay refused');
});

test('review 2: signature rename follows the tags; long names survive export and import', async () => {
  const t = setup();
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  const base = `http://127.0.0.1:${addr.port}`;
  let cookie = ''; let csrf = '';
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const json = await r.json().catch(() => null);
    if (json?.csrf) csrf = json.csrf;
    return { status: r.status, json };
  };
  try {
    await call('POST', '/api/setup', { email: 'own@x.co', password: 'owner password 1', setup_token: 'code' });
    const B = `/api/admin/b/${t.brandId}`;
    const id = (await call('POST', `${B}/signatures`, { name: 'Old Name', html: '<p>SIGNED</p>' })).json.id;
    await call('POST', `${B}/signatures`, { name: 'Old Name 2', html: '<p>OTHER</p>' });
    const html = `<p>a</p>{% signature "old name" %}{% signature 'Old Name' %}{% signature "Old Name 2" %}<p title="{% signature 'Old Name' %}">b</p>`;
    const tpl = (await call('POST', `${B}/templates`, { name: 'T', mode: 'html', html, blocks: [{ type: 'text', rich: '<p>{% signature "Old Name" %}</p>' }, { type: 'html', html }, { type: 'text', text: '{% signature "Old Name" %}' }] })).json.id;
    const camp = (await call('POST', `${B}/campaigns`, { name: 'C', template_id: tpl })).json.id;
    const flow = t.app.db.insert(`INSERT INTO flows(brand_id, name, created_at, updated_at) VALUES(?, 'F', 1, 1)`, t.brandId);
    await call('PATCH', `${B}/flows/${flow}`, { steps: [{ type: 'split', rules: {}, yes: [{ type: 'email', subject: 'S', mode: 'html', html }], no: [] }] });
    const other = t.app.db.insert(`INSERT INTO brands(slug, name, public_key, created_at) VALUES('z','Z','pkz',1)`);
    t.app.db.run(`INSERT INTO templates(brand_id, name, html, created_at, updated_at) VALUES(?, 'Z', ?, 1, 1)`, other, html);

    const name = `Pat & Sam's <new> $& ${'n'.repeat(80)}`.slice(0, 80);
    assert.equal((await call('PATCH', `${B}/signatures/${id}`, { name })).status, 200);
    const count = async (content) => {
      const r = (await call('POST', `${B}/render`, { content })).json;
      return [(r.html.match(/SIGNED/g) || []).length, (r.html.match(/OTHER/g) || []).length, (r.text.match(/SIGNED/g) || []).length];
    };
    const saved = (await call('GET', `${B}/templates`)).json.templates.find((x) => x.id === tpl);
    assert.deepEqual(await count(saved), [2, 1, 2], 'pasted HTML');
    assert.match(saved.html, /title="\{% signature 'Old Name' %\}"/, 'attributes are never rewritten');
    assert.deepEqual(await count({ ...saved, mode: 'blocks' }), [4, 1, 4], 'rich text, custom HTML and older text blocks');
    assert.deepEqual(await count((await call('GET', `${B}/campaigns/${camp}`)).json.campaign), [2, 1, 2]);
    const steps = (await call('GET', `${B}/flows/${flow}`)).json.flow.steps;
    assert.deepEqual(await count(steps[0].yes[0]), [2, 1, 2]);
    assert.equal(t.app.db.get('SELECT html FROM templates WHERE brand_id = ?', other).html, html, 'another brand is left alone');

    const file = JSON.parse(JSON.stringify(exportBrand(t.app, t.brandId)));
    file.signatures.push({ id: 999, name: name.toUpperCase(), html: '<p>dup</p>' });
    const r = importBrand(t.app, file);
    const names = t.app.db.all('SELECT name FROM signatures WHERE brand_id = ? ORDER BY id', r.id).map((s) => s.name);
    assert.ok(names.includes(name), 'all 80 characters survive');
    assert.equal(new Set(names.map((n) => n.toLowerCase())).size, 3);
    assert.ok(names.every((n) => n.length <= 80), 'a clashing name still fits');
  } finally { t.inst.server.close(); }
});

test('review 2: a theme value of the wrong type falls back instead of failing the send', () => {
  for (const font of [['Georgia'], { a: 1 }, 5, null]) {
    const theme = themeOf({ theme: { font, heading_font: font, primary: ['#123456'] } });
    assert.equal(theme.font, 'Helvetica, Arial, sans-serif');
    assert.equal(typeof theme.primary, 'string');
    assert.match(buildEmail(brandRow({ font, heading_font: font }), { subject: 'S', blocks: [{ type: 'heading', text: 'x' }] }, ctxFor(brandRow())).html, /font-family:Helvetica/);
  }
});

test('review 2: the editor and the server agree on the block limit', async () => {
  const { MAX_BLOCKS } = await import('../web/richtext.js');
  assert.equal(cleanBlocks(Array(MAX_BLOCKS + 1).fill({ type: 'divider' })).length, MAX_BLOCKS);
});

test('review 2 follow-up: coded names and quotes, partial raw fallbacks, explicit hosts, button labels', async () => {
  const { cleanSigName } = await import('../web/richtext.js');
  const { renameInBlocks } = await import('../server/render.js');
  assert.equal(cleanSigName('A &amp;amp; "B"'), 'A & B');
  assert.deepEqual(renameInBlocks([{ type: 'button', label: '{% signature "old" %}' }], [{ id: 1, name: 'Old' }], 1, 'A & B'), [{ type: 'button', label: '{% signature "A &amp; B" %}' }]);
  const brand = brandRow();
  const href = (rich) => buildEmail(brand, { subject: 'S', blocks: cleanBlocks([{ type: 'text', rich }]) }, ctxFor(brand)).html.match(/<a href="([^"]*)" style="color:#1f6feb/)[1];
  assert.equal(href('<a href="{{ p|default:&#34;https://example.org&#34; }}">x</a>'), 'https://example.org');
  assert.equal(href('<a href="https://example.org/{{ p|default:"home" }}?u={{ q|default:"1" }}">x</a>'), 'https://example.org/home?u=1');
  assert.equal(safeHref('//[2001:db8::1]/news'), 'https://[2001:db8::1]/news');
  assert.equal(safeHref('///offers'), '');
  const t0 = Date.now(); cleanRichHtml('="{{ a '.repeat(25000)); cleanRichHtml('="{{a}}'.repeat(25000));
  assert.ok(Date.now() - t0 < 1000);
});

// Third review (after d971685).
test('review 3: spaced and single-quoted fallbacks; signatures in button labels', () => {
  const brand = brandRow({}, { signatures: [{ id: 1, name: 'New', html: '<p>Pat <a href="https://x.test">x</a></p>', is_default: true }] });
  const render = (blocks) => buildEmail(brand, { subject: 'S', blocks: cleanBlocks(blocks) }, ctxFor(brand));
  for (const rich of ['<a href = "https://example.org/{{ p|default:"home" }}">x</a>', "<a href='https://example.org/{{ p|default:'home' }}'>x</a>"]) {
    assert.match(render([{ type: 'text', rich }]).html, /href="https:\/\/example\.org\/home"/, rich);
  }
  const b = render([{ type: 'button', label: '{% signature "New" %}', url: 'https://x.test' }]);
  assert.match(b.html, />Pat x \(https:\/\/x\.test\)<\/a>/);
  assert.match(b.text, /Pat x/);
});

test('review 3: accented signature names on import', async () => {
  const t = setup();
  const file = JSON.parse(JSON.stringify(exportBrand(t.app, t.brandId)));
  file.signatures = [{ id: 1, name: 'Équipe', html: '<p>a</p>' }, { id: 2, name: 'équipe', html: '<p>b</p>' }];
  const r = importBrand(t.app, file);
  assert.deepEqual(t.app.db.all('SELECT name FROM signatures WHERE brand_id = ? ORDER BY id', r.id).map((s) => s.name), ['Équipe', 'équipe (2)']);
});

test('review 3 follow-up: signatures inside signatures come out empty', () => {
  const signatures = [{ id: 1, name: 'Outer', html: '<p>OUT {% signature "Inner & co" %}</p>', is_default: true }, { id: 2, name: 'Inner & co', html: '<p>IN</p>' }, { id: 3, name: 'Loop', html: '<p>L{% signature "Loop" %}</p>' }];
  const b = brandRow({}, { signatures });
  const r = buildEmail(b, { subject: 'S', blocks: [{ type: 'text', rich: '<p>{% signature %}</p>' }, { type: 'button', label: '{% signature "Outer" %}', url: 'https://x.test' }, { type: 'signature' }, { type: 'text', text: '{% signature "Loop" %}' }] }, ctxFor(b));
  assert.equal((r.html.match(/\bOUT\b/g) || []).length, 3); assert.equal((r.text.match(/\bOUT\b/g) || []).length, 3);
  assert.ok(!/\bIN\b/.test(r.html + r.text));
  assert.ok(!/\{%/.test(r.html + r.text));
});

// Fourth review (after 3c9f378).
test('review 4: the plain-text version carries no blocked link, and headings merge before they are capitalised', () => {
  const brand = brandRow({}, { signatures: [{ id: 1, name: 'Sig', html: '<p>Pat & co</p>', is_default: true }] });
  const bad = "{{ p|default:'javascript:x' }}";
  const r = buildEmail(brand, { subject: 'S', blocks: [
    { type: 'heading', text: 'hi {% signature "Sig" %} **{{ email }}**' }, { type: 'button', label: 'Go', url: bad }, { type: 'button', label: 'Fine', url: 'https://x.test/a_(b)?c=1&d=2' },
    { type: 'text', rich: `<p><a href="${bad}">r</a></p>` }, { type: 'text', text: `[m](${bad.replace(/ /g, '')}) and *it* {{ first_name }}` }, { type: 'html', html: `<a href='${bad.replace(/'/g, '&#39;')}'>h</a>{% if first_name == 'Ann' %}<p>yes</p>` }, { type: 'text', text: '{% endif %}end' },
  ] }, ctxFor(brand));
  assert.ok(!(r.text + r.html).includes('javascript:'), r.text);
  assert.match(r.text, /^HI\s+Pat & co\s+a@b\.co\n/);
  assert.match(r.text, /\nGo: #\n\nFine: https:\/\/x\.test\/a_\(b\)\?c=1&d=2\n\nr \(#\)\n\nm \(#\) and it Ann\n/);
  assert.match(r.text, /yes/); assert.match(r.text, /end/);
  assert.ok(!/[\u0001-\u0003]/.test(r.text));
  assert.equal(buildEmail(brand, { subject: 'S', mode: 'html', html: '<a href="javascript:x">x</a>' }, ctxFor(brand), { marketing: false }).text, 'x (#)');
});

test('review 4: import suffixes never take a later name; conditions and fallbacks inside quoted links', () => {
  const t = setup();
  const file = JSON.parse(JSON.stringify(exportBrand(t.app, t.brandId)));
  file.signatures = ['Owner', 'owner', 'owner (2)'].map((name, i) => ({ id: i + 1, name, html: '<p>x</p>' }));
  const r = importBrand(t.app, file);
  assert.deepEqual(t.app.db.all('SELECT name FROM signatures WHERE brand_id = ? ORDER BY id', r.id).map((s) => s.name), ['Owner', 'owner (3)', 'owner (2)']);
  for (const q of ['"', "'"]) {
    const rich = `<a href=Qhttps://e.org/{% if props.a == QxQ %}a{% else %}b{% endif %}?q={{ p|default:QzQ }}Q>x</a>`.replace(/Q/g, q);
    const out = (a) => buildEmail(brandRow(), { subject: 'S', blocks: cleanBlocks([{ type: 'text', rich }]) }, contextFor(brandRow(), { email: 'a@b.co', props: { a } }, {})).html;
    assert.match(out('x'), /href="https:\/\/e\.org\/a\?q=z"/); assert.match(out('y'), /href="https:\/\/e\.org\/b\?q=z"/);
  }
});

// Fifth review (after c33d0a3).
test('review 5: button labels follow a renamed signature; heading links keep their case; unnamed imports yield their name', async () => {
  const { renameInBlocks } = await import('../server/render.js');
  const label = renameInBlocks([{ type: 'button', label: '{% signature "Old" %}', url: 'https://x.test' }], [{ id: 1, name: 'Old' }], 1, 'A & <B>');
  const brand = brandRow({}, { signatures: [{ id: 1, name: 'A & <B>', html: '<p>Pat <a href="https://x.test/Sig">me</a></p>', is_default: true }] });
  const r = buildEmail(brand, { subject: 'S', blocks: [...label, { type: 'heading', text: 'see [it]({{ props.u }}) {% signature %}' }, { type: 'button', label: 'Q & A', url: 'https://x.test/Go' }] }, contextFor(brand, { email: 'a@b.co', props: { u: 'https://x.test/caseSensitive?a=b' } }, {}));
  assert.match(r.html, />Pat me \(https:\/\/x\.test\/Sig\)<\/a>/);
  assert.match(r.html, />Q &amp; A<\/a>/);
  assert.match(r.text, /^Pat me \(https:\/\/x\.test\/Sig\): https:\/\/x\.test\n\nSEE IT \(https:\/\/x\.test\/caseSensitive\?a=b\)\s+Pat me \(https:\/\/x\.test\/Sig\)\n\nQ & A: https:\/\/x\.test\/Go\n/);
  const t = setup();
  const file = JSON.parse(JSON.stringify(exportBrand(t.app, t.brandId)));
  file.signatures = ['', 'Signature', ''].map((name, i) => ({ id: i + 1, name, html: '<p>x</p>' }));
  const out = importBrand(t.app, file);
  assert.deepEqual(t.app.db.all('SELECT name FROM signatures WHERE brand_id = ? ORDER BY id', out.id).map((s) => s.name), ['Signature (2)', 'Signature', 'Signature (3)']);
});

test('review 5 follow-up: a pasted svg keeps the text after it; angle brackets in a signature name typed into a label', async () => {
  assert.equal(cleanRichHtml('<svg><title/></svg><p>Order confirmed</p>'), '<p>Order confirmed</p>');
  const brand = brandRow({}, { signatures: [{ id: 1, name: 'A <B>', html: '<p>Pat & co</p>' }] });
  for (const label of ['{% signature "A <B>" %}', '{% signature "A &lt;B&gt;" %}']) {
    const r = buildEmail(brand, { subject: 'S', blocks: [{ type: 'button', label, url: 'https://x.test' }] }, ctxFor(brand));
    assert.match(r.html, />Pat &amp; co<\/a>/); assert.match(r.text, /^Pat & co: https/);
  }
  const svg = buildEmail(brand, { subject: 'S', mode: 'html', html: '<svg><title/></svg><p>{% signature "A &lt;B&gt;" %}</p>' }, ctxFor(brand)).html;
  assert.match(svg, /Pat & co/);
  const { renameInBlocks } = await import('../server/render.js');
  assert.equal(renameInBlocks([{ type: 'button', label: '{% signature "A <B>" %}' }], brand.signatures, 1, 'New')[0].label, '{% signature "New" %}');
});

// Sixth round: back to the live link check, plus regressions against d971685.
test('round 6: the final link check refuses script and data links and leaves other pasted links alone', () => {
  const H = (html) => buildEmail(brandRow(), { subject: 'S', mode: 'html', html }, ctxFor(brandRow()), { marketing: false }).html;
  for (const u of ['javascript:x', 'vbscript:x', 'livescript:x', 'data:text/html,x', 'java&#x09;script:x']) assert.equal(H(`<a href="${u}">x</a>`), '<a href="#">x</a>', u);
  for (const same of ['<a href="https://example.org/href=invoice:123">x</a>', '<a href="webcal://x.test/c.ics">x</a>', '<img src="data:image/png;base64,AA">', '<p>copy href:x</p>', '<style>a:after{content:"<b title="}</style><p>x</p>']) assert.equal(H(same), same);
  assert.equal(safeHref('javascript:x'), ''); assert.equal(safeHref('file:///x'), '', 'links added in the editor keep their own check');
});

test('round 6: a signature stored with codes renders and its tags follow a rename', async () => {
  const t = setup();
  const addr = await new Promise((res) => t.inst.server.listen(0, '127.0.0.1', () => res(t.inst.server.address())));
  let cookie = ''; let csrf = '';
  const call = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${addr.port}${p}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie, 'X-CSRF': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const json = await r.json().catch(() => null);
    if (json?.csrf) csrf = json.csrf;
    return { status: r.status, json };
  };
  try {
    await call('POST', '/api/setup', { email: 'own@x.co', password: 'owner password 1', setup_token: 'code' });
    const B = `/api/admin/b/${t.brandId}`;
    const id = t.app.db.insert(`INSERT INTO signatures(brand_id, name, html, created_at, updated_at) VALUES(?, 'Sales &amp; Support', '<p>SIGNED</p>', 1, 1)`, t.brandId);
    const html = '{% signature "Sales & Support" %}{% signature "Sales &amp; Support" %}';
    const tpl = (await call('POST', `${B}/templates`, { name: 'T', subject: 'S', mode: 'html', html, blocks: [{ type: 'text', rich: `<p>${html}</p>` }] })).json.id;
    const count = async () => {
      const c = (await call('GET', `${B}/templates`)).json.templates.find((x) => x.id === tpl);
      const n = async (mode) => ((await call('POST', `${B}/render`, { content: { ...c, mode } })).json.html.match(/SIGNED/g) || []).length;
      return [await n('html'), await n('blocks')];
    };
    assert.deepEqual(await count(), [2, 2]);
    assert.equal((await call('PATCH', `${B}/signatures/${id}`, { name: 'Help' })).status, 200);
    assert.deepEqual(await count(), [2, 2]);
    assert.ok(!t.app.db.get('SELECT html FROM templates WHERE id = ?', tpl).html.includes('Support'));
  } finally { t.inst.server.close(); }
});

test('round 6: only a real, clickable unsubscribe link replaces the automatic footer', () => {
  const brand = brandRow();
  const ctx = contextFor(brand, { email: 'a@b.co', props: '{}' }, { unsubscribe_url: 'https://m.test/u/1?m=a&b=2' });
  const auto = (html) => /You are getting this because/.test(buildEmail(brand, { subject: 'S', mode: 'html', html }, ctx).html);
  for (const real of ['<a href="{{ unsubscribe_url }}">Stop</a>', '<A title=x HREF={{ unsubscribe_url }}>Stop</A>', "<a href='{% unsubscribe_link %}'><img src=x></a>", '<p>{% unsubscribe %}</p>', '{% unsubscribe "Leave" %}']) assert.equal(auto(real), false, real);
  for (const not of ['<p title="{{ unsubscribe_url }}">x</p>', '<p title="{% unsubscribe %}">x</p>', '<a title="{{ unsubscribe_url }}" href="https://x.test">x</a>', '<p>{{ unsubscribe_url }}</p>', '{% unsubscribe_link %}', '<a href="{{ unsubscribe_url }}"></a>', '<a href="{{ unsubscribe_url }}" style="display: none">x</a>',
    '<style>/* {% unsubscribe %} */</style>', '<title>{% unsubscribe %}</title>', '<!--[if mso]><a href="{{ unsubscribe_url }}">x</a><![endif]-->', '<a data-href="{{ unsubscribe_url }}">x</a>', '<link href="{{ unsubscribe_url }}">', '<a href="https://x.test/?u={{ unsubscribe_url }}">x</a>']) assert.equal(auto(not), true, not);
  const out = buildEmail(brand, { subject: 'S', mode: 'html', html: '<body><p>Hi</p></body>' }, ctx).html;
  assert.match(out, /<a href="https:\/\/m\.test\/u\/1\?m=a&amp;b=2"[^>]*>Unsubscribe<\/a>/);
  assert.match(out, /<\/center>(<center>.*<\/center>)?<\/body>/);
});

test('round 6: sms buttons, coded comparisons in subjects and pasted HTML, xmp text', () => {
  const brand = brandRow();
  const r = buildEmail(brand, { subject: 'S', blocks: [{ type: 'button', label: 'Text us', url: 'sms:+15550100' }] }, ctxFor(brand));
  assert.match(r.text, /^Text us: sms:\+15550100\n/); assert.match(r.html, /href="sms:\+15550100"/);
  const say = "{% if props.a == 'A &amp; B' %}yes{% else %}no{% endif %}";
  const coded = contextFor(brand, { email: 'a@b.co', props: { a: 'A &amp; B' } }, {}); const plain = contextFor(brand, { email: 'a@b.co', props: { a: 'A & B' } }, {});
  const run = (c) => { const x = buildEmail(brand, { subject: say, preheader: say, mode: 'html', html: `<p>${say}</p>` }, c); return [x.subject, /<p>yes/.test(x.html)]; };
  assert.deepEqual(run(coded), ['yes', true]); assert.deepEqual(run(plain), ['no', false]);
  assert.equal(cleanRichHtml('<p>a</p><xmp>kept</xmp><p>b</p>'), '<p>a</p>kept<p>b</p>');
});

// Seventh round (after adce21c).
test('round 7: a hidden or Outlook-conditional unsubscribe link never replaces the automatic footer', () => {
  const brand = brandRow();
  const ctx = contextFor(brand, { email: 'a@b.co', props: '{}' }, { unsubscribe_url: 'https://m.test/u/1' });
  const auto = (html) => /You are getting this because/.test(buildEmail(brand, { subject: 'S', mode: 'html', html }, ctx).html);
  const a = '<a href="{{ unsubscribe_url }}">Stop</a>';
  for (const style of ['display:none', 'DISPLAY : none !important', 'visibility:hidden', 'opacity:0', 'opacity:0.0', 'max-height:0;overflow:hidden', 'height:0px', 'font-size:0', 'mso-hide:all']) {
    assert.equal(auto(`<div style="${style}"><p>${a}</p></div>`), true, style);
    assert.equal(auto(`<a style="${style}" href="{{ unsubscribe_url }}">Stop</a>`), true, style);
  }
  for (const not of [`<div hidden><p>${a}</p></div>`, `<style>.x{display:none}</style><p class="x">${a}</p>`, '<div style="display:none">{% unsubscribe %}</div>',
    `<!--[if !mso]><!-->${a}<!--<![endif]-->`, `<![if !mso]>${a}<![endif]>`, `<!--[if mso]>${a}<![endif]-->`, `<!--[if mso]><!--[if gte mso 9]><![endif]-->${a}<![endif]-->`, `<!--[if mso]>${a}`]) assert.equal(auto(not), true, not);
  for (const fine of [`<div style="display:none;max-height:0">Preview line</div><p>${a}</p>`, `<table><tr><td style="font-size:0;line-height:0">&nbsp;</td></tr></table>${a}`, `<!--[if mso]><table><tr><td><![endif]--><p style="line-height:0;opacity:0.9;font-size:0.8em">${a}</p><!--[if mso]></td></tr></table><![endif]-->`]) assert.equal(auto(fine), false, fine);
  const t0 = Date.now(); auto('<a style="'.repeat(20000)); auto('<!--[if '.repeat(20000)); auto(`<a ${'opacity:0 '.repeat(20000)}`);
  assert.ok(Date.now() - t0 < 2000);
});

test('round 7: plain-text headings capitalise only what was typed', () => {
  const brand = brandRow();
  const text = buildEmail(brand, { subject: 'S', blocks: [{ type: 'heading', text: 'Your code & more: **{{ props.code }}** {{ props.none|default:"aBc" }} {% if props.code == \'Spring25\' %}yes{% endif %} [go](https://x.test/Go)' }] }, contextFor(brand, { email: 'a@b.co', props: { code: 'Spring25' } }, {})).text;
  assert.match(text, /^YOUR CODE & MORE: Spring25 aBc YES GO \(https:\/\/x\.test\/Go\)\n/);
});

test('0.7.5: personal detail tags show as plain words in the editor, and every tag the menus insert becomes a chip', async () => {
  const { tagLabel, TAG_RE } = await import('../web/richtext.js');
  assert.deepEqual(tagLabel('{{ first_name|default:"there" }}'), { label: 'First name', fallback: 'there' });
  assert.deepEqual(tagLabel('{{ last_name }}'), { label: 'Last name', fallback: null });
  assert.deepEqual(tagLabel('{{ brand.website }}'), { label: 'Website', fallback: null });
  assert.deepEqual(tagLabel('{{ unsubscribe_url }}'), { label: 'Unsubscribe link', fallback: null });
  assert.deepEqual(tagLabel("{{ props.favorite_color|default:'blue' }}"), { label: 'favorite color', fallback: 'blue' });
  assert.deepEqual(tagLabel('{{ event.order-id }}'), { label: 'order id', fallback: null });
  assert.equal(tagLabel('{{ something_new }}').label, 'something_new');
  const whole = (s) => new RegExp(`^${TAG_RE.source}$`).test(s);
  for (const t of ['{{ first_name }}', '{{first_name}}', '{{ first_name|default:"there" }}', '{{ props.a.b | default : "x" }}', '{{ name|upper }}', '{{ first_name|default:there }}']) assert.ok(whole(t), t);
  assert.deepEqual(tagLabel('{{ first_name|default:there}}'), { label: 'First name', fallback: 'there' });
  assert.equal(tagLabel('{{ constructor }}').label, 'constructor');
  assert.equal(tagLabel('{{ toString }}').label, 'toString');
  for (const t of ['{{ }}', '{{ a b }}', '{% signature %}', '{{ a|default:"}}" }}']) assert.ok(!whole(t), t);
  assert.deepEqual([...'Hi {{ first_name|default:"there" }}, from {{ brand.name }}.'.matchAll(TAG_RE)].map((m) => m[0]), ['{{ first_name|default:"there" }}', '{{ brand.name }}']);
  // The tags in the editor's menus and default text block, read from the source so a new menu item cannot slip past.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../web/components.js', import.meta.url), 'utf8');
  const menuTags = [...src.matchAll(/'(\{\{[^']*\}\})'/g)].map((m) => m[1]);
  assert.ok(menuTags.length >= 6);
  for (const t of menuTags) assert.ok(whole(t), t);
});
