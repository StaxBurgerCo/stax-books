# Xero link and setup audit

Owned by the "Connect Xero and audit the setup" thread. Look-only: nothing here can change Xero.

## What is built
- `src/xero.mjs`: one link per store. A link is read-only unless made with `readOnly: false`, and a
  read-only link refuses to send anything but GET. Reads: organisation, accounts, GST codes, tracking,
  profit and loss per whole month (one request per month, so each figure is Xero's own for that month),
  trial balance, bills and sales invoices with lines, spend and receive money, manual journals, and
  everything not reconciled.
- `src/xero-link.mjs`: the connect flow and the sign-in store. Sign-ins are encrypted with `BOOKS_KEY`
  and renewed on their own. Only Xero's demo company can be connected unless real ones are allowed.
- `src/xero-audit.mjs`: the checks (chart of accounts, do the stores match, coding, unreconciled items,
  clearing balances, the clear profit and loss). Pure functions, whole cents.
- `src/xero-setup-audit.mjs`: runs it all for the connected stores and writes the report.
- `scripts/xero.mjs`: `status`, `connect <store>`, `finish "<address>"`, `audit [report.md]`.

## Settings
| Name | What |
|---|---|
| `XERO_CLIENT_ID`, `XERO_CLIENT_SECRET` | The Xero app "Stax Books" (Web app). Never in chat, code or logs. |
| `BOOKS_KEY` | 32 random bytes (64 hex characters). Encrypts saved sign-ins. Losing it only means connecting again. |
| `BOOKS_XERO_REDIRECT_URI` | Default `https://books.staxburger.co/xero/callback`. Must match the Xero app exactly. |
| `BOOKS_XERO_DB` | Where sign-ins are kept. Default `private/xero.sqlite` (never committed). |
| `BOOKS_XERO_ALLOW_REAL` | `yes` lets a real organisation connect. Leave unset until Zaynn approves the real connection. |
| `BOOKS_XERO_SCOPES` | Replaces the permission list. Anything that is not look-only is refused unless `BOOKS_MODE=live`. |

## Permissions asked for (all look-only)
`offline_access accounting.settings.read accounting.contacts.read accounting.invoices.read
accounting.payments.read accounting.banktransactions.read accounting.manualjournals.read
accounting.reports.profitandloss.read accounting.reports.trialbalance.read`

A Xero app made after 2 March 2026 only gets the narrow permissions (the old `accounting.transactions`
and `accounting.reports.read` are refused). The names above came from web search results quoting Xero's
scopes page on 28 Nov 2026; developer.xero.com is script-rendered and could not be read from the cloud.
They are unproven until the first real connect. If Xero rejects one it says `invalid_scope`: fix the list
with `BOOKS_XERO_SCOPES`.

## Connecting before Books has a host
`books.staxburger.co` does not exist yet. After pressing Allow in Xero the browser lands on an address
at that host that fails to load. That is fine: the address bar holds `...?code=...&state=...`. Copy the
whole address and give it to `finish` within about 5 minutes. The code works once and is useless
without the client secret.

## Known limits (checked 28 Nov 2026)
- Bank statement lines waiting to be matched are not available to outside software. The audit counts
  what Xero holds that is not reconciled (spend and receive money, payments, transfers), and says so.
- The Journals endpoint is reported as not available on Xero's free developer tier, so the coding
  checks read bills, sales invoices, spend and receive money and manual journals instead.
- The free tier is reported as 5 connections and 1,000 requests per organisation per day. A 12-month
  audit of a busy store pages through bank transactions 100 at a time and may need most of that.
- A part Xero refuses is listed in the report as "not read". Nothing is ever filled in.
- Payroll is not read by this link yet (it needs payroll permissions, added when pay runs are built).

## Instead of connecting
Zaynn can export from each store: Chart of Accounts (Accounting, Chart of accounts, Export) and the
Profit and Loss for 12 months by month. `accountsFromCsv` reads the first; `compareCharts` and
`auditSetup` then work without any connection. The Profit and Loss export reader is not built yet.
