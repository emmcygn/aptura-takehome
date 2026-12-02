# Onboarding blockers

Where experts get stuck between "yes, I'm in" and "ready for a project", how ops sees each one
today, and what we'd add. Evidence is from the `docs-d` branch (`ac1b4e5`). Paths are from the
repo root.

## Where experts get stuck

```mermaid
flowchart LR
    A[Apply] --> Q{Quiz}
    Q -->|handed in| H{Result held?}
    Q -->|not handed in| S1[Stuck: quiz_not_submitted]
    H -->|ops releases| O{Offer}
    H -->|waiting| S2[Stuck: assessment_review]
    Q -->|failed| S3[Stuck: assessment_failed]
    O -->|accepted| K{KYC on this job?}
    O -->|no reply or expired| S4[Stuck: offer_unanswered / offer_expired]
    K -->|no| C
    K -->|valid check on file| C
    K -->|needed| I[Identity check]
    I -->|approved| C{Contract signature}
    I -->|not started, pending, failed, expired| S5[Stuck: identity_*]
    C -->|signed| B{Bank details}
    C -->|unsigned, declined, voided| S6[Stuck: contract_*]
    B -->|ready| R[Ready for a project]
    B -->|not set up or needs attention| S7[Not on the board]
    classDef gap fill:#fde8e8,stroke:#c0392b,color:#000
    class S7 gap
```

The red box is the one blocker ops can't see. Bank details sit outside the application, so the
stuck board never reads them.

## How each blocker shows today

| Blocker            | What stops the expert                                                                                    | How ops sees it                                                                                                                                                | Evidence                                                                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quiz               | Started, never handed in. Or assessment open, never started.                                             | `quiz_not_submitted`, `assessment_not_started`. Both get **Send reminder**.                                                                                    | `apps/api/src/modules/onboarding/stuck-board.ts:289`, `:41`, `:369`                                                                                                                                       |
| Quiz, held result  | The assessment version holds results for review. The expert waits until ops releases the result.         | `assessment_review`: "Awaiting result review ... Release it on Held results". Not nudgeable: ops is the one who has to act.                                    | `stuck-board.ts:268`; release in `apps/api/src/modules/assessments/held-results.ts:57`; the flag is `hold_results_for_review` (`packages/db/src/schema/assessments.ts:70`)                                |
| Quiz, failed       | Failed. Waiting for ops to decide.                                                                       | `assessment_failed`.                                                                                                                                           | `stuck-board.ts:260-266`                                                                                                                                                                                  |
| Offer              | No reply, or it expired.                                                                                 | `offer_unanswered` (reminder), `offer_expired` (ops sends a new offer).                                                                                        | `stuck-board.ts:224`, `:218`; expiry date set at `apps/api/src/modules/onboarding/offers.ts:382`                                                                                                          |
| KYC / identity     | Not started, started and not finished, failed, or the check expired.                                     | `identity_not_started`, `identity_pending`, `identity_failed` (with the provider's reason in plain words), `identity_expired`. All four get **Send reminder**. | `stuck-board.ts:310`, `:324`, `:328`, `:366-378`                                                                                                                                                          |
| Contract signature | Not sent, unsigned, declined, or voided.                                                                 | `contract_not_started`, `contract_unsigned` ("Resend contract email"), `contract_declined`, `contract_voided`.                                                 | `stuck-board.ts:335-354`; label at `:390`                                                                                                                                                                 |
| Bank details       | The payout profile is `not_started`, `pending`, or `needs_attention` (the provider bounced the account). | **Nothing.** No reason code, no board row. After `contract_signed` the row jumps to ready.                                                                     | statuses at `packages/db/src/schema/payouts.ts:44`; `needs_attention` is set at `apps/api/src/modules/payouts/payouts.ts:617`, with no email; `REASON_CODES` has no payout entry (`stuck-board.ts:35-58`) |

How the reminder works: ops clicks **Send reminder**, which queues the `expert.nudge` email. One
reminder per application, reason and day, so a double click sends one
(`apps/api/src/modules/onboarding/stuck-actions.ts:86-102`). Nothing sends it without a click.

## KYC options per client

Some clients won't pay for KYC. Some only want experts we've already verified. For some we want
a hard chase until it's done. What the code gives us:

| Option                                   | Today                                                                                                                                                                                                                                       | Where                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| **KYC off for a project**                | Built. `identity` is a job step. A job without it never asks the expert for a check, and the stuck board skips the identity stage for that job.                                                                                             | `packages/db/src/enums.ts:23`; `stuck-board.ts:302`, `:508`                                                        |
| **Reuse an approved check for 730 days** | Built. Approval writes `expiresAt = completedAt + 730 days`. Any job with an identity step reads the expert's newest decided check: approved and not expired counts as done, a newer rejection replaces it. No second check, no second fee. | write: `apps/api/src/modules/onboarding/identity.ts:39`, `:249`; read: `apps/api/src/core/pipeline/proof.ts:26-49` |
| **Fresh check on request**               | Partly. A check starts fresh when the old one expired or was rejected. There is no way for ops or a client to force a new one while the old one is still valid.                                                                             | `apps/api/src/modules/onboarding/operations.ts:624-660`                                                            |
| **Only already-verified experts**        | Not built. The data exists (`identity_verifications`, approved and not expired) but `/bring-back` and staffing can't filter on it. This is task G2.                                                                                         | `proof.ts:26` is the query to reuse                                                                                |
| **Chase hard**                           | Not built. Reminders are one click, one email. See `docs/onboarding-notifications.md`.                                                                                                                                                      | `stuck-actions.ts:86`                                                                                              |

**Default:** reuse an approved check for 730 days. **Who pays for a fresh check:** for now,
Aptura pays. This is still an open question. The code doesn't decide it: there is one provider
call per check and nothing records who it is billed to, so a client-pays rule would need that
recorded first.

## What we'd add next

1. **`payout_details_missing` on the stuck board** (task G8). Read the payout profile after
   `contract_signed`, add the reason, and let **Send reminder** work for it. Closes the red box.
2. **A client setting for KYC**: off, reuse for N days (default 730), or always fresh (Aptura pays for now). It lives on
   the project or job, next to the identity step.
3. **"Identity verified" filter** on `/bring-back` (task G2), so a client that only wants checked
   experts can be staffed from them.
4. **Automatic reminders** for bank details, KYC and contract, stopping the moment the step is
   done (task G9). The proposed cadence is in `docs/onboarding-notifications.md`.
5. **Email on `needs_attention`.** A bounced account today tells the expert nothing.
