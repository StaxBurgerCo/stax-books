// The Overview page is one file with its script inside it. A slip there breaks the whole page in the browser and no other
// test would see it, so every inline script on the page must at least parse.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

test('the dashboard page: every inline script parses', () => {
  const html = readFileSync(new URL('../web/dashboard.html', import.meta.url), 'utf8');
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)].filter((m) => !/type="(?!text\/javascript|module)/.test(m[1])).map((m) => m[2]);
  assert.ok(scripts.length > 0);
  for (const code of scripts) assert.doesNotThrow(() => new Script(code));
});
