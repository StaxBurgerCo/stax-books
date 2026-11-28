// Turns the Workforce supplier catalogue and orders (the workspace state of StaxBurgerCo/stax) into the shapes
// the invoice matcher uses. Read-only: it takes a copy of the state and returns new objects.
// Bank details and "confirmed" never come from Workforce. They come from Books' own confirmed payee list.

const addresses = (s) => [...new Set((Array.isArray(s.emails) ? s.emails : String(s.email ?? '').split(/[,;\n]+/)).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
const cents = (dollars) => (Number.isFinite(dollars) && dollars > 0 ? Math.round(dollars * 100) : 0);

/**
 * @param {object} state   Workforce workspace state: { suppliers: { [id]: {...} }, orders: [...] }
 * @param {object} payees  Books' confirmed payee list: { [supplierId]: { confirmed, bank: { bsb, accountNumber } } }
 * @returns {{ suppliers: object, orders: Array }}
 */
export function fromWorkforce(state, payees = {}) {
  const suppliers = {};
  for (const [id, s] of Object.entries(state?.suppliers ?? {})) {
    suppliers[id] = { id, name: s.name, abn: s.abn || null, emails: addresses(s), accounts: { ...(s.accounts ?? {}) }, active: s.active !== false,
      confirmed: payees[id]?.confirmed === true, bank: payees[id]?.bank ?? null,
      // An inactive product stays matchable: an invoice can still bill something that was ordered before it was retired.
      products: (s.products ?? []).map((p) => ({ id: p.id, code: p.code || p.sku || '', name: p.name, unit: p.unit ?? '', unitCents: cents(p.price), taxMethod: p.taxMethod ?? 'unknown', priceConfirmed: p.priceBasis === 'order-unit' })) };
  }
  const orders = (state?.orders ?? []).filter((o) => o.status !== 'draft').map((o) => {
    const review = o.deliveryReview?.lines ?? null;
    return { id: o.id, supplierId: o.supplier, store: o.site, date: o.delivery, reference: o.reference ?? null,
      lines: o.lines.filter((l) => l.qty > 0).map((l) => {
        const got = review?.find((r) => r.productId === l.productId);
        return { sku: l.productId, qty: l.qty, ...(got ? { received: got.receivedQty } : {}) };
      }) };
  });
  return { suppliers, orders };
}
