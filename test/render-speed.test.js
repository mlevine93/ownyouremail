import test from 'node:test';
import assert from 'node:assert/strict';
import { renderTags } from '../server/render.js';

test('personal details still fill in, with their fallbacks', () => {
  const ctx = { first_name: 'Ada', event: { child_first_name: '' } };
  assert.equal(renderTags('Hi {{ first_name }}!', ctx), 'Hi Ada!');
  assert.equal(renderTags("Hi {{ last_name|default:'there' }}!", ctx), 'Hi there!');
  assert.equal(renderTags("{{ event.child_first_name|default:'Your mailbox friend' }} has mail", ctx), 'Your mailbox friend has mail');
  assert.equal(renderTags('{{first_name|upper}}', ctx), 'ADA');
});

test('a name full of pipes and no closing braces is handled at once', () => {
  // Typed into a public sign-up form, this used to keep the app busy for hours: every extra "|" doubled the work.
  for (const tricky of ['{{a' + '|'.repeat(120), '{{ a ' + '| b '.repeat(60), '{{a' + '|'.repeat(5000) + '}', '{{'.repeat(2000) + '|'.repeat(2000)]) {
    const started = Date.now();
    const out = renderTags(`Hi ${tricky}`, { a: 'x' });
    assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
    assert.equal(typeof out, 'string');
  }
});
