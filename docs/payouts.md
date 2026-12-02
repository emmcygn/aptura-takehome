# Payouts

How experts get paid: a "while you wait" payout setup, then an automatic self-billing invoice and
payout when ops marks work complete. This version uses a **practice provider**: no real money,
no sign-up anywhere, and no real bank details are ever collected.

## What happens

1. **While you wait.** When an expert is waiting on something (an assessment result, an offer,
   identity check or contract, or a first project) the Applications, Onboarding and Projects
   pages show a small card: "While you wait, add your bank details so we can pay you fast."
   The button creates the expert's provider recipient and opens the provider's hosted page
   (`/fake/payouts/:ref`, labelled "Practice payout setup — no real bank details"). On return
   the card reads **Payout ready ✓ · Bank account •• 42 · GBP**.
2. **Ops marks work complete** on **Payouts** (one card per assignment, with the agreed pay).
   One transaction locks the expert, takes the next invoice number, writes the
   self-billing invoice (`APT-SB-2026-0001`) and a `queued` payout, records
   `expert_invoice.issued` and `payout.requested`, and queues `payouts.send_payout`.
3. **The worker pays.** `payouts.send_payout` creates the provider invoice and pays it, both with
   idempotency keys. The payout moves to `processing` and `payouts.check_payout` reads it every
   5 seconds until the bank settles it.
4. **Paid.** The payout and invoice become `paid`, `payout.paid` is recorded, and the
   "You've been paid" email is queued in the same transaction through `sendTemplatedEmail`
   (`payout.sent`, dedupe key `payout.sent:<payoutId>`) and sent by the worker's `email.send`
   job (`docs/email.md`). The expert's
   **Payments** page shows the invoice as Paid, with a printable self-billing invoice.
5. **Returned.** If the bank sends the money back, the payout becomes `returned`
   (`account_returned`), the expert's card says "Your bank sent a payment back", and ops sees
   **Retry failed payout**. A retry is attempt + 1; clicking it twice does nothing extra.

## Never paying twice

| Risk                          | Guard                                                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Double click on "complete"    | `expert_invoices (assignment_id, work_ref)` is unique; the call returns the invoice already made           |
| Two invoices for one payout   | `payouts.invoice_id` is unique                                                                             |
| Job redelivered after a crash | Provider keys `aptura:invoice:<id>` and `aptura:payment:<payoutId>:<attempt>` return the same object       |
| Two payments for one invoice  | The provider pays an invoice once; a new payment is allowed only after a return or failure                 |
| State written twice           | Every status change is a conditional update on `(status, attempt)`, with its event in the same transaction |
| Retry clicked twice           | The retry locks the payout; the second call finds it `queued` and changes nothing                          |
| Paid email sent twice         | One `notifications` row per payout (dedupe key); `email.send` never resends an unknown outcome             |
| "Pay all ready" clicked twice | Each dialog has one batch ID; jobs dedupe on `(batch, assignment)` and bill work ref `bulk_<batch>` once   |

Invoice numbers come from `expert_invoice_counters`, one row per year, incremented inside the
invoice's transaction: a rolled-back invoice gives its number back, so there are no gaps.

## Paying at scale (ops Payouts page)

The page loads 50 assignments at a time (`payouts.page`), filtered on the server by state
(ready, failed or returned, waiting on expert setup, on the way, no pay terms, removed),
project, expert country, currency and assigned date. It shows a count per state and totals per
currency (paid, on the way, failed) for the filter.

**Pay all ready** works on the current filter. The confirm dialog shows the count and the
total per currency (`payouts.readyPreview`). Confirming queues one `payouts.bulk_pay` job per
ready assignment, 100 per transaction, at most 5,000 per click; the request itself pays
nothing. The worker then runs `completeWork` for each, so invoices, payouts and emails are the
same as a single click.

## Data we keep

| Table                 | Holds                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| `payout_profiles`     | Provider recipient ref, status, country, currency, **last two account digits** only               |
| `expert_invoices`     | Number, assignment, work ref, made-up line items, total in minor units, currency, status          |
| `payouts`             | One per invoice: provider refs, status, attempt, fixed failure code, amount                       |
| `fake_payout_records` | The practice provider's own database (recipients, invoices, payments). Empty with a real provider |

The account holder's name is used by the practice provider only to pick the simulated outcome
(a name containing "return" makes the bank return the payment) and is not saved. The form sends
two digits, never an account number; the API rejects anything longer and the database column is
`char(2)`. Events carry IDs, attempt numbers and fixed codes, never amounts, names or bank data.
`payouts.db.test.ts` checks logs, events and every expert-facing route for this.

Erasure (when it is switched on) deletes `payout_profiles` and `fake_payout_records`. Invoices
and payouts are financial records we must keep (HMRC: six years) and hold no bank data.

## Plugging in a real provider

The port is `packages/ports/src/payouts.ts`. `apps/api/src/modules/payouts/provider.ts` picks the
adapter; today it always returns the fake. A real adapter adds a `PAYOUT_PROVIDER` setting, keys
in Secrets Manager on AWS, and a webhook route through the load balancer.

### Trolley (recommended)

| Port method              | Trolley API                                                               |
| ------------------------ | ------------------------------------------------------------------------- |
| `createRecipient`        | `POST /v1/recipients` with `referenceId` = our expert ID                  |
| `recipientOnboardingUrl` | The embedded **Recipient Widget** URL (signed with the API secret)        |
| `getRecipient`           | `GET /v1/recipients/:id` and its accounts: country, currency, last digits |
| `createInvoice`          | `POST /v1/invoices/create` with our invoice number and lines              |
| `payInvoice`             | `POST /v1/invoices/payment/create` (Trolley batches and processes it)     |
| `getPayment`             | `GET /v1/payments/:id`, plus the `payment.updated` webhook                |

The widget collects bank details **and** the right tax form, so we never touch account numbers.
The webhook calls the same `settle` path as `payouts.check_payout`; the polling job stays as a
backstop. Map Trolley's statuses: `processed` → `paid`, `returned` → `returned`, `failed` →
`failed`. Trolley's sandbox is free and self-serve, so swapping the fake for it is a config
change plus the adapter.

### Stripe Connect (fallback)

Use Express connected accounts with hosted onboarding (`accounts.create` + `accountLinks.create`
→ `recipientOnboardingUrl`), then `transfers.create` with an `Idempotency-Key` header for
`payInvoice`, and the `payout.paid` / `payout.failed` webhooks. Stripe has no self-billing
invoices, so our own invoice stays the record. Cross-border payouts are self-serve only within
US/UK/EEA/CA/CH; wider reach needs Global Payouts.

## International payouts

- **Reach.** Trolley pays 210+ countries in 135+ currencies. Stripe Connect's self-serve
  cross-border payouts cover only US/UK/EEA/CA/CH.
- **FX.** Decide who pays the margin (Trolley: about 2% FX, wire + FX $10). We invoice in the
  currency of the agreed terms and let the provider convert to the payout method's currency;
  the invoice shows the agreed currency, the payment shows what arrived.
- **Tax forms.** US persons give a **W-9**; non-US individuals give a **W-8BEN**. Trolley's widget
  collects the right one, applies withholding and files 1099 / 1042-S. Stripe's W-8/W-9
  collection is in private preview.
- **Sanctions screening.** Screen against OFAC, EU and HMT lists **at onboarding**, not at payout
  time, so payouts aren't held. Trolley screens recipients when they're created and updated.
- **Returned payments.** Usually a name or account mismatch. We flag the profile
  `needs_attention`, ask the expert to fix their details on the hosted page, then retry.
- **Fees.** Trolley Standard: $0 platform fee, ACH $1, SEPA $4, wire + FX $10, PayPal $0.

## Self-billing and UK VAT

We write the invoice for the expert (self-billing). HMRC Notice 700/62 requires:

- a **written self-billing agreement** with each expert (add it to the MSA they sign during
  onboarding), reviewed at least every 12 months;
- each invoice marked **"SELF-BILLING INVOICE"** (ours are), with our own sequential numbering
  (`APT-SB-<year>-<seq>`);
- the expert's **VAT number** on the invoice when they're VAT registered (today we print "Not VAT
  registered"; a VAT number field on the payout profile is the next step);
- the expert agrees not to issue their own invoice for the same supply.

We generate our own invoice because whether Trolley's invoice PDF meets these wording rules is
unverified.

## What the practice provider covers, and what it doesn't

Covers: hosted setup, recipient/invoice/payment objects, idempotency keys, a ~5-second settle,
the returned path (holder name containing "return"), the failed path (no payout method yet).
Doesn't cover: tax forms, FX, batching, fees, webhooks, real bank data. In the AWS demo it runs
like the other fakes.

## Sources

- Trolley: https://trolley.com/l/freelance-expert-networks-payouts,
  https://developers.trolley.com/api/, https://trolley.com/pricing/,
  https://trolley.com/use-cases/tax-compliant-freelancer-gig-worker-payouts/,
  https://trolley.com/platform/, https://trolley.com/learning-center/instant-payouts-guide/
- Stripe: https://docs.stripe.com/connect/cross-border-payouts,
  https://docs.stripe.com/global-payouts, https://docs.stripe.com/connect/w8-w9-tax-forms
- Ruled out for now: https://www.tipalti.com/pricing/, https://wise.com/payouts/,
  https://www.deel.com/pricing/
- UK self-billing: https://www.gov.uk/guidance/self-billing-notice-70062
