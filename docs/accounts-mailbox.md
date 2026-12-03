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
`priceChanges` (rises and drops against the catalogue once it is trusted; until then against the supplier's last invoice, marked `against: 'last-invoice'`), `bill` (`status` `ready` or `held`, with `heldFor`),
`forOwner` and `freezeSupplier`. A bill is `ready` only when `checkInvoice` found nothing and there are no flags.
The bill never carries bank details from the invoice.

Flags raised here, all to the owner: `new-sender`, `sender-mismatch`, `abn-mismatch`, `bank-change-notice`
(freezes the supplier), `store-unknown`, `store-mismatch`, `order-unclear`, `check-reading`.

A supplier changing bank details reaches Zaynn three ways: details on an invoice that differ from the confirmed
ones (`bank-details-changed` in `checkInvoice`), the reader seeing a change notice on the document, and the words
of the email itself, which are checked without the reader, so a plain email with no attachment is caught too.

## Emailing a supplier about a wrong invoice

Zaynn (28 Nov 2026): Books contacts suppliers itself when an invoice is wrong or does not add up.
`src/mailbox-send.mjs` is the only file that can send. `supplierQuery(result, supplier)` writes the email from the
issues `checkInvoice` addressed to the supplier (price, quantity, not ordered, sums, duplicate), and
`sendSupplierQuery` sends it from the store's own accounts mailbox through `guardedWrite`: nothing leaves unless
`BOOKS_MODE` is `live` and Books is not paused, and the same findings are never sent twice.

- It writes only to the addresses Stax already holds for the supplier, never to an address taken from the invoice or its email.
- Changed bank details, an unknown sender, a sender that belongs to another supplier and a wrong ABN are never raised with the sender. They go to Zaynn.
- The mailbox must be created with `allowSend: true`, and the sign-in must have granted `Mail.Send`. A sign-in that can change or delete mail is still refused.

## The scheduled run

`src/mailbox-run.mjs`. `openInvoiceStore(path)` keeps, in one database file, which emails were handled, which
supplier queries have gone, every result (without bank details) and a line per run. `createInvoiceRun({...})`
gives `runOnce()` and `start({ everyMinutes })`. A run waits, marking nothing as seen, while no mailbox is
connected, the reader has no key, or `loadInvoiceBooks()` returns null (the Workforce link). The first run looks
back 14 days. Supplier queries go through `sendSupplierQuery`, so they are only logged until Books is live.

To switch it on in the service:

    const invoices = createInvoiceRun({ mailboxes: Object.values(mail), reader: createInvoiceReader(), loadInvoiceBooks,
      store: openInvoiceStore(`${dataDir}/invoices.sqlite`), audit, settings });
    invoices.start({ everyMinutes: 15 });

`loadInvoiceBooks` comes from `workforceBooksLoader` in `src/workforce-feed.mjs`, which reads Workforce's look-only
Books feed (`GET /api/books/feed`, `server/books-feed.mjs` in StaxBurgerCo/stax) and adds the payee list:

    const loadInvoiceBooks = workforceBooksLoader({ baseUrl: env.BOOKS_WORKFORCE_URL, token: env.BOOKS_WORKFORCE_FEED_TOKEN, payees, limits });

The same secret is set on Workforce (Render) as `STAX_BOOKS_FEED_TOKEN`, 32 characters or more. Until it is set
Workforce answers 503 and the run waits. The feed is a shared contract: change both sides or neither.

## Connecting the real mailbox (not done yet)

A Microsoft app registration of its own, separate from the Workforce one that sends mail, so the sign-in can
only ever read:

1. Entra admin centre, App registrations, New registration. Name "Stax Books", this organisation only, Web redirect `https://books.staxburger.co/mail/callback`.
2. API permissions: Microsoft Graph, delegated, `Mail.Read`, `Mail.Send`, `offline_access`, `User.Read`. Not `Mail.ReadWrite`. Add `Mail.Read.Shared` and `Mail.Send.Shared` only if accounts@ is a shared mailbox (then create the mailbox with `shared: true`).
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
- Freight, levies and surcharges go to `checkInvoice` as `extra` lines. They pass up to `limits.extraChargeCents` (0 until Zaynn sets one) and otherwise go to the owner.
- One file is read as one invoice. A PDF holding several invoices is not split yet.
- Credit notes are recognised and sent to the owner; they are not yet applied against a bill.
- The Workforce feed is built on both sides but not switched on: it needs the Workforce pull request merged (Zaynn's word) and the shared secret set on both services.

## The Workforce price list is not trusted yet

Zaynn, 29 Nov 2026: the Workforce price list is off. So Books does not compare invoice prices with it unless the
books it is given say `catalogueTrusted: true` (`workforceBooksLoader({ catalogueTrusted: () => true })`). The default
is not trusted. While it is not trusted:

- A price that differs from the list never holds a bill and never produces an email to a supplier about price.
  Quantities, sums, totals, items not ordered and duplicates are still checked as before.
- Price changes are worked out against what the same supplier last invoiced for the same product
  (`changesSinceLastInvoice`, kept across restarts by `openInvoiceStore().known().lastPrices`). They are for Zaynn's
  price watch only.
- Turn it on only when Zaynn says the price list is right.

## What the first real invoices showed (29 Nov 2026)

Both store inboxes were read look-only for November 2026 (about 175 and 150 emails, 47 invoice files from 15 senders).
Nothing real is kept in this repo; the notes below are about layout only.

- Three suppliers carry a standing "new bank details" notice on every invoice or email, one dated a year back. A notice
  no longer freezes the supplier when the details printed on the invoice are exactly the confirmed payee's. Any other
  notice still freezes and goes to Zaynn.
- Meat and chicken are billed by weight: quantity 1 with a weight and a per-kilo price, or the kilos as the quantity.
  An order in cartons will not match the billed quantity for these, so quantity cannot be compared until the catalogue
  says which products are sold by weight.
- One produce supplier prints the unit inside the price ("$20.00 / Box 10pc") and totals without the last zero ("$40.0").
- One supplier sends scans with no text layer; those can only be read as pictures.
- Senders are often a billing service, not the supplier (Xero, MYOB, Ordermentum, Fresho, Tradify, ServiceM8, a payment
  gateway). The supplier has to be found by the ABN on the invoice, not the sender's address.
- Other things seen: a service fee line with GST on an otherwise GST-free invoice, a fuel surcharge, zero-price bonus
  lines, the same product on several lines, GST marked per line with a star, two invoices as two files on one email,
  credit notes with negative amounts, lines with quantity 0 ("not available"), and statements, overdue notices,
  delivery notifications, order confirmations and marketing in the same inbox.
- Many invoices are not for goods ordered in Workforce (pest control, plumbing, cleaning, media, gas, linen). They have
  no order to match and need their own rule.
- The Prospect mailbox is prospect.accounts@staxburger.co.

## Weighed products (Zaynn, 29 Nov 2026)

Billing by weight is normal for weighed products. More than 5 kg over what was ordered is not, and is queried with the
supplier. Lines billed by weight carry `billedKg` and `orderedKg` (the order or delivery-check quantity times the kilos
in one order unit, read from the Workforce unit or product name by `kilosPerUnit`). `orderedKg` is null when Workforce
does not say how heavy the order unit is; nothing is assumed then, and the product needs its weight in Workforce.
The allowance is `limits.weightOverKg`, 5 unless set; the comparison itself is in `invoice-checks.mjs`.

## The decision (Zaynn, 29 Nov 2026: "need the brain and deciding power")

Every email that lands in a store's accounts inbox now ends in exactly one decision, kept on the result as
`decision: { action, ready, why, supplier?, amountCents?, ... }` (`src/invoice-reader-decide.mjs`).

| Action | When | Books' next step |
|---|---|---|
| `enter-bill` | matches its order and adds up | enter it and pay on the next run |
| `enter-service-bill` | a known supplier that is never ordered from Workforce (pest control, linen, gas, Coca-Cola's portal) | enter it; not `ready` until they are on the confirmed payee list |
| `query-supplier` | only the supplier can fix it (price, quantity, over 5 kg on a weighed line, not ordered) | write to them, hold the amount in question |
| `apply-credit` | a credit note | take it off the invoice it names; `refund: true` when that invoice is already paid |
| `reconcile-statement` | a statement that agrees with the invoices Books holds | nothing more; `ready: false` when Books holds no invoices from them yet |
| `ask-owner` | changed bank details (`urgent`), unknown sender, unreadable, no order, over a cap | Zaynn settles it |
| `file` | marketing, delivery notices, order confirmations | nothing |

Deciding is pure: it never sends, pays or changes anything. Bank detail trouble outranks every other reading.

The supplier register (`src/invoice-reader-register.mjs`) is how Books knows who a document is from when the
sender is a billing service (Xero, MYOB, Fresho, Ordermentum): the ABN printed on the invoice decides, and a name
only counts when no ABN says otherwise. It says whether a business is stock (expect an order) or a service (never
an order). It holds no bank details. `books.register` adds or overrides entries without a code change;
`limits.serviceBillCents` caps a bill with no order.

## The account for each line

Each bill line carries `account: { code, name, by, why, storeCodes }` from the shared account list
(`placeBillLine` in `src/chart-of-accounts.mjs`): the item decides first, then the supplier. `storeCodes` are that
store's own Xero codes for the shared line, for use until both Xero files carry the shared list. A charged line
that no rule knows puts a `no-account` flag on the invoice: the bill is held and goes to the owner, never to the
supplier. GST is never taken from the account; it comes from the invoice.

## Statements

A statement is read with its own short reading (`src/invoice-reader-statement.mjs`: supplier, date, each row's
kind, date, number and amount, and the total owing; no lines, no bank details), then compared with the invoices
Books holds for that supplier. It is never entered as a bill.

- An invoice on the statement that Books never received, or one with a different amount: `query-supplier`, and
  the draft email asks for a copy or the right figure. The same findings are asked once, not every month.
- An invoice Books has as paid that the supplier still lists as owing: `ask-owner`.
- Rows dated before Books' first invoice from that supplier are not judged: Books only knows what it has read.
- Bank details on a statement follow the invoice rule: printed details that equal the confirmed payee's raise
  nothing, whatever the wording (suppliers print "new bank details" for a year); details that differ go to the
  owner as urgent; wording about a change with nothing to compare also goes to the owner. Nothing is frozen from
  a statement. The same standing wording in the covering email is not raised a second time.
- An email whose subject says statement gets the statement reading first. If either reading finds the other
  kind of document, it is read again the right way (a second read, rare).
- Statements skipped before this existed are forgotten once by the scheduled run and read again.

"Paid" comes from the core thread (`paid` on a known invoice). Until payments run through Books, nothing is
marked paid, so a statement can only show invoices that are missing or differ.

## Not paying twice (audit, 29 Nov 2026)

- The very same file (same fingerprint) arriving again, re-sent or in the other store's mailbox, is not read again.
  It is kept as a `copy` that points at the first read.
- An email whose read keeps failing no longer blocks its mailbox or gets retried every 15 minutes for ever. The
  first two failures stop the mailbox, as an outage would. From the third it is stepped over and waits longer each
  time (up to 6 hours). It is given up on, as unreadable for the owner, only with proof the trouble is that email:
  the reader worked on another file in the same run, or it has failed for a whole day. A set-up fault (the key, a
  rejected request) is never held against an email.

## Payees that are not in Workforce, and checking again when the payee list changes

- A payee Stax never orders from in Workforce is kept on the confirmed payee list under `abn:<11 digits>`. The
  loader passes these as `books.payeesByAbn`. A service bill from one is `ready`; its standing "new bank details"
  wording is ignored while the printed details equal the confirmed ones; printed details that differ go to the
  owner as urgent.
- `store.forgetWaitingOnPayees()` is for the moment the payee list changes: invoices held only because a payee was
  not confirmed, or on a bank notice that had nothing to be compared with, are forgotten so the next run reads and
  checks them again (one read each). Invoices with any other fault stay as they are.

## Fewer questions for the owner (Zaynn, 3 Dec 2026)

- A business the register knows by the ABN on the invoice is not a stranger. If it is not a Workforce supplier, no
  order can match it, so it is entered like a service bill and waits only on the confirmed payee list.
- A supplier matched by ABN whose invoice comes through a billing service (Xero, MYOB, Fresho, Ordermentum) is not
  a new sender. Matched by name only, or from any other unknown address, it still is.
- Something that is not a supplier document at all (a job photo, a flyer) is filed, with what the reader saw.
- Every `ask-owner` decision carries `reasons`, so the dashboard can settle some from Xero's bill history.
- Old questions are read again once under these rules (`forgetOwnerQuestions`), never the urgent ones.
- A row on an invoice with no price and no total is a note, not a charge: it is left out. The lines must still
  add up to the printed total. On a statement, a row with no amount that is not an invoice is left out, and an
  invoice row whose amount cannot be read is compared by its number only.
- Workforce often holds no ABN for a supplier. When the name matched and the register says the printed ABN belongs
  to that same business, the supplier counts as matched by ABN for the billing-service rule.
- Unreadable results from before these rules are read again once (`forgetUnreadable`).
