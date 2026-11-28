# Stax Books: how several threads share this code

Until the GitHub repo `StaxBurgerCo/stax-books` exists, this folder (`/mnt/project-files/stax-books/`) is the one shared place.

## Get the code
`git clone /mnt/project-files/stax-books/stax-books.bundle stax-books && cd stax-books && npm test` (Node 22.13+, no dependencies).
Read `CLAUDE.md` first: whole cents only, every outside write through `guardedWrite`, made-up data in tests, nothing live.

## Hand work back (the shared folder is last-write-wins, so do not overwrite each other)
- Commit in your clone on a branch named for your area (`xero`, `till-close`, `invoices`).
- Write ONLY `bundles/<area>.bundle` (`git bundle create /mnt/project-files/stax-books/bundles/<area>.bundle main..<area>`), then message the core thread ("Build the automated bookkeeping agent").
- The core thread merges, runs the tests, and is the only writer of `stax-books.bundle` and the loose files here.
- Add new files rather than editing shared ones where you can. If you need a change in a core file, say so in the message.

## Who owns what
| Area | Thread | Files |
|---|---|---|
| Core, dashboard, plan, BAS/IAS, payments, pay run checks | Build the automated bookkeeping agent | `src/{money,aba,business-days,guard,audit,invoice-checks,payrun-checks,payment-run,takings,performance,snapshot,server,activity-statement}.mjs`, `web/`, `fixtures/` |
| Xero | Connect Xero and audit the setup | `src/xero.mjs`, `src/xero-audit.mjs`, `tests/xero.test.mjs` (first versions exist, tested with a fake Xero) |
| Lightspeed nightly close | Feed Lightspeed nightly close to Books | Kitchen PR 5; `src/lightspeed-close.mjs`, `src/kitchen-feed.mjs`, `docs/lightspeed-reconciliations.md` |
| Supplier invoices from accounts@staxburger.co | Read supplier invoices from accounts inbox | new `src/mailbox*.mjs`, `src/invoice-reader*.mjs`; output must fit `checkInvoice(invoice, …)` in `src/invoice-checks.mjs` |

## How the pieces meet
- Invoice reader → `checkInvoice` → `planPaymentRun` → `buildAba`.
- `fetchTillClose` → `checkNightlyClose` and `reconcileTakings` → `weekResult` → `buildSnapshot` → dashboard.
- `createXero` reads feed `loadBooks` in `src/server.mjs` (today it returns `fixtures/sample.mjs`); writes only via `xero.write` / `guardedWrite`.
