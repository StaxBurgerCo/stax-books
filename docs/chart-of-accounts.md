# One set of profit and loss lines for both stores

Owned by the "Unify the Xero accounts across both stores" thread. Nothing here changes Xero.

Prospect and Golden Grove are two companies with two Xero files. Their charts of accounts do not match
(312 is Meat in one and Breads in the other), so Books never works on a Xero code directly. It looks the
store's code up in `src/chart-of-accounts.mjs` and works on the shared line.

## What is in `src/chart-of-accounts.mjs`
- `SHARED_LINES`: the shared lines (four-digit numbers, name, Xero type, usual GST setting, group, section).
  Groups are the ones the profit and loss is read in: sales, other income, food cost, labour, running costs.
- `STORE_ACCOUNTS`: each store's own Xero accounts and the shared line each feeds. A blank means retired.
- `checkStoreChart(store, accounts)`: run it on the chart as read from Xero before trusting a figure. It
  reports an account that is new, renamed, on the wrong side, or gone. Nothing is guessed.
- `sharedPnl(store, rows)`: a store's profit and loss re-laid on the shared lines. Totals must agree to the cent.
- `placeBillLine({ supplier, description, invoiceNumber })`: where a bill line belongs. The item decides
  first, then the supplier (only suppliers that sell one kind of thing), otherwise the line is held.
  GST is never decided here: it is what the invoice line shows.
- `placeCodedLine(store, line)` and `detailedPnl(...)`: a year already in Xero, re-read onto the finer lines.
  A line only moves to a finer line of the same kind when the line itself says what it is. Whatever a rule
  cannot place exactly stays on its account's own line, so every account total still agrees with Xero.
- `planXeroChanges(store, accounts, rows)`: the list of renames, merges, new accounts and archives that would
  make a store's Xero file carry the shared lines exactly. A list for a person to approve.

## Decisions
- Zaynn, 29 Nov 2026: both Xero files are to carry the identical account list ("carbon copy"), broken down
  in detail by area of cost. The stores stay two companies with two BAS.
- Nothing is changed in live Xero until Zaynn says go, after his accountant signs off the proposal.
- Until then Books uses the lookup, so both stores already read on the same lines.

## When the Xero files are changed
`STORE_ACCOUNTS` becomes the same list for both stores (shared code to shared code). Run `checkStoreChart`
on both, then compare 12 months through `sharedPnl` before and after: every total must be unchanged.

## Known limits
- About half of Timpecha's bills reached Xero as one unlabelled amount, so that history stays on
  "Food - Other, not split" until those invoices are read line by line.
- "Austral Meat is beef" and "Nice 'n' Fresh is chicken": confirmed by Zaynn, 29 Nov 2026.
- Fatman supplies fryer oil and also cleans the fryers (Zaynn, 29 Nov 2026), so it is not a single-kind
  supplier: a new Fatman line with no item detail is held. Past lump lines keep the side the bookkeeper chose.
- A line that describes work done, a hire or rent is never placed by a product word in it. Delivery
  charges on any bill go to 4490 Freight and courier.
- 4230 Menu development (Zaynn, 4 Dec 2026): Foodland shopping is for trying new menu items. A Foodland
  line that reads as food, drink, packaging or kitchen smallwares goes to 4230, cleaning to 4340, delivery
  to 4490; any other line is held and asked about. GST is taken per line from the invoice. Past Foodland
  lines in Xero keep the account they were coded to.
