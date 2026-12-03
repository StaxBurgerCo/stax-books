import test from 'node:test';
import assert from 'node:assert/strict';
import { bankAllocation } from '../src/bank-allocation.mjs';

const accounts = [{ Code: '310', Name: 'Drinks', Type: 'DIRECTCOSTS' }, { Code: '420', Name: 'Cleaning', Type: 'EXPENSE' }, { Code: '800', Name: 'Loan', Type: 'TERMLIAB' }];
const spend = (who, date, code, amount, more = {}) => ({ Type: 'SPEND', Status: 'AUTHORISED', DateString: `${date}T00:00:00`, Contact: who ? { Name: who } : undefined, LineAmountTypes: 'Exclusive', LineItems: [{ AccountCode: code, LineAmount: amount, TaxAmount: 0 }], ...more });

test('a bank payee always coded to one account is settled; a split one is mixed', () => {
  const moneyInAndOut = [
    ...[1, 2, 3, 4].map((d) => spend('Sample Wholesale Club', `2026-10-0${d}`, '310', 100)),
    spend('sample wholesale club', '2026-11-02', '310', 50),
    spend('Corner Hardware', '2026-10-01', '420', 20), spend('Corner Hardware', '2026-10-08', '310', 20), spend('Corner Hardware', '2026-10-15', '420', 20),
    spend('Sample Lender', '2026-10-03', '800', 900),
    spend(null, '2026-10-03', '420', 5),
    spend('Voided Shop', '2026-10-03', '420', 5, { Status: 'DELETED' }),
    { ...spend('Customer', '2026-10-03', '310', 5), Type: 'RECEIVE' },
  ];
  const r = bankAllocation({ moneyInAndOut, accounts });
  assert.deepEqual(r.payees.map((p) => p.who), ['Sample Lender', 'Sample Wholesale Club', 'Corner Hardware']);
  const club = r.payees[1];
  assert.deepEqual([club.times, club.cents, club.lastDate, club.code, club.account, club.kind, club.share, club.sure], [5, 45000, '2026-11-02', '310', 'Drinks', 'Food, drinks, packaging', 100, true]);
  const mixed = r.payees[2];
  assert.deepEqual([mixed.sure, mixed.few, mixed.share, mixed.account, mixed.others], [false, false, 66, 'Cleaning', [{ code: '310', account: 'Drinks', times: 1 }]]);
  assert.deepEqual([r.payees[0].sure, r.payees[0].few, r.payees[0].kind], [false, true, 'Not a running cost']);
  assert.deepEqual([r.sure, r.mixed, r.lines, r.sureLines], [1, 1, 9, 5]);
  assert.deepEqual(r.strays, []);
  // Eleven lines on drinks and one recent line on cleaning: still settled, and the odd one is named.
  const many = [...Array.from({ length: 11 }, (_, i) => spend('Sample Wholesale Club', `2026-09-${String(i + 1).padStart(2, '0')}`, '310', 10)), spend('Sample Wholesale Club', '2026-11-20', '420', 33)];
  const s = bankAllocation({ moneyInAndOut: many, accounts, today: '2026-11-28' });
  assert.deepEqual([s.payees[0].sure, s.strays], [true, [{ who: 'Sample Wholesale Club', date: '2026-11-20', cents: 3300, account: 'Cleaning', usual: 'Drinks' }]]);
});
