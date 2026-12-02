# Onboarding notifications

Every message an expert gets on the way in, what triggers it, and what's missing. Templates live
in `apps/api/src/core/email/templates/catalog.ts`. Status is read from the code on `docs-d`
(`ac1b4e5`), not from the templates alone.

- **Built**: the template exists and something sends it.
- **Stub**: the template exists, but nothing sends it yet.
- **Missing**: no template and no sender.

## What goes out today

| Message                            | Trigger                                                 | Channel                 | Today         | Gap                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------- | ----------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `outreach.first_touch`             | A sourced prospect is enrolled in a sequence            | Email (has unsubscribe) | Built         | Sent through the outreach module, not onboarding. Marketing, so it's the only one that carries an unsubscribe link.                        |
| `expert.welcome`                   | An expert's account is created                          | Email                   | Stub          | No sender. The template and a sample exist, nothing queues it.                                                                             |
| `assessment.result`                | The assessment is graded, or ops releases a held result | Email                   | Stub          | No sender. The expert sees the result only in the app. Release from Held results (`modules/assessments/held-results.ts:57`) sends nothing. |
| `offer.sent`                       | Ops sends an offer                                      | Email                   | Built         | `modules/notifications/offer-email.ts:47`. No reminder as the offer's expiry nears.                                                        |
| `expert.nudge`                     | Ops clicks **Send reminder** on the stuck board         | Email                   | Built, manual | `modules/onboarding/stuck-actions.ts:113`. One per application, reason and day. Nothing sends it automatically.                            |
| `project.invited`                  | Ops invites an expert to a project                      | Email                   | Built         | `modules/projects/invitations.ts:233`.                                                                                                     |
| `expert.reactivation`              | Ops brings an expert back to a new project              | Email                   | Built         | `modules/quality/service.ts:569`. Not an onboarding message, but it uses the same layer.                                                   |
| `payout.sent` ("you've been paid") | A payout is marked paid                                 | Email                   | Built         | `modules/payouts/payouts.ts:597`. Once per payout. No email when a payout fails or is returned.                                            |
| Quiz time ran out                  | A submitted attempt is cut off at the time limit        | In-app                  | Built         | `modules/notifications/assessment-timeout.ts:43`. The only in-app notice. No email copy.                                                   |
| Identity approved                  | The check comes back approved                           | Email, in-app           | Missing       | The event is recorded (`modules/onboarding/identity.ts:229`), and nothing listens to it.                                                   |
| Identity failed                    | The check comes back rejected                           | Email, in-app           | Missing       | Same event. Ops sees `identity_failed`; the expert hears only if ops sends a reminder.                                                     |
| Identity expiring                  | An approved check is near the end of its 730 days       | Email                   | Missing       | No job looks for it.                                                                                                                       |
| Contract ready to sign             | The contract is sent                                    | Email                   | Missing       | Ops can resend it by hand ("Resend contract email"). Nothing sends it the first time.                                                      |
| Contract signed                    | The expert signs                                        | Email                   | Missing       | No confirmation or copy.                                                                                                                   |
| Bank details missing               | Contract signed, payout profile still `not_started`     | Email                   | Missing       | Not on the stuck board either (see `docs/onboarding-blockers.md`).                                                                         |
| Bank account needs attention       | The provider bounces the account (`needs_attention`)    | Email                   | Missing       | `modules/payouts/payouts.ts:617` records it and tells nobody.                                                                              |
| Ready for a project                | Ops marks the expert ready                              | Email                   | Missing       |                                                                                                                                            |
| Check-in                           | A weekly or fortnightly availability check              | Email                   | Missing       | Raised in the design review. Needs an availability field first.                                                                            |

Contact preferences from lane M are separate. They must not mute the onboarding chase below.

## Recommended chase sequence

Decided by Emmanuel: day 1, 3, 5, 7, then stop. Not built yet (task G9).

For bank details, KYC and contract, the three steps that stop an expert from starting work.

| When        | What it says                                                                              | Stops when       |
| ----------- | ----------------------------------------------------------------------------------------- | ---------------- |
| Day 1       | "You're one step from starting. Here's the link." Plain, one action.                      | The step is done |
| Day 3       | The same ask, plus what's waiting: "Your offer for {project} is ready once this is done." | The step is done |
| Day 5       | A short check: "Anything in the way? Reply and we'll help."                               | The step is done |
| Day 7       | The last one: "We'll hold your place for now, and you can pick this up any time."         | The step is done |
| After day 7 | Nothing. The expert shows on the stuck board for a person to call or write.               |                  |

Rules we'd build in:

- Counted from the moment the step opens, not from when the offer was accepted.
- One send per expert, step and day, using the dedupe key pattern the nudge already uses
  (`stuck.nudge:{application}:{reason}:{day}`).
- Stops the moment the step completes, and when the offer expires or is declined.
- Ops can turn it off per project. A client that doesn't pay for KYC never starts the KYC chase.

**Opt-out:** these reminders are transactional. They go out even if the expert has
unsubscribed from marketing email, and an unsubscribe doesn't stop them. They carry no
marketing content, only the next step.
