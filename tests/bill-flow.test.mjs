import test from 'node:test';
import assert from 'node:assert/strict';
import { billFlow, billsToTrace } from '../src/bill-flow.mjs';

const bill = (id, date, status, total, extra = {}) => ({ Type: 'ACCPAY', InvoiceID: id, InvoiceNumber: id.toUpperCase(), DateString: `${date}T00:00:00`, Status: status, Total: total, Contact: { Name: 'Made Up Foods' }, ...extra });

test('bill flow: counts each step, the attached invoices, and who made and approved the newest bills', () => {
  const bills = [
    bill('a', '2026-11-30', 'DRAFT', 110, { HasAttachments: true }), bill('b', '2026-11-28', 'SUBMITTED', 20.5, { HasAttachments: true }),
    bill('c', '2026-11-25', 'AUTHORISED', 300, { HasAttachments: true }), bill('d', '2026-11-20', 'PAID', 40), bill('e', '2026-08-01', 'PAID', 999),
    bill('f', '2026-11-29', 'VOIDED', 5), { ...bill('g', '2026-11-29', 'AUTHORISED', 70), Type: 'ACCREC' }];
  assert.deepEqual(billsToTrace(bills, 3).map((b) => b.InvoiceID), ['a', 'b', 'c']);
  const flow = billFlow({ bills, today: '2026-12-02', histories: {
    a: [{ Changes: 'Created', DateUTCString: '2026-12-01T01:00:00', User: 'Sample Keeper', Details: 'Received through the Xero API from Dext application' }],
    c: [{ Changes: 'Approved', DateUTCString: '2026-11-27T20:00:00', User: 'Sample Owner', Details: '' }, { Changes: 'Created', DateUTCString: '2026-11-26T15:00:00', User: 'Sample Keeper', Details: 'Received through the Xero API from Dext application' }],
    d: [{ Changes: 'Approved', DateUTCString: '2026-11-21T00:00:00', User: 'Sample Keeper', Details: 'Hubdoc' }] } });
  assert.deepEqual(flow.steps.map((s) => [s.label, s.count, s.totalCents]), [['Draft', 1, 11000], ['Awaiting approval', 1, 2050], ['Approved, not paid', 1, 30000], ['Paid', 1, 4000]]);
  assert.equal(flow.total, 4);
  assert.equal(flow.withPdf, 3);
  assert.deepEqual(flow.traced.map((t) => [t.number, t.madeWith, t.madeBy, t.madeDay, t.approvedBy, t.approvedDay, t.daysToEnter]), [
    ['A', 'Dext', 'Sample Keeper', '2026-12-01', null, null, 1], ['C', 'Dext', 'Sample Keeper', '2026-11-27', 'Sample Owner', '2026-11-28', 2], ['D', 'Hubdoc', 'Sample Keeper', '2026-11-21', 'Sample Keeper', '2026-11-21', 1]]);
  assert.deepEqual(flow.madeWith, [{ name: 'Dext', count: 2 }, { name: 'Hubdoc', count: 1 }]);
  assert.deepEqual(flow.approvedBy, [{ name: 'Sample Owner', count: 1 }, { name: 'Sample Keeper', count: 1 }]);
});
