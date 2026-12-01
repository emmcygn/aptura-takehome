# Pay formatting

`@aptura/ui` re-exports `formatPay`, `payDefaultFromListing`, `JobPay`, `OfferPay`,
and `PayDefault` from `@aptura/domain`. Pay amounts are integers in ISO 4217
minor units. Pass `'en-GB'` (the default) or `'en-US'` as the second argument.

- A listing uses `rateUnit` of `hour`, `task`, or `case`. Supply both `minMinor`
  and `maxMinor`. Equal bounds display a single rate. A `null` maximum displays
  “From …” and a `null` minimum displays “Up to …”. Pass `null` for an unrated listing.
- An offer uses one `rateMinor` and can also use `day` or `fixed`. A fixed-fee
  amount uses `rateUnit: 'fixed'` on an offer.
- When opening an offer form, use `payDefaultFromListing` to seed the currency,
  unit, and any advertised minimum. Clear the amount when the currency or unit changes.

Use `formatMoney` for standalone monetary amounts, such as a total.
