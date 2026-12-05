# Stax Books: how several threads share this code

The code lives in the private GitHub repo `StaxBurgerCo/stax-books` (since 29 Nov 2026). The copy in
`/mnt/project-files/stax-books/` is an older snapshot; do not work from it.

## How to work
- Clone the repo, `npm test` (Node 22.13+, no dependencies). Read `CLAUDE.md` first: whole cents only, every outside
  write through `guardedWrite`, made-up data in tests, nothing live.
- One branch per change, tests green, open a pull request to `main`. Nothing deploys from `main` yet.
- Stay inside your own files where you can (table below). If you need a change in someone else's file, keep it small and say so in the pull request.

## Who owns what
| Area | Thread | Files |
|---|---|---|
| Core, dashboard, plan, BAS/IAS, payments, pay run checks | Build the automated bookkeeping agent | `src/{money,aba,business-days,guard,audit,invoice-checks,payrun-checks,payment-run,takings,performance,snapshot,server,activity-statement}.mjs`, `web/`, `fixtures/` |
| Xero | Connect Xero and audit the setup | `src/xero.mjs`, `src/xero-link.mjs`, `src/xero-audit.mjs`, `src/xero-setup-audit.mjs`, `scripts/xero.mjs`, `tests/xero*.test.mjs`, `docs/xero-link.md` |
| Lightspeed nightly close | Feed Lightspeed nightly close to Books | Kitchen PR 6; `src/{lightspeed-close,kitchen-feed,close-store,nightly-close}.mjs`, `scripts/pull-closes.mjs`, `tests/nightly-close.test.mjs`, `docs/lightspeed-reconciliations.md` |
| One set of profit and loss lines for both stores | Unify the Xero accounts across both stores | `src/chart-of-accounts.mjs`, `tests/chart-of-accounts.test.mjs`, `docs/chart-of-accounts.md`, the Costs page `src/cost-report.mjs`, `tests/cost-report.test.mjs` (wired in `src/server.mjs` at `/costs`) |
| Supplier invoices, one mailbox per store (`BOOKS_MAIL_PROSPECT`, `BOOKS_MAIL_GROVE`) | Read supplier invoices from accounts inbox | `src/mailbox*.mjs`, `src/invoice-reader*.mjs`, `scripts/read-invoice.mjs`, `tests/invoices.test.mjs`, `docs/accounts-mailbox.md`; output fits `checkInvoice(invoice, …)` in `src/invoice-checks.mjs` |
| Payroll: pay run checks against Workforce, posting, super, leave, award rates | Automate pay runs and super in Books | `src/{xero-payroll,payroll-feed,payroll-match,payroll-run,super-tracker,leave-owed,award-rates}.mjs`, `scripts/payroll.mjs`, `tests/payroll.test.mjs`, `fixtures/payroll-sample.mjs`, `docs/payroll.md`; Workforce side `server/books-payroll-feed.mjs` |
| Targets for wages and purchases, and the feed Workforce holds the roster and orders to | Set Books targets and enforce them in Workforce | `src/targets.mjs`, `tests/targets.test.mjs`, `docs/targets.md` (wired in `src/server.mjs` at `/targets` and `/api/targets/feed`); Workforce side `server/books-targets.mjs` |
| Invoice prices for the Workforce order list | Keep order prices updated from invoices | `src/prices-feed.mjs`, `tests/prices-feed.test.mjs`, `docs/prices-feed.md` (wired in `src/server.mjs` at `/api/prices/feed`); Workforce side `server/books-prices.mjs` |
| Who closed the till, and the second count staff type into Stax | Make FOH count the till before clock-out | `src/till-counts.mjs` (read in `src/runs.mjs`, shown by `nightsTable` on the Cash page in `src/server.mjs`); Workforce side `server/till-count.mjs` |

## How the pieces meet
- Invoice reader → `checkInvoice` → `planPaymentRun` → `buildAba`.
- `pullCloses` (morning run) → close store → `nightlyReport` (uses `checkNightlyClose` and `reconcileTakings`) → `weekResult` → `buildSnapshot` → dashboard. Shown on the dashboard as the nightly till count.
- `createXero` reads feed `loadBooks` in `src/server.mjs` (today it returns `fixtures/sample.mjs`); writes only via `xero.write` / `guardedWrite`.
- Workforce pay week feed + Xero draft pay run → `checkDraftPayRun` (which also runs `checkPayRun`) → `xero.postPayRun` → `trackSuper`; `payrollSnapshot` gives the dashboard its payroll block and `payrollJobFromEnv` the job. See `docs/payroll.md`.
