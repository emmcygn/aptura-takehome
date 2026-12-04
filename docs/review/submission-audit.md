# Submission audit

> Historical review of the earlier `cleanup` branch. Several items were fixed afterwards (seed
> realism H1–H2, the practice MSA H4, the tax and licence copy in M1, and the About page now reads
> the live provider mode for C2). Line numbers below refer to that branch, not the final build.

Audience: a skeptical technical reviewer. Scope: repository state on the `cleanup` branch. This
is a credibility review, not a claim that every code path was executed.

## Critical

### C1. The product is unsafe for real personal data

Expert erasure is intentionally unavailable, while the system stores CVs, identity results,
contracts, notes and assessment responses. The architecture admits the erasure path is not
finished (`docs/architecture.md:385-389`), and the release risk register treats it as a launch
blocker (`docs/reliability-and-scale.md:15-18`). Keep the refusal, make “synthetic data only”
impossible to miss, and do not describe this as production-ready.

### C2. Reviewer-facing “Real” integration claims are configuration-dependent and overstate reality

The ops About page says Claude reads every CV and scores every answer, and says real email goes
through Resend (`apps/ops/src/strands/demo/about-demo.page.tsx:18-34`). Local defaults instead use
fake LLM, embedding, identity, e-sign and transcription providers (`.env.example:31-36`); CV
parsing is off unless explicitly enabled (`apps/api/src/modules/profiles/cv/reader.ts:12-28`);
quality defaults to the fake (`apps/api/src/modules/quality/assessor.ts:211-228`). This can mislead
a reviewer even if one hosted deployment had keys. Change the page to report the live server
mode, not a hard-coded success story.

## High

### H1. Seed documentation is factually stale

The data model says 12 experts and five jobs (`docs/data-model.md:2581-2586`). The seed test proves
55 experts and six jobs (`packages/db/src/seed.test.ts:637-650`), and the seed type itself has six
job keys (`packages/db/src/seed.ts:65-67`). Fix the authoritative document and derive displayed
counts from the seed where practical.

### H2. Financial seed pay is implausible and conflicts with expert expectations

“Financial model auditor” pays 32,000–58,000 minor JPY per task, or ¥320–¥580
(`packages/db/src/seed.ts:1378-1392`). Seeded finance experts simultaneously hold USD hourly
expectations such as $150/hour for Grace (`packages/db/src/seed.ts:198-210`), while offers copy the
listing minimum (`packages/db/src/seed.ts:1642-1648`). This makes the flagship offer look broken.
Use a credible task fee or make the job hourly in one currency.

### H3. Legal and support placeholders are active UI, not inert scaffolding

`experts@aptura.example` is both support and privacy contact, and company number/office are TBC
(`packages/domain/src/contact.ts:1-17`). The email layout has a fictional street address
(`apps/api/src/core/email/templates/layout.ts:15-24`). The practice invoice repeats placeholder
company details (`apps/expert/src/strands/payouts/invoice.page.tsx:18-25`). The invoice is clearly
labelled, but error paths and `mailto:` links are misleading because they look actionable. Either
configure real demo contacts or say “support is unavailable in this demo” without a dead link.

### H4. The seed contract names a company that the legal surface says does not exist yet

The MSA says it is between the expert and “Aptura Ltd” (`packages/db/src/seed.ts:1264-1293`), while
the shared legal constants say “Aptura Ltd (placeholder), company no. TBC”
(`packages/domain/src/contact.ts:6-14`). Even for a practice signature, that contradiction is
avoidable. Put an explicit practice watermark and placeholder party in the seeded agreement.

### H5. Historical smoke notes are not proof of current head

The demo run records seven dated, commit-specific browser sessions
(`docs/demo-run.md:364-435`). The production deploy smoke table is also tied to an old commit and
date (`docs/deploy-production.md:284-310`). Keep them as historical evidence, but add a current CI
badge/result or clearly label them “not rerun for this commit.”

### H6. A fake assessor can quietly become a product decision

The default quality assessor scores word count, keywords and hedges
(`apps/api/src/modules/quality/assessor.ts:75-124`). Claude failure falls back to that heuristic
(`apps/api/src/modules/quality/assessor.ts:140-156`, `219-228`). The quality document reports
κ 0.88 and 94% agreement from a tiny fixture set (`docs/quality-rubric.md:180-193`), which reads
like validation. Keep it only as labelled fixture/demo behavior; never use it for staffing or
performance decisions.

## Medium

### M1. Stub and placeholder inventory

| Item                                | Evidence                                                          | Reviewer label                                                                          | Assessment                                                | Action                                                       |
| ----------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------ |
| Identity and e-sign                 | `.env.example:34-35`; `apps/api/src/core/provider-modes.ts:42-53` | Practice notices                                                                        | Honest                                                    | Keep for demo; make About page dynamic.                      |
| Payouts                             | `apps/api/src/modules/payouts/provider.ts:89-105`                 | “no real money moves” at `apps/expert/src/strands/payouts/payments.page.tsx:43-47`      | Honest                                                    | Keep but remove from core demo.                              |
| CV word matcher                     | `apps/api/src/modules/profiles/cv/reader.ts:70-88`                | “Demo suggestions”                                                                      | Honest                                                    | Keep for onboarding demo.                                    |
| Quality assessor                    | `apps/api/src/modules/quality/assessor.ts:75-124`                 | Rationale says “Fake assessor”                                                          | Too easy to mistake for evidence                          | Hide from core demo; label every score provisional.          |
| Sourcing agent                      | `apps/api/src/modules/outreach/router.ts:103-113`                 | Button and notice say stub at `apps/ops/src/strands/sourcing/sourcing.page.tsx:117-135` | Honest                                                    | Keep as secondary or remove button.                          |
| Outreach sequences                  | `packages/config/src/env.ts:115`; `apps/api/src/router.ts:60-72`  | Flagged off by default; practice notice when shown                                      | Honest but sprawling                                      | Frame as next step.                                          |
| Tax forms                           | `apps/ops/src/strands/demo/about-demo.page.tsx:62-65`             | Stubbed                                                                                 | Honest; no implementation                                 | Remove “step marked done”; absence should remain incomplete. |
| NPI lookup                          | `apps/ops/src/strands/demo/about-demo.page.tsx:68-71`             | Stubbed                                                                                 | Honest, but only format/checksum and made-up values exist | Call it NPI validation, not lookup.                          |
| Notification templates              | `docs/email.md:95-110`                                            | Docs say which have no sender                                                           | Honest dead-end                                           | Keep templates only if near-term; otherwise delete.          |
| Matching hours                      | `apps/api/src/modules/matching/facts.ts:364-370`                  | Code comment only                                                                       | Reviewer-invisible stub                                   | Fix or remove the unused fact.                               |
| SMS/WhatsApp/Slack preferences      | `packages/db/src/schema/experts.ts:190-197`                       | UI says “coming soon”                                                                   | Feature tease                                             | Hide until a sender exists.                                  |
| `REPLACE_ME` provider secrets       | `infra/lib/data-stack.ts:209-244`                                 | Deployment descriptions explain fallback                                                | Safe sentinel, not fake credentials                       | Keep; never present fallback as real.                        |
| Practice quiz/provider routes       | `apps/api/src/core/demo.ts:4-23`                                  | Demo notices                                                                            | Honest                                                    | Keep; production refusal is appropriate.                     |
| Memory/fake adapters and test stubs | `packages/ports/src/container.ts:69-170`; test files              | Developer-only                                                                          | Legitimate test doubles                                   | Keep. They are not dead product code.                        |

### M2. Seed population looks generated rather than operational

The seed deliberately manufactures 55 people, nearly one per day of signup history, with regular
status/score/availability patterns (`packages/db/src/seed.ts:105-1030`). That is useful for UI
coverage but not a believable customer cohort. Many names and `555` phone numbers reinforce the
fixture feel. Keep the large set for scale checks; create a smaller 8–12 person narrative seed for
the reviewer and label the rest “load fixtures.”

### M3. Seed chronology is relative and fragile

Every expert gets a five-hour ticking clock from their signup date
(`packages/db/src/seed.ts:1041-1049`, `1506-1509`), while open offers are forced to one hour ago
(`packages/db/src/seed.ts:1637-1641`). The resulting stories are internally engineered rather
than calendar-realistic and can drift as flows add steps. Add assertions that no event is in the
future, status timestamps are ordered, project dates contain assignments, and offers remain valid.

### M4. Secondary prototypes overwhelm the thesis

Architecture devotes top-level sections to outbound and payouts (`docs/architecture.md:329-356`),
while the repository also exposes assessments, quality, intake, sequences, bring-back and payout
workflows. These make “too broad, nothing in depth” an easy conclusion. The README and docs index
now frame them as secondary; the final build should also keep them out of the primary navigation
and demo script.

## Low

### L1. The data-model document contains implementation-history debris

At 2,800+ lines it mixes schema reference with migration recovery, review decisions and task
handoffs (`docs/data-model.md:2030-2818`). It is valuable engineering evidence but hard to hand
over. Later, split stable schema/invariants from historical migration notes. Do not delete the
recovery procedures until an owner verifies them.

### L2. Provider/compliance research will go stale

Compliance includes named vendors, legal interpretations and pricing alongside durable product
gaps (`docs/compliance.md:98-299`). It is labelled as non-legal guidance, but a future reader may
treat it as current. Date external research and require re-verification at procurement.

## Build-team seed/app fixes

1. Correct the 55-expert/six-job documentation mismatch.
2. Replace the ¥320–¥580 financial task fee and keep listing, offer and profile currencies coherent.
3. Add invariant tests for future dates, ordered milestones and project/assignment date containment.
4. Watermark the seeded MSA as practice and use the same placeholder legal entity as the UI.
5. Make `/about-demo` derive provider status from server configuration; do not hard-code “Real.”
6. Replace dead support/privacy links or explicitly state that support is unavailable in the demo.
7. Rename NPI “lookup” to validation until a registry call exists; do not mark tax forms done.
8. Hide or remove unimplemented contact channels and the matching-hours stub.
9. Keep quality heuristics away from staffing/performance decisions and remove validation-sounding metrics.
10. Keep the final demo on guided onboarding and the project pipeline; make other modules opt-in.
