// Matches a reading of a supplier document to the supplier, the store and the Workforce order, and shapes it
// for checkInvoice in invoice-checks.mjs. Pure functions, no network.
// Nothing an invoice or email says about itself is trusted: the supplier comes from the ABN and the sender
// address Stax already holds, the agreed prices from the catalogue, the bank details from the confirmed payee list.

import { TO_OWNER } from './invoice-checks.mjs';
import { isBillingService, lookUp } from './invoice-reader-register.mjs';

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const words = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const FREE_MAIL = new Set(['gmail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'yahoo.com.au', 'icloud.com', 'bigpond.com', 'bigpond.net.au', 'optusnet.com.au', 'internode.on.net', 'adam.com.au']);
const domainOf = (email) => String(email ?? '').toLowerCase().split('@')[1] ?? '';
const flag = (code, message, extra = {}) => ({ code, to: TO_OWNER, message, ...extra });
const EXTRA = /\b(freight|delivery (fee|charge)|cartage|fuel (levy|surcharge)|surcharge|levy|pallet (fee|hire)|minimum order fee|handling)\b/i;
const STORE_NAMES = { prospect: 'Prospect', grove: 'Golden Grove' };
const STORES = { prospect: /\bprospect\b/i, grove: /\bgolden\s*grove\b|\bgrove\b/i };

/** Words in an email that say a supplier's bank details are new or changed. Works without the reader. */
export function mentionsBankChange(text) {
  const t = String(text ?? '');
  return /\b(new|chang\w*|updat\w*|different|revised|amend\w*|switch\w*|moved)\b[^.\n]{0,60}\b(bank(ing)?|bsb|account (details|number|no)|payment details|remittance details)\b/i.test(t) ||
    /\b(bank(ing)?|bsb|account|payment) details\b[^.\n]{0,60}\b(have|has|are|is|will)\b[^.\n]{0,20}\b(chang\w*|updat\w*|new|different|revised|amend\w*)\b/i.test(t);
}

/**
 * Who sent this. ABN first, then the sender address, then the sender's own domain, then the printed name.
 * @returns {{ supplier: object|null, how: string|null, flags: Array }}
 */
export function matchSupplier(reading, sender, suppliers) {
  const list = Object.entries(suppliers ?? {}).map(([id, s]) => ({ id, ...s })).filter((s) => s.active !== false);
  const from = String(sender ?? '').toLowerCase(), fromDomain = domainOf(from);
  const emailsOf = (s) => (s.emails ?? []).map((e) => String(e).toLowerCase());
  const byAbn = reading.supplierAbn ? list.filter((s) => s.abn && norm(s.abn) === reading.supplierAbn) : [];
  const byAddress = from ? list.filter((s) => emailsOf(s).includes(from)) : [];
  const byDomain = fromDomain && !FREE_MAIL.has(fromDomain) ? list.filter((s) => emailsOf(s).some((e) => domainOf(e) === fromDomain)) : [];
  const name = norm(reading.supplierName);
  const byName = name.length >= 4 ? list.filter((s) => { const n = norm(s.name); return n.length >= 4 && (n.includes(name) || name.includes(n)); }) : [];
  const flags = [];
  const one = (a) => (a.length === 1 ? a[0] : null);
  const supplier = one(byAbn) ?? one(byAddress) ?? one(byDomain) ?? one(byName);
  if (!supplier) return { supplier: null, how: null, flags };
  const how = one(byAbn) ? 'abn' : one(byAddress) ? 'sender' : one(byDomain) ? 'sender-domain' : 'name';
  const senderKnown = byAddress.some((s) => s.id === supplier.id) || byDomain.some((s) => s.id === supplier.id);
  const senderIsOther = [...byAddress, ...byDomain].find((s) => s.id !== supplier.id);
  // Workforce often holds no ABN for a supplier, so the match is by name. The register can still vouch for it: the ABN
  // printed on the document belongs to the same business the name matched.
  const vouched = how === 'abn' || (() => { const a = lookUp({ abn: reading.supplierAbn }), n = lookUp({ name: supplier.name }); return Boolean(a && a.by === 'abn' && n && n.entry.key === a.entry.key); })();
  if (senderIsOther) flags.push(flag('sender-mismatch', `The invoice is from ${supplier.name} but it was emailed from an address Stax holds for ${senderIsOther.name}.`));
  // Matched by the ABN printed on the document and sent through a billing service (Xero, MYOB, Fresho, Ordermentum):
  // the address says nothing about who it is from, so it is not a worry. Payment only ever uses the confirmed payee list.
  else if (!senderKnown && !(vouched && isBillingService(from))) flags.push(flag('new-sender', `${supplier.name}'s invoice came from ${from || 'an unknown address'}, which is not an address Stax holds for them.`));
  if (reading.supplierAbn && supplier.abn && norm(supplier.abn) !== reading.supplierAbn) {
    flags.push(flag('abn-mismatch', `The ABN on this invoice is not the ABN Stax holds for ${supplier.name}.`));
  }
  return { supplier, how, flags };
}

/** Which store the document is for: the supplier's account reference, then the delivery address, then the bill-to. */
export function matchStore(reading, supplier) {
  const account = norm(reading.customerAccount);
  if (account && supplier?.accounts) {
    const hits = Object.entries(supplier.accounts).filter(([, ref]) => ref && norm(ref) === account).map(([store]) => store);
    if (hits.length === 1) return hits[0];
  }
  for (const where of [reading.deliverTo, reading.billTo]) {
    const hits = Object.entries(STORES).filter(([, re]) => re.test(where ?? '')).map(([store]) => store);
    if (hits.length === 1) return hits[0];
  }
  return null;
}

/** GST basis the invoice lines are printed in: 'inc' or 'ex'. */
export function lineBasis(reading) {
  if (reading.pricesIncludeGst === true) return 'inc';
  if (reading.pricesIncludeGst === false) return 'ex';
  const sum = reading.lines.reduce((t, l) => t + (l.lineCents ?? 0), 0), gst = reading.gstCents ?? 0;
  return gst > 0 && Math.abs(sum - reading.totalCents) <= 1 ? 'inc' : 'ex';
}

/** The supplier's catalogue as { [productId]: { unitCents } } in the same GST basis as the invoice lines. */
export function catalogueFor(supplier, basis) {
  const out = {};
  for (const p of supplier?.products ?? []) {
    let cents = Number.isSafeInteger(p.unitCents) ? p.unitCents : 0;
    if (p.taxMethod === 'gst-inclusive' && basis === 'ex') cents = Math.round(cents / 1.1);
    if (p.taxMethod === 'gst-exclusive' && basis === 'inc') cents = Math.round(cents * 1.1);
    out[p.id] = { unitCents: cents, name: p.name };
  }
  return out;
}

/**
 * Price movements against what the same supplier last invoiced for the same product, for when the price list cannot be
 * trusted. These are for the owner's price watch only: a supplier putting a price up is not a mistake on the invoice.
 * @param {Array} lines matched lines  @param {object} last { [sku]: { unitCents, basis, number, date } }
 */
export function changesSinceLastInvoice({ lines, supplier, basis, last = {}, toleranceCents = 0 }) {
  const out = [];
  for (const l of lines) {
    const was = last[l.sku];
    if (!l.listed || l.unitCents == null || !was || !(was.unitCents > 0)) continue;
    const taxed = supplier?.products?.find((p) => p.id === l.sku)?.taxMethod !== 'gst-free';
    let from = was.unitCents;
    if (taxed && was.basis === 'inc' && basis === 'ex') from = Math.round(from / 1.1);
    if (taxed && was.basis === 'ex' && basis === 'inc') from = Math.round(from * 1.1);
    if (Math.abs(l.unitCents - from) <= toleranceCents) continue;
    out.push({ sku: l.sku, name: l.description, direction: l.unitCents > from ? 'up' : 'down', fromCents: from, toCents: l.unitCents,
      percent: Math.round(((l.unitCents - from) / from) * 1000) / 10, against: 'last-invoice', lastInvoice: was.number ?? null });
  }
  return out;
}

const WEIGHT_UNIT = /^(kg|kgs|kilo|kilos|kilogram|kilograms)$/i;

/**
 * Kilos in one order unit of a product, from what Workforce says about it: 1 when it is ordered by the kilo, otherwise
 * a weight in its unit or name ("Bag 10kg", "6 x 2kg"). null when Workforce does not say, and then nothing is assumed.
 */
export function kilosPerUnit(product) {
  if (!product) return null;
  if (WEIGHT_UNIT.test(String(product.unit ?? '').trim())) return 1;
  const text = `${product.unit ?? ''} ${product.name ?? ''}`;
  const packs = /(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*kg\b/i.exec(text);
  if (packs) return Number(packs[1]) * Number(packs[2]);
  const one = /(\d+(?:\.\d+)?)\s*kg\b/i.exec(text);
  return one && Number(one[1]) > 0 ? Number(one[1]) : null;
}

/** Give every invoice line the catalogue product it is, by the supplier's code first and the name second. */
export function matchLines(reading, supplier) {
  const products = (supplier?.products ?? []);
  const byCode = new Map(), byName = new Map();
  for (const p of products) {
    if (p.code && !byCode.has(norm(p.code))) byCode.set(norm(p.code), p);
    const n = words(p.name); if (n) byName.set(n, byName.has(n) ? null : p); // a name shared by two products matches neither
  }
  return reading.lines.map((l, i) => {
    // Some suppliers print their code in brackets at the end of the description: "KRAFT NAPKIN 6000/CTN (NAPXPRESSN)".
    const tail = /\(([A-Za-z0-9][A-Za-z0-9-]{2,})\)\s*$/.exec(String(l.description ?? ''));
    const bare = tail ? String(l.description).slice(0, tail.index) : null;
    const product = (l.code && byCode.get(norm(l.code))) || (tail && byCode.get(norm(tail[1]))) || byName.get(words(l.description)) || (bare && byName.get(words(bare))) || null;
    const extra = !product && EXTRA.test(l.description);
    const sku = product ? product.id : extra ? `EXTRA:${words(l.description).replace(/ /g, '-')}` : `UNLISTED:${norm(l.code) || norm(l.description) || i + 1}`;
    // Unit prices printed to a fraction of a cent (per kilo, per each): the line is checked here with the exact figure.
    const times = (n) => l.unitPrice != null && n != null && Math.abs(Math.round(n * Number(l.unitPrice) * 100) - l.lineCents) <= 1;
    // Billed by weight (meat, chicken, loose produce): the quantity is kilos, or a weight column carries the kilos and the
    // price is per kilo. Either way the billed quantity cannot be compared with an order made in cartons.
    const perKilo = l.weightKg != null && !times(l.qty) && times(l.weightKg);
    const byWeight = !extra && (perKilo || WEIGHT_UNIT.test(String(l.unit ?? '').trim()));
    return { sku, description: l.description || l.code || sku, qty: l.qty, unitCents: l.unitCents, lineCents: l.lineCents, unit: l.unit, code: l.code, listed: Boolean(product), extra,
      sumChecked: times(l.qty) || perKilo, byWeight, ...(l.weightKg != null ? { weightKg: l.weightKg } : {}),
      ...(byWeight ? { billedKg: perKilo ? l.weightKg : l.qty, kgPerUnit: kilosPerUnit(product) } : {}) };
  });
}

const dayGap = (a, b) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000;

/**
 * The Workforce order this invoice is for. A printed order reference wins; otherwise the order from the same
 * supplier and store, within a week of the invoice date, that shares the most products.
 * @returns {{ order: object|null, flags: Array }}
 */
export function matchOrder({ reading, supplier, store, lines, orders = [], usedOrderIds = new Set(), windowDays = 7 }) {
  const mine = orders.filter((o) => o.supplierId === supplier.id && (!store || o.store === store) && !usedOrderIds.has(o.id));
  const ref = norm(reading.orderReference);
  if (ref) {
    const byRef = mine.filter((o) => norm(o.id) === ref || (o.reference && norm(o.reference) === ref));
    if (byRef.length === 1) return { order: byRef[0], flags: [] };
  }
  const skus = lines.filter((l) => l.listed).map((l) => l.sku);
  const scored = mine.filter((o) => reading.date && o.date && dayGap(o.date, reading.date) <= windowDays).map((o) => {
    const on = new Set(o.lines.map((l) => l.sku));
    return { order: o, share: skus.length ? skus.filter((s) => on.has(s)).length / skus.length : 0, gap: dayGap(o.date, reading.date) };
  }).filter((s) => s.share >= 0.5).sort((a, b) => b.share - a.share || a.gap - b.gap);
  if (!scored.length) return { order: null, flags: [] };
  if (scored[1] && scored[1].share === scored[0].share && scored[1].gap === scored[0].gap) {
    return { order: null, flags: [flag('order-unclear', 'Two Workforce orders fit this invoice equally well.')] };
  }
  return { order: scored[0].order, flags: [] };
}

/**
 * Everything checkInvoice needs for one reading.
 * @param {object} input { reading, sender, emailText, mailboxStore, books: { suppliers, orders, knownInvoices, usedOrderIds, limits } }
 *   mailboxStore is the store whose mailbox the email arrived in. It decides the store; the invoice is cross-checked against it.
 * @returns {{ invoice, context, supplier, how, store, order, lines, flags }}
 */
export function prepareInvoice({ reading, sender, emailText = '', mailboxStore = null, books }) {
  const { supplier, how, flags } = matchSupplier(reading, sender, books.suppliers);
  // Some suppliers print "new bank details" on every invoice and email for a year or more. When the details printed on
  // this invoice are exactly the ones on the confirmed payee list, that notice is old news: nothing has changed since
  // Zaynn confirmed them, and payment only ever goes to the confirmed list. Anything else still freezes the supplier.
  const digits = (v) => String(v ?? '').replace(/\D/g, '');
  // A business that is not in Workforce can still be a confirmed payee, held under its ABN.
  const byAbn = !supplier && reading.supplierAbn ? books.payeesByAbn?.[reading.supplierAbn] : null;
  const printed = reading.bank, onFile = supplier?.confirmed === true ? supplier.bank : byAbn?.confirmed === true ? byAbn.bank : null;
  const standingNotice = Boolean(printed?.bsb && printed?.accountNumber && onFile?.bsb && onFile?.accountNumber
    && digits(printed.bsb) === digits(onFile.bsb) && digits(printed.accountNumber) === digits(onFile.accountNumber));
  if ((reading.mentionsBankChange || mentionsBankChange(emailText)) && !standingNotice) {
    flags.push(flag('bank-change-notice', `${supplier?.name ?? 'The sender'} says their bank details have changed. Nothing is changed and payments to them are frozen until you confirm by phone.`, { freezeSupplier: true }));
  }
  if (reading.confidence === 'unsure' && reading.readable) flags.push(flag('check-reading', 'Parts of this invoice were hard to read. Check it against the original before it is paid.'));
  const lines = supplier ? matchLines(reading, supplier) : reading.lines.map((l, i) => ({ sku: `UNLISTED:${i + 1}`, description: l.description, qty: l.qty, unitCents: l.unitCents, lineCents: l.lineCents, listed: false, extra: false, sumChecked: false }));
  const printedStore = supplier ? matchStore(reading, supplier) : null;
  let store = mailboxStore ?? printedStore;
  if (mailboxStore && printedStore && printedStore !== mailboxStore) {
    flags.push(flag('store-mismatch', `This invoice arrived in the ${STORE_NAMES[mailboxStore]} mailbox but is made out to ${STORE_NAMES[printedStore]}.`));
  }
  let order = null;
  if (supplier) {
    const found = matchOrder({ reading, supplier, store, lines, orders: books.orders, usedOrderIds: books.usedOrderIds });
    order = found.order; flags.push(...found.flags);
    if (!store && order) store = order.store;
    if (!store) flags.push(flag('store-unknown', 'Could not tell which store this invoice is for.'));
  }
  // Weighed products: how many kilos the order (or the delivery check) comes to, so the checker can query a supplier
  // who bills more than the allowed kilos over it (limits.weightOverKg, 5 kg unless set).
  for (const l of lines) {
    if (!l.byWeight || !order) continue;
    const want = order.lines.find((o) => o.sku === l.sku);
    if (want && l.kgPerUnit != null) l.orderedKg = Math.round((want.received ?? want.qty) * l.kgPerUnit * 1000) / 1000;
  }
  const basis = lineBasis(reading);
  const catalogueTrusted = books.catalogueTrusted === true;
  const invoice = { supplierId: supplier?.id ?? null, number: reading.number, date: reading.date, dueDate: reading.dueDate, store,
    totalCents: reading.totalCents, gstCents: reading.gstCents ?? 0, readable: reading.readable,
    lines: lines.map(({ sku, description, qty, unitCents, lineCents, sumChecked, extra, byWeight, billedKg, orderedKg }) => ({ sku, description, qty, unitCents, lineCents, ...(sumChecked ? { sumChecked: true } : {}), ...(extra ? { extra: true } : {}),
      ...(byWeight ? { byWeight: true, billedKg: billedKg ?? null, orderedKg: orderedKg ?? null } : {}) })),
    bank: reading.bank?.bsb && reading.bank?.accountNumber ? { bsb: reading.bank.bsb, accountNumber: reading.bank.accountNumber } : null };
  const context = { supplier: supplier ? { id: supplier.id, name: supplier.name, confirmed: supplier.confirmed === true, bank: supplier.bank ?? null } : null,
    order: order ? { store: order.store, lines: order.lines.map((l) => ({ sku: l.sku, qty: l.qty, ...(l.received != null ? { received: l.received } : {}) })) } : null,
    // The Workforce price list is only an agreed price once Zaynn says it is right (books.catalogueTrusted). Until then
    // nothing is compared with it, so a wrong list price can never hold a bill or send a supplier an email about price.
    catalogue: catalogueTrusted ? catalogueFor(supplier, basis) : {}, knownInvoices: books.knownInvoices ?? [], limits: books.limits ?? {},
    // What this supplier last invoiced for each item, in the same GST basis as this invoice (another basis cannot be compared, so it is left out).
    boughtBefore: Object.fromEntries(Object.entries(books.lastPrices?.[supplier?.id] ?? {}).filter(([, p]) => p?.basis === basis && p.unitCents > 0).map(([sku, p]) => [sku, { unitCents: p.unitCents }])) };
  return { invoice, context, supplier, how, store, order, lines, basis, flags, catalogueTrusted, standingNotice };
}
