import test from 'node:test';
import assert from 'node:assert/strict';
import { balanceChecks, loanMirror } from '../src/balance-checks.mjs';

const accounts = [{ AccountID: 'gst', Name: 'GST', SystemAccount: 'GST', Type: 'CURRLIAB' }, { AccountID: 'sup', Name: 'Superannuation Payable', Type: 'CURRLIAB' }, { AccountID: 'supx', Name: 'Superannuation', Type: 'EXPENSE' },
  { AccountID: 'wag', Name: 'Wages Payable', Type: 'CURRLIAB' }, { AccountID: 'payg', Name: 'PAYG Withholdings Payable', Type: 'CURRLIAB' }, { AccountID: 'loan', Name: 'Loan - Stax Golden Grove', Type: 'CURRLIAB' }];
const row = (id, debit, credit) => ({ accountId: id, name: id, debitCents: debit, creditCents: credit });
const period = (a, b) => ({ figures: { labels: { '1A': a, '1B': b } } });

test('balance checks: Xero balances against the BAS working and the pay runs; never passed on a guess', () => {
  const payroll = { super: { runs: [{ status: 'waiting', superCents: 190000 }, { status: 'paid', superCents: 170000 }, { status: 'unseen', superCents: 10000 }] } };
  const rows = [row('gst', 0, 1400300), row('sup', 0, 200000), row('supx', 999, 0), row('wag', 0, 0), row('payg', 0, 380000)];
  const ok = balanceChecks({ rows, accounts, bas: { basis: 'accruals', periods: [period(9000, 3000), period(11000, 3000)] }, payroll, today: '2026-12-02' });
  assert.deepEqual(ok.map((c) => [c.code, c.state, c.xeroCents, c.booksCents]), [['gst', 'ok', 1400300, 1400000], ['super', 'ok', 200000, 200000], ['wages', 'ok', 0, 0], ['payg', 'unknown', 380000, null]]);
  assert.match(ok[0].note, /last period and this period together/);
  const off = balanceChecks({ rows: [row('gst', 0, 5000000), row('sup', 0, 3000000), row('wag', 0, 12345)], accounts, bas: { basis: 'accruals', periods: [period(9000, 3000), period(11000, 3000)] }, payroll, today: '2026-12-02' });
  assert.deepEqual(off.map((c) => [c.code, c.state]), [['gst', 'look'], ['super', 'look'], ['wages', 'look']]);
  const cash = balanceChecks({ rows, accounts, bas: { basis: 'cash', periods: [period(1, 1), period(1, 1)] }, payroll: null, today: '2026-12-02' });
  assert.deepEqual(cash.slice(0, 2).map((c) => [c.code, c.state]), [['gst', 'unknown'], ['super', 'unknown']]);
  assert.deepEqual(balanceChecks({ rows: [], accounts, today: '2026-12-02' }).map((c) => c.state), ['unknown', 'unknown']);
});

test('loan mirror: the two files must say the same thing about the loan between them', () => {
  const grove = { accounts: [{ AccountID: 'l', Name: 'Loan - Prospect', Type: 'CURRLIAB' }], rows: [row('l', 0, 2500000)] };
  assert.equal(loanMirror({ prospect: { accounts, rows: [row('loan', 2500000, 0)] }, grove }).state, 'ok');
  const out = loanMirror({ prospect: { accounts, rows: [row('loan', 2631300, 0)] }, grove });
  assert.deepEqual([out.state, out.differenceCents], ['look', 131300]);
  assert.equal(loanMirror({ prospect: { accounts, rows: [] }, grove }).state, 'unknown');
});

test('loan between the companies: the lines one file holds and the other does not are what the gap is', async () => {
  const { loanUnmatched } = await import('../src/balance-checks.mjs');
  const out = loanUnmatched(
    [{ date: '2026-09-01', cents: 500000 }, { date: '2026-10-02', cents: 22000 }, { date: '2026-11-01', cents: -100000 }],
    [{ date: '2026-09-03', cents: -500000 }, { date: '2026-11-05', cents: 100000 }, { date: '2026-06-01', cents: -500000 }]);
  assert.deepEqual(out, { prospect: [{ date: '2026-10-02', cents: 22000 }], grove: [{ date: '2026-06-01', cents: -500000 }] });
  assert.deepEqual(loanUnmatched(), { prospect: [], grove: [] });
  // A left-over line that is not part of the gap is not named: only the lines that add up to the gap are.
  const grove = { accounts: [{ AccountID: 'l', Name: 'Loan - Prospect', Type: 'CURRLIAB' }], rows: [row('l', 0, 2478000)], loanLines: [{ date: '2026-12-01', cents: 22000 }] };
  const gap = loanMirror({ prospect: { accounts, rows: [row('loan', 2500000, 0)], loanLines: [{ date: '2026-06-30', cents: 770000 }] }, grove });
  assert.deepEqual([gap.differenceCents, gap.unmatchedExplains, gap.unmatched], [22000, true, { prospect: [], grove: [{ date: '2026-12-01', cents: 22000 }] }]);
});
