// The confirmed payee list: the only place Books takes bank details from when it pays a supplier.
// A supplier is on it only because the owner typed the details in and confirmed them. An invoice, an
// email or Workforce can never add or change an entry. Kept encrypted on disk with BOOKS_KEY.

import { normaliseBsb } from './aba.mjs';
import { sealedFile } from './sealed-file.mjs';

const tail = (text) => `…${String(text).slice(-3)}`;

function clean({ supplierId, name, bsb, accountNumber, accountName }) {
  const id = String(supplierId ?? '').trim();
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(id)) throw new Error('Choose the supplier.');
  const label = String(name ?? '').trim();
  if (!label || label.length > 120) throw new Error('Enter the supplier name.');
  const account = String(accountNumber ?? '').replace(/[\s-]/g, '');
  if (!/^\d{4,9}$/.test(account)) throw new Error('The account number is 4 to 9 digits.');
  const holder = String(accountName ?? '').trim();
  if (!holder || holder.length > 32 || !/^[\x20-\x7e]+$/.test(holder)) throw new Error('Enter the account name as the bank has it, 32 characters at most.');
  return { supplierId: id, name: label, bsb: normaliseBsb(bsb), accountNumber: account, accountName: holder };
}

/**
 * @param {object} o { file, key }  key is BOOKS_KEY
 */
export function openPayees({ file, key }) {
  const box = sealedFile({ file, key });
  const load = () => box.load() ?? { version: 1, payees: {} };

  return {
    /** For screens and logs: no full account numbers. */
    list() {
      return Object.values(load().payees).sort((a, b) => a.name.localeCompare(b.name))
        .map((p) => ({ supplierId: p.supplierId, name: p.name, bsb: p.bsb, accountEnding: tail(p.accountNumber), accountName: p.accountName, confirmedAt: p.confirmedAt, changes: p.changes }));
    },
    /** For paying: the full details of one confirmed supplier, or null. */
    get(supplierId) { return load().payees[supplierId] ?? null; },
    /** For checkInvoice and planPaymentRun: { [supplierId]: { confirmed: true, bank: { bsb, accountNumber, accountName } } }. */
    forChecks() {
      return Object.fromEntries(Object.values(load().payees).map((p) => [p.supplierId, { confirmed: true, bank: { bsb: p.bsb, accountNumber: p.accountNumber, accountName: p.accountName } }]));
    },
    /** Add a supplier or change its details. Only ever called for the signed-in owner, after the password is asked again. */
    confirm(entry, at = new Date().toISOString()) {
      const next = clean(entry);
      const data = load();
      const before = data.payees[next.supplierId];
      const changed = Boolean(before) && (before.bsb !== next.bsb || before.accountNumber !== next.accountNumber);
      data.payees[next.supplierId] = { ...next, confirmedAt: at, changes: (before?.changes ?? 0) + (changed ? 1 : 0) };
      box.save(data);
      // What goes in the audit log: enough to see what happened, never the full account.
      return { supplierId: next.supplierId, name: next.name, was: before ? `${before.bsb} ${tail(before.accountNumber)}` : null, now: `${next.bsb} ${tail(next.accountNumber)}`, added: !before, changed };
    },
    remove(supplierId) {
      const data = load();
      const before = data.payees[supplierId];
      if (!before) return null;
      delete data.payees[supplierId];
      box.save(data);
      return { supplierId, name: before.name, was: `${before.bsb} ${tail(before.accountNumber)}` };
    },
  };
}
