import test from 'node:test';
import assert from 'node:assert/strict';
import { closeToRows } from '../src/lightspeed-close.mjs';
import { checkNightlyClose } from '../src/takings.mjs';
import { statementFigures, checkStatement, statementDue } from '../src/activity-statement.mjs';

// Made-up figures throughout.
const feed = { schema: 'stax-books-close', version: 1, site: 'prospect', date: '2026-11-27', closed: true, reconciliations: [
  { id: '7001', payments: [
    { name: 'Cash', sales: { recordedCents: 41200, countedCents: 38700 }, accounts: { recordedCents: null, countedCents: null }, laybys: { recordedCents: 0, countedCents: 0 } },
    { name: 'EFTPOS', sales: { recordedCents: 200000, countedCents: 200000 } },
    { name: 'Uber Eats', sales: { recordedCents: 90000, countedCents: null } },
  ] },
  { id: '7002', payments: [
    { name: 'Tyro card', sales: { recordedCents: 112450, countedCents: 112450 } },
    { name: 'Staff shout', sales: { recordedCents: 1500, countedCents: 1500 } },
    { name: 'Voucher', sales: { recordedCents: 0, countedCents: null } },
  ] },
] };

test('till close: Lightspeed reconciliations become till and counted rows per way of paying', () => {
  const r = closeToRows(feed);
  assert.equal(r.closed, true);
  const pos = Object.fromEntries(r.pos.map((p) => [p.tender, p.grossCents]));
  assert.deepEqual(pos, { cash: 41200, eftpos: 312450, uber: 90000, 'staff-shout': 1500 });
  const counted = Object.fromEntries(r.counted.map((p) => [p.tender, p.countedCents]));
  assert.deepEqual(counted, { cash: 38700, eftpos: 312450, 'staff-shout': 1500 });
  assert.deepEqual(r.unmapped, ['Staff shout', 'Voucher']);
  assert.deepEqual(r.notCounted, ['uber']);

  const night = checkNightlyClose({ pos: r.pos, counted: r.counted, dates: ['2026-11-27'], toleranceCents: { cash: 500 } }).nights[0];
  assert.equal(night.status, 'variance');
  assert.equal(night.lines.find((l) => l.tender === 'cash').varianceCents, -2500);
});

test('till close: a day with no reconciliation is not closed, and an unknown feed is refused', () => {
  const r = closeToRows({ ...feed, closed: false, reconciliations: [] });
  assert.equal(r.closed, false);
  assert.deepEqual(r.pos, []);
  assert.throws(() => closeToRows({ schema: 'something-else', version: 1 }));
  assert.throws(() => closeToRows({ ...feed, version: 2 }));
});

test('BAS: labels are whole dollars with cents dropped, and the net is what is owed', () => {
  const f = statementFigures({
    form: 'bas',
    sales: [{ grossCents: 11000099, gstCents: 1000009 }, { grossCents: 50050, gstCents: 0 }],
    purchases: [{ grossCents: 4400000, gstCents: 400000 }, { grossCents: 220000, gstCents: 20000, capital: true }, { grossCents: 100000, gstCents: 0 }],
    payroll: { grossCents: 3000099, withheldCents: 450050 },
    instalment: { amountCents: 120000 },
  });
  assert.deepEqual(f.labels, { G1: 110501, G3: 500, G10: 2200, G11: 45000, '1A': 10000, '1B': 4200, W1: 30000, W2: 4500, T7: 1200, '5A': 1200 });
  assert.equal(f['8A'], 15700);
  assert.equal(f['8B'], 4200);
  assert.equal(f.net, 11500);
  assert.equal(f.direction, 'pay');
});

test('IAS: only wages and tax withheld, checked against what STP filed', () => {
  const f = statementFigures({ form: 'ias', payroll: { grossCents: 3000000, withheldCents: 450000 } });
  assert.deepEqual(f.labels, { W1: 30000, W2: 4500 });
  assert.equal(f.net, 4500);
  assert.equal(checkStatement(f, { stp: { grossCents: 3000000, withheldCents: 450000 } }).canLodge, true);
  const off = checkStatement(f, { stp: { grossCents: 3000000, withheldCents: 440000 } });
  assert.equal(off.canLodge, false);
  assert.deepEqual(off.holds.map((h) => h.code), ['w2-stp']);
  assert.deepEqual(checkStatement(f).holds.map((h) => h.code), ['stp-missing']);
});

test('BAS: held when the period is open, sales are not proven, Xero differs or the amount is unusual', () => {
  const f = statementFigures({ form: 'bas', sales: [{ grossCents: 11000000, gstCents: 1000000 }], purchases: [{ grossCents: 4400000, gstCents: 400000 }], payroll: { grossCents: 3000000, withheldCents: 450000 } });
  const proof = { stp: { grossCents: 3000000, withheldCents: 450000 }, matchedSalesCents: 11000000, xero: { G1: 110000, '1A': 10000, '1B': 4000 }, recentNets: [10000, 11000, 10400] };
  assert.deepEqual(checkStatement(f, proof), { canLodge: true, holds: [] });
  const codes = (p) => checkStatement(f, { ...proof, ...p }).holds.map((h) => h.code);
  assert.deepEqual(codes({ openWeeks: ['week of 21 Sep'] }), ['period-open']);
  assert.deepEqual(codes({ matchedSalesCents: null }), ['sales-unproven']);
  assert.deepEqual(codes({ matchedSalesCents: 10900000 }), ['g1-bank']);
  assert.deepEqual(codes({ xero: { '1B': 4100 } }), ['xero-differs']);
  assert.deepEqual(codes({ recentNets: [3000, 3200, 2900] }), ['unusual']);
});

test('due dates: quarterly 28th (December quarter 28 Feb), monthly 21st, moved off weekends and holidays', () => {
  assert.equal(statementDue({ cycle: 'quarterly', periodEnd: '2026-09-30' }), '2026-10-28');
  assert.equal(statementDue({ cycle: 'quarterly', periodEnd: '2026-12-31' }), '2027-03-01'); // 28 Feb 2027 is a Sunday
  assert.equal(statementDue({ cycle: 'quarterly', periodEnd: '2027-03-31' }), '2027-04-28');
  assert.equal(statementDue({ cycle: 'monthly', periodEnd: '2026-10-31' }), '2026-11-23');   // 21 Nov 2026 is a Saturday
  assert.equal(statementDue({ cycle: 'monthly', periodEnd: '2026-11-30' }), '2026-12-21');
  assert.equal(statementDue({ cycle: 'monthly', periodEnd: '2026-12-31' }), '2027-01-21');
  assert.equal(statementDue({ cycle: 'monthly', periodEnd: '2026-11-30', holidays: ['2026-12-21'] }), '2026-12-22');
  assert.throws(() => statementDue({ cycle: 'quarterly', periodEnd: '2026-10-31' }));
});
