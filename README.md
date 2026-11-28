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
| `src/guard.mjs` | The one gate for every outside write: mode, off switch, right Xero organisation. |
| `src/audit.mjs` | The log that cannot be edited, with secrets hidden. |

## Not built yet

The Xero connection, reading the accounts mailbox, the invoice reader, the link to Workforce, the Books
tab, reports, and the scheduler. None of these can be finished without the access listed in the plan.

## Run the tests

    npm test

## Dashboard

`web/dashboard.html` is the first Books dashboard screen, drawn with sample numbers. Open the file in a browser.
