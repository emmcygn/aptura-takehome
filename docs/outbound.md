# Outbound sourcing and identity resolution

The `outreach` module (API) and the `sourcing` strand folder (ops app) find
prospective experts, merge duplicates into one person, send first-touch outreach
and link the person to their expert account when they sign up. Everything here is
ops-only. Experts never see sourcing data.

## The ID model

```
prospect_sources ──< prospect_source_records >── prospects ──(expert_user_id)── users
   (a list or run)     (one row, saved once)      (a person)
                                                      │ merged_into (self)
                                                      ▼
                                                 prospect_merges (the log)
```

- **Source record.** One row from one list, inserted once
  (`unique(source_id, source_key)`, so a re-import is a no-op). It keeps the raw
  row and normalized keys: `email_norm`, `linkedin_slug`, `npi`, `orcid`,
  `phone_e164`, `full_name_norm`, `employer_norm`, `title`, `domains`. Only
  erasure changes it.
- **Prospect.** A person, with a stable UUID shown as `prs_` plus its last 12 hex
  characters. Every new record gets a brand-new prospect the moment it is
  imported, so a person has an ID before any matching runs. `person_id` on the
  record never changes.
- **Merge.** The loser gets `merged_into = survivor` and a row in
  `prospect_merges` (rule, score, actor, time). Prospects are never deleted and
  IDs are never reused, so any `prs_` ID seen in an email, a log or a URL still
  resolves: lookups follow `merged_into`. Chains stay one level deep (anything
  merged into the loser moves to the survivor). The older prospect survives,
  except that a converted prospect always survives.
- **Golden fields** (`display_name`, `primary_email`, `headline`, `domains`) are
  recomputed from all the person's records on every merge. Survivorship: verified
  source > referral > list or scrape; newest wins among equals
  (`packages/domain/src/identity-match.ts`, `survivorship`).
- **Conversion.** `prospects.expert_user_id` (unique) links the person to the
  expert. The ops expert record shows "Sourced via …", the prospect ID, first
  seen and the campaign that converted them (`expert-record.slot.tsx`).

## Matching rules

The matcher is a pure function, `matchProfiles` in
`packages/domain/src/identity-match.ts`, with unit tests for every rule and band.

1. **Conflicts block first.** Two people with different NPIs (or different
   ORCIDs) never merge, not even on the same email. A cluster carries every key
   of every record, so a third record can't bridge a conflict.
2. **Exact keys** merge, in this order: normalized email, LinkedIn slug, NPI,
   ORCID, E.164 phone.
3. **Fuzzy score** = 0.45 name + 0.25 employer + 0.15 title + 0.15 field overlap.
   Name, employer and title use trigram similarity computed the way `pg_trgm`
   does; fields use Jaccard overlap. A signal missing on either side is left out
   and the other weights scale up. Names are accent-stripped, honorifics removed
   and first-name nicknames mapped (Bob → Robert) in TypeScript; no new Postgres
   extensions.
   - **≥ 0.92**: merge automatically, but only with a name plus at least two other
     signals. A name-only match goes to review at most.
   - **0.75–0.92**: `prospect_review_pairs`, one row per pair. Ops merges them
     (rule `manual`) or keeps them apart for good on the Sourcing page.
   - **< 0.75**: separate.

Candidate pairs come from Postgres: any shared exact key, or `full_name_norm %
full_name_norm` (pg_trgm, default cut-off 0.3, GIN index).

## The dedup job

`outreach.resolve_identities` takes an advisory lock, compares each unchecked live
prospect (`dedup_checked_at IS NULL`) with its candidates in a bounded batch of
200, merges or queues, and marks it checked. It then links experts who signed up
without an invite link by exact normalized email. Importing queues it; "Run dedup
now" marks everyone unchecked and queues it. Running it again changes nothing: a
DB test re-checks every prospect and compares the before and after.

**Seed (made-up data).** Three sources, 97 records: "Conference speakers 2026",
"Referral CSV (November)" and "Oncology publications scrape". The dedup run makes
9 automatic merges (2 email, 2 LinkedIn, 1 NPI, 1 ORCID, 1 phone, 2 fuzzy:
Robert/Bob Chen and José/Jose Álvarez), leaving 88 people. It queues 2 pairs for
review (Maria Gonzalez / María González-Ruiz, Priya / Priyanka Fernsby) and keeps
Daniel Price's two records apart because their NPIs differ. Three seeded experts
(Ines Castillo, Jonas Weber, Keiko Tanaka) are linked as already converted.
"Run sourcing agent (stub)" adds 15 records. Lena Ortiz merges on the fuzzy score,
two known people merge on email, and the rest are new.

## Outreach

- **Send.** Ops picks people, previews the template with its variables and sends.
  `outreach_enrollments` has one row per person per campaign. The send-time guard
  runs when ops sends and again in the worker right before the email goes out. It
  refuses a suppressed person (by prospect ID or email hash, across every merged
  ID), a second send in the same campaign, a converted person, `do_not_contact`, a
  person with no email and an erased person.
- **Email.** The module calls the shared email layer (`docs/email.md`):
  `sendTemplatedEmail(tx, { to: { prospectId }, template, vars: { enrollmentId }, dedupeKey })`
  from `apps/api/src/core/email/send-templated-email.ts`. Prospects aren't users, so
  `outreach.ts` registers the prospect sender at import: it queues
  `outreach.deliver_email` in the caller's transaction with the same dedupeKey. The
  worker renders the enrollment's saved template version (`outreach_templates`, not
  the catalog), mints the invite token, stores only its sha256 and sends through
  `ports.email` with `outreach:<enrollmentId>` as the idempotency key. Mailpit
  locally; with Resend on, the safety redirect sends it to one inbox.
- **Once only.** `send_attempted_at` is saved before the send. A redelivery that
  finds it set does nothing, and an `unknown` send outcome is shown as "check
  before resending". It is never resent automatically. A retryable refusal clears
  the marker so the next delivery tries again with a new token.
- **Headers and footer.** Every email carries `List-Unsubscribe` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), a postal address
  and a note on where we found the person's details. Both the SMTP and Resend
  adapters pass the headers; the Resend redirect drops them so a click in the demo
  inbox can't unsubscribe the real person.
  The unsubscribe link opens a public expert-app page (`/unsubscribe`) that calls
  `outreach.unsubscribe`. A true one-click POST needs a raw API route, which is
  next. Unsubscribing writes `contact_suppressions`, stops live enrollments and
  sets `do_not_contact`.
- **Attribution.** The invite link is `EXPERT_APP_URL/sign-up?invite=<token>`. The
  sign-up page keeps the token in session storage and sends the new account to
  `/welcome`, which calls `outreach.claimInvite` once. It checks the hash, follows
  `merged_into`, sets `expert_user_id` and `converted_at`, and marks the enrollment
  `converted`, in one transaction with the `prospect.converted` event. Without a
  token it links by exact normalized email. The response is only
  `{ linked: boolean }`.

Sequences are a single first touch. `followed_up` and `replied` exist in the state
list for the next step (a follow-up button, reply detection).

## Privacy and compliance

- **Personal data of people who never signed up.** The tables are
  `prospects`, `prospect_source_records`, `outreach_enrollments` (IDs and states)
  and `contact_suppressions` (hashes). Events carry IDs, enums and counts only. A
  DB test and the personal-data test check that no name or email reaches a
  payload. All writers are registered in `boundaries.test.ts`.
- **Erasure.** `outreach.eraseProspect` (ops) clears names, contact details and raw
  rows from every record in the person's cluster. It keeps IDs, the merge log and
  enrollment states, and puts each email hash on the suppression list so the
  person is never contacted again. The module also registers the
  `outreach.erase_prospect` erasure hook, which does the same for an expert's
  linked prospect inside the shared expert-erasure transaction. Core erasure
  still refuses in this version (see `CLAUDE.md`).
- **Rules to follow before real data.**
  - CAN-SPAM: a postal address and opt-outs honoured within 10 business days.
    https://www.ftc.gov/business-guidance/resources/can-spam-act-compliance-guide-business
  - Gmail and Yahoo: one-click unsubscribe (RFC 8058) and spam complaints under
    0.3%. https://www.rfc-editor.org/rfc/rfc8058,
    https://support.google.com/a/answer/14229414
  - GDPR Art. 14: people whose data came from elsewhere get a privacy notice within
    a month, which is why the footer names the source.
    https://gdpr-info.eu/art-14-gdpr/
  - UK PECR: sole traders count as individuals.
    https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/business-to-business-marketing/
  - Retention: erase never-converted prospects after a fixed window (proposed: 12
    months from first seen), keeping only the suppression hash. The window job
    is not built yet.
- **Cold email needs its own tool.** Resend, Postmark, Mailgun and SES ban cold
  outreach in their acceptable-use policies. Real recruiting outbound belongs in
  a separate outbound tool (Instantly, Smartlead) on its own warmed domain. The
  transactional provider stays for invites, status and payment emails.
  https://resend.com/legal/acceptable-use

## Research behind the design

- Deterministic merges on exact IDs first, as Clay and Apollo do on LinkedIn URL
  and email. https://www.clay.com/new-changelog/auto-dedupe,
  https://knowledge.apollo.io/hc/en-us/articles/4413326420621
- Two thresholds (auto-merge, review, separate) follow the Fellegi–Sunter design
  used by Splink. https://moj-analytical-services.github.io/splink/api_docs/clustering.html
- Persistent person IDs with a merge changelog, as People Data Labs does.
  https://docs.peopledatalabs.com/docs/persistent-ids
- pg_trgm similarity for blocking and name scoring.
  https://www.postgresql.org/docs/current/pgtrgm.html

## Next steps

- Embedding similarity on job history and publications, as another score signal.
- Enrichment APIs and real scraping, behind the same import path, as new source
  kinds.
- Reply detection, bounces and complaints from provider webhooks into
  `contact_suppressions`. A follow-up step and stop rules.
- A raw RFC 8058 POST endpoint for one-click unsubscribe. The retention job.
- Split: undo a wrong merge by clearing `merged_into` and recomputing golden
  fields, logged as a new merge-log entry.

## Where things are

| What                                                   | Where                                                                            |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Matcher and tests                                      | `packages/domain/src/identity-match.ts`                                          |
| Schema (migration `20261202121728_outbound_prospects`) | `packages/db/src/schema/outreach.ts`                                             |
| Import, dedup, merges                                  | `apps/api/src/modules/outreach/identity.ts`                                      |
| Send, deliver, unsubscribe, claim, erase               | `apps/api/src/modules/outreach/outreach.ts`                                      |
| Prospect email sender (registered at import)           | `apps/api/src/modules/outreach/outreach.ts`                                      |
| Seed data and agent stub                               | `apps/api/src/modules/outreach/seed-data.ts`                                     |
| Ops pages                                              | `apps/ops/src/strands/sourcing/`                                                 |
| Expert sign-up link                                    | `apps/expert/src/invite.ts`, `apps/expert/src/strands/sourcing/welcome.page.tsx` |
| Browser test                                           | `e2e/outbound.spec.ts`                                                           |
| Intake gateway (any source → prospects)                | [intake.md](intake.md)                                                           |
