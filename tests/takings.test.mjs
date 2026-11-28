import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileTakings, weekState } from '../src/takings.mjs';

// Made-up figures.
const rules = { eftpos: { settleDays: 2 }, cash: { settleDays: 7, toleranceCents: 500 }, uber: { maxFeeRate: 0.35, settleDays: 10 } };

test('takings: card and cash days match the bank to the cent', () => {
  const r = reconcileTakings({
    today: '2026-11-27', rules,
    pos: [{ date: '2026-11-23', tender: 'eftpos', grossCents: 312450 }, { date: '2026-11-23', tender: 'cash', grossCents: 41200 }, { date: '2026-11-24', tender: 'eftpos', grossCents: 298010 }],
    bank: [{ id: 'b1', date: '2026-11-23', tender: 'eftpos', amountCents: 312450 }, { id: 'b2', date: '2026-11-23', tender: 'cash', amountCents: 41000 }, { id: 'b3', date: '2026-11-24', tender: 'eftpos', amountCents: 298010 }],
  });
  assert.equal(r.allMatched, true);
  assert.equal(r.outCents, 0);
  assert.deepEqual(r.days, { '2026-11-23': 'matched', '2026-11-24': 'matched' });
});

test('takings: a short deposit, a missing day and unexplained money are each flagged', () => {
  const r = reconcileTakings({
    today: '2026-11-30', rules,
    pos: [{ date: '2026-11-23', tender: 'eftpos', grossCents: 312450 }, { date: '2026-11-24', tender: 'eftpos', grossCents: 298010 }, { date: '2026-11-29', tender: 'eftpos', grossCents: 100000 }],
    bank: [{ id: 'b1', date: '2026-11-23', tender: 'eftpos', amountCents: 302450 }, { id: 'b9', date: '2026-11-25', tender: 'eftpos', amountCents: 5000 }],
  });
  const by = Object.fromEntries(r.lines.map((l) => [`${l.from}`, l]));
  assert.equal(by['2026-11-23'].status, 'out');
  assert.equal(by['2026-11-23'].differenceCents, -10000);
  assert.equal(by['2026-11-24'].status, 'missing');
  assert.equal(by['2026-11-25'].status, 'unexplained');
  assert.equal(by['2026-11-29'].status, 'waiting'); // too recent to be in the bank yet
  assert.equal(r.allMatched, false);
  assert.equal(r.outCents, 10000 + 298010 + 5000);
});

test('takings: a delivery app payout covering a week matches after its commission', () => {
  const pos = ['2026-11-16', '2026-11-17', '2026-11-18'].map((date) => ({ date, tender: 'uber', grossCents: 100000 }));
  const known = reconcileTakings({ today: '2026-11-30', rules, pos, bank: [{ id: 'u1', date: '2026-11-24', tender: 'uber', amountCents: 210000, feeCents: 90000, coversFrom: '2026-11-16', coversTo: '2026-11-22' }] });
  assert.equal(known.allMatched, true);
  assert.equal(known.lines[0].feeCents, 90000);

  const unknownFee = reconcileTakings({ today: '2026-11-30', rules, pos, bank: [{ id: 'u1', date: '2026-11-24', tender: 'uber', amountCents: 210000, coversFrom: '2026-11-16', coversTo: '2026-11-22' }] });
  assert.equal(unknownFee.allMatched, true);
  assert.equal(unknownFee.lines[0].feeCents, 90000);

  const tooMuchKept = reconcileTakings({ today: '2026-11-30', rules, pos, bank: [{ id: 'u1', date: '2026-11-24', tender: 'uber', amountCents: 150000, coversFrom: '2026-11-16', coversTo: '2026-11-22' }] });
  assert.equal(tooMuchKept.lines[0].status, 'out');
});

test('week state: a week is final only when takings, pay run, invoices and stock are all closed', () => {
  const takings = { days: { '2026-11-23': 'matched', '2026-11-24': 'out' } };
  assert.deepEqual(weekState({ takings, weekDates: ['2026-11-23'], payRunPosted: true }), { final: true, open: [] });
  const open = weekState({ takings, weekDates: ['2026-11-23', '2026-11-24', '2026-11-25'], payRunPosted: false, invoicesOutstanding: 2, stockCounted: false });
  assert.equal(open.final, false);
  assert.deepEqual(open.open, ['2 days of takings not matched to the bank', 'pay run not posted', '2 supplier invoices not in yet', 'stock not counted']);
});

import { checkNightlyClose } from '../src/takings.mjs';

test('nightly close: the count is compared with the till the next morning', () => {
  const pos = [{ date: '2026-11-23', tender: 'eftpos', grossCents: 312450 }, { date: '2026-11-23', tender: 'cash', grossCents: 41200 }, { date: '2026-11-24', tender: 'eftpos', grossCents: 298010 }, { date: '2026-11-24', tender: 'cash', grossCents: 38000 }, { date: '2026-11-25', tender: 'eftpos', grossCents: 100000 }];
  const counted = [{ date: '2026-11-23', tender: 'eftpos', countedCents: 312450 }, { date: '2026-11-23', tender: 'cash', countedCents: 41000, by: 'Closer' }, { date: '2026-11-24', tender: 'eftpos', countedCents: 298010 }, { date: '2026-11-24', tender: 'cash', countedCents: 35500 }];
  const r = checkNightlyClose({ pos, counted, dates: ['2026-11-23', '2026-11-24', '2026-11-25'], toleranceCents: { cash: 500 } });
  assert.deepEqual(r.nights.map((n) => n.status), ['ok', 'variance', 'not-closed']);
  assert.equal(r.nights[1].lines.find((l) => l.tender === 'cash').status, 'short');
  assert.equal(r.varianceCents, -2500);
  assert.equal(r.allClosed, false);
});
