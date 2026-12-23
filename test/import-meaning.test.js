// Imported opt-outs are kept whatever the other tool called the column. The LLM here is a stand-in, not the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb } from '../server/db.js';
import { createApp } from '../server/index.js';
import { importPeople, previewImport } from '../server/csv.js';

function setup(cfg = {}) {
  const { app } = createApp({ port: 0, host: '127.0.0.1', publicUrl: 'https://mail.example.test', secret: 's', tickMs: 1e9, dbFile: ':memory:', ...cfg }, { db: openDb(':memory:'), log: () => {} });
  const b = app.db.insert(`INSERT INTO brands(slug, name, from_name, from_email, postal_address, provider, live, public_key, rate_per_min, created_at) VALUES('a','A','A','hi@a.test','1 Main St','fake',1,'pk',600,1)`);
  return { app, b, status: (e) => app.db.get('SELECT status FROM profiles WHERE email = ?', e)?.status };
}
const asMeanings = (p) => Object.fromEntries(p.values.map((list, i) => [i, Object.fromEntries(list.map((x) => [x.word, x.meaning]))]));

// Answers with `role` for the first call and `meaning` for the second, from plain lookups.
async function fakeLlm(roles, meanings, reply) {
  const asked = [];
  const srv = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw); asked.push({ body, headers: req.headers });
    if (reply) { res.writeHead(reply.code || 200); return res.end(JSON.stringify(reply.body || {})); }
    const content = body.messages[0].content;
    const data = JSON.parse(content.slice(content.lastIndexOf('\n\n') + 2));
    const items = data.map((x) => ('value' in x ? { id: x.id, meaning: meanings[`${x.column}=${x.value}`] ?? meanings[x.column] ?? 'none' } : { id: x.id, role: roles[x.header] ?? 'prop' }));
    res.end(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify({ items }) }] }));
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { asked, cfg: { anthropicKey: 'k', anthropicUrl: `http://127.0.0.1:${srv.address().port}/` }, close: () => srv.close() };
}

test('a file with an unrecognised opt-out column is not subscribed on the tick box alone', () => {
  const t = setup();
  const csv = 'Email,Subscriber Status\nout@x.test,Unsubscribed\nin@x.test,Subscribed\n';
  assert.throws(() => importPeople(t.app, t.b, csv, { consent: true }), (e) => e.status === 400 && /Subscriber Status/.test(e.message));
  assert.throws(() => importPeople(t.app, t.b, csv, { consent: true, mapping: ['email', 'skip'] }), /Subscriber Status/);
  assert.equal(t.app.db.get('SELECT COUNT(*) AS n FROM profiles').n, 0, 'nothing was saved');
  importPeople(t.app, t.b, csv, { consent: true, mapping: ['email', 'consent'] });
  assert.equal(t.status('out@x.test'), 'unsubscribed'); assert.equal(t.status('in@x.test'), 'subscribed');
  // Nothing left to check, or the owner checked: the tick box is enough.
  importPeople(t.app, t.b, 'Email,First name\nplain@x.test,Ann\n', { consent: true });
  importPeople(t.app, t.b, 'Email,City\ncity@x.test,Rye\n', { consent: true, no_optouts: true });
  assert.equal(t.status('plain@x.test'), 'subscribed'); assert.equal(t.status('city@x.test'), 'subscribed');
});

test('the owner settles what each word means, and the strictest column wins', () => {
  const t = setup();
  const csv = 'Email,Opted Out,UNSUB_TIME,State\na@x.test,TRUE,,Active\nb@x.test,FALSE,,Active\nc@x.test,FALSE,2026-03-02,Active\nd@x.test,FALSE,,Gone\ne@x.test,FALSE,unsubscribed,Active\n';
  importPeople(t.app, t.b, csv, { consent: true, mapping: ['email', 'consent', 'consent', 'consent'],
    meanings: { 1: { true: 'unsubscribed', false: 'not_out' }, 2: { '*': 'subscribed', 20260302: 'unsubscribed' }, 3: { active: 'subscribed', gone: 'blocked' } } });
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map((x) => t.status(`${x}@x.test`)), ['unsubscribed', 'subscribed', 'unsubscribed', 'unsubscribed', 'unsubscribed'], 'and "anything filled in" never softens a plain opt-out');
  assert.ok(t.app.db.get(`SELECT 1 AS x FROM suppressions WHERE email = 'd@x.test'`));
  // "Did not opt out" is not agreement.
  importPeople(t.app, t.b, 'Email,Opted Out\nf@x.test,no\n', { mapping: ['email', 'consent'], meanings: { 1: { no: 'not_out' } } });
  assert.equal(t.status('f@x.test'), 'none');
  // A word that is also a built-in object name is just a word.
  importPeople(t.app, t.b, 'Email,Status\ng@x.test,constructor\n', { consent: true, meanings: { 1: {} } });
  assert.equal(t.status('g@x.test'), 'none');
});

test('without a key, a bare yes under an unknown header is left for the owner to settle', async () => {
  const t = setup();
  const p = await previewImport(t.app, 'Email,Unsubscribed,Status\na@x.test,yes,subscribed\n');
  assert.equal(p.values[1][0].meaning, ''); assert.equal(p.values[2][0].meaning, 'subscribed'); assert.equal(p.assisted, undefined);
  const dates = await previewImport(t.app, 'Email,When\n' + Array.from({ length: 30 }, (_, i) => `p${i}@x.test,2026-01-${i}`).join('\n'));
  assert.deepEqual(dates.values[1].map((x) => x.word), ['*']);
});

test('the LLM reads columns and words, and is never sent a person', async (tc) => {
  const llm = await fakeLlm({ 'Opted Out': 'consent', 'Primary Email': 'email', Nombre: 'first_name' }, { 'Opted Out=TRUE': 'unsubscribed', 'Opted Out=FALSE': 'not_out' });
  tc.after(llm.close);
  const t = setup(llm.cfg);
  const csv = 'Primary Email,Nombre,Opted Out,City\nout@x.test,Zelda,TRUE,Rye\nin@x.test,Yorick,FALSE,Rye\n';
  const p = await previewImport(t.app, csv);
  assert.deepEqual(p.mapping, ['email', 'first_name', 'consent', 'prop']); assert.equal(p.assisted, true);
  importPeople(t.app, t.b, csv, { consent: true, mapping: p.mapping, meanings: asMeanings(p) });
  assert.equal(t.status('out@x.test'), 'unsubscribed'); assert.equal(t.status('in@x.test'), 'subscribed');
  assert.equal(llm.asked.length, 2); assert.equal(llm.asked[0].headers['x-api-key'], 'k');
  assert.doesNotMatch(JSON.stringify(llm.asked.map((x) => x.body)), /x\.test|Zelda|Yorick|Rye/);
});

test('dates and numbers in a consent column are sent as a shape, not as they are', async (tc) => {
  const llm = await fakeLlm({ UNSUB_TIME: 'consent' }, { UNSUB_TIME: 'unsubscribed' }); tc.after(llm.close);
  const p = await previewImport(setup(llm.cfg).app, 'Email,UNSUB_TIME\na@x.test,2026-03-02 10:11\nb@x.test,(212) 555-0101\n');
  assert.deepEqual(p.values[1].map((x) => x.meaning), ['unsubscribed', 'unsubscribed']);
  const sent = JSON.stringify(llm.asked[1].body); assert.match(sent, /####-##-## ##:##/); assert.doesNotMatch(sent, /555|2026-03/);
});

test('a file the word list fully knows, or one with no header row, makes no LLM call', async (tc) => {
  const llm = await fakeLlm({}, {}); tc.after(llm.close);
  const t = setup(llm.cfg);
  await previewImport(t.app, 'Email,Status\na@x.test,subscribed\nb@x.test,Unsubscribed\n');
  await previewImport(t.app, 'ann@x.test,Ann\nbob@x.test,Bob\n');
  await previewImport(t.app, 'Ann,(212) 555-0101\nBob,(212) 555-0102\n');
  assert.equal(llm.asked.length, 0);
});

test('an LLM that fails, stops early or answers nonsense leaves the word list in place', async (tc) => {
  for (const reply of [{ code: 500 }, { body: { stop_reason: 'refusal', content: [] } }, { body: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }] } }]) {
    const llm = await fakeLlm({}, {}, reply); tc.after(llm.close);
    const p = await previewImport(setup(llm.cfg).app, 'Email,Opted Out\na@x.test,TRUE\n');
    assert.deepEqual(p.mapping, ['email', 'prop']); assert.equal(p.values[1][0].meaning, '');
  }
});
