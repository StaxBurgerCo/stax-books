// The supplier register: what Books knows about who bills Stax, beyond the Workforce supplier list.
// Workforce only knows the suppliers the stores order from. A third of what lands in the accounts inboxes is from
// businesses that are never ordered from there (pest control, linen, gas, repairs, media), and many invoices come
// through a billing service's address (Xero, MYOB, Ordermentum, Fresho), so the sender tells you nothing.
// The register answers three things for the decision in invoice-reader-decide.mjs:
//   who is this (by the ABN printed on the invoice, then the printed name),
//   is it stock (should match a Workforce order) or a service (no order is ever expected),
//   and is the sender a billing service rather than the supplier.
// It never holds bank details: those live only on the confirmed payee list. ABNs and business names are public.
// Seeded from the invoices in both store inboxes for November 2026. `more` (kept by the core thread, edited by
// Zaynn) adds to it or overrides it without a code change.

const digits = (v) => String(v ?? '').replace(/\D/g, '');
const norm = (v) => String(v ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

/** kind: 'stock' is goods the stores order; 'service' is everything that never has a Workforce order. */
export const REGISTER = [
  { key: 'forest-food', name: 'Forest Food Co', abn: '21104187837', kind: 'stock', what: 'chicken', names: ['forest food', 'forest poultry'] },
  { key: 'timpecha', name: 'Timpecha Wholesalers', abn: '74712677232', kind: 'stock', what: 'dry, chilled and frozen goods', names: ['timpecha'] },
  { key: 'fresco', name: 'Fresco Produce SA', abn: '34669140578', kind: 'stock', what: 'produce', names: ['fresco produce'] },
  { key: 'austral', name: 'Austral Meat', abn: '61008112972', kind: 'stock', what: 'beef', names: ['austral meat'] },
  { key: 'sun-road', name: 'Sun Road Food and Beverage', abn: '58971909689', kind: 'stock', what: 'drinks', names: ['sun road'] },
  { key: 'nupak', name: 'Nupak Australia', abn: '29117294381', kind: 'stock', what: 'packaging and cleaning supplies', names: ['nupak'] },
  { key: 'barossa-foods', name: 'BiaSam Barossa Foods', abn: '86677300293', kind: 'stock', what: 'pickles', names: ['barossa foods'] },
  { key: 'ccep', name: 'Coca-Cola Europacific Partners', abn: '68076594119', kind: 'stock', what: 'post-mix and drinks, ordered in Coca-Cola\'s own portal', names: ['coca cola europacific', 'coca cola amatil', 'coca cola', 'ccep', 'cca', 'mycca'], orderedOutsideWorkforce: true, directDebit: true },
  { key: 'nice-n-fresh', name: 'Nice N Fresh', abn: null, kind: 'stock', what: 'chicken', names: ['nice n fresh', 'nicenfresh'] },
  { key: 'fatman', name: 'Fatman SA', abn: null, kind: 'stock', what: 'fryer oil', names: ['fatman'], orderedOutsideWorkforce: true },
  { key: 'hindmarsh-pest', name: 'Hindmarsh Pest Control', abn: null, kind: 'service', what: 'pest control', names: ['hindmarsh pest'] },
  { key: 'alsco', name: 'Alsco', abn: null, kind: 'service', what: 'linen and mats', names: ['alsco'] },
  { key: 'boc', name: 'BOC', abn: null, kind: 'service', what: 'gas', names: ['boc'] },
  { key: 'tbo-media', name: 'TBO Media', abn: null, kind: 'service', what: 'media', names: ['tbo media'] },
  { key: 'prodigy-plumbing', name: 'Prodigy Plumbing and Gas', abn: null, kind: 'service', what: 'plumbing', names: ['prodigy plumbing'] },
  { key: 'grove-landlord', name: 'Signoriello Property Group', abn: null, kind: 'service', what: 'Golden Grove rent', names: ['signoriello', 'luanni'] },
  { key: 'elmac', name: 'Elmac Industrial Cleaners', abn: null, kind: 'service', what: 'cleaning', names: ['elmac'] },
];

/** Addresses that send on behalf of many businesses. An invoice from one of these is identified by its ABN only. */
export const BILLING_SERVICES = ['post.xero.com', 'apps.myob.com', 'ordermentum.com', 'fresho.com', 'tradifyhq.com', 'post.servicem8.com', 'thegatewaygroup.com.au', 'hubdoc.com'];
export const isBillingService = (address) => BILLING_SERVICES.some((d) => String(address ?? '').toLowerCase().endsWith(`@${d}`) || String(address ?? '').toLowerCase().endsWith(`.${d}`));

/**
 * Find a business in the register. The ABN decides; the printed name is used only when no ABN was read.
 * @param {{ abn?: string|null, name?: string|null }} issuer  as printed on the document
 * @param {Array} more  extra or overriding entries, same shape as REGISTER (same key replaces)
 * @returns {{ entry: object, by: 'abn'|'name' } | null}
 */
export function lookUp(issuer, more = []) {
  const all = [...new Map([...REGISTER, ...more].map((e) => [e.key, e])).values()];
  const abn = digits(issuer?.abn);
  if (abn.length === 11) {
    const hit = all.filter((e) => digits(e.abn) === abn);
    if (hit.length === 1) return { entry: hit[0], by: 'abn' };
    // A printed ABN that belongs to nobody in the register is never matched by name: a look-alike name is how fakes work.
    if (all.some((e) => e.abn)) { const named = byName(all, issuer?.name).filter((e) => !e.abn); return named.length === 1 ? { entry: named[0], by: 'name' } : null; }
  }
  const named = byName(all, issuer?.name);
  return named.length === 1 ? { entry: named[0], by: 'name' } : null;
}

function byName(all, name) {
  const n = ` ${norm(name)} `;
  if (n.trim().length < 3) return [];
  return all.filter((e) => [e.name, ...(e.names ?? [])].some((x) => n.includes(` ${norm(x)} `)));
}
