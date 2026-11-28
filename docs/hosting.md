# Hosting Stax Books

Books runs as one small web service on Render with a private disk, described in `render.yaml`. `main` is
what Render deploys once the service exists. Nothing deploys on a pay day (Tuesday).

## Create the service (once, Zaynn)
1. Render dashboard, New, Blueprint, choose the `stax-books` repository, Apply.
2. Render asks for the values marked secret. Type them in there, never in chat:
   `BOOKS_OWNER_PASSWORD` (12 or more characters), `XERO_CLIENT_ID`, `XERO_CLIENT_SECRET`,
   `BOOKS_MAIL_TENANT_ID`, `BOOKS_MAIL_CLIENT_ID`, `BOOKS_MAIL_CLIENT_SECRET`, `BOOKS_MAIL_PROSPECT`, `BOOKS_MAIL_GROVE`.
   `BOOKS_KEY` is made by Render. It encrypts the saved sign-ins: if it ever changes, connect Xero and the mailboxes again.
3. Settings, Custom Domains, add `books.staxburger.co`, and add the DNS record Render shows.
4. Open `https://books.staxburger.co`, sign in, open Connections.

## What is protected
- Every page except `/health` needs the owner's sign-in. Until the password and key are set, every page is shut (503).
- The session is a signed cookie (12 hours, HttpOnly, Secure). Five wrong passwords from one address lock it for 15 minutes.
- Forms are only accepted from Books' own pages.
- Xero and mailbox sign-ins are kept encrypted on the private disk (`xero.sqlite`, `mail-<store>.sealed`).

## Modes
`BOOKS_MODE=test` (the default): sample numbers, nothing written. `shadow`: reads the real links and records what it
would do. `live`: may write, and only through the guard. Xero accepts only its demo company until `BOOKS_XERO_ALLOW_REAL=yes`.

## Return addresses (must match the Xero app and the Entra app exactly)
`https://books.staxburger.co/xero/callback` and `https://books.staxburger.co/mail/callback`.

## What the service runs by itself

`src/runs.mjs`, started by `npm start`, shown on the Connections page under "What Books runs by itself".

| Job | When | Needs | Until then |
|---|---|---|---|
| Supplier invoices | every 15 minutes | a connected mailbox, `ANTHROPIC_API_KEY`, `BOOKS_WORKFORCE_URL` and `BOOKS_WORKFORCE_FEED_TOKEN` | waits, marks nothing as seen |
| Nightly till closes | at start, then every 3 hours | `BOOKS_KITCHEN_URL` and `BOOKS_FEED_TOKEN` | waits |

Both only read. Supplier queries go through the write guard, so they are logged, not sent, until Books is live.
The Workforce price list is not trusted (Zaynn, 28 Nov 2026): list prices never hold a bill or email a supplier.
The dashboard still draws the sample books; the stored closes and invoice results feed it in a later step.
