import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pricesFeed } from '../src/prices-feed.mjs';
import { createBooksServer } from '../src/server.mjs';
import { hashPassword } from '../src/owner-access.mjs';

// Made-up suppliers, items, prices and secrets.
const line = (sku, description, qty, unitCents, extra = {}) => ({ sku, code: null, description, qty, unitCents, lineCents: qty * unitCents, ...extra });
const invoice = (id, number, date, lines, extra = {}) => ({ id, kind: 'invoice', store: 'prospect', supplier: { id: 'packer', name: 'Pretend Packaging' }, flags: [],
  invoice: { lines: lines.map((l) => ({ sku: l.sku, byWeight: l.byWeight === true })) },
  bill: { supplierId: 'packer', store: 'prospect', number, date, pricesIncludeGst: false, heldFor: [], lines: lines.map(({ byWeight, ...l }) => l) }, ...extra });

test('the newest clean invoiced price of each item, listed or not', () => {
  const results = [
    invoice(3, 'INV-3', '2026-12-01', [line('boxes', 'BURGER BOX CTN 500 (BOX-1)', 2, 7350), line('UNLISTED:newcup', 'NEW CUP CTN 1000 (CUP-9)', 1, 9900), line('EXTRA:freight', 'Freight', 1, 1500)]),
    invoice(1, 'INV-1', '2026-11-20', [line('boxes', 'BURGER BOX CTN 500 (BOX-1)', 1, 7000), line('wraps', 'WRAPS', 3, 4100)]),
    invoice(2, 'INV-2', '2026-11-25', [line('wraps', 'WRAPS', 4, 4200, { lineCents: 15000 })]), // discounted line: not a unit price
    invoice(4, 'INV-4', '2026-12-02', [line('boxes', 'BURGER BOX', 1, 9999)], { flags: [{ code: 'check-reading' }] }), // hard to read: ignored
    { id: 5, kind: 'unreadable', bill: null },
    { ...invoice(6, 'INV-6', '2026-12-03', [line('chicken', 'CHICKEN THIGH', 12, 1150, { byWeight: true })]), supplier: { id: 'meat', name: 'Made Up Meats' }, store: 'grove' },
  ];
  results[5].bill.supplierId = 'meat'; results[5].bill.store = 'grove';
  const feed = pricesFeed(results, { now: Date.parse('2026-12-05T00:00:00Z') });
  assert.equal(feed.schema, 'stax-books-invoice-prices');
  assert.deepEqual(feed.suppliers.map((s) => s.id), ['meat', 'packer']);
  const packer = feed.suppliers[1].items;
  assert.deepEqual(packer.map((i) => [i.productId, i.code, i.unitCents, i.invoice.number]), [['boxes', 'BOX-1', 7350, 'INV-3'], [null, 'CUP-9', 9900, 'INV-3'], ['wraps', '', 4100, 'INV-1']]);
  assert.deepEqual(feed.suppliers[0].items[0], { productId: 'chicken', code: '', description: 'CHICKEN THIGH', unitCents: 1150, basis: 'ex', qty: 12, byWeight: true, invoice: { number: 'INV-6', date: '2026-12-03', store: 'grove' } });
  assert.doesNotMatch(JSON.stringify(feed), /bank|bsb/i);
});

test('server: the prices feed opens only to the shared secret', async () => {
  const TOKEN = 't'.repeat(40), dir = mkdtempSync(join(tmpdir(), 'books-prices-'));
  const env = { BOOKS_TODAY: '2026-12-05', BOOKS_PUBLIC_URL: 'https://books.example', BOOKS_OWNER_PASSWORD_HASH: hashPassword('a made up owner password'), BOOKS_KEY: 'ab'.repeat(32), BOOKS_DATA_DIR: dir, BOOKS_WORKFORCE_FEED_TOKEN: TOKEN };
  const runs = { status: () => [], start: () => () => {}, invoiceResults: () => [invoice(1, 'INV-1', '2026-11-20', [line('boxes', 'BURGER BOX', 1, 7000)])] };
  const server = createBooksServer({ env, connections: { xero: null, mail: null }, runs });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/prices/feed`)).status, 401);
    assert.equal((await fetch(`${base}/api/prices/feed`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
    const feed = await (await fetch(`${base}/api/prices/feed`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(feed.suppliers[0].items[0].unitCents, 7000);
  } finally { server.close(); }
});
