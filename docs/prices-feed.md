# Invoice prices: what Books tells Workforce

Books reads every supplier invoice. Workforce keeps its order list prices in step with them and tells the owner
what moved (owner, 5 Dec 2026).

`GET /api/prices/feed`, look-only, no session. The caller sends `Authorization: Bearer <secret>`: the secret is
`BOOKS_TARGETS_FEED_TOKEN` if set, otherwise the one Books and Workforce already share
(`BOOKS_WORKFORCE_FEED_TOKEN` here, `STAX_BOOKS_FEED_TOKEN` on Workforce). 503 with no secret, 401 for a wrong
one, 405 for anything but GET.

```
{ schema: 'stax-books-invoice-prices', version: 1, currency: 'AUD', generatedAt,
  suppliers: [{ id, name, items: [{ productId, code, description, unitCents, basis: 'ex' | 'inc', qty, byWeight,
    invoice: { number, date, store } }] }] }
```

- `id` and `productId` are Workforce's own (Books matched the invoice against the Workforce supplier feed).
  `productId` is null for an item that is on an invoice but not on the order list.
- One entry per item: its newest invoice. `unitCents` is the printed unit price in the invoice's GST basis.
- Only clean lines count: quantity x unit price is the line amount, the invoice was read clearly, and the line is
  not freight or another extra. A discounted line, a part-cent price or a hard-to-read invoice gives no price.
- `byWeight` lines are priced per kilo; Workforce only uses them for products ordered by the kilo.

Built in `src/prices-feed.mjs`. Workforce reads it in `server/books-prices.mjs` (StaxBurgerCo/stax). Change both
sides or neither.
