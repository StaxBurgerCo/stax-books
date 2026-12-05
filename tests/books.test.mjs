import test from 'node:test';
import assert from 'node:assert/strict';

import { toCents, formatCents } from '../src/money.mjs';
import { buildAba, readAba } from '../src/aba.mjs';
import { addBusinessDays, superDeadline } from '../src/business-days.mjs';
import { checkInvoice, canAutoApprove, priceChanges } from '../src/invoice-checks.mjs';
import { checkPayRun } from '../src/payrun-checks.mjs';
import { planPaymentRun } from '../src/payment-run.mjs';
import { openAudit, redact } from '../src/audit.mjs';
import { loadSettings, mayWrite, guardedWrite } from '../src/guard.mjs';

// All names, numbers and accounts below are made up.
const payer = { bankCode: 'CBA', userName: 'FIXTURE BURGERS PTY LTD', userId: '301500', bsb: '062-000', accountNumber: '12345678', remitterName: 'FIXTURE BURGERS' };

test('money: parses and formats without floats', () => {
  assert.equal(toCents('1,234.50'), 123450);
  assert.equal(toCents('$0.07'), 7);
  assert.equal(toCents(19.99), 1999);
  assert.equal(formatCents(123450), '$1,234.50');
  assert.throws(() => toCents('12.345'));
});

test('aba: every line is 120 characters and the totals add up', () => {
  const { text, count, creditCents } = buildAba({
    payer, description: 'SUPPLIERS', processDate: '2026-12-03',
    payments: [
      { bsb: '063000', accountNumber: '1111 2222', accountName: 'Fixture Produce', amountCents: 45010, reference: 'INV 1001' },
      { bsb: '084-004', accountNumber: '987654321', accountName: 'A Supplier With A Very Long Trading Name Pty Ltd', amountCents: 9990, reference: 'INV 77' },
    ],
  });
  const lines = text.split('\r\n').slice(0, -1);
  assert.equal(lines.length, 4);
  for (const line of lines) assert.equal(line.length, 120);
  assert.equal(count, 2);
  assert.equal(creditCents, 55000);
  assert.equal(lines[0].slice(0, 30), '0                 01CBA       ');
  assert.equal(lines[0].slice(56, 80), '301500SUPPLIERS   031226');
  assert.equal(lines[1].slice(0, 30), '1063-000 11112222 530000045010');
  assert.equal(lines[1].slice(80, 96), '062-000 12345678');
  assert.equal(lines[3].slice(0, 8), '7999-999');
  assert.equal(lines[3].slice(20, 50), '000005500000000550000000000000');
  assert.equal(lines[3].slice(74, 80), '000002');

  const back = readAba(text);
  assert.equal(back.count, 2);
  assert.equal(back.creditCents, 55000);
  assert.equal(back.details[1].accountName, 'A Supplier With A Very Long Trad');
});

test('aba: balanced file nets to zero and counts the debit line', () => {
  const { text } = buildAba({
    payer, description: 'WAGES', processDate: '2026-12-01', balanced: true,
    payments: [{ bsb: '063000', accountNumber: '11112222', accountName: 'Fixture Person', amountCents: 80000, reference: 'WAGES' }],
  });
  const back = readAba(text);
  assert.equal(back.netCents, 0);
  assert.equal(back.debitCents, 80000);
  assert.equal(back.count, 2);
});

test('aba: refuses bad input instead of writing a bad file', () => {
  const good = { bsb: '063000', accountNumber: '11112222', accountName: 'X', amountCents: 100, reference: 'A' };
  const make = (payments, p = payer) => () => buildAba({ payer: p, description: 'X', processDate: '2026-12-03', payments });
  assert.throws(make([]));
  assert.throws(make([{ ...good, bsb: '0630' }]), /BSB/);
  assert.throws(make([{ ...good, amountCents: 0 }]), /more than zero/);
  assert.throws(make([{ ...good, amountCents: 10.5 }]), /whole cents/);
  assert.throws(make([{ ...good, accountNumber: '1234567890' }]), /account number/);
  assert.throws(make([good, { ...good }]), /duplicate/);
  assert.throws(make([good], { ...payer, userId: 'ABC' }), /user ID/);
  assert.throws(() => readAba(buildAba({ payer, description: 'X', processDate: '2026-12-03', payments: [good] }).text.replace('0000000100', '0000000200')), /totals/);
});

test('super deadline: 7 business days after pay day, skipping weekends and holidays', () => {
  assert.equal(addBusinessDays('2026-12-01', 7), '2026-12-10'); // Tuesday pay day
  assert.equal(addBusinessDays('2026-12-22', 7, ['2026-12-25', '2026-12-28', '2027-01-01']), '2027-01-05');
  assert.equal(superDeadline({ payDay: '2026-12-01', today: '2026-12-01' }).status, 'ok');
  assert.equal(superDeadline({ payDay: '2026-12-01', today: '2026-12-03' }).status, 'warn');
  assert.equal(superDeadline({ payDay: '2026-12-01', today: '2026-12-08' }).status, 'urgent');
  assert.equal(superDeadline({ payDay: '2026-12-01', today: '2026-12-11' }).status, 'late');
  assert.equal(superDeadline({ payDay: '2026-12-01', today: '2026-12-11', receivedOn: '2026-12-09' }).status, 'paid');
  assert.equal(superDeadline({ payDay: '2026-12-01', today: '2026-12-11', firstContribution: true }).status, 'warn');
});

const supplier = { id: 's1', name: 'Fixture Produce', confirmed: true, bank: { bsb: '063-000', accountNumber: '11112222' } };
const order = { store: 'grove', lines: [{ sku: 'TOM', qty: 4 }, { sku: 'LET', qty: 2 }] };
const catalogue = { TOM: { unitCents: 2500 }, LET: { unitCents: 1800 } };
const cleanInvoice = {
  supplierId: 's1', number: 'INV-1001', date: '2026-11-30', store: 'grove', totalCents: 13600, gstCents: 0,
  lines: [{ sku: 'TOM', description: 'Tomatoes 10kg', qty: 4, unitCents: 2500, lineCents: 10000 }, { sku: 'LET', description: 'Lettuce', qty: 2, unitCents: 1800, lineCents: 3600 }],
  bank: { bsb: '063000', accountNumber: '1111 2222' },
};
const ctx = { supplier, order, catalogue, knownInvoices: [], limits: { perBillCents: 150000 } };

test('invoice checks: a clean invoice passes on its own', () => {
  const result = checkInvoice(cleanInvoice, ctx);
  assert.deepEqual(result.issues, []);
  assert.equal(canAutoApprove(result), true);
});

test('invoice checks: price, quantity and extras go to the supplier with the dollars held', () => {
  const invoice = structuredClone(cleanInvoice);
  invoice.lines[0] = { sku: 'TOM', description: 'Tomatoes 10kg', qty: 6, unitCents: 2700, lineCents: 16200 };
  invoice.lines.push({ sku: 'ONI', description: 'Onions', qty: 1, unitCents: 900, lineCents: 900 });
  invoice.totalCents = 20700;
  const result = checkInvoice(invoice, ctx);
  const codes = result.issues.map((i) => i.code).sort();
  assert.deepEqual(codes, ['not-ordered', 'price', 'quantity']);
  assert.ok(result.issues.every((i) => i.to === 'supplier'));
  assert.equal(result.heldCents, 2 * 2700 + 200 * 6 + 900);
  assert.equal(canAutoApprove(result), false);
});

test('invoice checks: changed bank details always go to the owner and freeze the supplier', () => {
  const invoice = { ...structuredClone(cleanInvoice), bank: { bsb: '484-799', accountNumber: '55556666' } };
  const result = checkInvoice(invoice, ctx);
  const found = result.issues.find((i) => i.code === 'bank-details-changed');
  assert.equal(found.to, 'owner');
  assert.equal(found.freezeSupplier, true);
});

test('invoice checks: duplicates, bad sums, unknown senders and unreadable invoices are caught', () => {
  assert.equal(checkInvoice(cleanInvoice, { ...ctx, knownInvoices: [{ supplierId: 's1', number: 'inv 1001', date: '2026-11-01', totalCents: 1 }] }).issues[0].code, 'duplicate');
  assert.ok(checkInvoice({ ...cleanInvoice, totalCents: 14000 }, ctx).issues.some((i) => i.code === 'total-sum'));
  assert.ok(checkInvoice(cleanInvoice, { ...ctx, supplier: null, order: null }).issues.some((i) => i.code === 'unknown-supplier'));
  assert.ok(checkInvoice(cleanInvoice, { ...ctx, limits: { perBillCents: 10000 } }).issues.some((i) => i.code === 'over-cap'));
  assert.deepEqual(checkInvoice({ readable: false }, ctx).issues.map((i) => i.code), ['unreadable']);
  assert.ok(checkInvoice(cleanInvoice, { ...ctx, order: { store: 'prospect', lines: order.lines } }).issues.some((i) => i.code === 'wrong-store'));
});

test('invoice checks: price drops and unpriced items are reported but never hold the bill', () => {
  const invoice = structuredClone(cleanInvoice);
  invoice.lines[0] = { sku: 'TOM', description: 'Tomatoes 10kg', qty: 4, unitCents: 2250, lineCents: 9000 };
  invoice.totalCents = 12600;
  const result = checkInvoice(invoice, { ...ctx, catalogue: { TOM: { unitCents: 2500 }, LET: { unitCents: 0 } } });
  assert.equal(canAutoApprove(result), true);
  assert.deepEqual(result.notes.map((n) => n.code), ['price-drop', 'price-unknown']);
  assert.equal(result.notes[0].percent, -10);
  assert.equal(result.notes[0].savedCents, 1000);
});

test('price changes: rises and drops are listed, and a repeat at the same price is marked as likely permanent', () => {
  const up = structuredClone(cleanInvoice);
  up.lines[0] = { sku: 'TOM', description: 'Tomatoes 10kg', qty: 4, unitCents: 2750, lineCents: 11000 };
  up.totalCents = 14600;
  const down = structuredClone(cleanInvoice);
  down.lines[1] = { sku: 'LET', description: 'Lettuce', qty: 2, unitCents: 1710, lineCents: 3420 };
  down.totalCents = 13420;
  const rows = priceChanges([
    { supplierName: 'Fixture Produce', date: '2026-11-23', result: checkInvoice(up, ctx) },
    { supplierName: 'Fixture Produce', date: '2026-11-30', result: checkInvoice(up, ctx) },
    { supplierName: 'Fixture Produce', date: '2026-11-30', result: checkInvoice(down, ctx) },
  ]);
  assert.deepEqual(rows.map((r) => [r.sku, r.direction, r.percent, r.likelyPermanent]), [['TOM', 'up', 10, true], ['LET', 'down', -5, false]]);
  assert.equal(rows[0].firstSeen, '2026-11-23');
});

const slip = (id, gross, extra = {}) => ({ employeeId: id, name: `Person ${id}`, grossCents: gross, taxCents: 0, superCents: Math.round(gross * 0.12), netCents: gross, hours: gross / 3000, ...extra });
const want = (id, gross, extra = {}) => ({ employeeId: id, name: `Person ${id}`, grossCents: gross, hours: gross / 3000, ...extra });

test('pay run: posts on its own only when every payslip matches Workforce', () => {
  const ok = checkPayRun({ payslips: [slip('a', 60000), slip('b', 90000)], expected: [want('a', 60000), want('b', 90000)], recentTotalsCents: [150000, 148000, 155000], rosteredCostCents: 152000 });
  assert.equal(ok.canPost, true);
  assert.equal(ok.totals.netCents, 150000);
  assert.equal(ok.totals.headCount, 2);

  const oneCent = checkPayRun({ payslips: [slip('a', 60001)], expected: [want('a', 60000)] });
  assert.equal(oneCent.canPost, false);
  assert.ok(oneCent.holds.some((h) => h.code === 'gross-mismatch'));
});

test('pay run: holds for missing or extra people, wrong super, first pays and big swings', () => {
  const codes = (r) => r.holds.map((h) => h.code);
  assert.ok(codes(checkPayRun({ payslips: [], expected: [want('a', 60000)] })).includes('missing-payslip'));
  assert.ok(codes(checkPayRun({ payslips: [slip('z', 100)], expected: [] })).includes('unexpected-payslip'));
  assert.ok(codes(checkPayRun({ payslips: [slip('a', 60000, { superCents: 0 })], expected: [want('a', 60000)] })).includes('super-rate'));
  assert.ok(codes(checkPayRun({ payslips: [slip('a', 60000)], expected: [want('a', 60000, { firstPay: true })] })).includes('first-pay'));
  assert.ok(codes(checkPayRun({ payslips: [slip('a', 60000)], expected: [want('a', 60000)], recentTotalsCents: [100000, 100000] })).includes('total-vs-average'));
  assert.ok(codes(checkPayRun({ payslips: [slip('a', 60000, { netCents: 59000 })], expected: [want('a', 60000)] })).includes('net-sum'));
});

const suppliers = {
  s1: { confirmed: true, bank: { bsb: '063-000', accountNumber: '11112222', accountName: 'Fixture Produce' } },
  s2: { confirmed: true, bank: { bsb: '084-004', accountNumber: '33334444', accountName: 'Fixture Packaging' } },
  s3: { confirmed: false, bank: null },
  s4: { confirmed: true, frozen: true, bank: { bsb: '084-004', accountNumber: '1', accountName: 'Frozen' } },
};
const bill = (id, supplierId, amountCents, dueDate, extra = {}) => ({ id, supplierId, supplierName: supplierId, number: `N${id}`, amountCents, dueDate, status: 'approved', ...extra });
const limits = { perBillCents: 150000, weeklyCapCents: 500000, cashFloorCents: 100000, averageWeekCents: 200000 };

test('payment run: pays confirmed suppliers, nets credits, skips everything doubtful', () => {
  const plan = planPaymentRun({
    today: '2026-12-03', payUpTo: '2026-12-10', bankBalanceCents: 1000000, limits, suppliers,
    bills: [
      bill(1, 's1', 60000, '2026-12-05'), bill(2, 's1', -5000, '2026-12-05'), bill(3, 's2', 40000, '2026-12-04'),
      bill(4, 's3', 10000, '2026-12-04'), bill(5, 's4', 10000, '2026-12-04'), bill(6, 's1', 20000, '2026-12-20'),
      bill(7, 's2', 30000, '2026-12-04', { hasOpenIssue: true }), bill(8, 's2', 200000, '2026-12-04'), bill(9, 's2', 100, '2026-12-04', { status: 'draft' }),
    ],
  });
  assert.equal(plan.canRelease, true);
  assert.deepEqual(plan.payments.map((p) => [p.supplierId, p.amountCents]), [['s2', 40000], ['s1', 55000]]);
  assert.equal(plan.totalCents, 95000);
  assert.equal(plan.skipped.length, 6);

  const aba = buildAba({ payer, description: 'SUPPLIERS', processDate: '2026-12-03',
    payments: plan.payments.map((p) => ({ ...p.bank, amountCents: p.amountCents, reference: p.reference })) });
  assert.equal(readAba(aba.text).creditCents, plan.totalCents);
});

test('payment run: stays above the cash floor and holds an unusual week', () => {
  const tight = planPaymentRun({ today: '2026-12-03', payUpTo: '2026-12-10', bankBalanceCents: 150000, committedCents: 0, limits, suppliers,
    bills: [bill(1, 's2', 40000, '2026-12-04'), bill(2, 's1', 60000, '2026-12-05')] });
  assert.deepEqual(tight.payments.map((p) => p.supplierId), ['s2']);
  assert.ok(tight.skipped.some((s) => /cash floor/.test(s.reason)));

  const spike = planPaymentRun({ today: '2026-12-03', payUpTo: '2026-12-10', bankBalanceCents: 9000000, limits, suppliers,
    bills: [bill(1, 's2', 140000, '2026-12-04'), bill(2, 's1', 140000, '2026-12-05')] });
  assert.equal(spike.canRelease, false);
  assert.ok(spike.holds.some((h) => h.code === 'spike'));
});

test('audit: hides secrets, cannot be edited, and notices tampering', () => {
  assert.deepEqual(redact({ name: 'A', bank: { bsb: '1', account_number: '2' }, TFN: '3', list: [{ token: 'x' }] }),
    { name: 'A', bank: { bsb: '[hidden]', account_number: '[hidden]' }, TFN: '[hidden]', list: [{ token: '[hidden]' }] });
  const audit = openAudit();
  audit.record({ store: 'grove', action: 'bill-entered', mode: 'test', detail: { number: 'INV-1', accountNumber: '999' } });
  audit.record({ store: 'grove', action: 'bill-approved', mode: 'test', detail: { number: 'INV-1' } });
  assert.equal(audit.list()[0].detail.accountNumber, '[hidden]');
  assert.deepEqual(audit.verify(), { ok: true });
  assert.throws(() => audit.db.exec("UPDATE audit SET action = 'x' WHERE seq = 1"), /cannot be edited/);
  assert.throws(() => audit.db.exec('DELETE FROM audit'), /cannot be deleted/);
  audit.db.exec('DROP TRIGGER audit_no_update');
  audit.db.exec("UPDATE audit SET detail = '{}' WHERE seq = 1");
  assert.deepEqual(audit.verify(), { ok: false, brokenAt: 1 });
});

test('guard: nothing is written unless live, unpaused and the right Xero organisation', async () => {
  const tenant = { expected: { tenantId: 't1', legalName: 'Fixture Grove Pty Ltd', abn: '11 111 111 111' }, actual: { tenantId: 't1', legalName: 'fixture grove pty ltd', abn: '11111111111' } };
  assert.equal(loadSettings({}).mode, 'test');
  assert.throws(() => loadSettings({ BOOKS_MODE: 'yolo' }));
  const live = loadSettings({ BOOKS_MODE: 'live' });
  assert.equal(mayWrite({ settings: loadSettings({ BOOKS_MODE: 'shadow' }), store: 'grove', kind: 'xero', tenant }).allowed, false);
  assert.equal(mayWrite({ settings: live, store: 'grove', kind: 'xero', tenant }).allowed, true);
  assert.equal(mayWrite({ settings: loadSettings({ BOOKS_MODE: 'live', BOOKS_PAUSED: 'true' }), store: 'grove', kind: 'xero', tenant }).allowed, false);
  assert.equal(mayWrite({ settings: loadSettings({ BOOKS_MODE: 'live', BOOKS_PAUSED_STORES: 'grove' }), store: 'grove', kind: 'xero', tenant }).allowed, false);
  assert.equal(mayWrite({ settings: live, store: 'grove', kind: 'xero', tenant: { ...tenant, actual: { ...tenant.actual, tenantId: 't2' } } }).allowed, false);
  assert.equal(mayWrite({ settings: live, store: 'grove', kind: 'xero' }).allowed, false);

  const audit = openAudit();
  let ran = 0;
  const shadow = await guardedWrite({ settings: loadSettings({ BOOKS_MODE: 'shadow' }), audit, store: 'grove', kind: 'xero', action: 'post-payrun', detail: { run: 'r1' }, tenant, run: () => { ran += 1; } });
  assert.equal(shadow.done, false);
  assert.equal(ran, 0);
  const done = await guardedWrite({ settings: live, audit, store: 'grove', kind: 'xero', action: 'post-payrun', detail: { run: 'r1' }, tenant, run: () => { ran += 1; return 'posted'; } });
  assert.equal(done.done, true);
  const failed = await guardedWrite({ settings: live, audit, store: 'grove', kind: 'xero', action: 'post-payrun', detail: {}, tenant, run: () => { throw new Error('Xero said no'); } });
  assert.equal(failed.done, false);
  assert.deepEqual(audit.list().map((r) => r.action), ['would:post-payrun', 'start:post-payrun', 'done:post-payrun', 'start:post-payrun', 'failed:post-payrun']);
});

test('invoice checks: part-cent prices the reader proved, and freight inside or over the cap', async () => {
  const { checkInvoice, canAutoApprove } = await import('../src/invoice-checks.mjs');
  const supplier = { id: 's1', name: 'Made Up Foods', confirmed: true, bank: { bsb: '000-000', accountNumber: '000000' } };
  const order = { store: 'prospect', lines: [{ sku: 'bun', qty: 144 }] };
  const base = { supplierId: 's1', number: 'X1', date: '2026-11-20', store: 'prospect', totalCents: 6000 + 1500, lines: [
    { sku: 'bun', description: 'Buns', qty: 144, unitCents: 41.6667, lineCents: 6000, sumChecked: true },
    { sku: 'EXTRA:freight', description: 'Freight', qty: 1, unitCents: 1500, lineCents: 1500, extra: true },
  ] };
  const ctx = { supplier, order, catalogue: {}, knownInvoices: [] };
  const inside = checkInvoice(base, { ...ctx, limits: { extraChargeCents: 2000 } });
  assert.deepEqual(inside.issues, []);
  assert.equal(inside.notes.find((n) => n.code === 'extra-charge').cents, 1500);
  assert.equal(canAutoApprove(inside), true);

  const over = checkInvoice(base, { ...ctx, limits: {} });
  assert.deepEqual(over.issues.map((i) => i.code), ['extra-charge']);
  assert.equal(over.heldCents, 1500);

  // Without the reader's proof, a line that does not multiply out is still queried.
  const unproven = checkInvoice({ ...base, lines: [{ ...base.lines[0], unitCents: 40, sumChecked: false }, base.lines[1]] }, { ...ctx, limits: { extraChargeCents: 2000 } });
  assert.ok(unproven.issues.some((i) => i.code === 'line-sum'));
});

test('invoice checks: a line billed by weight is noted, not held on quantity, and must still be on the order', async () => {
  const { checkInvoice } = await import('../src/invoice-checks.mjs');
  const context = { supplier: { id: 'm', name: 'Made Up Meats', confirmed: true, bank: null }, order: { store: 'prospect', lines: [{ sku: 'thigh', qty: 4 }] }, catalogue: {}, knownInvoices: [], limits: {} };
  const line = { sku: 'thigh', description: 'Chicken thigh', qty: 60.28, unitCents: 920, lineCents: 55458, byWeight: true };
  const ok = checkInvoice({ supplierId: 'm', number: 'W1', date: '2026-11-20', store: 'prospect', totalCents: 55458, lines: [line] }, context);
  assert.deepEqual(ok.issues, []);
  assert.equal(ok.heldCents, 0);
  assert.ok(ok.notes.some((n) => n.code === 'by-weight' && n.sku === 'thigh'));
  const counted = checkInvoice({ supplierId: 'm', number: 'W2', date: '2026-11-21', store: 'prospect', totalCents: 55458, lines: [{ ...line, byWeight: undefined }] }, context);
  assert.ok(counted.issues.some((i) => i.code === 'quantity'));
  const stray = checkInvoice({ supplierId: 'm', number: 'W3', date: '2026-11-22', store: 'prospect', totalCents: 55458, lines: [{ ...line, sku: 'wings' }] }, context);
  assert.ok(stray.issues.some((i) => i.code === 'not-ordered'));
});

test('guard: a Xero write is refused when either organisation has a blank ABN or legal name, even if the blanks match', async () => {
  const { mayWrite } = await import('../src/guard.mjs');
  const settings = { mode: 'live', paused: false, pausedStores: [] };
  const org = { tenantId: 't-1', legalName: 'Made Up Pty Ltd', abn: '11 222 333 444' };
  assert.equal(mayWrite({ settings, store: 'prospect', kind: 'xero', tenant: { expected: org, actual: { ...org, abn: '11222333444' } } }).allowed, true);
  for (const blank of [{ abn: '' }, { abn: null }, { legalName: '' }, { tenantId: '' }]) {
    assert.equal(mayWrite({ settings, store: 'prospect', kind: 'xero', tenant: { expected: { ...org, ...blank }, actual: { ...org, ...blank } } }).allowed, false, JSON.stringify(blank));
  }
});

test('invoice checks: by weight, more than 5 kg over the order is queried with the supplier; 5 kg or less is not', async () => {
  const { checkInvoice } = await import('../src/invoice-checks.mjs');
  const context = { supplier: { id: 'm', name: 'Made Up Meats', confirmed: true, bank: null }, order: { store: 'prospect', lines: [{ sku: 'thigh', qty: 4 }] }, catalogue: {}, knownInvoices: [], limits: {} };
  const bill = (billedKg, extra = {}) => checkInvoice({ supplierId: 'm', number: `K${billedKg}`, date: '2026-11-20', store: 'prospect', totalCents: 1000,
    lines: [{ sku: 'thigh', description: 'Chicken thigh', qty: billedKg, unitCents: 920, lineCents: 1000, sumChecked: true, byWeight: true, billedKg, orderedKg: 60, ...extra }] }, context);
  assert.deepEqual(bill(65).issues, []);
  const over = bill(66.5);
  assert.equal(over.issues.length, 1);
  assert.equal(over.issues[0].code, 'weight-over');
  assert.equal(over.issues[0].to, 'supplier');
  assert.equal(over.issues[0].cents, 5980);
  assert.equal(over.heldCents, 5980);
  const unknown = bill(90, { orderedKg: null });
  assert.deepEqual(unknown.issues, []);
  assert.match(unknown.notes.find((n) => n.code === 'by-weight').message, /carton weight is not known/);
});

test('a line not on the order passes when it was bought from them before at about the same price, up to a quarter of the bill', async () => {
  const { checkInvoice } = await import('../src/invoice-checks.mjs');
  const context = { supplier: { id: 'p', name: 'Made Up Packaging', confirmed: true, bank: null }, order: { store: 'grove', lines: [{ sku: 'box', qty: 10 }] }, catalogue: {}, knownInvoices: [], limits: {}, boughtBefore: { bag: { unitCents: 1000 }, glove: { unitCents: 500 } } };
  const box = { sku: 'box', description: 'Burger box', qty: 10, unitCents: 4000, lineCents: 40000 };
  const inv = (lines) => ({ supplierId: 'p', number: 'N1', date: '2026-12-02', store: 'grove', totalCents: lines.reduce((t, l) => t + l.lineCents, 0), lines });
  const topUp = checkInvoice(inv([box, { sku: 'bag', description: 'Paper bag', qty: 5, unitCents: 1050, lineCents: 5250 }]), context);
  assert.deepEqual([topUp.issues, topUp.heldCents, topUp.notes.some((n) => n.code === 'added-after-order')], [[], 0, true]);
  // A price jump, a new item, and extra lines worth more than a quarter of the bill are still asked about.
  assert.ok(checkInvoice(inv([box, { sku: 'bag', description: 'Paper bag', qty: 5, unitCents: 1300, lineCents: 6500 }]), context).issues.some((i) => i.code === 'not-ordered'));
  assert.ok(checkInvoice(inv([box, { sku: 'cup', description: 'Cup', qty: 5, unitCents: 1000, lineCents: 5000 }]), context).issues.some((i) => i.code === 'not-ordered'));
  assert.ok(checkInvoice(inv([box, { sku: 'glove', description: 'Gloves', qty: 30, unitCents: 500, lineCents: 15000 }]), context).issues.some((i) => i.code === 'not-ordered'));
});
