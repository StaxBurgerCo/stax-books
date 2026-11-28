# Stax Books

The standalone bookkeeping agent for Stax Burger Co. Plan: https://claude.ai/artifact/7X8Kp3VWRs4oZ1jw9Ngksi

## What is here so far (phase 0, test data only)

| File | What it does |
| --- | --- |
| `src/aba.mjs` | Builds and reads back ABA bank files, and refuses bad input. |
| `src/invoice-checks.mjs` | Checks a supplier invoice against the order, the catalogue price and the confirmed payee list. |
| `src/payment-run.mjs` | Chooses the week's payments per store within the caps and the cash floor. |
| `src/payrun-checks.mjs` | Compares a Xero draft pay run with Workforce, to the cent. |
| `src/business-days.mjs` | Counts the Payday Super deadline (7 business days after pay day). |
| `src/takings.mjs` | Matches till sales to the money that reached the bank, per day and way of paying. |
| `src/performance.mjs` | The true weekly result per store. A week that is not fully closed shows no profit and says why. |
| `src/snapshot.mjs` | Works out everything the dashboard shows by running the checks over a set of books. |
| `src/server.mjs` | The Books service: serves the dashboard and its numbers. `npm start`, then open http://localhost:8787 |
| `fixtures/sample.mjs` | Made-up books for two stores, for tests and for running the dashboard before real links exist. |
| `src/guard.mjs` | The one gate for every outside write: mode, off switch, right Xero organisation. |
| `src/audit.mjs` | The log that cannot be edited, with secrets hidden. |

## Not built yet

The Xero connection, reading the accounts mailbox, the invoice reader, the link to Workforce, the Books
tab, reports, and the scheduler. None of these can be finished without the access listed in the plan.

## Run the tests

    npm test

## Dashboard

`web/dashboard.html` is the first Books dashboard screen, drawn with sample numbers. Open the file in a browser.

## Lightspeed till closes, BAS and IAS

- `src/lightspeed-close.mjs`: `closeToRows(feed)` turns the Kitchen `books-feed` answer (schema `stax-books-close`) into `pos` and `counted` rows for `checkNightlyClose` and `reconcileTakings`.
- `src/activity-statement.mjs`: `statementFigures` (BAS or IAS labels in whole dollars), `checkStatement` (holds until the period is closed, wages and tax equal STP, sales equal the bank match, Xero agrees), `statementDue`.
- Lightspeed reconciliation contract notes: `docs/lightspeed-reconciliations.md`.

## Xero link, setup audit, Kitchen feed client

- `src/xero.mjs`: `createXero` (one link per store; reads; every write through `guardedWrite` after proving the organisation), `refreshAccessToken`, `reportRows`.
- `src/xero-audit.mjs`: `auditSetup` lists what to change in the chart of accounts so the P&L reads clearly. Read-only.
- `src/kitchen-feed.mjs`: `fetchTillClose` reads the nightly till close from Kitchen (GET only).

## Hosting and sign-in

`src/server.mjs` serves the dashboard, the owner sign-in (`src/owner-access.mjs`) and the Connections page with the Xero and mailbox connect buttons. `render.yaml` and `docs/hosting.md` describe the Render service.

## Payroll

`docs/payroll.md`: Books checks the Xero draft pay run against the Workforce week line by line, posts it when everything agrees (off by default), tracks super against its deadline, and reports leave owed and award rate changes.
