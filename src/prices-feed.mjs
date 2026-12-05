// What each supplier last invoiced for each item, for Workforce (owner, 5 Dec 2026: "make it so that invoice pricing
// keeps updated in Workforce Ordering, as well as telling me if there are changes").
// Built only from invoices Books has read and could add up: a line counts when quantity x unit price is its line
// amount, the invoice was read clearly, and it is not freight or another extra. Nothing is estimated.
// Look-only. It carries supplier and product names, codes and prices; no bank details, nothing about people.
// Contract: Workforce reads this in server/books-prices.mjs of StaxBurgerCo/stax. Change both sides or neither.

export const PRICES_FEED_SCHEMA = 'stax-books-invoice-prices', PRICES_FEED_VERSION = 1;
const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

/**
 * @param {Array} invoiceResults  from the invoice store (any order)
 * @returns {{ schema, version, currency, generatedAt, suppliers: Array<{ id, name, items: Array<{ productId, code,
 *   description, unitCents, basis: 'ex'|'inc', qty, byWeight, invoice: { number, date, store } }> }> }}
 *   productId is the Workforce product the line was matched to, or null for an item that is not on the order list.
 */
export function pricesFeed(invoiceResults = [], { now = Date.now() } = {}) {
  const by = new Map();
  for (const r of invoiceResults) {
    const bill = r?.bill;
    if (r?.kind !== 'invoice' || !bill?.supplierId || !/^\d{4}-\d{2}-\d{2}$/.test(String(bill.date ?? ''))) continue;
    // A hard-to-read invoice, or one whose lines did not add up, is never a price.
    if ((r.flags ?? []).some((f) => f?.code === 'check-reading') || (bill.heldFor ?? []).includes('line-sum')) continue;
    if (!by.has(bill.supplierId)) by.set(bill.supplierId, { id: bill.supplierId, name: text(r.supplier?.name ?? bill.supplierName ?? '', 150), items: new Map() });
    const items = by.get(bill.supplierId).items;
    (bill.lines ?? []).forEach((l, i) => {
      if (!l?.sku || /^EXTRA:/.test(l.sku) || !Number.isSafeInteger(l.unitCents) || l.unitCents <= 0 || !(l.qty > 0) || !Number.isSafeInteger(l.lineCents)) return;
      if (Math.round(l.lineCents / l.qty) !== l.unitCents) return; // a discounted or part-cent line is not a clean unit price
      const had = items.get(l.sku);
      if (had && (had.invoice.date > bill.date || (had.invoice.date === bill.date && (had.seen ?? 0) >= (r.id ?? 0)))) return;
      const read = r.invoice?.lines?.[i]?.sku === l.sku ? r.invoice.lines[i] : (r.invoice?.lines ?? []).find((x) => x.sku === l.sku);
      const unlisted = /^UNLISTED:/.test(l.sku);
      // Suppliers such as Nupak print their code in brackets after the description.
      const tail = /\(([A-Za-z0-9][A-Za-z0-9-]{2,})\)\s*$/.exec(String(l.description ?? ''));
      items.set(l.sku, { seen: r.id ?? 0, productId: unlisted ? null : text(l.sku, 100), code: text(l.code ?? tail?.[1] ?? '', 200), description: text(l.description ?? '', 200),
        unitCents: l.unitCents, basis: bill.pricesIncludeGst ? 'inc' : 'ex', qty: l.qty, byWeight: read?.byWeight === true,
        invoice: { number: text(String(bill.number ?? ''), 100), date: bill.date, store: ['prospect', 'grove'].includes(bill.store) ? bill.store : null } });
    });
  }
  const suppliers = [...by.values()].map((s) => ({ id: s.id, name: s.name, items: [...s.items.values()].map(({ seen, ...item }) => item).sort((a, b) => a.description.localeCompare(b.description)).slice(0, 2000) }))
    .filter((s) => s.items.length).sort((a, b) => a.name.localeCompare(b.name));
  return { schema: PRICES_FEED_SCHEMA, version: PRICES_FEED_VERSION, currency: 'AUD', generatedAt: new Date(now).toISOString(), suppliers };
}
