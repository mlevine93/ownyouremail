import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderTags } from '../server/render.js';

test('personal details still fill in, with their fallbacks', () => {
  const ctx = { first_name: 'Ada', event: { child_first_name: '', kind: 'letter' } };
  assert.equal(renderTags('Hi {{ first_name }}!', ctx), 'Hi Ada!');
  assert.equal(renderTags('Hi {{first_name}}!', ctx), 'Hi Ada!');
  assert.equal(renderTags("Hi {{ last_name|default:'there' }}!", ctx), 'Hi there!');
  assert.equal(renderTags("Hi {{ last_name | default:'there' }}!", ctx), 'Hi there!');
  assert.equal(renderTags("{{ event.child_first_name|default:'Your mailbox friend' }} has mail", ctx), 'Your mailbox friend has mail');
  assert.equal(renderTags('{{first_name|upper}}', ctx), 'ADA');
  assert.equal(renderTags('{{ }} and {{|upper}} stay', ctx), '{{ }} and {{|upper}} stay');
  assert.equal(renderTags("{%   if event.kind == 'letter'   %}yes{% else %}no{%endif%}", ctx), 'yes');
  assert.equal(renderTags("{% if event.kind == 'card' %}yes{% else %}no{% endif %}", ctx), 'no');
});

// The tricky texts run in a second copy of Node with a deadline. A reader that got stuck would otherwise hang this
// whole test run instead of failing it.
const TRICKY = `
  const { renderTags, buildEmail } = await import(process.argv[1]);
  const sp = (n) => ' '.repeat(n);
  const brand = { name: 'Acme', postal_address: '1 Main St', theme: '{}', logo_url: '', signatures: [{ id: 1, name: 'Pat', html: '<p>Pat</p>' }] };
  const email = (body) => {
    for (const content of [{ subject: 'S', mode: 'html', html: '<p>' + body + '</p>' }, { subject: 'S', blocks: [{ type: 'text', rich: '<p>' + body + '</p>' }, { type: 'button', label: body, url: 'https://example.test' }] }]) {
      if (typeof buildEmail(brand, content, { a: 'x' }).html !== 'string') process.exit(3);
    }
  };
  for (const tag of ['signature', 'unsubscribe']) {
    email('{% ' + tag + sp(20000));
    email(('{% ' + tag + ' "Pat ').repeat(4000));
    email(('{% ' + tag + " '").repeat(4000) + 'x'.repeat(20000));
    email(('{% ' + tag + ' ' + sp(20)).repeat(2000));
  }
  const cases = [
    '{{a' + '|'.repeat(120), '{{ a ' + '| b '.repeat(60), '{{a' + '|'.repeat(5000) + '}', '{{'.repeat(2000) + '|'.repeat(2000),
    '{{' + sp(20000), '{{a' + sp(20000), '{{a ' + sp(20000) + '|' + sp(20000), ('{{ ' + sp(20)).repeat(2000),
    '{% if' + sp(20000), '{% if a' + sp(20000), ('{% if ' + sp(20)).repeat(2000),
    '{% unsubscribe' + sp(20000), ('{% unsubscribe ' + sp(20)).repeat(1000), ('{% unsubscribe "x ').repeat(4000),
  ];
  for (const c of cases) if (typeof renderTags('Hi ' + c, { a: 'x' }) !== 'string') process.exit(2);
`;
test('tags with no ending, full of pipes or spaces, are read at once', () => {
  const render = new URL('../server/render.js', import.meta.url).href;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', TRICKY, render], { timeout: 20000, encoding: 'utf8' });
  assert.equal(run.error, undefined, `too slow or could not start: ${run.error?.message}`);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fileURLToPath(render).endsWith('render.js'));
});
