import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('no shadows behind boxes, in the app or on the landing page', () => {
  for (const file of ['web/style.css', 'web/arcade.css', 'site/landing.css']) {
    const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
    const hits = css.match(/[^{};]*(?:box-shadow|text-shadow|drop-shadow)[^;}]*/g) || [];
    assert.deepEqual(hits, [], `${file} has a shadow`);
  }
  for (const file of ['web/app.js', 'web/ui.js', 'web/components.js', 'web/pages/main.js', 'web/pages/people.js', 'web/pages/sending.js', 'web/pages/settings.js', 'web/pages/logins.js', 'web/pages/replies.js', 'server/replies.js']) {
    assert.ok(!/boxShadow|box-shadow/.test(read(file)), `${file} sets a shadow`);
  }
});

test('the privacy blur covers the places people and numbers show', () => {
  const css = read('web/style.css');
  assert.match(css, /\.blur-on \.pv[^{]*\{[^}]*filter: blur\(/);
  assert.match(read('web/ui.js'), /export const pv = /);
  assert.match(read('web/app.js'), /blurswitch/);
  // The pages that list people, their messages and the counts all use it.
  for (const [file, least] of [['web/pages/people.js', 8], ['web/pages/main.js', 6], ['web/pages/sending.js', 10], ['web/pages/settings.js', 2], ['web/pages/logins.js', 2]]) {
    const n = (read(file).match(/\bpv\(|\bpv'|[' ]pv[' ]/g) || []).length;
    assert.ok(n >= least, `${file} blurs ${n} places, expected at least ${least}`);
  }
});
