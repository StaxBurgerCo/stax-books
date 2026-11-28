# Lightspeed (Kounta) end-of-day reconciliations: contract notes

Source: https://apidoc.kounta.com/reconciliations/ (read 28 Nov 2026). "Reconciliations are the records of end-of-day takings."
Base: `https://api.kounta.com/v1/`. Books never calls this itself: Kitchen holds the Lightspeed connection and
serves `GET /api/lightspeed/books-feed?site=prospect|grove&date=YYYY-MM-DD` (bearer `BOOKS_FEED_TOKEN`, Kitchen PR #5).

Read (GET) only:
- `companies/{cid}/reconciliations`, `/reconciliations/unprocessed`, `/reconciliations/{YYYY-MM-DD}`, `/reconciliations/since/{date}`
- optional filters `sites/{id}` or `registers/{id}` before `reconciliations` (the `unprocessed` segment comes first)
- list items: `{ id, id_str, site_id, processed, created_at, updated_at }`
- `companies/{cid}/reconciliations/{id}`: `{ id, number, processed, reconciliation_level: site|register|staff_member,
  register, site, staff_member, revenue: { sales|accounts|laybys: [{ product_id, total, amounts: [{ tax_id, net, tax }] }] },
  payments: { payment_methods: [{ payment_method_id, name, takings: { sales|accounts|laybys: { recorded, counted } },
  adjustments: { money_in, money_out, tips }, giftcards: { topup }, prepayments: { in } }], giftcards: { redeemed },
  prepayments: { out } }, created_at, updated_at }` (dollar decimals)

Never use: `PUT companies/{cid}/reconciliations/{id}` (marks it processed). Webhooks exist: `reconciliations/created|updated`.

Settled from the published pages (29 Nov 2026):
- The `.json` suffix is documented for every endpoint (overview, "Content Type": the response format is set by the
  `.json` extension, or by an `Accept` header). Kitchen sends both.
- Kitchen PR 6 replaces PR 5 (same feed, plus: a revenue total with an unreadable row is `null`).

Not documented, so Books does not depend on it:
- Which date a close made after midnight is filed under. `assignCloses` in `src/nightly-close.mjs` pools every stored
  answer, counts each close once by id, and places it on its trading day by `createdAt` (Adelaide, before 5 am counts
  as the night before). The morning run also reads the day after.
- Whether closes at different levels (site, register, staff_member) overlap. A night with more than one level is
  flagged `check` and never shown as proven.

First real read (29 Nov 2026, Saturday 28 Nov's close, both stores, through Kitchen's "Books feed" workflow, task `check`):
- The feed works on live. One close per store per night, at `site` level, made about 9:45 to 10:15 pm. `createdAt`
  carries the Adelaide offset (`+10:30`). `processed` is false (nothing marks them processed).
- Payment method names at both stores: `App Payments`, `Cash`, `DoorDash`, `Loke`, `Tyro`. No Uber or Menulog.
- Every method comes back counted. Only Cash was counted differently from the till; the others equal the till figure
  (they look auto-filled), so for those the bank is the real proof.
- Zaynn (29 Nov 2026): "App Payments" is Loke, paid into the income accounts, so it shares the `loke` tender. The cash
  count at close includes the float, and the float is entered at close as "money in". So `nightlyReport` takes the cash
  `moneyInCents` off the cash count. A night with cash but no "money in", or with money taken out, is `check`.

## How Books uses it
`node scripts/pull-closes.mjs` (each morning): `pullCloses` reads each store and day from Kitchen and keeps the answers
in `private/till-closes.json` (`src/close-store.mjs`); `nightlyReport` then checks the count against the till per way
of paying, and the counted money against bank deposits. A night is proven only when both hold to the cent.
