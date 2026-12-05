import test from 'node:test';
import assert from 'node:assert/strict';
import { supplierHistory, settleFromHistory } from '../src/xero-history.mjs';

const contacts = [{ ContactID: 'c-f', Name: 'Sample Forest Foods Pty Ltd', TaxNumber: '11 222 333 444' }, { ContactID: 'c-g', Name: 'Sample Greens' }, { ContactID: 'c-n', Name: 'New Bloke', TaxNumber: '99888777666' }];
const bill = (id, number, date, total, status = 'PAID') => ({ Type: 'ACCPAY', Status: status, InvoiceNumber: number, DateString: `${date}T00:00:00`, Total: total, Contact: { ContactID: id, Name: contacts.find((c) => c.ContactID === id).Name } });
const bills = [...Array.from({ length: 7 }, (_, i) => bill('c-f', `OM-${i}`, `2026-0${i + 3}-10`, 500 + i * 50)), ...Array.from({ length: 6 }, (_, i) => bill('c-g', `I-${i}`, `2026-0${i + 4}-12`, 300)),
  bill('c-f', 'OM-90', '2026-11-28', 639, 'AUTHORISED'), bill('c-f', 'OM-91', '2026-11-29', 92, 'DRAFT'), bill('c-f', 'OM-OLD', '2025-01-01', 99999), bill('c-n', 'N-1', '2026-11-01', 80), bill('c-f', 'OM-V', '2026-11-01', 5, 'VOIDED')];
const history = supplierHistory({ bills, contacts, today: '2026-12-03' });
const held = (number, cents, reasons, over = {}) => ({ kind: 'invoice', store: 'prospect', issuer: { name: 'Sample Forest Foods', abn: '11222333444' }, invoice: { number, totalCents: cents }, decision: { action: 'ask-owner', reasons }, ...over });

test('supplier history: a year of approved bills per Xero contact, and every bill number Xero holds', () => {
  const forest = history.suppliers.find((s) => s.id === 'c-f');
  assert.deepEqual([forest.abn, forest.bills, forest.maxCents, forest.lastDate], ['11222333444', 8, 80000, '2026-11-28']);
  assert.deepEqual(history.bills['c-f|om91'], { status: 'DRAFT', totalCents: 9200, date: '2026-11-29' });
  assert.equal(history.bills['c-f|omv'], undefined);
});

test('settle from history: Books answers what Xero already proves, and raises only real differences', () => {
  assert.deepEqual(settleFromHistory(held('OM-90', 63900, ['unknown-supplier']), history), { state: 'in-xero', why: 'Already in Xero, approved.' });
  assert.equal(settleFromHistory(held('om 91', 9200, ['no-order']), history).why, 'Already in Xero, as a draft.');
  assert.deepEqual(settleFromHistory(held('OM-90', 70000, ['unknown-supplier']), history), { state: 'in-xero-differs', why: 'Xero has this bill approved for $639.00, but the invoice says $700.00.' });
  assert.equal(settleFromHistory(held('OM-NEW', 44500, ['unknown-supplier', 'new-sender']), history).state, 'regular');
  assert.match(settleFromHistory(held('OM-BIG', 250000, ['no-order']), history).why, /\$2,500\.00 is more than any of their 8 bills in Xero in the last year \(the largest was \$800\.00\)/);
  // Over the per-bill cap but no bigger than bills already approved for them: ordinary.
  assert.equal(settleFromHistory(held('OM-CAP', 79000, ['over-cap']), history).state, 'regular');
  // A reason history cannot speak to, a thin history, an unknown business, or another kind of document: not settled.
  assert.equal(settleFromHistory(held('OM-NEW', 44500, ['no-order', 'price-up']), history), null);
  assert.equal(settleFromHistory(held('N-2', 5000, ['unknown-supplier'], { issuer: { name: 'New Bloke', abn: '99888777666' } }), history), null);
  assert.equal(settleFromHistory(held('X-1', 5000, ['unknown-supplier'], { issuer: { name: 'Nobody Known', abn: '55555555555' } }), history), null);
  // By name only when no two ABNs can disagree; a printed ABN never matches a contact holding a different one.
  assert.equal(settleFromHistory(held('I-NEW', 29300, ['no-order'], { issuer: { name: 'Sample Greens' } }), history).state, 'regular');
  assert.equal(settleFromHistory(held('OM-NEW', 100, ['no-order'], { issuer: { name: 'Sample Forest Foods', abn: '55555555555' } }), history), null);
  assert.equal(settleFromHistory({ ...held('OM-90', 63900, []), kind: 'statement' }, history), null);
  assert.equal(settleFromHistory(held('OM-90', 63900, []), null), null);
});

test('history note: a question Books could not settle says what Xero holds about the supplier', async () => {
  const { historyNote } = await import('../src/xero-history.mjs');
  assert.equal(historyNote(held('N-2', 5000, ['unknown-supplier'], { issuer: { name: 'New Bloke', abn: '99888777666' } }), history), 'Xero has 1 approved bill from them in the last year, the largest $80.00.');
  assert.equal(historyNote(held('X-1', 5000, ['unknown-supplier'], { issuer: { name: 'Nobody Known', abn: '55555555555' } }), history), 'Xero has no bills from them or payments to them at this store in the last year.');
  assert.equal(historyNote(held('X-1', 5000, []), null), null);
});

test('supplier history: someone paid straight from the bank each month is known, with no bill in Xero', () => {
  const rent = Array.from({ length: 6 }, (_, i) => ({ Type: 'SPEND', Status: 'AUTHORISED', DateString: `2026-0${i + 4}-01T00:00:00`, Total: 7746.77, Contact: { ContactID: 'c-l', Name: 'Made Up Landlord Pty Ltd ATF Sample Family Trust' } }));
  const h = supplierHistory({ bills: [], contacts: [], moneyInAndOut: [...rent, { Type: 'RECEIVE', Status: 'AUTHORISED', DateString: '2026-05-01T00:00:00', Total: 9, Contact: { ContactID: 'c-l', Name: 'x' } }], today: '2026-12-03' });
  assert.deepEqual([h.suppliers[0].bills, h.suppliers[0].paid, h.suppliers[0].maxCents], [6, 6, 774677]);
  const r = held('2612777', 774677, ['unknown-supplier'], { issuer: { name: 'MADE UP LANDLORD PTY LTD ATF SAMPLE FAMILY TRUST' } });
  assert.deepEqual(settleFromHistory(r, h), { state: 'regular', why: 'A regular supplier in Xero (6 bills and bank payments in the last year, the largest $7,746.77), and this one is within that.' });
  assert.equal(settleFromHistory({ ...r, invoice: { number: '2612778', totalCents: 900000 } }, h).state, 'over-usual');
});

test('live snapshot: a held invoice Xero already answers is not put to the owner; a real difference is, with the figures', async () => {
  const { buildLiveSnapshot } = await import('../src/live-snapshot.mjs');
  const stored = (number, cents, reasons, over = {}) => ({ at: '2026-12-02T01:00:00Z', supplier: null, ...held(number, cents, reasons), decision: { action: 'ask-owner', ready: false, reasons, why: `Sample Forest Foods invoice ${number}: First invoice from a sender that is not a known supplier.` }, ...over });
  const invoiceResults = [stored('OM-90', 63900, ['unknown-supplier']), stored('OM-NEW', 44500, ['unknown-supplier']), stored('OM-BIG', 250000, ['no-order']), stored('OM-91', 10000, ['unknown-supplier']),
    stored('OM-BANK', 5000, ['unknown-supplier'], { decision: { action: 'ask-owner', urgent: true, reasons: ['unknown-supplier'], why: 'Bank details to confirm' } })];
  const snap = buildLiveSnapshot({ today: '2026-12-03', invoiceResults, deposits: { prospect: { history } } });
  assert.deepEqual(snap.holds.map((h) => [h.ref, h.kind]), [['OM-BANK', 'Bank details to confirm'],
    ['OM-BIG', 'Bigger than their usual bill'], ['OM-91', 'Total differs from Xero']]);
  assert.deepEqual(snap.stores.prospect.invoices, { paid: 0, queued: 2, held: 3 });
  assert.ok(snap.activity.some((a) => a.result === 'Already in Xero, approved.'));
  // Without the history nothing is settled: all five stay with the owner.
  assert.equal(buildLiveSnapshot({ today: '2026-12-03', invoiceResults }).holds.length, 5);
});

test('self-settling: a looser name, a number with extra parts, a document Books could not read, and a statement checked against Xero', () => {
  const day = (i) => `2026-11-${String(i).padStart(2, '0')}`;
  const b = (id, name, number, date, total, status = 'PAID', due = 0) => ({ Type: 'ACCPAY', Status: status, InvoiceNumber: number, DateString: `${date}T00:00:00`, Total: total, AmountDue: due, Contact: { ContactID: id, Name: name } });
  const xeroBills = [...Array.from({ length: 6 }, (_, i) => b('c-a', 'Sample Fresh Fine Foods Pty Ltd', `SF-${i}`, day(i + 1), 200 + i)), b('c-a', 'Sample Fresh Fine Foods Pty Ltd', 'INVC7-100', day(20), 855, 'AUTHORISED', 855),
    b('c-b', 'Made Up Plumbing', 'P-77', day(24), 430, 'DRAFT', 430), b('c-s', 'Sample Poultry', 'S-1', day(3), 100), b('c-s', 'Sample Poultry', 'S-2', day(10), 250, 'AUTHORISED', 250)];
  const h = supplierHistory({ bills: xeroBills, contacts: [], today: '2026-12-03' });
  const inv = (name, number, cents, reasons) => ({ kind: 'invoice', store: 'prospect', issuer: { name }, invoice: { number, totalCents: cents }, decision: { action: 'ask-owner', reasons } });
  // "Sample Fresh" on the invoice is "Sample Fresh Fine Foods Pty Ltd" in Xero; not on the payee list does not stop a regular bill.
  assert.equal(settleFromHistory(inv('Sample Fresh', 'SF-NEW', 20400, ['no-order', 'supplier-not-confirmed']), h).state, 'regular');
  assert.deepEqual(settleFromHistory(inv('Sample Fresh', 'INVC7-100 / 88678', 85500, ['new-sender']), h), { state: 'in-xero', why: 'Already in Xero, approved.' });
  // Unreadable: settled only when Xero has a bill from them around the day it arrived.
  const bad = (name, at, more = {}) => ({ kind: 'unreadable', store: 'prospect', at, issuer: { name }, decision: { action: 'ask-owner', reasons: ['unreadable'] }, ...more });
  assert.deepEqual(settleFromHistory(bad('Made Up Plumbing', '2026-11-26T02:00:00Z'), h), { state: 'in-xero', why: 'Could not read this document, but Xero has their bill P-77 dated 2026-11-24 for $430.00.' });
  assert.equal(settleFromHistory(bad('Made Up Plumbing', '2026-10-01T02:00:00Z'), h), null);
  assert.equal(settleFromHistory(bad('Sample Poultry', '2026-11-30T02:00:00Z', { documentType: 'statement' }), h).why, 'Could not read their statement. Xero shows 1 unpaid bill from them, $250.00.');
  // A statement: every invoice on it is looked up in Xero.
  const st = (entries) => ({ kind: 'statement', store: 'prospect', supplier: { name: 'Sample Poultry' }, statement: { entries } });
  const row = (reference, amountCents, kind = 'invoice') => ({ kind, reference, amountCents, date: day(5) });
  assert.deepEqual(settleFromHistory(st([row('S-1', 10000), row('S-2', 25000), row('PMT', 10000, 'payment')]), h), { state: 'statement-agrees', why: 'Statement agrees with Xero: 2 invoices, 1 paid, 1 owing $250.00.' });
  assert.deepEqual(settleFromHistory(st([row('S-1', 10000), row('S-9', 4000), row('S-2', 26000)]), h),
    { state: 'statement-differs', why: '1 invoice on their statement is not in Xero (S-9, $40.00). 1 has a different amount in Xero (S-2: statement $260.00, Xero $250.00).' });
  assert.equal(settleFromHistory(st([row('PMT', 10000, 'payment')]), h), null);
});

test('a right bill that waits only on the payee list is settled when Xero knows the supplier as a regular', () => {
  const waiting = (number, cents, over = {}) => ({ ...held(number, cents, null), decision: { action: 'enter-service-bill', ready: false, waitingOn: 'They are not on the confirmed payee list yet.', ...over } });
  assert.equal(settleFromHistory(waiting('OM-OIL', 60000), history).state, 'regular');
  assert.equal(settleFromHistory(waiting('OM-OIL', 250000), history).state, 'over-usual');
  // Waiting on something else, or a supplier with a thin history: still held.
  assert.equal(settleFromHistory(waiting('OM-OIL', 60000, { waitingOn: 'It has not been read as a statement yet.' }), history), null);
  assert.equal(settleFromHistory({ ...waiting('N-9', 5000), issuer: { name: 'New Bloke', abn: '99888777666' } }, history), null);
});

test('one business entered twice in Xero has one history, and a bill still waiting on the payee list says why', async () => {
  const { payeeWaitNote } = await import('../src/xero-history.mjs');
  const twice = [{ ContactID: 'o-1', Name: 'Sample Oil SA' }, { ContactID: 'o-2', Name: 'Sample Oil' }, { ContactID: 'x-1', Name: 'Sample Rival', TaxNumber: '11111111111' }];
  const b = (id, n, total) => ({ Type: 'ACCPAY', Status: 'PAID', InvoiceNumber: n, DateString: '2026-10-10T00:00:00', Total: total, Contact: { ContactID: id, Name: twice.find((c) => c.ContactID === id).Name } });
  const h = supplierHistory({ bills: [...Array.from({ length: 4 }, (_, i) => b('o-1', `A-${i}`, 1400)), ...Array.from({ length: 3 }, (_, i) => b('o-2', `B-${i}`, 1500)), b('x-1', 'R-1', 50)], contacts: twice, today: '2026-12-03' });
  const waiting = (name, cents, abn) => ({ kind: 'invoice', store: 'prospect', issuer: { name, ...(abn ? { abn } : {}) }, invoice: { number: 'NEW-1', totalCents: cents }, decision: { action: 'enter-service-bill', ready: false, waitingOn: 'They are not on the confirmed payee list yet.' } });
  assert.equal(settleFromHistory(waiting('Sample Oil SA Pty Ltd', 143120), h).state, 'regular');
  assert.equal(payeeWaitNote(waiting('Sample Oil SA Pty Ltd', 143120), h), null);
  assert.equal(payeeWaitNote(waiting('Sample Rival', 4000), h), 'Xero has only 1 approved bill from them at this store in the last year.');
  assert.equal(payeeWaitNote(waiting('Sample Rival', 4000, '22222222222'), h), "Xero's contact Sample Rival holds a different ABN from the one printed on this invoice.");
  assert.equal(payeeWaitNote(waiting('Nobody Here', 4000), h), 'Xero has no contact by this name or ABN at this store.');
});
