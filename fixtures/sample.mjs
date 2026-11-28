// A made-up set of books for two stores, used for tests and for running the dashboard before
// any real connection exists. Nothing here is real: sales, staff, invoices and bank lines are
// generated. Supplier names are the four Stax order from, so the screens read naturally.

const iso = (t) => new Date(t).toISOString().slice(0, 10);
const utc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const addDays = (s, n) => iso(utc(s) + n * 86400000);

function rng(seed) {
  let x = seed;
  return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; };
}

const DAY_WEIGHT = [0.9, 0.7, 0.8, 0.9, 1.05, 1.45, 1.3]; // Sun..Sat

function buildStore({ key, name, seed, dailySalesCents, foodRate, labourRate, runningCents, today, weeksBack, quirks }) {
  const rand = rng(seed);
  // Weeks run Monday to Sunday. Find the Sunday that ends the current week.
  const dow = new Date(utc(today)).getUTCDay();
  const thisSunday = addDays(today, (7 - dow) % 7);
  const pos = [], bank = [], weeks = [];
  let stock = Math.round(dailySalesCents * 1.6);

  for (let w = weeksBack; w >= 0; w--) {
    const weekEnding = addDays(thisSunday, -7 * w);
    const weekDates = Array.from({ length: 7 }, (_, i) => addDays(weekEnding, i - 6));
    const current = w === 0;
    let weekGross = 0, uberGross = 0;
    for (const date of weekDates) {
      if (date > today) continue;
      const day = new Date(utc(date)).getUTCDay();
      const gross = Math.round(dailySalesCents * DAY_WEIGHT[day] * (0.92 + rand() * 0.16));
      const uber = Math.round(gross * 0.18), cash = Math.round(gross * 0.06), eftpos = gross - uber - cash;
      weekGross += gross; uberGross += uber;
      pos.push({ date, tender: 'eftpos', grossCents: eftpos }, { date, tender: 'cash', grossCents: cash }, { date, tender: 'uber', grossCents: uber });
      if (date < today) {
        const short = quirks.shortEftposOn === date ? quirks.shortByCents : 0;
        bank.push({ id: `${key}-e-${date}`, date, tender: 'eftpos', amountCents: eftpos - short });
        bank.push({ id: `${key}-c-${date}`, date, tender: 'cash', amountCents: cash });
      }
    }
    if (!current) {
      const fee = Math.round(uberGross * 0.3);
      bank.push({ id: `${key}-u-${weekEnding}`, date: addDays(weekEnding, 2), tender: 'uber', amountCents: uberGross - fee, feeCents: fee, coversFrom: weekDates[0], coversTo: weekEnding });
    }
    const salesEx = Math.round(weekGross / 1.1);
    const usage = Math.round(salesEx * foodRate * (0.97 + rand() * 0.06));
    const closing = Math.round(stock * (0.9 + rand() * 0.2));
    const purchases = usage + closing - stock;
    const wages = Math.round(salesEx * labourRate * (0.96 + rand() * 0.08) / 1.12);
    weeks.push({
      weekEnding, weekDates,
      stock: { openingCents: stock, purchasesCents: purchases, closingCents: current ? null : closing },
      payRun: { posted: !current, wagesCents: wages, superCents: Math.round(wages * 0.12) },
      runningCents: Math.round(runningCents * (current ? 6 / 7 : 1)),
      invoicesOutstanding: current ? quirks.invoicesOutstanding : 0,
    });
    if (!current) stock = closing;
  }
  // The last seven nights' till closes, in the shape Kitchen's Books feed returns them.
  const closes = [];
  for (let n = 7; n >= 1; n--) {
    const date = addDays(today, -n);
    const till = Object.fromEntries(pos.filter((p) => p.date === date).map((p) => [p.tender, p.grossCents]));
    const notClosed = quirks.notClosedOn === date;
    const cashCounted = till.cash - (quirks.cashShortOn === date ? quirks.cashShortCents : 0);
    closes.push({ schema: 'stax-books-close', version: 1, site: key, date, closed: !notClosed, pulledAt: `${addDays(date, 1)}T20:30:00Z`, reconciliations: notClosed ? [] : [{
      id: `${key}-close-${date}`, level: 'site', createdAt: `${date}T12:45:00Z`,
      payments: [
        { name: 'EFTPOS', sales: { recordedCents: till.eftpos, countedCents: till.eftpos } },
        // The stores count the float with the cash and enter it at close as "money in" (a made-up $300 here).
        { name: 'Cash', sales: { recordedCents: till.cash, countedCents: cashCounted + 30000 }, moneyInCents: 30000, moneyOutCents: 0 },
        { name: 'Uber Eats', sales: { recordedCents: till.uber, countedCents: null } },
      ],
    }] });
  }
  return { key, name, pos, bank, weeks, closes, closeTolerance: { cash: 500 }, takingsRules: { eftpos: { settleDays: 2 }, cash: { settleDays: 7 }, uber: { settleDays: 10, maxFeeRate: 0.35 } } };
}

const SUPPLIERS = {
  timpecha: { id: 'timpecha', name: 'Timpecha', confirmed: true, bank: { bsb: '065-000', accountNumber: '10000001', accountName: 'Timpecha' } },
  nicenfresh: { id: 'nicenfresh', name: "Nice n' Fresh", confirmed: true, bank: { bsb: '065-000', accountNumber: '10000002', accountName: 'Nice n Fresh' } },
  nupak: { id: 'nupak', name: 'Nupak', confirmed: true, bank: { bsb: '065-000', accountNumber: '10000003', accountName: 'Nupak' } },
  fresco: { id: 'fresco', name: 'Fresco', confirmed: true, bank: { bsb: '065-000', accountNumber: '10000004', accountName: 'Fresco' } },
};
const CATALOGUE = {
  CHICK: { name: 'Chicken thigh fillet, per kg', unitCents: 920 },
  BUNS: { name: 'Milk buns, tray of 60', unitCents: 3300 },
  LETT: { name: 'Iceberg lettuce, each', unitCents: 380 },
  BOX: { name: 'Burger box, carton of 250', unitCents: 4200 },
  TOM: { name: 'Tomatoes, 10 kg', unitCents: 2600 },
  CUP: { name: 'Drink cup, sleeve', unitCents: 0 }, // no agreed price on file
};

function invoice(store, supplierId, number, date, lines, extra = {}) {
  const full = lines.map(([sku, qty, unitCents]) => ({ sku, description: CATALOGUE[sku].name, qty, unitCents, lineCents: qty * unitCents }));
  return {
    invoice: { supplierId, number, date, store, lines: full, gstCents: 0, totalCents: full.reduce((t, l) => t + l.lineCents, 0), bank: { ...SUPPLIERS[supplierId].bank }, ...extra },
    order: { store, lines: full.map((l) => ({ sku: l.sku, qty: l.qty })) },
  };
}

function storeExtras(key, today) {
  const d = (n) => addDays(today, n);
  const prospect = key === 'prospect';
  const invoices = prospect ? [
    invoice(key, 'timpecha', 'T-77090', d(-12), [['CHICK', 60, 980]]),
    invoice(key, 'timpecha', 'T-77102', d(-2), [['CHICK', 180, 980], ['TOM', 6, 2600]]),
    invoice(key, 'fresco', 'F-20931', d(-1), [['BUNS', 14, 3450]]),
    invoice(key, 'nicenfresh', 'N-5521', d(-9), [['LETT', 70, 320]]),
    invoice(key, 'nicenfresh', 'N-5560', d(-2), [['LETT', 80, 320], ['TOM', 8, 2600]]),
    invoice(key, 'nupak', 'P-48190', d(-3), [['BOX', 10, 4050], ['CUP', 20, 610]]),
  ] : [
    invoice(key, 'timpecha', 'T-77095', d(-10), [['CHICK', 50, 980]]),
    invoice(key, 'timpecha', 'T-77110', d(-2), [['CHICK', 90, 980]]),
    invoice(key, 'fresco', 'F-20940', d(-1), [['BUNS', 11, 3300]]),
    invoice(key, 'nicenfresh', 'N-5566', d(-2), [['LETT', 60, 320]]),
    invoice(key, 'nupak', 'P-48213', d(-1), [['BOX', 9, 4200]], { bank: { bsb: '484-799', accountNumber: '55556666' } }),
  ];
  const bill = (id, supplierId, number, amountCents, dueDate, status = 'approved') => ({ id, supplierId, supplierName: SUPPLIERS[supplierId].name, number, amountCents, dueDate, status });
  const bills = prospect
    ? [bill('pb1', 'fresco', 'F-20880', 46200, d(3)), bill('pb2', 'nupak', 'P-48101', 58800, d(4)), bill('pb3', 'nicenfresh', 'N-5490', 31500, d(2)), bill('pb4', 'timpecha', 'T-77001', 110400, d(5)), bill('pb5', 'fresco', 'F-20801', 39600, d(-20), 'paid')]
    : [bill('gb1', 'fresco', 'F-20885', 36300, d(3)), bill('gb2', 'nicenfresh', 'N-5495', 26600, d(2)), bill('gb3', 'timpecha', 'T-77020', 92000, d(5)), bill('gb4', 'nupak', 'P-48050', 42000, d(-18), 'paid')];

  const staff = prospect ? 16 : 14;
  const rand = rng(prospect ? 11 : 29);
  const expected = Array.from({ length: staff }, (_, i) => {
    const hours = 12 + Math.round(rand() * 22);
    const gross = hours * 3150;
    return { employeeId: `${key}-${i + 1}`, name: `Person ${i + 1}`, grossCents: gross, hours };
  });
  if (!prospect) expected[staff - 1].firstPay = true;
  const payslips = expected.map((e) => {
    const tax = Math.round(e.grossCents * 0.11);
    return { employeeId: e.employeeId, name: e.name, grossCents: e.grossCents, hours: e.hours, taxCents: tax, superCents: Math.round(e.grossCents * 0.12), netCents: e.grossCents - tax };
  });
  const total = payslips.reduce((t, p) => t + p.grossCents, 0);
  const dow = new Date(utc(today)).getUTCDay();
  const nextTuesday = addDays(today, ((2 - dow + 7) % 7) || 7);
  const lastTuesday = addDays(nextTuesday, -7);
  return {
    suppliers: structuredClone(SUPPLIERS), catalogue: CATALOGUE, invoices, bills,
    bankBalanceCents: prospect ? 2841530 : 1962075,
    limits: { perBillCents: 150000, weeklyCapCents: 900000, cashFloorCents: 1000000, averageWeekCents: prospect ? 520000 : 430000, spikeRatio: 1.3, priceToleranceCents: 0 },
    payRunDraft: { payDay: nextTuesday, payslips, expected, recentTotalsCents: [total * 0.97, total * 1.02, total * 0.99].map(Math.round) },
    lastPayRun: { payDay: lastTuesday, superCents: Math.round(total * 0.12), receivedOn: null },
  };
}

export function sampleBooks(today = '2026-11-28') {
  const stores = {};
  const defs = [
    { key: 'prospect', name: 'Prospect', seed: 7, dailySalesCents: 430000, foodRate: 0.312, labourRate: 0.274, runningCents: 520000, quirks: { invoicesOutstanding: 1, cashShortOn: addDays(today, -3), cashShortCents: 2500 } },
    { key: 'grove', name: 'Golden Grove', seed: 19, dailySalesCents: 360000, foodRate: 0.338, labourRate: 0.319, runningCents: 470000, quirks: { shortEftposOn: addDays(today, -2), shortByCents: 4000, invoicesOutstanding: 2 } },
  ];
  for (const def of defs) stores[def.key] = { ...buildStore({ ...def, today, weeksBack: 8 }), ...storeExtras(def.key, today) };
  return { today, sample: true, targets: { food: 32, labour: 28 }, holidays: ['2026-12-25', '2026-12-28', '2027-01-01', '2027-01-26'], stores };
}
