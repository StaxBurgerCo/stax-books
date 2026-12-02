import test from 'node:test';
import assert from 'node:assert/strict';
import { xeroBillFor, placeGst, contactFor, alreadyInXero } from '../src/bill-entry.mjs';

// Made-up suppliers and amounts.
const acct = (code) => ({ code: '3010', name: 'Made up cost line', storeCodes: [code] });
const line = (description, lineCents, code = '310') => ({ description, qty: 2, unitCents: Math.round(lineCents / 2), lineCents, account: acct(code) });
const contact = { ContactID: 'c-1', Name: 'Made Up Foods', TaxNumber: '11 222 333 444', ContactStatus: 'ACTIVE' };
const bill = (over = {}) => ({ supplierName: 'Made Up Foods', store: 'prospect', number: 'INV-7', date: '2026-11-27', dueDate: '2026-12-11', pricesIncludeGst: false, gstCents: 1000, amountCents: 16000,
  lines: [line('Sauce', 10000), line('Lettuce', 5000, '311')], ...over });

test('bill entry: GST is placed on the lines only when exactly one way equals the printed GST', () => {
  assert.deepEqual(placeGst([10000, 5000], 0, false), { taxed: [false, false], taxCents: [0, 0] });
  assert.deepEqual(placeGst([10000, 5000], 1500, false), { taxed: [true, true], taxCents: [1000, 500] });
  assert.deepEqual(placeGst([10000, 5000], 1000, false), { taxed: [true, false], taxCents: [1000, 0] });
  assert.deepEqual(placeGst([11000, 5000], 1000, true), { taxed: [true, false], taxCents: [1000, 0] });
  assert.deepEqual(placeGst([3333, 3333, 3334], 1001, false).taxCents, [333, 333, 335], 'a rounding cent goes on the largest line');
  assert.equal(placeGst([5000, 5000], 500, false), null, 'two equal lines, one taxed: either could be it');
  assert.equal(placeGst([10000, 5000], 700, false), null);
});

test('bill entry: a proven bill becomes a draft in Xero with this store\'s accounts, anything unproven is refused with the reason', () => {
  const made = xeroBillFor(bill(), { contact });
  assert.equal(made.ok, true);
  assert.deepEqual(made.payload, { Type: 'ACCPAY', Status: 'DRAFT', Contact: { ContactID: 'c-1' }, InvoiceNumber: 'INV-7', Date: '2026-11-27', DueDate: '2026-12-11', LineAmountTypes: 'Exclusive', Reference: 'Entered by Stax Books',
    LineItems: [{ Description: 'Sauce (2 at $50.00)', Quantity: 1, UnitAmount: '100.00', AccountCode: '310', TaxType: 'INPUT', TaxAmount: '10.00' },
      { Description: 'Lettuce (2 at $25.00)', Quantity: 1, UnitAmount: '50.00', AccountCode: '311', TaxType: 'EXEMPTEXPENSES', TaxAmount: '0.00' }] });
  assert.deepEqual(made.summary, { supplierName: 'Made Up Foods', number: 'INV-7', date: '2026-11-27', totalCents: 16000, gstCents: 1000, lines: 2, taxedLines: 1 });
  assert.doesNotMatch(JSON.stringify(made.payload), /bank|bsb|account number/i);

  assert.match(xeroBillFor(bill(), { contact: null }).why, /no single supplier contact/);
  assert.match(xeroBillFor(bill({ amountCents: 16001 }), { contact }).why, /add up to \$160\.00, not the invoice total of \$160\.01/);
  assert.match(xeroBillFor(bill({ gstCents: 700, amountCents: 15700 }), { contact }).why, /GST of \$7\.00 cannot be placed/);
  assert.match(xeroBillFor(bill({ lines: [line('Sauce', 10000), { ...line('Lettuce', 5000), account: { code: null, storeCodes: [] } }] }), { contact }).why, /"Lettuce" has no account/);
  assert.match(xeroBillFor(bill({ lines: [line('Sauce', 10000), { ...line('Lettuce', 5000), account: { code: '3010', storeCodes: ['310', '312'] } }] }), { contact }).why, /more than one account/);
  assert.match(xeroBillFor(bill({ number: null }), { contact }).why, /number or date/);
  const inc = xeroBillFor(bill({ pricesIncludeGst: true, lines: [line('Sauce', 11000), line('Lettuce', 5000, '311')] }), { contact });
  assert.equal(inc.payload.LineAmountTypes, 'Inclusive');
  assert.equal(inc.payload.LineItems[0].TaxAmount, '10.00');
});

test('bill entry: the Xero contact is found by ABN then name, and a bill already in Xero is never entered twice', () => {
  const contacts = [contact, { ContactID: 'c-2', Name: 'Sample Greens Pty Ltd' }, { ContactID: 'c-3', Name: 'Sample Greens' , ContactStatus: 'ARCHIVED' }, { ContactID: 'c-4', Name: 'Twin' }, { ContactID: 'c-5', Name: 'Twin' }];
  assert.equal(contactFor({ abn: '11222333444', names: ['Something Else'] }, contacts).ContactID, 'c-1');
  assert.equal(contactFor({ abn: null, names: ['Sample Greens'] }, contacts).ContactID, 'c-2');
  assert.equal(contactFor({ abn: null, names: ['Twin'] }, contacts), null);
  assert.equal(contactFor({ abn: '99999999999', names: ['Nobody'] }, contacts), null);
  const inXero = [{ Type: 'ACCPAY', Status: 'AUTHORISED', Contact: { ContactID: 'c-1' }, InvoiceNumber: ' inv-7 ', InvoiceID: 'x-1' }, { Type: 'ACCPAY', Status: 'VOIDED', Contact: { ContactID: 'c-1' }, InvoiceNumber: 'INV-8' }];
  assert.equal(alreadyInXero(bill(), contact, inXero).InvoiceID, 'x-1');
  assert.equal(alreadyInXero(bill({ number: 'INV-8' }), contact, inXero), null);
});

test('bills run: a ready invoice is checked against Xero and only "would be entered" outside live mode; nothing is written', async () => {
  const { createRuns } = await import('../src/runs.mjs');
  const { openAudit } = await import('../src/audit.mjs');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dataDir = mkdtempSync(join(tmpdir(), 'books-'));
  const result = (number, over = {}) => ({ at: '2026-11-28T02:00:00Z', kind: 'invoice', store: 'prospect', supplier: { name: 'Made Up Foods' }, issuer: { name: 'Made Up Foods', abn: '11222333444' }, invoice: { number, totalCents: 16000 },
    decision: { action: 'enter-bill', ready: true }, bill: { ...bill({ number }), status: 'ready' }, ...over });
  const results = [result('INV-7'), result('INV-8'), result('INV-9', { bill: { ...bill({ number: 'INV-9', amountCents: 1 }), status: 'ready' } }), result('INV-10', { bill: { ...bill({ number: 'INV-10' }), status: 'held' }, decision: { action: 'ask-owner', ready: false } })];
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    const first = ['1', null].includes(new URL(url).searchParams.get('page'));
    if (String(url).includes('/Contacts')) return Response.json({ Contacts: first ? [contact] : [] });
    if (String(url).includes('/Invoices')) return Response.json({ Invoices: first ? [{ Type: 'ACCPAY', Status: 'AUTHORISED', Contact: { ContactID: 'c-1' }, InvoiceNumber: 'INV-8', InvoiceID: 'x-8' }] : [] });
    return Response.json({});
  };
  const xero = { status: () => ({ readOnly: true }), linkFor: (store) => ({ store, tenantId: 't-1', expected: { legalName: 'Made Up Pty Ltd', abn: '11111111111' }, getAccessToken: async () => 'token' }) };
  const audit = openAudit();
  const runs = createRuns({ env: { BOOKS_DATA_DIR: dataDir }, xero, invoiceStore: { list: () => results }, audit, settings: { mode: 'test', paused: false, pausedStores: [] }, fetcher });
  const out = await runs.bills.runOnce();
  assert.deepEqual({ entered: out.entered, wouldEnter: out.wouldEnter, inXero: out.inXero, cannot: out.cannot, failed: out.failed }, { entered: 0, wouldEnter: 1, inXero: 1, cannot: 1, failed: null });
  assert.ok(calls.length > 0 && calls.every((c) => c.startsWith('GET ')), 'look-only');
  const list = await runs.billsEntered();
  assert.deepEqual(list.map((b) => [b.number, b.state]).sort(), [['INV-7', 'would-enter'], ['INV-8', 'in-xero'], ['INV-9', 'cannot']]);
  assert.match(list.find((b) => b.number === 'INV-9').why, /add up to/);
  assert.match(runs.status().at(-1).detail, /1 would be entered once writing is on, 1 already in Xero, 1 could not be built/);
  // A second run does not look at the one already in Xero again, and still writes nothing.
  const again = await runs.bills.runOnce();
  assert.equal(again.inXero, 0);
});

test('bills run: in live mode with a write link the proven bill is posted once as a draft to the verified organisation, and never to another', async () => {
  const { createRuns } = await import('../src/runs.mjs');
  const { openAudit } = await import('../src/audit.mjs');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const results = [{ at: '2026-11-28T02:00:00Z', kind: 'invoice', store: 'prospect', supplier: { name: 'Made Up Foods' }, issuer: { name: 'Made Up Foods', abn: '11222333444' }, invoice: { number: 'INV-7', totalCents: 16000 }, decision: { action: 'enter-bill', ready: true }, bill: { ...bill(), status: 'ready' } }];
  const make = (orgAbn) => {
    const posts = [];
    const fetcher = async (url, init = {}) => {
      const path = new URL(url).pathname;
      if ((init.method ?? 'GET') === 'POST') { posts.push({ path, body: JSON.parse(init.body) }); return Response.json({ Invoices: [{ InvoiceID: 'new-1', Status: 'DRAFT' }] }); }
      if (path === '/connections') return Response.json([{ tenantId: 't-1' }]);
      if (path.endsWith('/Organisation')) return Response.json({ Organisations: [{ LegalName: 'Made Up Pty Ltd', TaxNumber: orgAbn }] });
      const first = ['1', null].includes(new URL(url).searchParams.get('page'));
      if (path.endsWith('/Contacts')) return Response.json({ Contacts: first ? [contact] : [] });
      return Response.json({ Invoices: [] });
    };
    const xero = { status: () => ({ readOnly: false }), linkFor: (store) => ({ store, tenantId: 't-1', expected: { legalName: 'Made Up Pty Ltd', abn: '11111111111' }, getAccessToken: async () => 'token' }) };
    const runs = createRuns({ env: { BOOKS_DATA_DIR: mkdtempSync(join(tmpdir(), 'books-')) }, xero, invoiceStore: { list: () => results }, audit: openAudit(), settings: { mode: 'live', paused: false, pausedStores: [] }, fetcher });
    return { runs, posts };
  };
  const right = make('11111111111');
  assert.equal((await right.runs.bills.runOnce()).entered, 1);
  assert.equal(right.posts.length, 1);
  assert.equal(right.posts[0].path, '/api.xro/2.0/Invoices');
  assert.equal(right.posts[0].body.Invoices[0].Status, 'DRAFT');
  assert.equal(right.posts[0].body.Invoices[0].InvoiceNumber, 'INV-7');
  assert.equal((await right.runs.bills.runOnce()).entered, 0, 'not entered twice');
  assert.equal(right.posts.length, 1);

  const wrong = make('99999999999');
  const out = await wrong.runs.bills.runOnce();
  assert.equal(out.entered, 0);
  assert.equal(out.wouldEnter, 1);
  assert.equal(wrong.posts.length, 0);
});
