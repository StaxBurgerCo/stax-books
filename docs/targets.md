# Targets: what Books sets and Workforce holds the stores to

Books sets two targets for each store, both a share of sales before GST:

| Target | First value | What it covers |
|---|---|---|
| Wages | 25% | Wages with super and WorkCover, as the roster costs them. The owner lifted it from 22% on 3 Dec 2026. |
| Food, drinks and packaging | 35% | What is bought (purchases, not usage: there is no stock count). 35% is the top of the usual range. |

Together 60%, the top of the usual 55 to 60%. The owner changes them on the Targets page (`/targets`); they are kept in
`BOOKS_DATA_DIR/targets.json`.

## The real figures beside them

- From the saved cost report (`cost-report.json`, the Costs page's "Read the latest from Xero"): sales, labour and
  food cost for the whole months read, and what was bought from each supplier on the food, drinks and packaging
  lines (`foodBySupplier`, kept with the report since 2 Dec 2026).
- Until a report is read, the shares from the look-only Xero read of November 2025 to October 2026 stand in
  (`BASELINE` in `src/targets.mjs`, percentages only, no dollar figures).
- Real pay weeks (till sales and the posted pay run) are listed when Books has them.

Each supplier's target share is its real share of sales brought down by the same proportion as the whole
(target ÷ actual). Books makes no forecast: Workforce applies the shares to its own sales plan for the week.

## The feed

`GET /api/targets/feed`, look-only, no session. The caller sends `Authorization: Bearer <secret>`; the secret is
`BOOKS_TARGETS_FEED_TOKEN` if set, otherwise the one Books and Workforce already share
(`BOOKS_WORKFORCE_FEED_TOKEN` here, `STAX_BOOKS_FEED_TOKEN` on Workforce). 503 when no secret is set, 401 for a
wrong one, 405 for anything but GET.

```
{ schema: 'stax-books-targets', version: 1, basis: 'sales-ex-gst', generatedAt,
  stores: { prospect | grove: {
    wages: { targetBp, actualBp },
    purchases: { targetBp, actualBp, suppliers: [{ name, actualBp, targetBp }] },
    primeTargetBp, setAt, period: { from, to, months, source: 'xero' | 'baseline', checked },
    payWeeks: [{ weekStart, weekEnd, labourBp }] } } }
```

Basis points: 2200 is 22%. It carries no dollar amounts, nothing about people and no bank details.
Workforce reads it in `server/books-targets.mjs` (StaxBurgerCo/stax). Change both sides or neither.
