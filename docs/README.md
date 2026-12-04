# Documentation

Read this repository as a focused expert-onboarding and project-pipeline submission. Documents
about sourcing, payouts, quality and broad platform scale describe supporting prototypes or
future work, not equal product pillars.

## Start here

- [Submission cover note](../SUBMISSION.md) — what to open first as a reviewer.
- [Trade-offs](tradeoffs.md) — what is built, stubbed and cut.
- [Architecture](architecture.md) — authoritative system boundaries, AWS target and known limits.
- [Production-shaped deploy](deploy-production.md) — authoritative hosted-demo runbook and
  departures from production.
- [Guided onboarding](onboarding-flow.md) — the expert `/welcome` flow.
- [Reliability and scale](reliability-and-scale.md) — handover blockers, concurrency risks and
  scale evidence.
- [Compliance](compliance.md) — practice-provider boundaries and launch gates; not legal advice.

## Operate and verify

- [Final-build five-minute demo](demo-story.md)
- [Local demo run](demo-run.md)
- [Browser tests](browser-tests.md)
- [Testing against AWS](testing-against-aws.md)
- [Database guide](../packages/db/README.md)
- [Infrastructure release guide](../infra/README.md)

## Technical reference

- [Data model](data-model.md)
- [Navigation](navigation.md)
- [CV parser](cv-parser.md)
- [Email](email.md)
- [Quiz submit ambiguity](quiz-late-submit.md)

## Secondary prototypes

These are implemented to different depths. They are not the submission thesis and should remain
out of the main demo unless the reviewer asks.

- [Sourcing intake](intake.md) and [outbound](outbound.md)
- [Payouts](payouts.md)
- [Quality rubric](quality-rubric.md)

When code and prose disagree, trust tests and current code, then correct the document. Historical
commit hashes and dated smoke results are evidence about that snapshot only.
