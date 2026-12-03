// How saved machine wording is shown to the owner: dollars, not cents; "Thu, 3 Dec", not 2026-12-03.
import test from 'node:test';
import assert from 'node:assert/strict';
import { plainWords, plainSnapshot } from '../src/server.mjs';

test('cents in a saved reason are shown as dollars', () => {
  assert.equal(plainWords('"Lemonade": 1 at 3282 cents is not 3610 cents.'), '"Lemonade": 1 at $32.82 is not $36.10.');
  assert.equal(plainWords('2 at 150.5 cents'), '2 at $1.5050');
});

test('dates are shown as a day and month, with the year only when it is another year', () => {
  assert.equal(plainWords('Super for the 2026-08-11 pay run was due by 2026-08-20.', 2026), 'Super for the Tue, 11 Aug pay run was due by Thu, 20 Aug.');
  assert.equal(plainWords('due in the week of 2027-04-26', 2026), 'due in the week of Mon, 26 Apr 2027');
  assert.equal(plainWords('read at 2026-12-03T14:00:00Z', 2026), 'read at 2026-12-03T14:00:00Z');
  assert.equal(plainWords('invoice 20261203 for $5.00', 2026), 'invoice 20261203 for $5.00');
});

test('the overview feed keeps its keys and amounts and only rewords sentences', () => {
  const snap = { asOf: '2026-12-04', holds: [{ who: 'Super', kind: 'Late', detail: 'Due 2026-08-20.', cents: 100, approveKey: 'a|b|2026-08-20' }], activity: [{ at: '2026-12-03', what: '1 at 610 cents is not 700 cents', result: 'Query' }], payroll: { asOf: '2026-12-04', holds: [{ detail: 'by 2026-12-07' }], byHand: [{ payDay: '2026-12-01' }] } };
  const out = plainSnapshot(snap, 2026);
  assert.equal(out.asOf, '2026-12-04');
  assert.equal(out.holds[0].detail, 'Due Thu, 20 Aug.');
  assert.equal(out.holds[0].approveKey, 'a|b|2026-08-20');
  assert.equal(out.holds[0].cents, 100);
  assert.equal(out.activity[0].at, '2026-12-03');
  assert.equal(out.activity[0].what, '1 at $6.10 is not $7.00');
  assert.equal(out.payroll.holds[0].detail, 'by Mon, 7 Dec');
  assert.equal(out.payroll.byHand[0].payDay, '2026-12-01');
  assert.equal(snap.holds[0].detail, 'Due 2026-08-20.');
});
