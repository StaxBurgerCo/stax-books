// Checks a supplier invoice against what Stax expected. Pure functions, no network.
// The checker trusts only the order, the catalogue and the confirmed payee list.
// It never trusts what an invoice says about itself (bank details, "urgent" notes).

import { assertCents, formatCents } from './money.mjs';
import { normaliseBsb } from './aba.mjs';

/** Who an issue goes to. */
export const TO_SUPPLIER = 'supplier';
export const TO_OWNER = 'owner';

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

const percent = (from, to) => Math.round(((to - from) / from) * 1000) / 10;

function issue(code, to, message, extra = {}) {
  return { code, to, message, ...extra };
}

/**
 * @param {object} invoice { supplierId, number, date, store, totalCents, gstCents,
 *                           lines: [{ sku, description, qty, unitCents, lineCents, sumChecked?, extra?, byWeight?, billedKg?, orderedKg? }],
 *                           bank: { bsb, accountNumber } | null, readable: true }
 * @param {object} context { supplier: { id, name, confirmed, bank: { bsb, accountNumber } } | null,
 *                           order: { store, lines: [{ sku, qty, received? }] } | null,
 *                           catalogue: { [sku]: { unitCents } },
 *                           knownInvoices: [{ supplierId, number, date, totalCents }],
 *                           limits: { perBillCents, priceToleranceCents, extraChargeCents, weightOverKg } }
 * @returns {{ issues: Array, notes: Array, heldCents: number }}
 */
// A unit price can carry part cents (a carton price divided by its count). Whole cents print as money, the rest in full.
const each = (cents) => (Number.isInteger(cents) ? formatCents(cents) : '$' + (cents / 100).toFixed(4));

export function checkInvoice(invoice, context) {
  const { supplier, order, catalogue = {}, knownInvoices = [], limits = {}, boughtBefore = {} } = context;
  const issues = [];
  const notes = []; // things worth telling the owner that do not hold the bill
  const tolerance = limits.priceToleranceCents ?? 0;

  if (invoice.readable === false) {
    return { issues: [issue('unreadable', TO_OWNER, 'Could not read this invoice. Amounts are never guessed.')], notes: [], heldCents: 0 };
  }
  assertCents(invoice.totalCents, 'Invoice total');

  if (!supplier) {
    issues.push(issue('unknown-supplier', TO_OWNER, 'First invoice from a sender that is not a known supplier.'));
  } else if (!supplier.confirmed) {
    issues.push(issue('supplier-not-confirmed', TO_OWNER, `${supplier.name} is not on the confirmed payee list yet.`));
  }

  // Bank details on the invoice that differ from the confirmed ones: always the owner, always a freeze.
  if (supplier?.bank && invoice.bank?.bsb && invoice.bank?.accountNumber) {
    let same = false;
    try {
      same = normaliseBsb(invoice.bank.bsb) === normaliseBsb(supplier.bank.bsb) &&
        norm(invoice.bank.accountNumber) === norm(supplier.bank.accountNumber);
    } catch { same = false; }
    if (!same) {
      issues.push(issue('bank-details-changed', TO_OWNER,
        `${supplier.name}'s invoice shows different bank details from the confirmed ones. Payments to them are frozen until you confirm by phone.`,
        { freezeSupplier: true }));
    }
  }

  // Duplicates: same supplier and number, or same supplier, date and total.
  const dup = knownInvoices.find((k) => k.supplierId === invoice.supplierId &&
    (norm(k.number) === norm(invoice.number) || ((!norm(k.number) || !norm(invoice.number)) && k.date === invoice.date && k.totalCents === invoice.totalCents)));
  if (dup) {
    issues.push(issue('duplicate', TO_SUPPLIER, `Looks like a copy of invoice ${dup.number}, already entered.`, { blocksEntry: true }));
  }

  // Sums.
  const lines = invoice.lines ?? [];
  let lineSum = 0;
  for (const line of lines) {
    assertCents(line.lineCents, 'Line amount');
    lineSum += line.lineCents;
    // sumChecked: the reader already proved quantity x price = line amount exactly (prices with part cents).
    if (!line.sumChecked && line.qty != null && line.unitCents != null) {
      const expected = Math.round(line.qty * line.unitCents);
      const weighed = line.qty === 1 && line.unitCents > 0 && line.lineCents >= line.unitCents * 2 && line.lineCents <= line.unitCents * 400;
      if (Math.abs(expected - line.lineCents) > 1 && !weighed) {
        issues.push(issue('line-sum', TO_SUPPLIER,
          `"${line.description ?? line.sku}": ${line.qty} at ${line.unitCents} cents is not ${line.lineCents} cents.`, { sku: line.sku }));
      }
    }
  }
  if (lines.length > 0) {
    const gst = invoice.gstCents ?? 0;
    const sumOk = Math.abs(lineSum - invoice.totalCents) <= 1 || Math.abs(lineSum + gst - invoice.totalCents) <= 1;
    if (!sumOk) issues.push(issue('total-sum', TO_SUPPLIER, 'The lines do not add up to the invoice total.'));
  }
  // GST can never be more than one eleventh of the total (a cent a line is allowed for rounding). More than that
  // would be claimed back from the ATO as a credit that was never paid.
  if (invoice.totalCents > 0 && (invoice.gstCents ?? 0) * 11 > invoice.totalCents + 11 * (lines.length + 1)) {
    issues.push(issue('gst-too-high', TO_SUPPLIER, `The GST shown (${formatCents(invoice.gstCents)}) is more than a tenth of the goods. GST cannot be more than one eleventh of the total (${formatCents(invoice.totalCents)}).`));
  }

  // Against the order and the catalogue.
  let heldCents = 0;
  if (!order) {
    if (supplier) issues.push(issue('no-order', TO_OWNER, 'No Workforce order matches this invoice.'));
  } else {
    if (order.store && invoice.store && order.store !== invoice.store) {
      issues.push(issue('wrong-store', TO_OWNER, `Billed to ${invoice.store} but ordered by ${order.store}.`));
    }
    const ordered = new Map(order.lines.map((l) => [l.sku, l]));
    // Freight, delivery fees and surcharges are never on an order. They pass only inside the cap set for extras.
    const extras = lines.filter((l) => l.extra === true);
    const extraCents = extras.reduce((t, l) => t + l.lineCents, 0);
    if (extras.length) {
      const names = extras.map((l) => l.description ?? l.sku).join(', ');
      if (extraCents > (limits.extraChargeCents ?? 0)) {
        issues.push(issue('extra-charge', TO_OWNER, `Extra charges of ${formatCents(extraCents)} (${names}) are over what is allowed without asking.`, { cents: extraCents }));
        heldCents += extraCents;
      } else notes.push({ code: 'extra-charge', cents: extraCents, message: `Extra charges of ${formatCents(extraCents)} (${names}).` });
    }
    let addedCents = 0;
    for (const line of lines) {
      if (line.extra === true) continue;
      const want = ordered.get(line.sku);
      if (!want) {
        // A top-up added after the order went in: an item this supplier has invoiced before, at about the price it was last time (within 10%),
        // passes with a note. Together such lines may be a quarter of the bill at most. A new item, a price jump or more than that is still asked.
        const before = line.sku ? boughtBefore[line.sku]?.unitCents : null;
        if (before && line.unitCents != null && line.lineCents > 0 && Math.abs(line.unitCents - before) * 10 <= before && (addedCents + line.lineCents) * 4 <= invoice.totalCents) {
          addedCents += line.lineCents;
          notes.push({ code: 'added-after-order', sku: line.sku, cents: line.lineCents, message: `"${line.description ?? line.sku}" was not on the order. Bought from them before at about this price, so it passes.` });
          continue;
        }
        issues.push(issue('not-ordered', TO_SUPPLIER, `"${line.description ?? line.sku}" was not on the order.`, { sku: line.sku, cents: line.lineCents }));
        heldCents += line.lineCents;
        continue;
      }
      const expectedQty = want.received ?? want.qty;
      if (line.byWeight === true) {
        // Meat and chicken are billed by the kilo against an order placed in cartons. By weight is normal
        // (Zaynn, 29 Nov 2026), but more than 5 kg over what was ordered is queried with the supplier.
        const name = line.description ?? line.sku;
        const allowedKg = limits.weightOverKg ?? 5;
        const overKg = line.orderedKg != null && line.billedKg != null ? Math.round((line.billedKg - line.orderedKg) * 1000) / 1000 : null;
        if (overKg != null && overKg > allowedKg) {
          const over = Math.round(overKg * (line.unitCents ?? 0));
          issues.push(issue('weight-over', TO_SUPPLIER, `"${name}": billed ${line.billedKg} kg, ${want.received != null ? 'received' : 'ordered'} ${line.orderedKg} kg. That is ${overKg} kg over.`, { sku: line.sku, cents: over, billedKg: line.billedKg, orderedKg: line.orderedKg }));
          heldCents += over;
        } else {
          notes.push({ code: 'by-weight', sku: line.sku, cents: line.lineCents, message: overKg == null
            ? `${name} is billed by weight (${line.billedKg ?? line.qty} kg) and the carton weight is not known, so the quantity is not checked against the order.`
            : `${name} is billed by weight: ${line.billedKg} kg against ${line.orderedKg} kg ordered.` });
        }
      } else if (line.qty > expectedQty) {
        const over = Math.round((line.qty - expectedQty) * (line.unitCents ?? 0));
        issues.push(issue('quantity', TO_SUPPLIER,
          `"${line.description ?? line.sku}": billed ${line.qty}, ${want.received != null ? 'received' : 'ordered'} ${expectedQty}.`, { sku: line.sku, cents: over }));
        heldCents += over;
      }
      const agreed = catalogue[line.sku]?.unitCents;
      const name = line.description ?? line.sku;
      if (line.unitCents == null) continue;
      if (!agreed) {
        // The catalogue has no price (or a zero price) for this item, so there is nothing to compare.
        notes.push({ code: 'price-unknown', sku: line.sku, unitCents: line.unitCents, message: `${name} has no agreed price in the catalogue. Billed ${each(line.unitCents)} each.` });
      } else if (line.unitCents - agreed > tolerance) {
        const over = Math.round((line.unitCents - agreed) * line.qty);
        issues.push(issue('price', TO_SUPPLIER,
          `${name}: billed ${each(line.unitCents)} each, agreed price is ${formatCents(agreed)}.`,
          { sku: line.sku, cents: over, fromCents: agreed, toCents: line.unitCents, percent: percent(agreed, line.unitCents) }));
        heldCents += over;
      } else if (agreed - line.unitCents > tolerance) {
        // A price drop never holds a bill. It is recorded so the owner hears about it and the catalogue can follow.
        notes.push({ code: 'price-drop', sku: line.sku, fromCents: agreed, toCents: line.unitCents, percent: percent(agreed, line.unitCents),
          savedCents: Math.round((agreed - line.unitCents) * line.qty),
          message: `${name} dropped from ${formatCents(agreed)} to ${each(line.unitCents)} each.` });
      }
    }
  }

  if (limits.perBillCents != null && invoice.totalCents > limits.perBillCents) {
    issues.push(issue('over-cap', TO_OWNER, 'This bill is over the per-bill cap.'));
  }
  return { issues, notes, heldCents };
}

/** A bill may be approved for payment on its own only when nothing at all was found. */
export function canAutoApprove(result) {
  return result.issues.length === 0;
}

/**
 * Price movements across many checked invoices, for the price alert and the monthly price watch.
 * @param {Array} results  [{ supplierName, date, result }] where result came from checkInvoice
 * @returns {Array} one row per supplier and item, latest movement, biggest change first
 */
export function priceChanges(results) {
  const latest = new Map();
  for (const { supplierName, date, result } of results) {
    const moves = [
      ...result.issues.filter((i) => i.code === 'price').map((i) => ({ ...i, direction: 'up' })),
      ...result.notes.filter((n) => n.code === 'price-drop').map((n) => ({ ...n, direction: 'down' })),
    ];
    for (const m of moves) {
      const key = `${supplierName}|${m.sku}`;
      const seen = latest.get(key);
      const row = { supplierName, sku: m.sku, direction: m.direction, fromCents: m.fromCents, toCents: m.toCents, percent: m.percent, firstSeen: seen?.firstSeen ?? date, lastSeen: date, times: (seen?.toCents === m.toCents ? seen.times : 0) + 1 };
      if (!seen || date >= seen.lastSeen) latest.set(key, row);
    }
  }
  // Seen on two invoices in a row at the same new price: likely a real price change, not a one-off mistake.
  return [...latest.values()].map((r) => ({ ...r, likelyPermanent: r.times >= 2 }))
    .sort((a, b) => Math.abs(b.percent) - Math.abs(a.percent));
}
