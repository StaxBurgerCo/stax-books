// Books beside what is really in Xero. All made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { supplierHistory } from '../src/xero-history.mjs';
import { booksAgainstXero } from '../src/books-against-xero.mjs';

const contacts = [{ ContactID: 'c-1', Name: 'Sample Greens' }];
const xb = (number, date, total, tax, lines, status = 'AUTHORISED') => ({ Type: 'ACCPAY', Status: status, InvoiceNumber: number, DateString: `${date}T00:00:00`, Total: total, TotalTax: tax, LineAmountTypes: 'Exclusive', LineItems: lines.map(([AccountCode, LineAmount]) => ({ AccountCode, LineAmount })), Contact: { ContactID: 'c-1', Name: 'Sample Greens' } });
const history = supplierHistory({ today: '2026-12-05', contacts, bills: [xb('G-1', '2026-12-01', 110, 10, [['310', 100]]), xb('G-2', '2026-12-02', 220, 20, [['310', 200]]), xb('G-3', '2026-12-03', 55, 5, [['320', 50]]), xb('G-4', '2026-12-03', 33, 3, [['310', 30]])] });
const inv = (number, date, total, gst, lines, over = {}) => ({ kind: 'invoice', store: 'prospect', supplier: { id: 's1', name: 'Sample Greens' }, invoice: { number, date, totalCents: total, gstCents: gst },
  bill: { status: 'ready', pricesIncludeGst: false, lines: lines.map(([code, lineCents]) => ({ lineCents, account: { storeCodes: [code] } })) }, decision: { action: 'enter-bill', ready: true }, ...over });

test('each bill Books read is laid beside the one in Xero: total, GST, date and accounts', () => {
  const results = [inv('G-1', '2026-12-01', 11000, 1000, [['310', 10000]]), inv('G-1', '2026-12-01', 11000, 1000, [['310', 10000]]), // a second copy counts once
    inv('G-2', '2026-12-02', 22000, 2000, [['315', 20000]]), // another account
    inv('G-3', '2026-12-04', 5500, 500, [['320', 5000]]), // another date
    inv('G-4', '2026-12-03', 3400, 300, [['310', 3100]], { bill: { status: 'held', lines: [] }, decision: { action: 'ask-owner' } }), // another total, and Books was not ready
    inv('G-9', '2026-12-04', 100, 0, [['310', 100]]), inv('OLD-1', '2026-11-01', 100, 0, [['310', 100]]), { ...inv('G-1', '2026-12-01', 1, 0, []), store: 'grove' }];
  const out = booksAgainstXero({ results, history, store: 'prospect', from: '2026-11-23' });
  assert.deepEqual([out.compared, out.same, out.sameMoney, out.notInXero, out.booksCould, out.booksCouldNot, out.rate, out.moneyRate], [4, 1, 3, 1, 3, 1, 25, 75]);
  assert.deepEqual(out.differs.map((d) => [d.ref, d.differs.map((x) => x.field).join(), d.booksReady]), [['G-2', 'account', true], ['G-3', 'date', true], ['G-4', 'total', false]]);
  assert.deepEqual(out.differs[0].differs[0], { field: 'account', books: '315 $200.00', xero: '310 $200.00' });
  assert.deepEqual(booksAgainstXero({ results, history: null, store: 'prospect' }).compared, 0);
});
