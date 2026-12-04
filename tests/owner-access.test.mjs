import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwnerAccess, hashPassword } from '../src/owner-access.mjs';

test('owner access: signed in for 30 days, and a day of use starts the 30 days again', () => {
  let t = Date.parse('2026-12-04T00:00:00Z');
  const access = createOwnerAccess({ passwordHash: hashPassword('a made-up password'), key: 'k'.repeat(32), hosted: true, now: () => t });
  const req = (setCookie) => ({ headers: { cookie: setCookie.split(';')[0] } });
  const first = access.signIn('a made-up password');
  assert.match(first, /Max-Age=2592000; Secure$/);
  assert.equal(access.renew(req(first)), null); // same day: nothing new to send
  t += 29 * 86400000;
  assert.equal(access.signedIn(req(first)), true);
  const second = access.renew(req(first));
  assert.match(second, /Max-Age=2592000; Secure$/);
  t += 2 * 86400000;
  assert.equal(access.signedIn(req(first)), false); // the first one ran out at 30 days
  assert.equal(access.renew(req(first)), null);
  assert.equal(access.signedIn(req(second)), true);
  assert.equal(access.renew({ headers: {} }), null);
});
