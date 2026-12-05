// One shared set of profit and loss lines for both stores, and each store's lookup onto it.
//
// Prospect and Golden Grove are two companies with two Xero files, and they stay that way. Their
// charts of accounts do not match (312 is Meat in one and Breads in the other), so Books never
// reads a Xero code directly. It reads the store's code, looks it up here, and works on the shared
// line. Nothing in this file changes Xero: it is a lookup and a set of checks, pure functions.
//
// Rules kept here:
// - Every profit and loss account in a store's chart must be in that store's lookup, under the name
//   the lookup expects. An account that is new, renamed or re-typed is reported, never guessed.
// - Re-laying a profit and loss onto the shared lines only moves whole amounts between labels, so
//   the totals must come back to the cent.
// - A bill line is placed by what the item is, then by who the supplier is. If neither is known the
//   line is held for a person. Nothing is ever put in "Other" by default.
// - GST is never decided here. It is whatever the supplier's invoice line shows.

/** Groups in the order the profit and loss is read. */
export const GROUPS = ['sales', 'otherIncome', 'foodCost', 'labour', 'runningCosts'];

const line = (code, name, type, tax, group, section) => ({ code, name, type, tax, group, section });

/**
 * The shared lines. `code` is the shared number (four digits, so it can never be mistaken for either
 * store's own three-digit code). `type` and `tax` are the Xero account type and the usual GST code,
 * used only if the stores' Xero files are ever tidied to match; Books itself takes GST from the invoice.
 */
export const SHARED_LINES = [
  line('2000', 'Sales - Cash', 'SALES', 'OUTPUT', 'sales', 'In store'),
  line('2010', 'Sales - Card (Tyro)', 'SALES', 'OUTPUT', 'sales', 'In store'),
  line('2020', 'Sales - Loke app', 'SALES', 'OUTPUT', 'sales', 'Loke'),
  line('2025', 'Loke credits and discounts given', 'SALES', 'OUTPUT', 'sales', 'Loke'),
  line('2030', 'Sales - Uber Eats', 'SALES', 'OUTPUT', 'sales', 'Uber Eats'),
  line('2040', 'Sales - DoorDash', 'SALES', 'OUTPUT', 'sales', 'DoorDash'),
  line('2050', 'Sales - Social media orders', 'SALES', 'OUTPUT', 'sales', 'Other sales'),
  line('2060', 'Sales - Stripe (food challenges)', 'SALES', 'OUTPUT', 'sales', 'Other sales'),
  line('2070', 'Sales - Merchandise', 'SALES', 'OUTPUT', 'sales', 'Other sales'),
  line('2900', 'Other revenue', 'OTHERINCOME', 'OUTPUT', 'otherIncome', 'Other income'),
  line('2910', 'Interest income', 'OTHERINCOME', 'EXEMPTOUTPUT', 'otherIncome', 'Other income'),

  line('3010', 'Food - Beef', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3012', 'Food - Chicken', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3014', 'Food - Bacon', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3016', 'Food - Meat, not split', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3020', 'Food - Buns and bread', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3030', 'Food - Chips and frozen sides', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3040', 'Food - Cheese', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3042', 'Food - Buttermilk, cream and butter', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3050', 'Food - Fresh produce', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3060', 'Food - Sauces, pickles and condiments', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3064', 'Food - Flour, coatings and seasonings', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3070', 'Food - Cooking oil', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),
  line('3080', 'Drinks - Soft drinks (Coca-Cola)', 'DIRECTCOSTS', 'INPUT', 'foodCost', 'Drinks'),
  line('3082', 'Drinks - Other', 'DIRECTCOSTS', 'INPUT', 'foodCost', 'Drinks'),
  line('3090', 'Desserts - Ice cream', 'DIRECTCOSTS', 'INPUT', 'foodCost', 'Desserts'),
  line('3092', 'Desserts - Cookies and scrolls', 'DIRECTCOSTS', 'INPUT', 'foodCost', 'Desserts'),
  line('3094', 'Desserts - Toppings and other', 'DIRECTCOSTS', 'INPUT', 'foodCost', 'Desserts'),
  line('3100', 'Packaging', 'DIRECTCOSTS', 'INPUT', 'foodCost', 'Packaging'),
  line('3110', 'Merchandise cost', 'DIRECTCOSTS', 'INPUT', 'foodCost', 'Merchandise'),
  line('3190', 'Food - Other, not split', 'DIRECTCOSTS', 'EXEMPTEXPENSES', 'foodCost', 'Food'),

  line('4000', 'Wages and salaries', 'EXPENSE', 'BASEXCLUDED', 'labour', 'Labour'),
  line('4010', 'Superannuation', 'EXPENSE', 'BASEXCLUDED', 'labour', 'Labour'),
  line('4020', 'WorkCover', 'EXPENSE', 'INPUT', 'labour', 'Labour'),
  line('4030', 'Staff amenities', 'EXPENSE', 'INPUT', 'labour', 'Labour'),
  line('4040', 'Staff training', 'EXPENSE', 'INPUT', 'labour', 'Labour'),
  line('4050', 'Uniforms', 'EXPENSE', 'INPUT', 'labour', 'Labour'),
  line('4060', 'Travel allowance', 'EXPENSE', 'EXEMPTEXPENSES', 'labour', 'Labour'),

  line('4100', 'Uber Eats - marketplace fees', 'EXPENSE', 'INPUT', 'runningCosts', 'Delivery apps and card fees'),
  line('4110', 'Uber Eats - advertising and offers', 'EXPENSE', 'INPUT', 'runningCosts', 'Delivery apps and card fees'),
  line('4120', 'DoorDash - fees', 'EXPENSE', 'INPUT', 'runningCosts', 'Delivery apps and card fees'),
  line('4130', 'DoorDash - advertising and offers', 'EXPENSE', 'INPUT', 'runningCosts', 'Delivery apps and card fees'),
  line('4140', 'Loke - fees', 'EXPENSE', 'INPUT', 'runningCosts', 'Delivery apps and card fees'),
  line('4150', 'Tyro - merchant fees', 'EXPENSE', 'INPUT', 'runningCosts', 'Delivery apps and card fees'),
  line('4160', 'Bank fees', 'EXPENSE', 'EXEMPTEXPENSES', 'runningCosts', 'Delivery apps and card fees'),
  line('4200', 'Marketing - Agency and content', 'EXPENSE', 'INPUT', 'runningCosts', 'Marketing'),
  line('4210', 'Marketing - Online ads', 'EXPENSE', 'INPUT', 'runningCosts', 'Marketing'),
  line('4220', 'Marketing - Other', 'EXPENSE', 'INPUT', 'runningCosts', 'Marketing'),
  // Food and kitchen supplies bought to try new menu items (Zaynn, 4 Dec 2026: Foodland). GST is set per line from the invoice.
  line('4230', 'Menu development', 'EXPENSE', 'INPUT', 'runningCosts', 'Marketing'),

  line('4300', 'Rent - Store', 'EXPENSE', 'INPUT', 'runningCosts', 'Premises'),
  line('4305', 'Rent - Office and staff accommodation', 'EXPENSE', 'EXEMPTEXPENSES', 'runningCosts', 'Premises'),
  line('4310', 'Electricity and gas', 'EXPENSE', 'INPUT', 'runningCosts', 'Premises'),
  line('4315', 'Gas cylinders', 'EXPENSE', 'INPUT', 'runningCosts', 'Premises'),
  line('4320', 'Water', 'EXPENSE', 'EXEMPTEXPENSES', 'runningCosts', 'Premises'),
  line('4330', 'Waste removal', 'EXPENSE', 'INPUT', 'runningCosts', 'Premises'),
  line('4340', 'Cleaning - Supplies and chemicals', 'EXPENSE', 'INPUT', 'runningCosts', 'Cleaning'),
  line('4342', 'Cleaning - Linen and laundry', 'EXPENSE', 'INPUT', 'runningCosts', 'Cleaning'),
  line('4344', 'Cleaning - Contract cleaning', 'EXPENSE', 'INPUT', 'runningCosts', 'Cleaning'),
  line('4346', 'Cleaning - Fryer filter service', 'EXPENSE', 'INPUT', 'runningCosts', 'Cleaning'),
  line('4350', 'Repairs and maintenance', 'EXPENSE', 'INPUT', 'runningCosts', 'Premises'),
  line('4355', 'Pest control', 'EXPENSE', 'INPUT', 'runningCosts', 'Premises'),
  line('4360', 'Equipment hire', 'EXPENSE', 'INPUT', 'runningCosts', 'Premises'),
  line('4370', 'Kitchen consumables and smallwares', 'EXPENSE', 'INPUT', 'runningCosts', 'Premises'),

  line('4400', 'Accounting', 'EXPENSE', 'INPUT', 'runningCosts', 'Office and professional'),
  line('4410', 'Bookkeeping', 'EXPENSE', 'INPUT', 'runningCosts', 'Office and professional'),
  line('4420', 'Legal', 'EXPENSE', 'INPUT', 'runningCosts', 'Office and professional'),
  line('4430', 'Insurance', 'EXPENSE', 'INPUT', 'runningCosts', 'Office and professional'),
  line('4440', 'Licences and permits', 'EXPENSE', 'EXEMPTEXPENSES', 'runningCosts', 'Office and professional'),
  line('4450', 'Filing fees', 'EXPENSE', 'EXEMPTEXPENSES', 'runningCosts', 'Office and professional'),
  line('4460', 'Software and subscriptions', 'EXPENSE', 'INPUT', 'runningCosts', 'Office and professional'),
  line('4462', 'Till and ordering systems', 'EXPENSE', 'INPUT', 'runningCosts', 'Office and professional'),
  line('4470', 'Telephone and internet', 'EXPENSE', 'INPUT', 'runningCosts', 'Office and professional'),
  line('4480', 'Office supplies and printing', 'EXPENSE', 'INPUT', 'runningCosts', 'Office and professional'),
  line('4490', 'Freight and courier', 'EXPENSE', 'INPUT', 'runningCosts', 'Office and professional'),

  line('4500', 'Motor vehicle - Fuel', 'EXPENSE', 'INPUT', 'runningCosts', 'Travel and vehicles'),
  line('4502', 'Motor vehicle - Insurance and registration', 'EXPENSE', 'INPUT', 'runningCosts', 'Travel and vehicles'),
  line('4504', 'Motor vehicle - Other', 'EXPENSE', 'INPUT', 'runningCosts', 'Travel and vehicles'),
  line('4510', 'Travel - Flights, stays and car hire', 'EXPENSE', 'INPUT', 'runningCosts', 'Travel and vehicles'),
  line('4512', 'Travel - Rideshare', 'EXPENSE', 'INPUT', 'runningCosts', 'Travel and vehicles'),
  line('4520', 'Travel - international', 'EXPENSE', 'EXEMPTEXPENSES', 'runningCosts', 'Travel and vehicles'),
  line('4530', 'Entertainment', 'EXPENSE', 'BASEXCLUDED', 'runningCosts', 'Travel and vehicles'),
  line('4540', 'Meeting expenses', 'EXPENSE', 'INPUT', 'runningCosts', 'Travel and vehicles'),

  line('4600', 'Interest expense', 'EXPENSE', 'EXEMPTEXPENSES', 'runningCosts', 'Finance and tax'),
  line('4610', 'ATO general interest charge', 'EXPENSE', 'BASEXCLUDED', 'runningCosts', 'Finance and tax'),
  line('4620', 'Fines and penalties', 'EXPENSE', 'BASEXCLUDED', 'runningCosts', 'Finance and tax'),
  line('4700', 'Depreciation', 'EXPENSE', 'BASEXCLUDED', 'runningCosts', 'Year end'),
  line('4710', 'Income tax expense', 'EXPENSE', 'BASEXCLUDED', 'runningCosts', 'Year end'),
];

const BY_CODE = new Map(SHARED_LINES.map((l) => [l.code, l]));

/** The shared line for a shared code, or null. */
export function sharedLine(code) { return BY_CODE.get(String(code)) ?? null; }

// Each store's own accounts: 'code|name as it is in Xero today|shared code'. A blank shared code
// means the account is retired: nothing was coded to it in the audited year and Books never codes to
// it. If money ever shows up on a retired account it is reported as not placed, not hidden.
const lookup = (text) => text.trim().split('\n').map((row) => {
  const [code, name, to] = row.trim().split('|');
  return { code, name, to: to || null };
});

export const STORE_ACCOUNTS = {
  prospect: lookup(`
    200|Sales|
    210|Sales - Cash|2000
    211|Sales - Tyro|2010
    212|Sales - Stripe|2060
    213|Sales - Loke|2020
    214|Sales - Uber Eats|2030
    215|Sales - Live Eftpos|
    216|Sales - Journals|
    217|Sales - Doordash|2040
    218|Sales - Social Media|2050
    225|Discounts Given|
    240|SA Grant|
    246|Loke Credit/Discount Given|2025
    250|Management Fee|
    260|Other Revenue|2900
    270|Interest Income|2910
    280|Reimbursed Expenses|
    309|Opening Stock|
    310|Cost of Goods Sold|
    312|COGS - Meat|3016
    314|COGS - Cakes/Sweets|3094
    315|COGS - Fresh Produce|3050
    316|COGS - Drinks|3082
    318|COGS - Breads|3020
    319|COGS - Other Food|3190
    320|Purchases|
    321|Purchases Timpecha|
    322|Purchases Galipo|
    323|Purchases Coles|
    324|Purchases PFD|
    325|Purchases Fatman|
    327|Packaging|3100
    328|Merchant Fees - Loke|
    330|Merchant Fees - Zip|
    385|Closing Stock|
    400|Advertising and Marketing|4220
    401|Advertising and Marketing - Door Dash|4130
    402|Advertising and Marketing - Uber|4110
    404|Bank Fees|4160
    405|Merchant Fees - Uber|
    406|Merchant Fees - Door Dash|4120
    407|Merchant Fees - Tyro|4150
    408|Marketplace Fees - Uber|4100
    409|Cleaning|4340
    410|Computer/Software|4460
    412|Accounting & Consulting|4400
    413|Bookkeeping Fees|4410
    416|Depreciation|4700
    417|Depreciation - LCA|
    418|Director Fee|
    420|Entertainment|4530
    422|Filing Fees|4450
    423|Fines and Penalties|4620
    425|Freight & Courier|4490
    426|Hire of Equipment|4360
    429|General Expenses|
    430|Utensils|4370
    432|Parking Expense|
    433|Insurance|4430
    434|Home Office Exp 50%|
    437|Interest Expense|4600
    437/1|SGC - Interest Expense|
    437/2|ATO - SGC Super Shortfall|
    437/3|ATO-General Interest Charge|4610
    439|Licenses and Permits|4440
    440|Kitchen Consumables|4370
    441|Legal expenses|4420
    445|Light, Power, Heating|4310
    449|Motor Vehicle Expenses|4504
    450|Materials and Supplies|
    453|Office, Printing & Stationery Expenses|4480
    455|Meeting Expenses ($25 - $75)|4540
    461|Printing & Stationery|
    462|Professional Fees|4440
    469|Rent & Storage Costs|4300
    470|Research and Development|
    473|Repairs and Maintenance|4350
    474|ATO Admin & Penalties|4620
    475|Travel Allowance|4060
    476|Uber Travel|
    477|Wages and Salaries|4000
    478|Superannuation|4010
    479|Payroll Expenses - Dedns|
    480|Wages Fair Work RECN|
    481|Staff Amenities|4030
    485|Subscriptions|4460
    489|Telephone & Internet|4470
    491|Training and Development|4040
    492|Travel - National|4510
    493|Travel - International|4520
    494|Water Rates|
    495|Workcover|4020
    496|Uniforms|4050
    497|Bank Revaluations|
    498|Unrealised Currency Gains|
    499|Realised Currency Gains|
    500|Dividend Paid|
    505|Income Tax Expense|4710
    670|Water Expenses|4320
    675|Waste Removal|4330
  `),
  grove: lookup(`
    200|Sales - Cash|2000
    201|Sales - Uber Eats|2030
    202|Sales - Loke|2020
    203|Sales - Doordash|2040
    204|Sales - Tyro|2010
    205|Sales - Social Media|2050
    206|Sales - Stripe Food Challenges|2060
    207|Sales - Merchandise (Shopify)|2070
    246|Loke Credit/Discount|2025
    260|Other Revenue|2900
    270|Interest Income|2910
    310|Cost of Goods Sold|3190
    312|COGS - Breads|3020
    314|COGS - Cakes/Desserts|3094
    315|COGS - Drinks|3082
    316|COGS - Fresh Produce|3050
    318|COGS - Meat|3016
    320|COGS - Packaging|3100
    322|COGS - Other Food|3190
    324|COGS - Seafood|
    325|Purchases|
    326|Purchases Timpecha|
    327|Purchases Fatman|
    328|Purchases Coles|3190
    340|COGS - Merchandise|3110
    396|Uber Other Payments|
    400|Accounting|4400
    401|Advertising and Marketing|4220
    402|Advertising and Marketing - Uber|4110
    403|Advertising and Marketing - Door Dash|4130
    404|Bank Fees|4160
    407|Marketplace Fee - Uber|4100
    408|Merchant Fees - Tyro|4150
    409|Merchant Fees - Doordash|4120
    410|Merchant Fees - Loke|4140
    414|Bookkeeping|4410
    415|Cleaning|4340
    416|Depreciation|4700
    418|Donations|
    420|Entertainment|4530
    422|Filing Fees|4450
    424|Fines and Penalties|4620
    425|Freight & Courier|4490
    427|Floor Consumables|4370
    429|General Expenses|
    433|Insurance|4430
    437|Interest Expense|4600
    438|ATO - GIC [Non-deductible]|4610
    440|Kitchen Consumables|4370
    441|Legal expenses|4420
    443|Licenses and Permits|4440
    445|Light, Power, Heating|4310
    449|Motor Vehicle Expenses|4504
    453|Office Expenses|4480
    455|Meeting Expenses ($25 - $75)|4540
    461|Printing & Stationery|
    469|Rent|4300
    473|Repairs and Maintenance|4350
    474|Materials & Supplies|
    475|Fire & Safety|4350
    476|Management Fee|
    477|Wages and Salaries|4000
    478|Superannuation|4010
    485|Subscriptions|4460
    487|Training and Development|4040
    488|Staff Amenities|4030
    489|Telephone & Internet|4470
    490|Travel Allowance|4060
    491|Travel - National|4510
    492|Travel - International|4520
    493|Workcover|4020
    494|Uniforms and Protective Clothing|4050
    497|Bank Revaluations|
    498|Unrealised Currency Gains|
    499|Realised Currency Gains|
    505|Income Tax Expense|4710
  `),
};

const P_AND_L_TYPES = new Set(['REVENUE', 'SALES', 'OTHERINCOME', 'DIRECTCOSTS', 'EXPENSE', 'OVERHEADS', 'DEPRECIATN']);
const INCOME_TYPES = new Set(['REVENUE', 'SALES', 'OTHERINCOME']);
const storeLookup = (store) => {
  const rows = STORE_ACCOUNTS[store];
  if (!rows) throw new Error(`No account lookup for store "${store}".`);
  return new Map(rows.map((r) => [r.code, r]));
};

/**
 * The shared line a store's own Xero account code belongs to.
 * @returns {{ line: object|null, known: boolean, retired: boolean }}
 *   known false: the code is not in the lookup (new account). retired true: in the lookup with no line.
 */
export function placeStoreAccount(store, code) {
  const row = storeLookup(store).get(String(code));
  if (!row) return { line: null, known: false, retired: false };
  return { line: row.to ? sharedLine(row.to) : null, known: true, retired: !row.to };
}

/** The store's own Xero account code(s) that feed a shared line (for writing back to that store's Xero). */
// Each store's own "Other Food" account: where the bookkeeper coded food that has no finer account in
// that store's Xero (cheese, sauces, oil before the shared list exists). Golden Grove also maps 310 Cost
// of Goods Sold and 328 Purchases Coles to 3190, but its cheese, 80 lines in 12 months, all sit on 322.
export const GENERAL_FOOD_ACCOUNT = { prospect: '319', grove: '322' };
/** The store's general food account code, or null for an unknown store. */
export const generalFoodAccount = (store) => GENERAL_FOOD_ACCOUNT[store] ?? null;

export function storeCodesFor(store, sharedCode) {
  return STORE_ACCOUNTS[store].filter((r) => r.to === String(sharedCode)).map((r) => r.code);
}

/**
 * Checks a store's chart, as read from Xero, against the lookup. Run before trusting any figure.
 * @param {string} store
 * @param {Array} accounts  Xero Accounts ({ Code, Name, Type, Status })
 * @returns {{ ok: boolean, notInLookup: Array, renamed: Array, wrongSide: Array, gone: Array }}
 *   notInLookup: profit and loss accounts Xero has that the lookup does not know.
 *   renamed: the name in Xero is not the name the lookup was written against.
 *   wrongSide: an income account pointing at a cost line, or the other way round.
 *   gone: in the lookup with a shared line, but no longer in Xero.
 */
export function checkStoreChart(store, accounts) {
  const rows = storeLookup(store);
  const seen = new Set();
  const notInLookup = [], renamed = [], wrongSide = [];
  for (const a of accounts) {
    if (!a.Code || !P_AND_L_TYPES.has(a.Type)) continue;
    const code = String(a.Code);
    const row = rows.get(code);
    if (!row) { notInLookup.push({ code, name: a.Name, type: a.Type, status: a.Status }); continue; }
    seen.add(code);
    if (row.name !== a.Name) renamed.push({ code, expected: row.name, found: a.Name });
    const to = row.to ? sharedLine(row.to) : null;
    if (to && INCOME_TYPES.has(a.Type) !== INCOME_TYPES.has(to.type)) wrongSide.push({ code, name: a.Name, type: a.Type, line: `${to.code} ${to.name}` });
  }
  const gone = [...rows.values()].filter((r) => r.to && !seen.has(r.code)).map((r) => ({ code: r.code, name: r.name }));
  return { ok: !notInLookup.length && !renamed.length && !wrongSide.length && !gone.length, notInLookup, renamed, wrongSide, gone };
}

/**
 * A store's profit and loss rows re-laid onto the shared lines. Only moves whole amounts between
 * labels: the total in equals the total out, to the cent, or `agrees` is false and nothing should be shown.
 * @param {string} store
 * @param {Array} rows  [{ code, cents }]  one per store account (cents as Xero reports them: income and costs both positive)
 * @returns {{ lines: Array<{ code, name, group, section, cents, from: Array }>, notPlaced: Array, totals: object, agrees: boolean }}
 */
export function sharedPnl(store, rows) {
  const out = new Map();
  const notPlaced = [];
  let totalIn = 0;
  for (const row of rows) {
    if (!Number.isSafeInteger(row.cents)) throw new Error(`Amount for ${row.code} must be whole cents.`);
    totalIn += row.cents;
    const place = placeStoreAccount(store, row.code);
    if (!place.line) { if (row.cents !== 0) notPlaced.push({ code: String(row.code), cents: row.cents, why: place.known ? 'retired account has money on it' : 'account is not in the lookup' }); continue; }
    const entry = out.get(place.line.code) ?? { code: place.line.code, name: place.line.name, group: place.line.group, section: place.line.section, cents: 0, from: [] };
    entry.cents += row.cents;
    entry.from.push({ code: String(row.code), cents: row.cents });
    out.set(place.line.code, entry);
  }
  const lines = SHARED_LINES.map((l) => out.get(l.code)).filter(Boolean);
  const totals = Object.fromEntries(GROUPS.map((g) => [g, lines.filter((l) => l.group === g).reduce((t, l) => t + l.cents, 0)]));
  const placed = lines.reduce((t, l) => t + l.cents, 0);
  const left = notPlaced.reduce((t, l) => t + l.cents, 0);
  return { lines, notPlaced, totals, agrees: notPlaced.length === 0 && placed + left === totalIn };
}

// ---------------------------------------------------------------------------------------------
// Where a bill line belongs. Item first, then supplier. Order matters: the first match wins, so the
// narrow words sit above the broad ones ("onion rings" above "onion", "chicken salt" above "chicken").

const CLEANING_WORDS = /hand towel|roll towel|toilet|bin liner|garbage bag|glove|sanitis|detergent|dishwash|soap|cleaner|chemical|degreas|breakaway|scourer|\bmop\b|bleach|cleaning tab|rinse aid|clean\s*(&|and)\s*filter/i;
const PACKAGING_WORDS = /\b(cups?|lids?|containers?|cont|clamshell|clam|burger box|napkins?|straws?|forks?|cutlery|carry bags?|paper bags?|wrap|deli sheet|slapsheet|trays?|stickers?|labels?|foil)\b/i;
// Lines that are read before anything else: the fryer service, and delivery charges on any bill.
const FIRST_RULES = [
  [/clean\s*(&|and)\s*filter|filter\s*(&|and)\s*clean/i, '4346'],
  [/delivery fees?|\bfreight\b|fuel levy|\bcourier\b/i, '4490'],
  [/\bdext subscription|^dext$/i, '4460'],
  // Pest control is a service, so it must be read before the work words send it to the supplier.
  [/\bpest\b|termite|rodent|cockroach/i, '4355'],
];
// A line that describes work done or something hired or rented ("repair and service chicken fridge",
// "investigate oil in power points", "water supply and usage") is not a product. Product words in it
// say what the work was on, so the item rules are skipped and the supplier decides, or the line is held.
const WORK_WORDS = /repair|servic(e|ed|ing)\b|attended|investigat|install|call[- ]?out|\blabour\b|\bhire\b|\brent\b|water (supply|usage)/i;
const ITEM_RULES = [
  [CLEANING_WORDS, '4340'],
  [/squeeze bottle|sauce bottles?|\bcontainers?\b|gastronorm|\bpan\b|tongs|timers?\b|\bscale\b|slicer|thermometer|\bmats?\b|\bshelf\b|brush/i, '4370'],
  // Takeaway packaging from any supplier. Above the food words, so "chip cup" is a cup, not chips.
  [PACKAGING_WORDS, '3100'],
  // Seasonings that carry a meat or vegetable word.
  [/chicken (salt|flour)|salt\s*-?\s*chicken|onion powder|garlic powder/i, '3064'],
  [/crispy fried onion|onions?\s*-\s*crispy|fried onions/i, '3060'],
  [/ice\s*cream/i, '3090'],
  [/cookie|scroll|brownie|cake|donut|doughnut/i, '3092'],
  [/syrup|topping|crumb|oreo|sprinkle/i, '3094'],
  [/onion rings|\bchips?\b|\bfries\b|potato gems|hash brown|\bwedges\b/i, '3030'],
  [/\bbuns?\b|\bbread\b|\bbrioche\b/i, '3020'],
  [/(rice|soy|oat|almond) milk|cream soda|\bsoda\b|root beer/i, '3082'],
  [/cheese/i, '3040'],
  [/buttermilk|sour cream|\bbutter\b|\bcream\b|\bmilk\b/i, '3042'],
  [/\boil\b/i, '3070'],
  [/bacon/i, '3014'],
  [/chicken|wingette|drumm?ette|\bwings?\b|\btenders?\b/i, '3012'],
  [/beef|patt(y|ies)|mince|brisket/i, '3010'],
  [/coca-?cola|\bcoke\b|sprite|fanta|soft drinks?/i, '3080'],
  [/\bwater\b|juice|beverages?|lemonade|kombucha/i, '3082'],
  [/mayo|ketchup|sauce|mustard|chipotle|\bbbq\b|relish|gherkin|pickle|cucumber|jalapeno|chill(i|ies)|vinegar|honey/i, '3060'],
  [/flour|\bsalt\b|pepper|paprika|powder|spice|\bdill\b|sugar|seasoning|cayenne/i, '3064'],
  [/lettuce|tomato|onion|chive|iceberg|iceburg|cabbage|avocado/i, '3050'],
];
// A packaging supplier's lines are packaging unless the item is a cleaning product. Food words on
// their lines ("sauce container", "chip cup") describe what the packaging is for, not food.
const PACKAGING_SUPPLIERS = /nupak/i;
// "Bag (15kg)", "Carton (4)" at the end of an item is how it is packed, not what it is.
const PACK_SIZE = /\s(carton|box|bag|each|tub|case|bottle|tin|pack|drum|jar|bucket|tray)?\s?\([^)]*\)\s*$/i;

// Suppliers whose whole bill is one kind of thing. Used only when the line itself does not say what
// the item is (most of these suppliers' bills arrive in Xero as a single unlabelled amount).
// A supplier that sells across several lines (Timpecha, Forest Food, Costco, the supermarkets) is
// deliberately not here: an unlabelled line from them is held until the invoice itself is read.
// Fatman is not here either: it supplies fryer oil and also cleans the fryers (Zaynn, 29 Nov 2026),
// so its lines are placed by what they say ("Oil Supply", "Clean & Filter") or held.
const SUPPLIER_RULES = [
  [/austral meat/i, '3010'],
  [/nice\s*'?n'?\s*fresh/i, '3012'],
  [/fresco/i, '3050'],
  [/biasam|uncle mungo/i, '3060'],
  [/coca-?cola/i, '3080'],
  [/sun road|stellar distribution/i, '3082'],
  [/giddy on the go/i, '3092'],
  [/alsco/i, '4342'],
  [/elmac|window warriors|chem dry/i, '4344'],
  [/hindmarsh pest/i, '4355'],
  [/silverchef|polygon/i, '4360'],
  [/adelaide hospitality warehouse|chef superstore|kitchen warehouse/i, '4370'],
  [/tbo media|costanzo/i, '4200'],
  [/facebook|meta platforms/i, '4210'],
  [/heart bookkeeping|flair books/i, '4410'],
  [/\bagl\b|blue nrg|origin energy|momentum energy|alinta/i, '4310'],
  [/^boc\b/i, '4315'],
  [/local bins|metro waste|adel wingfield/i, '4330'],
  [/telstra|launtel|starlink/i, '4470'],
  [/return to work/i, '4020'],
  [/^loke/i, '4140'],
  [/kounta|deliverect/i, '4462'],
  [/^otr$|^bp$|^united\b|^liberty$|^ampol|^shell\b/i, '4500'],
  [/shannons|ezyreg/i, '4502'],
  [/^maras group|signoriello|^luanni/i, '4300'],
  [/deft real estate/i, '4305'],
  [/officeworks/i, '4480'],
  [/^xero$|^shopify$/i, '4460'],
  [/hospo dojo/i, '4040'],
  [/australian good food guide|^agfg$/i, '4220'],
  [/st electrical|prodigy plumbing|air temp cooling|absolute cooling/i, '4350'],
];

// Supermarket shopping for new menu items goes to Menu development (Zaynn, 4 Dec 2026), but only the
// food and kitchen-supply lines. Cleaning stays a cleaning cost; anything else on the docket is held
// and asked about, never claimed. A delivery fee stays on freight.
const MENU_DEV_SUPPLIERS = /foodland/i;
const MENU_DEV_GROUPS = new Set(['foodCost']);
const MENU_DEV_KITCHEN = new Set(['4370']);
function menuDevLine(supplier, text, blank) {
  if (blank) return { code: '4230', by: 'supplier', hold: false, why: `${supplier} bills are menu development` };
  const first = FIRST_RULES.find(([words]) => words.test(text));
  if (first) return { code: first[1], by: 'item', hold: false, why: `the item reads as ${sharedLine(first[1]).name}` };
  const item = WORK_WORDS.test(text) ? null : ITEM_RULES.find(([words]) => words.test(text));
  if (item && item[1] === '4340') return { code: '4340', by: 'item', hold: false, why: 'the item is a cleaning product' };
  if (item && (MENU_DEV_GROUPS.has(sharedLine(item[1]).group) || MENU_DEV_KITCHEN.has(item[1]))) {
    return { code: '4230', by: 'supplier', hold: false, why: `${supplier} food and kitchen supplies are menu development` };
  }
  return { code: null, by: null, hold: true, why: `${supplier} lines go to menu development only when they are food or kitchen supplies, and this one does not read as either` };
}

// Words that mean the line says nothing about the item: the bill reached Xero as one amount.
const SAYS_NOTHING = /^(\.|hubdoc\b.*|)$/i;

/**
 * Where a bill line belongs on the shared lines.
 * @param {object} l
 * @param {string} l.supplier
 * @param {string} l.description  the item as printed on the invoice line
 * @param {string} [l.invoiceNumber]  a description that only repeats the supplier and invoice number says nothing
 * @returns {{ code: string|null, by: 'item'|'supplier'|null, hold: boolean, why: string }}
 */
export function placeBillLine({ supplier = '', description = '', invoiceNumber = '' }) {
  const text = String(description).replace(/\s+/g, ' ').trim().replace(/^\./, '').trim().replace(PACK_SIZE, '');
  const blank = SAYS_NOTHING.test(text) || Boolean(invoiceNumber && text.includes(String(invoiceNumber)));
  if (PACKAGING_SUPPLIERS.test(String(supplier))) {
    const code = !blank && CLEANING_WORDS.test(text) ? '4340' : '3100';
    return { code, by: code === '4340' ? 'item' : 'supplier', hold: false, why: code === '4340' ? 'the item is a cleaning product' : `${supplier} bills are packaging unless the item is a cleaning product` };
  }
  if (MENU_DEV_SUPPLIERS.test(String(supplier))) return menuDevLine(supplier, text, blank);
  if (!blank) {
    const first = FIRST_RULES.find(([words]) => words.test(text));
    if (first) return { code: first[1], by: 'item', hold: false, why: `the item reads as ${sharedLine(first[1]).name}` };
    const item = WORK_WORDS.test(text) ? null : ITEM_RULES.find(([words]) => words.test(text));
    if (item) return { code: item[1], by: 'item', hold: false, why: `the item reads as ${sharedLine(item[1]).name}` };
  }
  const who = SUPPLIER_RULES.find(([name]) => name.test(String(supplier)));
  if (who) return { code: who[1], by: 'supplier', hold: false, why: `${supplier} bills go to ${sharedLine(who[1]).name}` };
  return { code: null, by: null, hold: true, why: blank ? 'the line does not say what the item is, and this supplier sells more than one kind of thing' : 'no rule knows this item or this supplier' };
}

// ---------------------------------------------------------------------------------------------
// Re-reading a year already in Xero. A line stays on the shared line of the account it was coded
// to unless a rule can say, from the line itself, exactly which finer line it belongs to. Lines
// never cross between food and running costs here: that would be second-guessing the bookkeeper.

// Old accounts whose lines are split by what the item is. Key: the shared line the old account maps to.
const SPLIT_BY_ITEM = new Set(['3016', '3020', '3050', '3082', '3094', '3100', '3190']);
// Of those, the catch-all ones, where knowing the supplier is enough to place an unlabelled line.
// Fresh produce is here because bills from single-kind suppliers (chicken, pickles, sauces) were
// sometimes coded to it with no item detail.
const SPLIT_BY_SUPPLIER_TOO = new Set(['3016', '3050', '3082', '3094', '3100', '3190']);
// Shared lines an item or supplier rule may move such a line to.
const FOOD_SIDE = new Set(SHARED_LINES.filter((l) => l.group === 'foodCost').map((l) => l.code));
// Old accounts split by who was paid. Only these targets are allowed for each.
const SPLIT_BY_SUPPLIER = {
  '4340': ['4340', '4342', '4344', '4346', '4330'],
  '4350': ['4355'],
  '4220': ['4200', '4210'],
  '4300': ['4300', '4305'],
  '4310': ['4310', '4315'],
  '4460': ['4462', '4140'],
  '4504': ['4500', '4502'],
  '4510': ['4512'],
};
const RIDESHARE = /^uber\b|^didi\b/i;
const LOKE_SUBSCRIPTION = /loke subscription/i;

/**
 * The shared line for one line already coded in a store's Xero.
 * @param {string} store
 * @param {{ accountCode, source, contact, description, number }} l  a line from documentLines
 * @returns {{ code: string|null, moved: boolean, why: string }}  code null: the account is not placed at all
 */
export function placeCodedLine(store, l) {
  const base = placeStoreAccount(store, l.accountCode).line;
  if (!base) return { code: null, moved: false, why: 'the account is not on a shared line' };
  const stay = (why) => ({ code: base.code, moved: false, why });
  const supplier = l.contact ?? '';
  if (l.source === 'manual journal') {
    if (base.code === '4460' && LOKE_SUBSCRIPTION.test(`${l.number ?? ''} ${l.description ?? ''}`)) return { code: '4140', moved: true, why: 'the journal says it is the Loke subscription' };
    return stay('a journal stays where the bookkeeper put it');
  }
  if (SPLIT_BY_ITEM.has(base.code)) {
    const p = placeBillLine({ supplier, description: l.description, invoiceNumber: l.number ?? '' });
    // A line the bookkeeper put on a named food line (bread, produce) only moves when the item itself says so.
    // Fatman lines the bookkeeper put under food with no item detail are the oil (its fryer cleaning was coded to cleaning).
    if (p.hold && /fatman/i.test(supplier) && SPLIT_BY_SUPPLIER_TOO.has(base.code)) return { code: '3070', moved: base.code !== '3070', why: 'Fatman lines the bookkeeper put under food are cooking oil' };
    if (p.by === 'supplier' && !SPLIT_BY_SUPPLIER_TOO.has(base.code)) return stay('the line does not say what the item is, so it stays as coded');
    if (p.code && FOOD_SIDE.has(p.code)) return { code: p.code, moved: p.code !== base.code, why: p.why };
    return stay(p.code ? 'the rule points outside food cost, so it stays as coded' : p.why);
  }
  const allowed = SPLIT_BY_SUPPLIER[base.code];
  if (allowed) {
    if (base.code === '4460' && LOKE_SUBSCRIPTION.test(l.description ?? '')) return { code: '4140', moved: true, why: 'the line says it is the Loke subscription' };
    if (base.code === '4340' && /fatman/i.test(supplier)) return { code: '4346', moved: true, why: 'Fatman lines the bookkeeper put under cleaning are the fryer filter service' };
    if (base.code === '4510' && RIDESHARE.test(supplier)) return { code: '4512', moved: true, why: `${supplier} is rideshare` };
    const p = placeBillLine({ supplier, description: l.description, invoiceNumber: l.number ?? '' });
    if (p.code && allowed.includes(p.code)) return { code: p.code, moved: p.code !== base.code, why: p.why };
  }
  return stay('stays as coded');
}

/** +1 when a line adds to its account as Xero reports it, -1 when it takes away. Journals arrive already signed (debit positive). */
function lineSign(l, accountIsIncome) {
  const credit = l.source === 'receive money' || l.source === 'sales invoice';
  if (l.source === 'manual journal') return accountIsIncome ? -1 : 1;
  return (credit ? -1 : 1) * (accountIsIncome ? -1 : 1);
}

/**
 * A store's year on the detailed shared lines. Every account's Xero total is kept: the lines a rule
 * can place exactly move to their finer line, and whatever is left (unlabelled lines, pay runs, anything
 * not in the line read) stays on the account's own shared line. So each total still agrees to the cent.
 * @param {string} store
 * @param {Array} accounts  Xero Accounts
 * @param {Array} rows   [{ code, cents }] Xero's profit and loss by account for the period
 * @param {Array} lines  documentLines for the same period
 * @returns {ReturnType<typeof sharedPnl> & { moved: Array<{ from, to, cents, lines }> }}
 */
export function detailedPnl(store, accounts, rows, lines) {
  const type = new Map(accounts.map((a) => [String(a.Code), a.Type]));
  const total = new Map(rows.map((r) => [String(r.code), r.cents]));
  const out = new Map();   // shared code -> cents
  const moves = new Map(); // 'old>new' -> { cents, lines }
  const add = (code, cents) => out.set(code, (out.get(code) ?? 0) + cents);
  const movedOff = new Map();
  for (const l of lines) {
    const code = String(l.accountCode);
    if (!total.has(code)) continue; // not a profit and loss account in this period
    const place = placeCodedLine(store, l);
    if (!place.moved) continue;
    const cents = l.netCents * lineSign(l, INCOME_TYPES.has(type.get(code)));
    add(place.code, cents);
    movedOff.set(code, (movedOff.get(code) ?? 0) + cents);
    const key = `${code}>${place.code}`;
    const m = moves.get(key) ?? { from: code, to: place.code, cents: 0, lines: 0 };
    m.cents += cents; m.lines += 1; moves.set(key, m);
  }
  const notPlaced = [];
  let totalIn = 0;
  for (const [code, cents] of total) {
    totalIn += cents;
    const place = placeStoreAccount(store, code);
    if (!place.line) { if (cents !== 0) notPlaced.push({ code, cents, why: place.known ? 'retired account has money on it' : 'account is not in the lookup' }); continue; }
    add(place.line.code, cents - (movedOff.get(code) ?? 0));
  }
  const result = SHARED_LINES.filter((l) => out.has(l.code)).map((l) => ({ code: l.code, name: l.name, group: l.group, section: l.section, cents: out.get(l.code) }));
  const totals = Object.fromEntries(GROUPS.map((g) => [g, result.filter((l) => l.group === g).reduce((t, l) => t + l.cents, 0)]));
  const placed = result.reduce((t, l) => t + l.cents, 0) + notPlaced.reduce((t, l) => t + l.cents, 0);
  return { lines: result, notPlaced, totals, moved: [...moves.values()], agrees: notPlaced.length === 0 && placed === totalIn };
}

// ---------------------------------------------------------------------------------------------
// What would have to change in a store's Xero file for it to carry the shared lines exactly.
// A list for a person to approve. Nothing here talks to Xero.

/**
 * @param {string} store
 * @param {Array} accounts  Xero Accounts for that store
 * @param {Array} [rows]    [{ code, cents }] the period's profit and loss by account, to pick which account keeps its history under the new name
 * @returns {Array<{ action: 'rename'|'merge'|'create'|'archive'|'leave', code: string|null, name: string|null, to: object|null, cents: number, changes: string[] }>}
 *   rename: the account takes the shared number and name; its history comes with it.
 *   merge: a second account feeding the same shared line; its lines are moved across and it is archived.
 *   create: a shared line this store has no account for yet.
 *   archive: an account no shared line uses.  leave: already archived, or one of Xero's own accounts.
 */
export function planXeroChanges(store, accounts, rows = []) {
  const rowsByCode = storeLookup(store);
  const cents = new Map(rows.map((r) => [String(r.code), r.cents]));
  const inXero = accounts.filter((a) => a.Code && P_AND_L_TYPES.has(a.Type));
  const feeders = new Map();
  const plan = [];
  for (const a of inXero) {
    const row = rowsByCode.get(String(a.Code));
    if (!row) { plan.push({ action: 'leave', code: String(a.Code), name: a.Name, to: null, cents: cents.get(String(a.Code)) ?? 0, changes: ['not in the lookup: decide where it belongs first'] }); continue; }
    if (!row.to) {
      const own = Boolean(a.SystemAccount);
      plan.push({ action: a.Status === 'ARCHIVED' || own ? 'leave' : 'archive', code: row.code, name: a.Name, to: null, cents: cents.get(row.code) ?? 0, changes: own ? ['one of Xero’s own accounts'] : a.Status === 'ARCHIVED' ? ['already archived'] : [] });
      continue;
    }
    feeders.set(row.to, [...(feeders.get(row.to) ?? []), a]);
  }
  for (const shared of SHARED_LINES) {
    const list = (feeders.get(shared.code) ?? []).sort((x, y) => (x.Status === 'ARCHIVED') - (y.Status === 'ARCHIVED') || Math.abs(cents.get(String(y.Code)) ?? 0) - Math.abs(cents.get(String(x.Code)) ?? 0) || String(x.Code).localeCompare(String(y.Code)));
    if (!list.length) { plan.push({ action: 'create', code: null, name: null, to: shared, cents: 0, changes: [`type ${shared.type}`, `GST ${shared.tax}`] }); continue; }
    list.forEach((a, i) => {
      const changes = [];
      if (i === 0) {
        if (a.Status === 'ARCHIVED') changes.push('restore from archive');
        if (a.Type !== shared.type) changes.push(`type ${a.Type} to ${shared.type}`);
        if (a.TaxType !== shared.tax) changes.push(`GST ${a.TaxType} to ${shared.tax}`);
      } else changes.push((cents.get(String(a.Code)) ?? 0) === 0 ? 'nothing on it this year' : 'move its lines across first');
      plan.push({ action: i === 0 ? 'rename' : 'merge', code: String(a.Code), name: a.Name, to: shared, cents: cents.get(String(a.Code)) ?? 0, changes });
    });
  }
  return plan;
}
