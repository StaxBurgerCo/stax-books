# Supplier invoices from the accounts mailbox

Invoices arrive in two Outlook mailboxes, one per store (Prospect and Golden Grove; the exact addresses go in
`BOOKS_MAIL_PROSPECT` and `BOOKS_MAIL_GROVE`). Books reads both inboxes, read-only, and turns each invoice into a
bill that is either ready or held with the reason. The mailbox an invoice arrived in decides its store; if the
invoice is made out to the other store it is held for the owner (`store-mismatch`).

## The files

| File | What it does |
| --- | --- |
| `src/mailbox.mjs` | Microsoft Graph, read-only. The only Graph request it can make is a GET. It asks for `Mail.Read` and refuses a sign-in that could send or change mail. It never marks, moves or deletes a message. |
| `src/invoice-reader.mjs` | Sends one PDF or picture to Claude and gets back what is printed. Amounts are kept as printed and turned into whole cents; anything that cannot be exact makes the invoice unreadable. Off until `ANTHROPIC_API_KEY` is set. |
| `src/invoice-reader-match.mjs` | Finds the supplier (ABN, sender address, sender domain, name), the store (account reference, delivery address) and the Workforce order (same supplier and store, within a week, sharing the products). Puts catalogue prices in the same GST basis as the invoice. |
| `src/invoice-reader-workforce.mjs` | Turns the Workforce suppliers and orders into the shapes above. Bank details and "confirmed" come only from Books' payee list. |
| `src/mailbox-invoices.mjs` | The run: new emails, their attachments, the reading, the match, `checkInvoice`, and the result. `readInbox` is the entry point. |
| `scripts/read-invoice.mjs` | Try one real invoice file by hand. |

## What comes out

`readInbox` returns one result per document: `kind` is `invoice`, `credit-note`, `unreadable`, `not-an-invoice`,
`bank-notice` or `ignored`. An invoice carries `check` (from `checkInvoice`), `flags` (found while matching),
`priceChanges` (rises and drops against the catalogue), `bill` (`status` `ready` or `held`, with `heldFor`),
`forOwner` and `freezeSupplier`. A bill is `ready` only when `checkInvoice` found nothing and there are no flags.
The bill never carries bank details from the invoice.

Flags raised here, all to the owner: `new-sender`, `sender-mismatch`, `abn-mismatch`, `bank-change-notice`
(freezes the supplier), `store-unknown`, `store-mismatch`, `order-unclear`, `check-reading`.

A supplier changing bank details reaches Zaynn three ways: details on an invoice that differ from the confirmed
ones (`bank-details-changed` in `checkInvoice`), the reader seeing a change notice on the document, and the words
of the email itself, which are checked without the reader, so a plain email with no attachment is caught too.

## Connecting the real mailbox (not done yet)

A Microsoft app registration of its own, separate from the Workforce one that sends mail, so the sign-in can
only ever read:

1. Entra admin centre, App registrations, New registration. Name "Stax Books", this organisation only, Web redirect `https://books.staxburger.co/mail/callback`.
2. API permissions: Microsoft Graph, delegated, `Mail.Read`, `offline_access`, `User.Read`. No Send. Add `Mail.Read.Shared` only if accounts@ is a shared mailbox (then create the mailbox with `shared: true`).
3. Certificates and secrets: a new client secret.
4. Settings for Books: `BOOKS_MAIL_TENANT_ID`, `BOOKS_MAIL_CLIENT_ID`, `BOOKS_MAIL_CLIENT_SECRET`.
5. Sign in once per mailbox, as that mailbox (one `createMailbox` per store, each with its own saved sign-in). Books refuses any other account, and refuses a sign-in that could send.
   - With a web address: `signInUrl()` then `completeSignIn()` from the callback (auth code with PKCE, as Workforce does).
   - Before Books has a web address: turn on "Allow public client flows" in the app's Authentication page, then
     `startSignIn()` gives a short code to type at microsoft.com/devicelogin and `finishSignIn()` completes it.

The sign-in must be kept encrypted by the service (`tokens.load` / `tokens.save`). `memoryTokens` is for tests.

## Open items

- Not yet run against a real invoice or the real mailbox. The tests use made-up invoices and a fake Microsoft.
- Order units against invoice units: an order in cartons billed in kilos will show as a quantity or price difference. Needs real invoices from each supplier to settle per supplier.
- Freight, levies and surcharges come through as `EXTRA:` lines, which `checkInvoice` reports as "not on the order". Whether a delivery fee should hold a bill is a rule for the core checks.
- One file is read as one invoice. A PDF holding several invoices is not split yet.
- Credit notes are recognised and sent to the owner; they are not yet applied against a bill.
- `seen` (which emails were handled) is in memory; the service needs to keep it.
