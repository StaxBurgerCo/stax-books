// The shared profit and loss lines, each store's lookup, and the placement rules. Made-up figures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SHARED_LINES, STORE_ACCOUNTS, GROUPS, sharedLine, placeStoreAccount, storeCodesFor, checkStoreChart, sharedPnl, placeBillLine, placeCodedLine, detailedPnl, planXeroChanges } from '../src/chart-of-accounts.mjs';

const chartOf = (store, extra = []) => [
  ...STORE_ACCOUNTS[store].map((r) => {
    const to = r.to ? sharedLine(r.to) : null;
    return { Code: r.code, Name: r.name, Type: to ? to.type : (Number.parseInt(r.code, 10) < 300 ? 'SALES' : 'EXPENSE'), TaxType: to ? to.tax : 'INPUT', Status: 'ACTIVE' };
  }),
  { Code: '800', Name: 'Accounts Payable', Type: 'CURRLIAB', TaxType: 'BASEXCLUDED', Status: 'ACTIVE' },
  ...extra,
];

test('shared lines: codes are unique, four digits, and every group is one the profit and loss knows', () => {
  const codes = SHARED_LINES.map((l) => l.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const l of SHARED_LINES) { assert.match(l.code, /^\d{4}$/); assert.ok(GROUPS.includes(l.group), l.code); }
  assert.deepEqual(codes, [...codes].sort());
});

test('lookups: every store account points at a real shared line or is retired, and no store code is listed twice', () => {
  for (const [store, rows] of Object.entries(STORE_ACCOUNTS)) {
    assert.equal(new Set(rows.map((r) => r.code)).size, rows.length, store);
    for (const r of rows) if (r.to) assert.ok(sharedLine(r.to), `${store} ${r.code} points at ${r.to}`);
  }
});

test('the same shared line is reached from different store codes', () => {
  assert.equal(placeStoreAccount('prospect', '318').line.name, 'Food - Buns and bread');
  assert.equal(placeStoreAccount('grove', '312').line.name, 'Food - Buns and bread');
  assert.equal(placeStoreAccount('prospect', '407').line.code, placeStoreAccount('grove', '408').line.code);
  assert.deepEqual(storeCodesFor('prospect', '4100'), ['408']);
  assert.deepEqual(storeCodesFor('grove', '4100'), ['407']);
  assert.deepEqual(placeStoreAccount('grove', '999'), { line: null, known: false, retired: false });
  assert.equal(placeStoreAccount('prospect', '215').retired, true);
  assert.throws(() => placeStoreAccount('unley', '200'), /No account lookup/);
});

test('chart check: clean when Xero matches the lookup; a new, renamed, wrong-side or missing account is reported', () => {
  assert.equal(checkStoreChart('grove', chartOf('grove')).ok, true);
  const changed = chartOf('grove', [{ Code: '499x', Name: 'Sundry', Type: 'EXPENSE', Status: 'ACTIVE' }])
    .filter((a) => a.Code !== '469')
    .map((a) => (a.Code === '312' ? { ...a, Name: 'COGS - Meat' } : a.Code === '200' ? { ...a, Type: 'EXPENSE' } : a));
  const check = checkStoreChart('grove', changed);
  assert.equal(check.ok, false);
  assert.deepEqual(check.notInLookup.map((a) => a.code), ['499x']);
  assert.deepEqual(check.renamed, [{ code: '312', expected: 'COGS - Breads', found: 'COGS - Meat' }]);
  assert.deepEqual(check.wrongSide.map((a) => a.code), ['200']);
  assert.deepEqual(check.gone, [{ code: '469', name: 'Rent' }]);
});

test('re-laid profit and loss: both stores land on the same lines and the totals come back to the cent', () => {
  const prospect = sharedPnl('prospect', [{ code: '211', cents: 1000000 }, { code: '312', cents: 300000 }, { code: '318', cents: 50000 }, { code: '477', cents: 250000 }, { code: '407', cents: 9000 }]);
  const grove = sharedPnl('grove', [{ code: '204', cents: 900000 }, { code: '318', cents: 280000 }, { code: '312', cents: 45000 }, { code: '477', cents: 240000 }, { code: '408', cents: 8000 }]);
  assert.equal(prospect.agrees, true);
  assert.deepEqual(prospect.lines.map((l) => l.code), grove.lines.map((l) => l.code));
  assert.deepEqual(prospect.totals, { sales: 1000000, otherIncome: 0, foodCost: 350000, labour: 250000, runningCosts: 9000 });
  assert.equal(grove.lines.find((l) => l.code === '3020').cents, 45000);
});

test('re-laid profit and loss: money on an unknown or retired account is reported, never dropped', () => {
  const result = sharedPnl('grove', [{ code: '204', cents: 100 }, { code: '999', cents: 55 }, { code: '324', cents: 20 }, { code: '418', cents: 0 }]);
  assert.equal(result.agrees, false);
  assert.deepEqual(result.notPlaced.map((n) => [n.code, n.cents]), [['999', 55], ['324', 20]]);
  assert.throws(() => sharedPnl('grove', [{ code: '204', cents: 1.5 }]), /whole cents/);
});

test('bill lines: the item decides first', () => {
  const at = (description, supplier = 'Northside Wholesale') => placeBillLine({ supplier, description }).code;
  assert.equal(at("Chips - Supa Crunch 10mm 'Edgells' Box (6 x 2Kg)"), '3030');
  assert.equal(at("Onion Rings - Beer Battered"), '3030');
  assert.equal(at("Onion Powder 'Windsor Farm'"), '3064');
  assert.equal(at('Chicken Salt Bag (15kg)'), '3064');
  assert.equal(at('Chicken Breast Steaks 120-140gm'), '3012');
  assert.equal(at('Bacon Streaky 2.5kg'), '3014');
  assert.equal(at("Ice Cream - Chocolate Chip Cookie Dough"), '3090');
  assert.equal(at("Cheese - Hi-Melt Burger Slices Carton (4)"), '3040');
  assert.equal(at("Buttermilk 'Dairy Farmers'"), '3042');
  assert.equal(at("Frozen Potato Buns - Roll 4\""), '3020');
  assert.equal(at('Mayonnaise - Whole Egg (14Kg)'), '3060');
  assert.equal(at('Oil Supply 20 Ltr 12.3.26', 'Fatman SA'), '3070');
  assert.equal(at('Clean & Filter 12.3.26', 'Fatman SA'), '4346');
});

test('bill lines: a packaging supplier is packaging unless the item is a cleaning product', () => {
  assert.equal(placeBillLine({ supplier: 'Nupak Australia Pty Ltd', description: '100ML ROUND SAUCE CONTAINER' }).code, '3100');
  assert.equal(placeBillLine({ supplier: 'Nupak Australia Pty Ltd', description: 'S-FOLD PREMIUM HAND TOWEL CTN 2400' }).code, '4340');
  assert.equal(placeBillLine({ supplier: 'Nupak Australia Pty Ltd', description: '.' }).code, '3100');
});

test('bill lines: an unlabelled line goes by supplier only when that supplier sells one kind of thing, otherwise it is held', () => {
  assert.deepEqual([placeBillLine({ supplier: 'Coca-Cola Europacific Partners', description: 'Hubdoc - 123' }).code, placeBillLine({ supplier: 'Coca-Cola Europacific Partners', description: 'Hubdoc - 123' }).by], ['3080', 'supplier']);
  const held = placeBillLine({ supplier: 'Timpecha Wholesalers', description: 'Hubdoc - 584492601 (Tax Exempt)' });
  assert.equal(held.code, null);
  assert.equal(held.hold, true);
  assert.equal(placeBillLine({ supplier: 'Timpecha Wholesalers', description: 'Timpecha - INV-77', invoiceNumber: 'INV-77' }).hold, true);
  assert.equal(placeBillLine({ supplier: 'Somebody New', description: 'Widget' }).hold, true);
});

test('a year already in Xero: lines move only to a finer line, journals stay, named food lines move only on the item', () => {
  const bill = (accountCode, contact, description) => ({ source: 'bill', accountCode, contact, description, number: 'X1' });
  assert.equal(placeCodedLine('prospect', bill('319', 'Timpecha Wholesalers', "Chips - Supa Crunch")).code, '3030');
  assert.deepEqual(placeCodedLine('prospect', bill('319', 'Timpecha Wholesalers', '.')), { code: '3190', moved: false, why: 'the line does not say what the item is, and this supplier sells more than one kind of thing' });
  assert.equal(placeCodedLine('grove', bill('322', 'Fatman SA', '.')).code, '3070');
  assert.equal(placeCodedLine('grove', bill('415', 'Fatman SA', '.')).code, '4346');
  assert.equal(placeCodedLine('grove', bill('415', 'Alsco Pty Limited', '.')).code, '4342');
  assert.equal(placeCodedLine('prospect', bill('315', "Nice 'n' Fresh", '.')).code, '3012'); // coded to produce, says nothing: a chicken-only supplier, so chicken
  assert.equal(placeCodedLine('prospect', bill('315', 'Corner Greengrocer', '.')).moved, false); // unknown supplier, says nothing: stays produce
  assert.equal(placeCodedLine('prospect', bill('315', 'BiaSam', 'Dill Cucumbers 20kg')).code, '3060');
  assert.equal(placeCodedLine('prospect', bill('312', 'Austral Meat', 'Hubdoc - 1')).code, '3010');
  assert.equal(placeCodedLine('prospect', { source: 'manual journal', accountCode: '319', contact: null, description: '', number: 'Reallocate bread' }).moved, false);
  assert.equal(placeCodedLine('grove', { source: 'manual journal', accountCode: '485', contact: null, description: '', number: 'To recognise LOKE subscription' }).code, '4140');
  assert.equal(placeCodedLine('prospect', { source: 'spend money', accountCode: '492', contact: 'Uber', description: '' }).code, '4512');
  assert.equal(placeCodedLine('prospect', { source: 'receive money', accountCode: '214', contact: 'Uber', description: '' }).code, '2030'); // a sales receipt is never touched
  assert.equal(placeCodedLine('prospect', bill('999', 'Anyone', 'x')).code, null);
});

test('detailed year: placed lines move, the rest of each account stays put, totals still agree', () => {
  const accounts = chartOf('prospect');
  const rows = [{ code: '211', cents: 500000 }, { code: '319', cents: 100000 }, { code: '409', cents: 20000 }, { code: '477', cents: 150000 }];
  const lines = [
    { source: 'bill', accountCode: '319', contact: 'Timpecha Wholesalers', description: 'Chips - Supa Crunch', netCents: 40000, number: 'A' },
    { source: 'bill', accountCode: '319', contact: 'Timpecha Wholesalers', description: 'Hubdoc - 1', netCents: 35000, number: 'B' },
    { source: 'bill', accountCode: '319', contact: 'Fatman SA', description: 'Oil Supply 20 Ltr', netCents: 30000, number: 'C' },
    { source: 'receive money', accountCode: '319', contact: 'Fatman SA', description: 'Oil Supply refund', netCents: 5000, number: 'D' },
    { source: 'bill', accountCode: '409', contact: 'Alsco Pty Limited', description: '.', netCents: 12000, number: 'E' },
    { source: 'receive money', accountCode: '211', contact: 'Tyro', description: '', netCents: 500000, number: 'F' },
  ];
  const year = detailedPnl('prospect', accounts, rows, lines);
  assert.equal(year.agrees, true);
  const cents = Object.fromEntries(year.lines.map((l) => [l.code, l.cents]));
  assert.deepEqual(cents, { 2010: 500000, 3030: 40000, 3070: 25000, 3190: 35000, 4000: 150000, 4340: 8000, 4342: 12000 });
  assert.deepEqual(year.totals, { sales: 500000, otherIncome: 0, foodCost: 100000, labour: 150000, runningCosts: 20000 });
});

test('Xero change list: rename keeps history, a second feeder merges, missing lines are created, unused ones archived', () => {
  const accounts = chartOf('grove').map((a) => (a.Code === '461' ? { ...a, Status: 'ARCHIVED' } : a.Code === '477' ? { ...a, TaxType: 'INPUT' } : a));
  const plan = planXeroChanges('grove', accounts, [{ code: '322', cents: 900 }, { code: '310', cents: 20 }]);
  const of = (code) => plan.find((p) => p.code === code);
  assert.deepEqual([of('312').action, of('312').to.code, of('312').to.name], ['rename', '3020', 'Food - Buns and bread']);
  assert.deepEqual([of('322').action, of('310').action, of('328').action], ['rename', 'merge', 'merge']);
  assert.deepEqual(of('310').changes, ['move its lines across first']);
  assert.deepEqual(of('328').changes, ['nothing on it this year']);
  assert.deepEqual(of('477').changes, ['GST INPUT to BASEXCLUDED']);
  assert.equal(of('324').action, 'archive');
  assert.equal(of('461').action, 'leave');
  assert.ok(plan.some((p) => p.action === 'create' && p.to.code === '3030'));
  // After the plan both stores carry exactly the shared lines.
  for (const store of ['prospect', 'grove']) {
    const after = planXeroChanges(store, chartOf(store)).filter((p) => p.action === 'rename' || p.action === 'create').map((p) => p.to.code).sort();
    assert.deepEqual(after, SHARED_LINES.map((l) => l.code));
  }
});

test('bill lines: work done is not a product, delivery charges go to freight, a two-kind supplier is held', () => {
  const at = (supplier, description) => placeBillLine({ supplier, description });
  assert.equal(at('Cool Fridge Repairs', 'Repair and service chicken fridge').hold, true);
  assert.equal(at('Air Temp Cooling Solutions', 'Repair and service chicken fridge').code, '4350');
  assert.equal(at('Sparky Co', 'Attended to investigate oil in power points').hold, true);
  assert.equal(at('Some Landlord', 'Water supply and water usage').hold, true);
  assert.equal(at('Giddy On The Go Pty Ltd', 'Delivery Fees - Week Ending 26 Jun').code, '4490');
  assert.equal(at('Austral Meat', 'Service Fee and Fuel Levy').code, '4490');
  assert.equal(at('Fatman SA', 'Oil Supply 20 Ltr').code, '3070');
  assert.equal(at('Fatman SA', 'Clean & Filter 10.3.26').code, '4346');
  assert.equal(at('Fatman SA', '.').hold, true); // oil and fryer cleaning both come from Fatman
  assert.equal(at('Sun Road Food and Beverage', 'Usa Cans 355ml Cream Soda').code, '3082');
  assert.equal(at('Nupak Australia Pty Ltd', '15L MAJOR RINSE AID BLUE FOR AUTO MACHINE').code, '4340');
  assert.equal(at('Soul Catering Origin', '').hold, true); // "origin" alone is not the power company
  assert.equal(at('Origin Energy', '').code, '4310');
});

test('packaging and pest control place by the item from any supplier', () => {
  const at = (supplier, description) => placeBillLine({ supplier, description }).code;
  assert.equal(at('Made Up Packaging Co', 'Burger Box Large'), '3100');
  assert.equal(at('Made Up Packaging Co', 'Drink Cup 16oz'), '3100');
  assert.equal(at('Made Up Wholesale', 'Chip Cup 12oz'), '3100'); // a cup for chips, not chips
  assert.equal(at('Made Up Pest Co', 'Monthly pest service'), '4355'); // a service, still pest control
  assert.equal(at('Nupak', 'KRAFT NAPKIN 6000/CTN (MADEUP1)'), '3100'); // the bracket code at the end is ignored
});

test('Foodland food and kitchen lines go to menu development, other lines are held', () => {
  const at = (description) => placeBillLine({ supplier: 'Made Up Foodland', description });
  assert.equal(at('Beef Mince 1kg').code, '4230'); // not beef stock
  assert.equal(at('Burger Buns 6pk').code, '4230');
  assert.equal(at('Tongs').code, '4230');
  assert.equal(at('Dishwashing Liquid').code, '4340');
  assert.equal(at('.').code, '4230'); // one amount, nothing said
  const other = at('Birthday Card');
  assert.equal(other.code, null);
  assert.equal(other.hold, true);
  assert.equal(sharedLine('4230').name, 'Menu development');
});

test('each store has one general food account, and it maps to 3190', async () => {
  const { generalFoodAccount } = await import('../src/chart-of-accounts.mjs');
  for (const store of ['prospect', 'grove']) {
    const code = generalFoodAccount(store);
    assert.equal(STORE_ACCOUNTS[store].find((r) => r.code === code).to, '3190');
  }
  assert.equal(generalFoodAccount('grove'), '322');
  assert.equal(generalFoodAccount('nowhere'), null);
});
