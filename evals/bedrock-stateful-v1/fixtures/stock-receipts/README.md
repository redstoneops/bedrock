# Stock event import

`module.exports = apply`. The synchronous call `apply(db, events)` uses a
`node:sqlite` DatabaseSync connection with the two tables in `schema.sql`.

* Each event has nonempty string fields `id` and `sku`, and a nonzero integer
  `delta`. All quantities fit safely in JavaScript integers. Apply events in
  order. A new SKU starts at zero. Retain zero-quantity rows.
* An event ID already in `receipts`, including earlier in this batch, counts
  as skipped only if the SKU and delta match. A disagreement raises an error
  with `code` set to `CONFLICT`. Check the receipt before computing stock.
* A negative intermediate quantity raises an error with `code` set to
  `UNDERFLOW` even if a later event would restore the balance.
* Return `{ applied, skipped }`. Save each applied event in `receipts`.
  Repeated calls and reopened databases must observe committed receipts.
* The batch is atomic. Roll back the entire batch on any error. Leave the
  connection open. If a caller already has a transaction, preserve their
  previous work and let them decide whether to commit or roll it back.
