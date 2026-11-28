// Looks over how a Xero organisation is set up and lists what to change so the profit and loss
// reads clearly for a burger shop: sales, then food cost, then labour, then the rest.
// Read-only and pure: Xero data in, findings out. Nothing is changed in Xero by this file.

const P_AND_L = new Set(['REVENUE', 'SALES', 'OTHERINCOME', 'DIRECTCOSTS', 'EXPENSE', 'OVERHEADS', 'DEPRECIATN']);
const INCOME = new Set(['REVENUE', 'SALES']);
const COSTS = new Set(['DIRECTCOSTS', 'EXPENSE', 'OVERHEADS']);
const WORDS = {
  food: /food|ingredient|meat|produce|grocer|bakery|bun|dairy|cost of goods|cogs|purchases/i,
  drinks: /drink|beverage|soft\s*drink|coffee/i,
  packaging: /packag|consumable|takeaway/i,
  wages: /wage|salar|payroll/i,
  superannuation: /super/i,
  delivery: /uber|door\s*dash|menulog|delivery|commission/i,
  merchant: /merchant|eftpos|card fee|tyro|square|bank fee/i,
  dump: /general|sundry|miscellaneous|^other\b|suspense|uncoded|unallocated|ask my accountant/i,
};
const GST_ON_INCOME = new Set(['OUTPUT', 'OUTPUT2']);
const NO_GST = new Set(['BASEXCLUDED', 'NONE']);
const tidy = (name) => String(name ?? '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/\b(expenses?|costs?|fees?|and|the)\b/g, '').replace(/\s+/g, ' ').trim();

/**
 * @param {object} input
 * @param {string} input.store
 * @param {Array}  input.accounts   Xero Accounts
 * @param {Array}  [input.pnl]      rows from reportRows for the last 12 months
 * @param {Array}  [input.otherAccounts]  the other store's accounts, to compare line by line
 * @param {object} [input.limits]   { dumpRate: 0.02 }
 * @returns {{ store, findings: Array, counts: { fix, improve, note } }}
 *   finding: { code, level: 'fix'|'improve'|'note', title, why, accounts: string[] }
 */
export function auditSetup({ store, accounts, pnl = null, otherAccounts = null, limits = {} }) {
  const findings = [];
  const add = (level, code, title, why, list = []) => findings.push({ code, level, title, why, accounts: list.map(label) });
  const label = (a) => (a.Code ? `${a.Code} ${a.Name}` : a.Name);
  const live = accounts.filter((a) => a.Status !== 'ARCHIVED' && a.Status !== 'DELETED' && P_AND_L.has(a.Type));
  const of = (types) => live.filter((a) => types.has(a.Type));
  const named = (list, pattern) => list.filter((a) => pattern.test(a.Name ?? ''));
  const spend = new Map((pnl ?? []).map((r) => [r.accountId, r.cents]));

  // 1. Food cost has to sit above the line so the report shows a gross profit.
  const direct = of(new Set(['DIRECTCOSTS']));
  if (direct.length === 0) add('fix', 'no-direct-costs', 'No cost of sales accounts', 'Without them the report cannot show gross profit: food sits mixed in with rent and power.');
  for (const [key, title] of [['food', 'food'], ['drinks', 'drinks'], ['packaging', 'packaging']]) {
    const anywhere = named(of(COSTS), WORDS[key]);
    if (named(direct, WORDS[key]).length === 0) {
      if (anywhere.length) add('fix', `${key}-below-line`, `Move ${title} into cost of sales`, `It is set as an overhead, so food cost % and gross profit are wrong.`, anywhere);
      else add('improve', `${key}-missing`, `Add a cost of sales account for ${title}`, `So ${title} cost shows on its own line each week.`);
    }
  }

  // 2. Labour: wages and super each on their own line.
  const wages = named(of(COSTS), WORDS.wages).filter((a) => !WORDS.superannuation.test(a.Name));
  const superAccounts = named(of(COSTS), WORDS.superannuation);
  if (wages.length === 0) add('fix', 'wages-missing', 'No wages account', 'Labour % cannot be worked out.');
  if (superAccounts.length === 0) add('improve', 'super-missing', 'No superannuation expense account', 'Super is part of labour cost and should show beside wages.');
  const gstOnWages = [...wages, ...superAccounts].filter((a) => a.TaxType && !NO_GST.has(a.TaxType));
  if (gstOnWages.length) add('fix', 'wages-tax', 'Wages or super carry a GST code', 'Wages and super are outside GST. A GST code here puts wrong figures on the BAS.', gstOnWages);

  // 3. Sales: in store and each delivery app apart, all with GST on income.
  const sales = of(INCOME);
  if (sales.length === 0) add('fix', 'no-sales', 'No sales account', 'Nothing to report sales against.');
  else if (named(sales, WORDS.delivery).length === 0) add('improve', 'sales-not-split', 'Split sales by channel', 'One sales line hides how much comes through delivery apps, which keep a commission.', sales);
  const salesTax = sales.filter((a) => a.TaxType && !GST_ON_INCOME.has(a.TaxType));
  if (salesTax.length) add('fix', 'sales-tax', 'Sales accounts without GST on income', 'Burger sales carry GST. Another code under-reports GST on the BAS.', salesTax);

  // 4. What the delivery apps and card providers keep.
  if (named(of(COSTS), WORDS.delivery).length === 0) add('improve', 'delivery-fees-missing', 'Add an account for delivery app commission', 'So sales show in full and the commission shows as a cost, instead of only the net payout.');
  if (named(of(COSTS), WORDS.merchant).length === 0) add('improve', 'merchant-fees-missing', 'Add an account for card and bank fees', 'So the difference between the till and the bank has a home.');

  // 5. Catch-all accounts that swallow detail.
  const dumps = named(of(COSTS), WORDS.dump);
  if (pnl) {
    const totalCosts = of(COSTS).reduce((t, a) => t + Math.abs(spend.get(a.AccountID) ?? 0), 0);
    const heavy = dumps.filter((a) => totalCosts > 0 && Math.abs(spend.get(a.AccountID) ?? 0) / totalCosts > (limits.dumpRate ?? 0.02));
    if (heavy.length) add('fix', 'catch-all', 'Too much sits in catch-all accounts', 'Money coded to general or sundry cannot be explained on the report.', heavy);
    const unused = live.filter((a) => !a.SystemAccount && !(spend.get(a.AccountID)));
    if (unused.length) add('note', 'unused', `${unused.length} account${unused.length === 1 ? '' : 's'} with nothing in 12 months`, 'Archiving them shortens the report and stops mis-coding.', unused);
  } else if (dumps.length) add('note', 'catch-all', 'Catch-all accounts exist', 'Check how much is coded to them.', dumps);

  // 6. Housekeeping.
  const seen = new Map();
  for (const a of live) { const key = `${a.Type}|${tidy(a.Name)}`; seen.set(key, [...(seen.get(key) ?? []), a]); }
  const twins = [...seen.values()].filter((list) => list.length > 1).flat();
  if (twins.length) add('improve', 'duplicates', 'Accounts that look like duplicates', 'The same cost split across two lines.', twins);
  const uncoded = live.filter((a) => !a.Code);
  if (uncoded.length) add('note', 'no-code', 'Accounts without a code', 'Codes keep the report in a fixed order.', uncoded);

  // 7. Both stores should use the same chart so they compare line by line.
  if (otherAccounts) {
    const otherKeys = new Set(otherAccounts.filter((a) => a.Status !== 'ARCHIVED' && P_AND_L.has(a.Type)).map((a) => `${a.Code ?? ''}|${tidy(a.Name)}`));
    const only = live.filter((a) => !otherKeys.has(`${a.Code ?? ''}|${tidy(a.Name)}`));
    if (only.length) add('improve', 'stores-differ', 'Accounts the other store does not have', 'With the same accounts in both, the two stores compare line by line.', only);
  }

  const order = { fix: 0, improve: 1, note: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level]);
  return { store, findings, counts: { fix: findings.filter((f) => f.level === 'fix').length, improve: findings.filter((f) => f.level === 'improve').length, note: findings.filter((f) => f.level === 'note').length } };
}
