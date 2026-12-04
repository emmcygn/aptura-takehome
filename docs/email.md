# Email

One email layer for the whole app. Locally every email lands in Mailpit. With Resend switched
on, every email goes to **one inbox you choose**, whoever it was addressed to. Nothing reaches
anyone else.

## Transports

| `EMAIL_TRANSPORT` | Sends through                                          | Redirect                           |
| ----------------- | ------------------------------------------------------ | ---------------------------------- |
| `smtp` (default)  | `SMTP_URL`: Mailpit locally (`http://localhost:8025`)  | Only if `EMAIL_REDIRECT_TO` is set |
| `resend`          | Resend's REST API with `RESEND_API_KEY`, plain `fetch` | **Always.** Won't start without it |

Settings (`packages/config/src/env.ts`, all optional):

- `EMAIL_TRANSPORT`: `smtp` or `resend`.
- `RESEND_API_KEY`: read only through `@aptura/config`. It goes only into the `Authorization`
  header. Errors name the setting, never the value.
- `EMAIL_REDIRECT_TO`: the one inbox.
- `EMAIL_FROM`: with Resend and no verified domain this must be
  `Aptura demo <onboarding@resend.dev>`. Resend then sends only to the account owner's own
  address, so `EMAIL_REDIRECT_TO` must be the address you signed up to Resend with.

## The safety redirect

`packages/ports/src/adapters/redirect-email.ts`:

- `createEmailPort(env)` picks the adapter. For `resend` it always wraps `ResendEmail` in
  `RedirectEmail`, and throws if `EMAIL_REDIRECT_TO` is missing. `loadEnv` refuses that
  combination first, in every `NODE_ENV`, so the API and worker don't start.
- `redirectMessage` rewrites `to` to the redirect inbox, puts the original recipient at the
  start of the subject (`[to: l***@example.com] …`) and in a note above the body, and drops the
  `List-Unsubscribe` headers so an unsubscribe click can't act for the real person. The address
  is masked (first letter and domain): enough to tell recipients apart, without copying personal
  data into a third-party inbox.
- The AWS demo guard (`packages/config/src/demo.ts`) allows Resend only with the redirect, and
  refuses a Resend key without `EMAIL_TRANSPORT=resend`.

There is no other path to Resend: every send, including outreach, goes through `ports.email`.

## Sending an email

```ts
await sendTemplatedEmail(tx, {
  to: { userId },              // or { prospectId } (see below)
  template: 'offer.sent',
  vars: { ... },               // checked against the template's schema
  dedupeKey: `offer.sent:${eventId}`,
});
```

`apps/api/src/core/email/send-templated-email.ts` (in `core` so any module can call it). It runs in the caller's
transaction:

1. Checks `vars`, renders the subject, and saves a `notifications` row (`channel = 'email'`,
   `status = 'pending'`, vars in `data`). The row ID is derived from `dedupeKey`, so a repeat
   finds the same row and queues nothing new. Reusing a key for a different email throws.
2. Queues `email.send { notificationId }` through the outbox (`enqueueInTx`). The job holds
   only the row ID: no address, name or text.

The worker (`modules/notifications/deliver-email.ts`) then:

| Step                                                              | Row afterwards                                                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Claim                                                             | `attempts + 1`, `last_error = 'sending'`                                                                |
| Accepted                                                          | `sent`, `sent_at`, Resend's ID in `data.providerId`                                                     |
| Not accepted, retryable (429, 5xx, never connected)               | `pending`, `retry:<reason>`; the job throws and the queue retries (5 tries, then the dead-letter queue) |
| Not accepted, not retryable (other 4xx, bad message)              | `failed`, `<reason>`                                                                                    |
| Unknown (timeout or dropped connection after the request started) | `failed`, `unknown_outcome:<reason>`                                                                    |
| A redelivery finds `sending`                                      | `failed`, `unknown_outcome:interrupted`, nothing sent                                                   |

**An unknown outcome is never resent automatically.** Check Resend's dashboard (or Mailpit) for
the email before resending by hand. Every try passes the row ID as Resend's `Idempotency-Key`,
so even a retry that raced a lost reply is dropped by Resend within 24 hours.

**Prospects** aren't users, so the outreach module, which owns them, registers a sender
with `registerProspectEmailSender` at import (`modules/outreach/outreach.ts`). It queues
`outreach.deliver_email` through the outbox in the same transaction with the same `dedupeKey`.
That job renders the enrollment's saved, versioned outreach template (`outreach_templates`),
not the catalog entry below, and sends through `ports.email` with `outreach:<enrollmentId>` as
the idempotency key and the `List-Unsubscribe` headers, so the redirect applies. See
[outbound](outbound.md).

**Wired so far:**

- `offer.sent` → the "offer and contract" email (`offer-email.ts`, composed into
  `notification.dispatch`).
- `payout.sent` → queued by the payouts module when a payout settles as paid
  (dedupe key `payout.sent:<payoutId>`). See [payouts](payouts.md).
- Prospect outreach → the outreach module's sender, above.

- `expert.reactivation` → the Quality re-staff invite (dedupe key
  `restaff:<projectId>:<expertId>`). See [quality rubric](quality-rubric.md).

## Templates

`apps/api/src/core/email/templates/`: one layout (`layout.ts`) and a typed catalog
(`catalog.ts`). Each template has a zod vars schema and returns `{ subject, html, text, headers? }`.
All values are HTML-escaped. Pay uses `formatPay` / `formatAmount` from `packages/domain`.

| Key                    | What                                                                                           | Unsubscribe                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `outreach.first_touch` | Designed layout for prospect outreach; `email:test` only (live sends use `outreach_templates`) | Footer + RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post` |
| `expert.welcome`       | Account created                                                                                | No                                                             |
| `assessment.result`    | Passed or not, optional score                                                                  | No                                                             |
| `offer.sent`           | Offer terms and the contract to sign                                                           | No                                                             |
| `project.invited`      | Invite to a project, with pay and deadline                                                     | No                                                             |
| `expert.reactivation`  | "A new project matches your past work"                                                         | No                                                             |
| `payout.sent`          | "You've been paid", invoice number                                                             | No                                                             |

Every footer carries the (made-up) postal address. Outreach also says why the person got it.

**Add a template:** add an entry to `TEMPLATES`, sample vars to `samples.ts`, and run the
template tests: they render every key, snapshot its text and check escaping and the footer.

## Template builder

Behind `OUTREACH_SEQUENCES` (off by default; see [outbound](outbound.md#sequences-behind-outreach_sequences)
to turn it on). Ops builds sequence emails at `/outreach/templates` from fixed blocks: heading,
text, button, divider, image by https URL, footer. There is no free-form HTML.

- **Variables** come from one fixed list: `{{firstName}}`, `{{fullName}}`, `{{headline}}`,
  `{{projectName}}`, `{{inviteLink}}`, `{{unsubscribeLink}}`, `{{sourceLabel}}`. Anything else is
  refused with the block it is in. `{{projectName}}` needs a sequence with a project.
- **Safety.** The server validates and renders (`modules/outreach/sequences/blocks.ts`). It
  refuses any tag, comment, event-handler attribute or `javascript:` / `vbscript:` /
  `data:text/html` text, links that aren't http(s) (images https only) or carry credentials,
  and a button URL that is a variable other than the two link variables. Authored text is
  HTML-escaped; variable values are escaped when they are filled in, in one pass, so a value
  can't add markup or more variables.
- **Footer.** Exactly one, last: the postal address, where we found the person's details, and
  the unsubscribe link. Every send also carries the RFC 8058 headers.
- **Preview.** Rendered by the server with sample values, shown at 600px and 375px in
  sandboxed frames with no scripts, with the generated plain-text version.
- **Versions.** Every save inserts a new version with its rendered HTML and text; versions are
  never updated, so the copy a sent step used never changes. Sequence steps pin a version.
- **Test send** queues `outreach.send_template_test`, which sends the version with sample values
  to `EMAIL_REDIRECT_TO` only, and refuses without it.
- **The seven templates above** are listed read-only on the same page, rendered by their code
  with sample values. Their code rendering stays the default; builder templates are used only
  by sequence steps.

## Test send (deliverability check)

`pnpm --filter @aptura/api email:test [template]` renders one sample template, addresses it to a
made-up person and sends it through the configured transport. It refuses to run without
`EMAIL_REDIRECT_TO`, so it can only reach that inbox, and prints the result and Resend's email ID,
never the key.

```sh
# From a checkout whose .env has RESEND_API_KEY and EMAIL_REDIRECT_TO (your Resend sign-up address)
EMAIL_TRANSPORT=resend EMAIL_FROM='Aptura demo <onboarding@resend.dev>' \
  pnpm --filter @aptura/api email:test offer.sent
```

## On the AWS demo

[Deploy production](deploy-production.md) is the authoritative runbook. In short: the server reads two SecureStrings,
`/aptura-demo/resend-api-key` and `/aptura-demo/email-redirect-to`, on each release. With both
it sets `EMAIL_TRANSPORT=resend`, the key, the redirect and the `onboarding@resend.dev` sender.
Without either, email stays unsent, as before. Outbound HTTPS leaves through one NAT gateway.

**Why a NAT gateway, not an allowlist:** `api.resend.com` is served by Cloudflare and Resend
publishes no IP ranges. Routing today's two Cloudflare addresses would break silently when
Cloudflare moves them, and those addresses serve many other sites anyway. Routing all of
Cloudflare's published ranges would open most of the web. The NAT gateway (about $2.45 for
48 hours with its address and data) keeps the server private and allows HTTPS to any host;
the security group still allows only TCP 443 out. A tighter design, an egress proxy or AWS
Network Firewall with an SNI allowlist for `api.anthropic.com` and `api.resend.com`, costs far
more and isn't built.

## Not built

- Resend webhooks (delivered, bounced, complained) and suppression from them.
- A verified sending domain (SPF, DKIM, DMARC). Needed before sending to anyone but yourself.
- A builder for the seven system emails: the builder (above) is for sequence emails only.
- Open and click tracking.
- Real cold outreach: Resend's acceptable-use policy bans it, as do Postmark, Mailgun and SES.
  Real recruiting outbound needs a dedicated tool on its own warmed domain.
