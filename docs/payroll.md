# Payroll in Books: pay runs, super, leave and award rates

Owned by the "Automate pay runs and super in Books" thread. Workforce still does the roster, the time clock,
sending approved hours to Xero and making the draft pay run. Books takes it from there.

## What Books does by itself
1. **Checks the draft pay run** (`src/payroll-match.mjs`). Every 30 minutes it reads the draft pay run and
   every payslip from Xero and the same week from Workforce, and compares them person by person:
   hours and hourly rate on each Xero pay item, each rate against the award minimum, gross pay, leave
   paid against leave approved, super (12% of ordinary earnings, none owed to under 18s on 30 hours or
   less, none on overtime), net pay, the week, the pay calendar, the payment date, and that the pay run's
   totals are the sum of its payslips. First pays, final pays and back pay always hold (a first pay is
   someone not on any posted pay run of the last 120 days; a final pay is someone with an end date in Xero).
2. **Posts the pay run** (`src/payroll-run.mjs`) when every check passes. A passing pay run is left for
   an hour first (the stop window, `BOOKS_PAYRUN_WAIT_MINUTES`), the draft is read again so that what is
   posted is exactly what was checked, then it is posted through `xero.postPayRun` and the write guard,
   and read back to confirm. A pay run that does not pass is never posted; the reasons go to Needs you.
3. **Tracks super** (`src/super-tracker.mjs`). Each posted pay run's super is due in the funds 7 business
   days after pay day. Books matches the payments that left the bank (spend-money lines on Xero's super
   liability account) to pay runs, and warns before the last day a payment can be approved and still
   arrive (3 business days of clearing time, `BOOKS_SUPER_CLEARING_DAYS`), and again when one is late.
   "Late" is only said when a later payment was seen that did not cover that pay run. When no payment has
   been seen since a pay day (both stores' Xero files show no spend-money line on 826 after 12 Aug 2026),
   Books reads the balance of the super payable account from Xero's trial balance: pay runs that balance
   does not reach are counted as paid in Xero, and anything beyond the pay runs not yet due is one warning
   per store, not one per pay run.
4. **Leave owed** (`src/leave-owed.mjs`), once a day: annual leave in hours and in dollars at each
   person's ordinary rate (before leave loading, and it says so), personal leave in hours. Flags: a
   casual building up leave, a negative balance, more than 8 weeks of annual leave.
5. **Award rates** (`src/award-rates.mjs`). Holds a pay run paid from a rate table older than the
   current 1 July. Flags: the yearly change coming (from 1 June), a junior's birthday, and any rate or
   award minimum that changed since the last pay.

## What a person still has to do, and why
| Step | Why it cannot be automated |
|---|---|
| File the pay run with the ATO (STP) | Xero's API has no way to file. One press in Xero after posting. |
| Pay the wages | Posting moves no money. The bank file is uploaded and approved in the bank by a person. |
| Approve the super payment | Xero asks an authorised person for a code sent to their phone, and its API cannot send super. |
| A first pay, final pay or back pay | Held on purpose. Post that one in Xero after a look. |
| A salary Books has not seen before | Workforce does not hold it. Once one pay run with it is posted, Books knows the amount. |

Books lists these on the dashboard (`payrollSnapshot().byHand`) so none is forgotten.

## Settings
| Name | What |
|---|---|
| `BOOKS_PAYRUN_POST` | `off` (default): check and say what would be posted. `demo`: post only on Xero's Demo Company. `on`: post for a real store. |
| `BOOKS_PAYRUN_WAIT_MINUTES` | The stop window after a pay run first passes. Default 60. |
| `BOOKS_WORKFORCE_URL`, `BOOKS_WORKFORCE_PAYROLL_TOKEN` | The Workforce pay week feed. The key is its own secret (`STAX_BOOKS_PAYROLL_TOKEN` on Workforce), separate from the supplier feed key because this one carries pay. |
| `BOOKS_SUPER_CLEARING_DAYS` | Business days a super payment takes to reach the funds. Default 3. |
| `BOOKS_HOLIDAYS` | Public holidays as `YYYY-MM-DD,…`. Left empty, a super deadline can only come out earlier than the law's, never later. |

Posting for a real store needs all of: Zaynn's written OK, `BOOKS_MODE=live`, `BOOKS_PAYRUN_POST=on`, a
Xero connection that carries `payroll.payruns`, and the organisation on the other end proven to be the
store's own. Any one missing and Books only says what it would have posted.

## Xero permissions
Reads need `payroll.payruns.read payroll.payslip.read payroll.employees.read payroll.settings.read`
(and `accounting.banktransactions.read` for super payments). Posting needs `payroll.payruns`.
Set them with `BOOKS_XERO_SCOPES`, which replaces the whole list, so it must also carry the look-only accounting names:

    offline_access accounting.settings.read accounting.contacts.read accounting.invoices.read accounting.payments.read accounting.banktransactions.read accounting.manualjournals.read accounting.reports.profitandloss.read accounting.reports.trialbalance.read payroll.payruns.read payroll.payslip.read payroll.employees.read payroll.settings.read

Then press Reconnect for the store on the Connections page. (The old way of pasting the address back into a
script no longer works now Books is hosted: the hosted callback takes the code first.) Not proven yet on the "Stax Books" app: the first connect that asks
for them will show whether Xero grants these names to an app made after 2 March 2026.

## The Workforce pay week feed
`GET /api/books/payroll?site=prospect|grove&week=YYYY-MM-DD` with a Bearer key. Schema
`stax-books-payroll`, version 1. Read by `src/payroll-feed.mjs`; made by `server/books-payroll-feed.mjs`
in StaxBurgerCo/stax. Change both or neither. It carries names, hours, rates, award minimums and whether
the week is approved and sent. No tax file numbers, bank details, addresses, phone numbers or birth years.

## For the dashboard and the job list
- `payrollSnapshot(data, { today })` in `src/payroll-run.mjs`: plain data in whole cents. Per store:
  `next` (the draft: state `waiting | held | ready | would-post | posted`, pay day, staff, gross, tax,
  super, net, holds, notes), `last`, `super` (owing, next due, each pay run's status), `leave`, `flags`.
  Plus `holds` in the Needs you shape (`area: 'payroll'`) and `byHand`.
- `payrollJobFromEnv({ env, xeroLink, audit, settings })` returns `{ runOnce(), status(), start(), snapshot() }`.
  `status()` is one line in the shape `src/runs.mjs` uses.
- `fixtures/payroll-sample.mjs`: made-up figures in the same shape, for the sample dashboard.
- `node scripts/payroll.mjs check`: one check of the connected stores, printed plainly.

## Not proven yet
- Nothing here has talked to real Xero. Tests use a stand-in built from Xero's published payroll definition.
- Whether Xero lists hours from timesheets on a payslip under `TimesheetEarningsLines` with one line per
  pay item (assumed) is to be confirmed on the first read of the demo company.
- Whether the stores pay super through Xero's auto super. If they pay another way, the payment is still
  found as long as it is coded to the super liability account.
