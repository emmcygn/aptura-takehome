# Compliance: what we do today and how we'd make it real

The question this answers: **"How would you make this compliant?"** For each area: what the demo
does today, which providers do the real job, where they plug into our code, the legal points to
know, and a rough cost. The rule throughout is "buy, don't build": a provider does the regulated
part, and we keep the workflow around it.

_Not legal advice. Every point below needs a check by a lawyer in each country we pay experts in._

## At a glance

| Area                | Today (demo)                                            | Pick first                            | Plugs in at                                          | Rough cost (est.)             |
| ------------------- | ------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------- | ----------------------------- |
| E-signature         | DocuSign sandbox, or the practice page (fake)           | BoldSign or Dropbox Sign              | `ESignPort` (`packages/ports/src/esign.ts`)          | $0.75 to $5 per envelope      |
| Identity check      | Stripe Identity test mode, or the practice page (fake)  | Persona (EU hosting, 200+ countries)  | `IdentityPort` (`packages/ports/src/identity.ts`)    | $1 to $3 per check            |
| Tax forms           | None collected                                          | Trolley's recipient widget            | `PayoutsPort` (`packages/ports/src/payouts.ts`)      | Included in payout fees       |
| Payouts             | Practice provider, no real money                        | Trolley, Stripe Connect as fallback   | `PayoutsPort`; see [payouts](payouts.md)             | $0 to $10 per payout          |
| GDPR / UK GDPR      | Lawful basis per record, prospect erasure, suppressions | No provider: DPAs, notices, retention | Erasure hooks (`apps/api/src/core/erasure-hooks.ts`) | Time, not money               |
| Licences (e.g. NPI) | Ops review credential evidence by hand                  | NPPES API (US doctors), GMC register  | New lookup job; `credential_reviews` table           | Free (NPPES) to $30 per check |

All the providers below plug in the same way. Each port has a fake, and
`packages/ports/src/container.ts` picks the adapter from an env var (`ESIGN_PROVIDER`,
`IDENTITY_PROVIDER`). A real adapter calls `registerAdapter(kind, name, factory, ...)` at startup
and reads its keys through `@aptura/config`, from Secrets Manager on AWS.

## Real sandbox or stub: where each piece stands

Two providers now run against **real sandboxes**: DocuSign's developer sandbox and Stripe Identity in test mode. Everything else is still a stub.

| Area                 | Today                                                       | Switch                              | In reality we'd use                                                                                                                                    |
| -------------------- | ----------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| E-signature          | **DocuSign developer sandbox** (or the fake)                | `ESIGN_PROVIDER=docusign`           | DocuSign production account, or BoldSign / Dropbox Sign (cheaper)                                                                                      |
| Identity check       | **Stripe Identity, test mode** (or the fake)                | `IDENTITY_PROVIDER=stripe_identity` | **Persona** in production: EU data hosting and 200+ countries. Stripe Identity is the demo choice because its test mode needs no business verification |
| Payouts              | Stub, Trolley-shaped (`PayoutsPort`, `fake-payouts.ts`)     | none                                | Trolley, Stripe Connect as fallback ([payouts](payouts.md))                                                                                            |
| Tax forms (W-9, W-8) | Stub: none collected                                        | none                                | Trolley's recipient widget (collects, withholds, files 1099 / 1042-S)                                                                                  |
| Sourcing agent       | Stub: signed intake webhook fed by made-up records          | none                                | A real sourcing agent or partner posting to `/api/intake/v1/:source`                                                                                   |
| Licences (NPI)       | Stub: ops review evidence by hand; NPI checked to 10 digits | none                                | CMS NPPES NPI Registry API (US), GMC / SRA registers (UK)                                                                                              |

Both switches default to `fake`. Nothing calls a provider in tests: every provider HTTP call is
mocked.

### How the sandbox adapters work

- **Sandbox only.** `DocuSignESign` (`packages/ports/src/adapters/docusign-esign.ts`) accepts only
  the base URI `https://demo.docusign.net` and authenticates with the JWT grant against
  `account-d.docusign.com`. `StripeIdentity` (`stripe-identity.ts`) accepts only a
  test-mode key (`sk_test_` or `rk_test_`) and refuses `sk_live_`, and refuses live-mode events. Neither is approved for production: `stage=prod` refuses both in
  `infra/lib/config.ts`, and the container refuses them in a production process. The AWS demo
  allows exactly these two names besides the built-in fakes (`SANDBOX_PROVIDERS` in
  `packages/config/src/demo.ts`).
- **Never breaks the demo.** If a provider is selected but a key is missing, still `REPLACE_ME`, or
  invalid (bad PEM, non-sandbox URI or key), the factory logs a warning naming the setting, never
  its value, and uses the fake (`sandbox-providers.ts`). Checks started by the fake keep working
  after the keys arrive: references in the fake's format go to the fake.
- **DocuSign.** `createEnvelope` renders the agreement PDF from the saved contract text, creates
  an envelope with one embedded signer (`clientUserId` = operation ID, so DocuSign sends no email),
  and returns a recipient view that sends the expert back to the app's return URL. On
  `envelope-completed` the Connect webhook downloads the combined PDF and stores it at the existing
  S3 path, `document/contracts/docusign-<envelopeId>.pdf`. When the expert returns,
  `refreshContract` reads that answer, hashes the PDF and marks the contract signed. If no webhook
  came, `getStatus` asks DocuSign directly. `cleanup` voids an unsigned envelope.
- **Stripe Identity.** `createSession` creates a VerificationSession (`type=document`, matching
  selfie) with `metadata.expertId` and a `return_url`, and sends the expert to Stripe's hosted flow
  (`verify.stripe.com`), which returns to the app. A repeat with the same operation reuses the
  session (Stripe idempotency key plus our record). `verified` approves; `canceled`, or
  `requires_input` after a failed attempt, rejects. `cleanup` cancels an open session. We store **no
  images, documents or extracted fields**: only status, check type (`document`), Stripe's status
  word and timestamps, under `provider-state/stripe-identity/` in the uploads bucket. Images stay
  with Stripe.
- **Webhooks.** `POST /api/webhooks/docusign` and `POST /api/webhooks/stripe-identity`
  (`apps/api/src/modules/onboarding/webhooks.ts`) keep the raw body like the intake webhook, skip
  the origin check and never read the session cookie. DocuSign: base64 HMAC-SHA256 of the body in
  `X-DocuSign-Signature-1..n` (any match passes, for key rotation), account ID must match, and
  `generatedDateTime` within one hour. Stripe: `Stripe-Signature: t=..,v1=..`, HMAC-SHA256 of
  `<t>.<body>` with the `whsec_` secret, `t` within five minutes (Stripe's default tolerance), and
  only `identity.verification_session.*` test-mode events count. Both are repeat-safe: the first final answer wins, and
  Stripe event IDs are remembered. A bad signature gets 401, a stale or malformed one 400. With
  the fake selected the routes answer 404.
- **Infra.** With context `esignProvider=docusign` / `identityProvider=stripe_identity`, the data stack
  creates one placeholder secret per key (`aptura/<stage>/docusign-*`, `aptura/<stage>/stripe-secret-key`, `aptura/<stage>/stripe-webhook-secret`)
  and the services stack injects them into the API and worker tasks (the worker's recovery sweep
  asks the same provider), plus S3 access to `provider-state/` only.

### Known limits of the sandbox wiring

- The Stripe Identity flow is the **hosted** flow (a redirect), not the in-page `stripe.verifyIdentity` modal. The port's
  "send the expert to `url`" contract works unchanged; the embedded SDK is a UI change in the
  expert app.
- The webhook records the answer; the database row changes when the expert returns
  (`refreshContract` / `refreshIdentity`) or on the recovery sweep. A direct webhook-to-database
  update is the next step.
- The worker can read provider state but not write signed PDFs, so a PDF is stored by the webhook
  or by the API's `getStatus`, not by the sweep.
- DocuSign's "embedded signing in production" needs a paid plan; the sandbox has it free.

---

## 1. E-signature

### Is a typed name legal?

**Yes, for an expert services agreement, in the US, UK and EU.** A typed name is a "simple"
electronic signature. The law doesn't ask for a drawn squiggle or a certificate. It asks that the
person meant to sign, that we can show it was them, and that we can produce the record later. The
weak point isn't legality. It's **evidence**: if an expert ever says "I didn't sign that", we need
to prove who did.

| Region | Law                                    | What it says, plainly                                                                                                                                                                                                                                                                                        |
| ------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| US     | ESIGN Act (15 U.S.C. 7001), state UETA | A signature can't be refused just because it's electronic. Under UETA §9 a signature belongs to a person if it was "the act of the person", which can be shown any way, including the security steps used. ESIGN's extra consent rules apply to _consumers_; an expert selling services is probably not one. |
| UK     | Electronic Communications Act 2000 s7  | Electronic signatures are admissible. The Law Commission (2019) confirmed they can meet a legal signature requirement, and noted courts have accepted typed names and "I accept" boxes. Deeds have extra rules; an expert agreement isn't a deed.                                                            |
| EU     | eIDAS (Reg. 910/2014), Art. 25 and 26  | Three levels. **Simple** (typed name, click): can't be refused as evidence just for being electronic. **Advanced** (AES): uniquely linked to the signer, identifies them, under their sole control, and shows any later change. **Qualified** (QES): equal to handwriting.                                   |

**What we need:** simple is enough for the agreement. Advanced is worth it if a client or a country
asks, and most providers offer it as an option (usually with an ID check at signing). Qualified is
only for things the law reserves for it, which an expert agreement isn't.

### What our practice page already meets, and what it lacks

| Requirement                         | Today                                                                                                                                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Intent to sign                      | **Met.** The expert must type their name exactly as shown and press sign (`apps/expert/src/fake-providers.tsx:985-1003`).                                                                                      |
| Attribution                         | **Partly.** They're signed in, and the identity check comes first in onboarding. Nothing ties the check to the moment of signing.                                                                              |
| Keep the record                     | **Met.** A signed PDF with signer, email and time (`packages/ports/src/adapters/signed-pdf.ts:160-162`), stored with its SHA-256 (`apps/api/src/modules/onboarding/contracts.ts:590, 647-660`), plus an event. |
| Audit trail (IP, device, each view) | **Missing on purpose.** We never save the signer's IP (`contracts.ts:647`). A provider keeps this in its own certificate of completion.                                                                        |
| Tamper-evident PDF                  | **Missing.** We store a hash, but the PDF itself isn't sealed. Providers seal it with their certificate.                                                                                                       |
| Copy to the signer                  | **Not checked.** The expert can open the PDF in the app; an emailed copy wasn't verified.                                                                                                                      |
| Signed text matches the offer       | **Gap noted 1 Dec** (`docs/demo-run.md`): the MSA had the pay, hours and start date, but not the whole accepted offer text. Recheck before go-live.                                                            |
| Self-billing clause                 | **Needed.** HMRC wants a written self-billing agreement; put it in the MSA ([payouts](payouts.md#self-billing-and-uk-vat)).                                                                                    |

### Providers

| Provider         | Why                                                              | Sandbox                                           | Cost (est.)                                                                    |
| ---------------- | ---------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------ |
| **BoldSign**     | Cheapest clear per-envelope price, embedded signing, audit trail | Free sandbox, no card; test envelopes watermarked | API from about $30/month with 40 envelopes, then about $0.75 each              |
| **Dropbox Sign** | Simple API, embedded signing, well known                         | Free `test_mode` on every endpoint                | Tiered API plans; per-envelope price not published (unverified)                |
| DocuSign         | What large clients expect; AES and QES options                   | Free developer account                            | Highest; embedded signing needs a custom plan. Estimates $1 to $5 per envelope |
| Documenso        | Open source, can self-host on our AWS                            | Self-host                                         | Free self-hosted (AGPL); we then own the audit trail and sealing               |

**Recommendation:** BoldSign or Dropbox Sign for v1 (cheap, embedded, sandbox today). Move to
DocuSign only if a client insists.

### Where it plugs in

`ESignPort` (`packages/ports/src/esign.ts`) has three methods, and each maps to one provider call:

| Port method      | Provider call (BoldSign / Dropbox Sign)                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| `createEnvelope` | Create a document from our HTML/PDF with the signer, get an embedded sign URL                      |
| `getStatus`      | Read the document status; on `signed`, download the sealed PDF and audit trail into our blob store |
| `cleanup`        | Revoke an unsent or abandoned envelope                                                             |

The caller stays as it is: `apps/api/src/modules/onboarding/contracts.ts` already handles sent,
signed and declined, fetches the signed PDF and hashes it. Add a webhook route for "signed" so we
don't wait on polling, and keep polling as a backstop (same pattern as payouts).

---

## 2. Identity verification (KYC)

**Today:** the practice identity page approves (`packages/ports/src/adapters/fake-identity.ts`),
called from `apps/api/src/modules/onboarding/identity.ts`. An approved check is reused for
"Apply with saved profile".

**Why we need it:** to know the person we pay is the person who applied, to screen sanctions
lists before paying (Trolley also screens), and to make the signature attributable (see above).

| Provider         | Notes                                                                             | Cost (est.)                                                           |
| ---------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Stripe Identity  | **Used for the demo** (test mode). Hosted page, pay as you go                     | About $1.50 per ID + selfie check, first 50 free (third-party figure) |
| Veriff           | Published self-serve plans, free 15-day trial                                     | $0.80 to $1.89 per check, $49 to $209/month minimum                   |
| **Persona**      | **Production pick:** EU data hosting, 200+ countries, flexible flows; quote-based | About $1.50 to $2 per check (third-party)                             |
| Onfido (Entrust) | Enterprise, strong UK/EU coverage; quote-based                                    | About $1.50 to $3 per check (third-party)                             |

**Where it plugs in:** `IdentityPort` (`packages/ports/src/identity.ts`). `createSession` maps to
the provider's verification session (Stripe `VerificationSession` with a return URL; Veriff or
Persona inquiry), `getResult` reads `approved` / `rejected` / `pending`, plus a webhook. Set
`IDENTITY_PROVIDER` to the new adapter's name.

**Demo vs production:** the demo uses Stripe Identity in test mode
(`IDENTITY_PROVIDER=stripe_identity`) because its test mode needs no business verification to
sign up. For production we recommend **Persona**: EU data hosting (our experts are worldwide and HQ
is in the UK) and document coverage in 200+ countries. Moving means one new adapter behind the same
`IdentityPort`, the same webhook shape, and a DPA with Persona.

**Legal points:**

- A selfie matched to an ID photo is **biometric data used to identify someone**, a special
  category under GDPR Art. 9. It needs explicit consent (providers ask for it on their page) and
  a data protection impact assessment (DPIA). Keep the images with the provider, not in our
  database. We only store the result.
- US states such as Illinois (BIPA) have their own biometric consent rules. The provider's consent
  screen must cover them.

---

## 3. Tax forms

**Today:** none. The practice payout page collects two account digits and no tax details.

| Where the expert is                | Who needs what                                                                                                                                                                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| US person, US payer                | **W-9** (name, TIN). The payer files a 1099-NEC at year end.                                                                                                                                                                                                                     |
| Non-US expert, US payer            | **W-8BEN** to show they're not a US person. Work done **outside** the US is generally foreign-source income, so no US withholding. Work done **in** the US can mean 30% withholding unless a treaty applies (Form 8233).                                                         |
| UK expert, UK payer (self-billing) | No form, but a **self-billing agreement**, the "SELF-BILLING INVOICE" mark, our own numbering and their VAT number if registered (HMRC Notice 700/62). Details in [payouts](payouts.md#self-billing-and-uk-vat).                                                                 |
| EU expert                          | Self-billing needs a prior agreement and an acceptance procedure set by the member state (VAT Directive Art. 224), and the words "Self-billing" on the invoice (Art. 226). B2B services across borders are usually reverse charge (Art. 196): the invoice says "Reverse charge". |

**Provider:** Trolley's recipient widget collects the right W-9 or W-8 form, applies withholding
and files 1099 / 1042-S. Stripe's W-8/W-9 collection is in private preview. So tax forms come with
the payout provider, at no extra build. Which entity pays (US or UK) decides which column applies,
and that's a question for Aptura's finance team.

**Where it plugs in:** `recipientOnboardingUrl` on `PayoutsPort` opens the widget. What we add:
a VAT number field on `payout_profiles` (printed on the self-billing invoice), and an
"Is your tax form done?" line on the payout card, read from `getRecipient`.

---

## 4. Payouts

Covered in full in **[payouts](payouts.md)**: Trolley first (210+ countries, tax forms, sanctions
screening, free sandbox), Stripe Connect as the fallback (self-serve cross-border only for
US/UK/EEA/CA/CH). The port is `packages/ports/src/payouts.ts`; the adapter is picked in
`apps/api/src/modules/payouts/provider.ts`. Fees: ACH $1, SEPA $4, wire + FX $10, PayPal $0.

---

## 5. GDPR and UK GDPR

### Lawful basis

| Who                                      | Basis                                      | What that means for us                                                                                                                                                                                                                                       |
| ---------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Prospects** (sourced, never signed up) | Legitimate interests, Art. 6(1)(f)         | Write a **legitimate interests assessment** (purpose, necessity, balance) before processing. Send an Art. 14 notice within a month; our outreach footer names the source (`docs/outbound.md`). Every intake record carries `lawfulBasis` (`docs/intake.md`). |
| Experts during onboarding and work       | Contract, Art. 6(1)(b)                     | Profile, quiz results, agreement and payout setup are needed to work with them.                                                                                                                                                                              |
| Invoices and tax records                 | Legal obligation, Art. 6(1)(c)             | Kept even after erasure (HMRC: six years).                                                                                                                                                                                                                   |
| Identity check selfie                    | Explicit consent, Art. 9(2)(a)             | Held by the KYC provider, see section 2.                                                                                                                                                                                                                     |
| Marketing email to prospects             | UK PECR: sole traders count as individuals | Cold email needs its own tool and domain; Resend bans it (`docs/outbound.md`).                                                                                                                                                                               |

### Erasure (Art. 17)

- **Prospects: works today.** `outreach.eraseProspect` clears names, contact details and raw rows
  across the person's merged records, and keeps only an email hash on the suppression list so
  they're never contacted again (`docs/outbound.md`, "Privacy and compliance").
- **Experts: refuses today, on purpose.** `eraseExpert` refuses until every module can clear its
  data (`docs/architecture.md`, "This version can't erase an expert"). The machinery is built:
  each module registers a hook, and `createErasure` runs them all in one transaction
  (`apps/api/src/core/erasure-hooks.ts`). Signed agreements are kept unless ops approves each one
  (`keepSignedContracts`). Payouts erases `payout_profiles` and keeps invoices
  ([payouts](payouts.md#data-we-keep)).
- **Gap at scale:** no bulk erasure path; see [Reliability and scale](reliability-and-scale.md).

### Retention

| Data                            | Rule                                      | Built?                         |
| ------------------------------- | ----------------------------------------- | ------------------------------ |
| Outbox messages and receipts    | 30 days (`apps/api/src/core/cleanup.ts`)  | Yes                            |
| Uploads in S3 staging           | 2 days                                    | Yes                            |
| Never-converted prospects       | Erase after 12 months, keep the hash      | **No** (proposed)              |
| Quarantined intake payloads     | 30 days                                   | **No** (proposed)              |
| Invoices and payouts            | 6 years (HMRC)                            | Kept; no delete job needed yet |
| KYC images, e-sign audit trails | The provider's policy, set in our account | Set when we sign up            |

### Processors and DPAs (Art. 28)

| Processor                                                | DPA                                                                 | Notes                                                                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Anthropic** (Claude: CV suggestions, quality assessor) | Built into the Commercial Terms, with a UK addendum                 | No training on customer content. EEA/UK customers contract with Anthropic Ireland. Both Claude features are off by default. |
| **Resend** (email)                                       | Applies on accepting their terms; signed copy available             | Transactional email only.                                                                                                   |
| **AWS** (hosting, `us-east-1`)                           | In the AWS Service Terms automatically, with SCCs and a UK addendum | Data sits in the US, so the transfer terms matter. An EU region is an option.                                               |
| E-sign, KYC, Trolley                                     | Sign each provider's DPA when we open the account                   | List them all in the expert privacy notice.                                                                                 |

**What's left to write** (none of it is code): a privacy notice for experts and one for prospects,
a legitimate interests assessment for sourcing, a DPIA for identity checks and the Claude features,
and a record of processing.

---

## 6. Professional licences

**Today:** experts list credentials, CV suggestions are never treated as proof of a licence
(README, "What works today"), and ops record a decision per credential in `credential_reviews`
(`packages/db/src/schema/talent.ts:297`). Sourced records can carry an NPI, checked to 10 digits
(`packages/db/src/schema/outreach.ts:172, 195`), and dedup matches on it exactly (`exact_npi`).

| Credential          | Source of truth                         | Access                                                                                               |
| ------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| US clinicians (NPI) | CMS NPPES NPI Registry                  | Free public API, no key. Slow (2 to 5 s per call), so run it as a background job.                    |
| US nurses           | NCSBN Nursys                            | QuickConfirm is free for employers; per-licence fees for full verification. No public API confirmed. |
| UK doctors          | GMC medical register                    | Free search; bulk checks through the GMC's register download service. No public API found.           |
| Lawyers, finance    | State bars, SRA (UK), FINRA BrokerCheck | Mostly manual or vendor lookup                                                                       |

**Where it plugs in (not built):** a worker job, `credentials.verify`, that looks up the NPI when
an expert adds one and saves the result as evidence on a `credential_reviews` row for ops to
accept. An NPI only proves someone is registered, not that their licence is active in a given
state. Treat it as one signal, and keep the ops decision.

---

## Launch gates

This demo is not cleared for real experts. Before launch, the team needs to:

1. finish expert erasure, retention and access-request export;
2. replace the practice identity, signing, payout, tax and licence checks with reviewed providers;
3. add MFA/SSO, narrower ops roles, an IP policy and a complete audit trail;
4. document lawful bases, processor agreements, international transfers and DPIAs for identity,
   CV parsing and AI-assisted assessment;
5. add per-country outreach rules, suppression enforcement and a separate cold-email provider;
6. add conflicts, MNPI, anti-bribery and worker-status checks before staffing;
7. have counsel and tax advisers approve the MSA, self-billing and country coverage; and
8. complete the reliability gates in [Reliability and scale](reliability-and-scale.md).

Provider names and prices in this document are research notes, not procurement decisions. They
must be rechecked when the product is scheduled to launch. Keep specialist identity, signing,
payout, tax and sanctions work with providers; build only Aptura-specific workflow and policy.

## Sources

E-signature

- ESIGN Act, 15 U.S.C. 7001: https://www.law.cornell.edu/uscode/15/7001.html,
  https://uscode.house.gov/us/usc/119-120/t15/s7001/
- UETA §9 (Massachusetts enactment): https://malegislature.gov/Laws/GeneralLaws/PartI/TitleXV/Chapter110G/Section9
- Troutman on ESIGN and UETA: https://www.troutman.com/insights/e-sign-works-how-the-legal-system-got-electronic-contracting-laws-right/
- UK Law Commission, electronic execution of documents: https://lawcom.gov.uk/document/electronic-execution-of-documents,
  https://www.gov.uk/government/publications/electronic-execution-of-documents
- Electronic Communications Act 2000 s7: https://www.legislation.gov.uk/ukpga/2000/7/section/7
- eIDAS Art. 25 and 26: https://www.legislation.gov.uk/eur/2014/910/chapter/III/section/4
- BoldSign: https://boldsign.com/best-esignature-api/, https://verdocs.com/?p=14000
- Dropbox Sign API: https://help.dropbox.com/plans/how-much-does-the-dropbox-sign-api-cost
- DocuSign API pricing (third party): https://signeasy.com/blog/business/docusign-api-pricing
- Documenso: https://dev.to/beton/documenso-pricing-teardown-2026-3ic6

Identity

- Stripe Identity: https://stripe.com/identity, https://docs.stripe.com/identity
- Veriff plans: https://www.veriff.com/pricing
- Comparisons (third party, Persona and Onfido estimates): https://trustswiftly.com/blog/identity-verification-pricing-comparison-and-alternatives/,
  https://apiscout.dev/guides/best-identity-verification-apis-2026

Tax

- IRS, W-8BEN instructions: https://www.irs.gov/instructions/iw8ben
- IRS, requester instructions for W-8 forms: https://www.irs.gov/instructions/iw8
- HMRC self-billing, Notice 700/62: https://www.gov.uk/guidance/self-billing-notice-70062
- EU VAT Directive, invoicing (Art. 224, 226): https://www.legislation.gov.uk/eudr/2006/112/title/XI/chapter/3
- EU, person liable for VAT (reverse charge): https://taxation-customs.ec.europa.eu/person-liable-tax_en
- Stripe W-8/W-9 collection: https://docs.stripe.com/connect/w8-w9-tax-forms

GDPR

- ICO, legitimate interests: https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/lawful-basis/legitimate-interests/how-do-we-apply-legitimate-interests-in-practice/
- ICO, recruitment: https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/employment/recruitment-and-selection/data-protection-and-recruitment/
- GDPR Art. 14: https://gdpr-info.eu/art-14-gdpr/
- Anthropic DPA: https://www.anthropic.com/legal/data-processing-addendum
- Resend DPA: https://resend.com/legal/dpa
- AWS DPA: https://docs.aws.amazon.com/whitepapers/latest/navigating-gdpr-compliance/aws-data-processing-addendum-dpa.html,
  https://aws.amazon.com/service-terms/

Licences

- NPPES NPI Registry API: https://npiregistry.cms.hhs.gov/api/
- GMC, what to check: https://www.gmc-uk.org/registration-and-licensing/employers-and-other-organisations/doctors-employers-royal-colleges-and-medical-schools/employing-a-doctor/what-to-check
- NCSBN Nursys: https://www.ncsbn.org/nursys
