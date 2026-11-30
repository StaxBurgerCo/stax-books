// Works out which Workforce suppliers can go on the confirmed payee list from the bank details Xero
// already holds for them. Zaynn (28 Nov 2026): the supplier bank details in Xero are the confirmed ones.
// Pure: reads nothing and saves nothing. The owner presses the button and types the password again; the
// server then confirms each entry in `add` through the payee list. Bank details never go in a log or on a
// page in full, and nothing on an invoice or in an email takes part.

import { normaliseBsb } from './aba.mjs';

const digits = (v) => String(v ?? '').replace(/\D/g, '');
const key = (v) => String(v ?? '').toLowerCase().replace(/&/g, ' and ').replace(/\b(pty|ltd|limited|p\/l|t\/a|the|australia|aust)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const ascii = (v) => String(v ?? '').normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);

/** The BSB and account Xero holds for a contact, or null when there is none or it cannot be read exactly. */
export function bankOfContact(contact) {
  const raw = digits(contact?.BatchPayments?.BankAccountNumber) || digits(contact?.BankAccountDetails);
  // Australian details in Xero are the six BSB digits followed by the account number.
  if (raw.length < 10 || raw.length > 15) return null;
  try { return { bsb: normaliseBsb(raw.slice(0, 6)), accountNumber: raw.slice(6), accountName: ascii(contact?.BatchPayments?.BankAccountName) || ascii(contact?.Name) }; } catch { return null; }
}

/**
 * @param {object} o
 * @param {Array<{ store: string, contacts: Array }>} o.xero   Contacts as Xero returns them, per store
 * @param {object} o.suppliers   Workforce suppliers: { [id]: { name, abn } }
 * @param {Array<{ supplierId, bsb, accountEnding }>} o.existing   the payee list as payees.list() shows it
 * @returns {{ add: Array<{ supplierId, name, bsb, accountNumber, accountName }>, same: string[], skipped: Array<{ name, why }> }}
 */
export function planPayeesFromXero({ xero = [], suppliers = {}, existing = [] }) {
  const found = new Map(); // supplierId -> Map("bsb account" -> bank)
  for (const { contacts } of xero) {
    for (const contact of contacts ?? []) {
      if (contact?.ContactStatus && contact.ContactStatus !== 'ACTIVE') continue;
      const bank = bankOfContact(contact);
      if (!bank) continue;
      const abn = digits(contact.TaxNumber), name = key(contact.Name);
      for (const [id, s] of Object.entries(suppliers)) {
        const byAbn = abn.length === 11 && digits(s.abn) === abn;
        if (!byAbn && !(name && key(s.name) === name)) continue;
        if (!found.has(id)) found.set(id, new Map());
        const k = `${bank.bsb} ${bank.accountNumber}`;
        // The account name set for batch payments is the one the bank knows; keep it over a contact name.
        if (!found.get(id).has(k) || contact?.BatchPayments?.BankAccountName) found.get(id).set(k, bank);
      }
    }
  }
  const have = new Map(existing.map((p) => [p.supplierId, p]));
  const add = [], same = [], skipped = [];
  for (const [id, s] of Object.entries(suppliers).sort((a, b) => String(a[1].name).localeCompare(String(b[1].name)))) {
    if (s.active === false) continue;
    const banks = found.get(id);
    const on = have.get(id);
    if (!banks) { if (!on) skipped.push({ name: s.name, why: 'no bank details in Xero under this name or ABN' }); continue; }
    if (banks.size > 1) { skipped.push({ name: s.name, why: 'Xero holds different bank details for them in different places' }); continue; }
    const bank = [...banks.values()][0];
    if (on) {
      if (on.bsb === bank.bsb && String(on.accountEnding).replace('…', '') === bank.accountNumber.slice(-3)) same.push(s.name);
      else skipped.push({ name: s.name, why: 'already on the list with different details; change it by hand if Xero is right' });
      continue;
    }
    if (!bank.accountName) { skipped.push({ name: s.name, why: 'the account name in Xero cannot be used' }); continue; }
    add.push({ supplierId: id, name: s.name, ...bank });
  }
  return { add, same, skipped };
}
