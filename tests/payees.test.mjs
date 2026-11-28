import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPayees } from '../src/payees.mjs';
import { planPaymentRun } from '../src/payment-run.mjs';

// Made-up supplier and bank details.
const KEY = 'ab'.repeat(32);
const entry = { supplierId: 'sup-1', name: 'Made Up Foods', bsb: '012345', accountNumber: '1234 5678', accountName: 'MADE UP FOODS PTY LTD' };

test('payees: only what the owner confirmed is on the list, encrypted on disk, masked on screen', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'books-')), 'payees.sealed');
  const payees = openPayees({ file, key: KEY });
  assert.deepEqual(payees.list(), []);
  assert.deepEqual(payees.forChecks(), {});

  const added = payees.confirm(entry, '2026-11-29T00:00:00Z');
  assert.deepEqual(added, { supplierId: 'sup-1', name: 'Made Up Foods', was: null, now: '012-345 …678', added: true, changed: false });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /12345678|Made Up/);
  assert.deepEqual(payees.list(), [{ supplierId: 'sup-1', name: 'Made Up Foods', bsb: '012-345', accountEnding: '…678', accountName: 'MADE UP FOODS PTY LTD', confirmedAt: '2026-11-29T00:00:00Z', changes: 0 }]);
  assert.deepEqual(payees.forChecks()['sup-1'], { confirmed: true, bank: { bsb: '012-345', accountNumber: '12345678', accountName: 'MADE UP FOODS PTY LTD' } });

  const changed = openPayees({ file, key: KEY }).confirm({ ...entry, accountNumber: '87654321' });
  assert.equal(changed.changed, true);
  assert.equal(changed.was, '012-345 …678');
  assert.equal(payees.list()[0].changes, 1);
  assert.doesNotMatch(JSON.stringify([added, changed, payees.list()]), /12345678|87654321/);

  assert.deepEqual(payees.remove('sup-1'), { supplierId: 'sup-1', name: 'Made Up Foods', was: '012-345 …321' });
  assert.equal(payees.remove('sup-1'), null);
  assert.equal(payees.get('sup-1'), null);
});

test('payees: bad details are refused, and a supplier not on the list is never paid', () => {
  const payees = openPayees({ file: join(mkdtempSync(join(tmpdir(), 'books-')), 'payees.sealed'), key: KEY });
  for (const bad of [{ bsb: '12345' }, { accountNumber: '12' }, { accountNumber: '12345678901' }, { accountName: '' }, { accountName: 'x'.repeat(33) }, { name: '' }, { supplierId: 'has spaces' }]) assert.throws(() => payees.confirm({ ...entry, ...bad }));
  assert.deepEqual(payees.list(), []);

  payees.confirm(entry);
  const checks = payees.forChecks();
  const suppliers = { 'sup-1': { name: 'Made Up Foods', ...checks['sup-1'] }, 'sup-2': { name: 'Not Confirmed Co', confirmed: false, bank: null } };
  const bills = [{ id: 'b1', supplierId: 'sup-1', supplierName: 'Made Up Foods', number: 'A1', amountCents: 10000, dueDate: '2026-11-30', status: 'approved' }, { id: 'b2', supplierId: 'sup-2', supplierName: 'Not Confirmed Co', number: 'B1', amountCents: 20000, dueDate: '2026-11-30', status: 'approved' }];
  const plan = planPaymentRun({ bills, suppliers, today: '2026-11-29', payUpTo: '2026-12-06', bankBalanceCents: 10_000_000, limits: {} });
  assert.deepEqual(plan.payments.map((p) => p.supplierId), ['sup-1']);
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['supplier is not on the confirmed payee list']);
});
