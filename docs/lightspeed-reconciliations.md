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

Not yet proven against live Lightspeed: the `.json` suffix on these paths, and which date a close made after midnight falls under.
