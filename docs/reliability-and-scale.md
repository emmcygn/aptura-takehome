# Reliability and scale

This is the handover risk register for correctness under concurrency and growth. It replaces
separate timing-bug, known-issue, table-scale and scaling notes. It is not evidence that the
system is production-ready.

## Release position

The demo is suitable for synthetic data. It is not approved for real expert data or payments.
The main blockers are incomplete erasure, practice providers, unresolved ambiguous-request
races, and operational controls that have not been exercised as a production service.

## Correctness risks

| Severity | Area          | Risk                                                                                                                              | Evidence                                                                                         | Before real use                                                                      |
| -------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Critical | Erasure       | Expert erasure always refuses because module cleanup is incomplete.                                                               | `apps/api/src/core/erasure-hooks.ts`; [data model](data-model.md#deletion-erasure-and-retention) | Complete and test every module hook, object cleanup and retention job.               |
| High     | Quiz submit   | A submit with a lost reply may still complete unless a later save makes it stale. A fresh page does not explain that ambiguity.   | [Late Submit and S2](quiz-late-submit.md)                                                        | Build S2 and test lost replies and late starts in both orders.                       |
| High     | Offers        | An older Send, Accept or Decline can win after a reload; request deadlines are not a commit fence.                                | `apps/api/src/modules/onboarding/offers.ts`                                                      | Add durable request identity/version checks and race tests.                          |
| High     | Signing       | Closing the last application can race a provider signature; the returned PDF is not compared with the exact saved agreement text. | `apps/api/src/modules/onboarding/contracts.ts`                                                   | Reconcile provider state, bind evidence to the accepted text and test closure races. |
| High     | Identity      | Future provider dates can be accepted, and a late create reply can retire a completed practice session early.                     | `apps/api/src/modules/onboarding/identity.ts`                                                    | Validate all provider dates and fence session cleanup.                               |
| High     | Assignment    | Only a narrow set of assignment races is covered; project-test readiness is incomplete.                                           | `apps/api/src/modules/staffing`                                                                  | Exercise deadlock, serialization, rollback and lost-reply cases in both orders.      |
| High     | Access loss   | Private data can remain visible in another section of an already-open page after access changes.                                  | expert private-query scopes and offer UI                                                         | Make account/access changes invalidate the whole private page scope.                 |
| Medium   | Contact paths | Error messages send users to `experts@aptura.example`, which is not a working support address.                                    | `packages/domain/src/contact.ts`                                                                 | Configure a real support address or label the demo address as non-functional.        |

Two tests were observed to fail once and pass on rerun: the outreach erasure cluster count and
an expert assessment autosave/navigation test. Treat these as untriaged flakiness, not harmless
noise. Reproduce them on the pinned Node version before handover.

## What has scale evidence

- Keyset pagination and signed cursors exist for the highest-growth lists. Paging tests cover
  repeated sort keys, filters, inserted rows and bad cursors.
- The data-model work measured a synthetic 200,000-expert database and records query plans and
  storage estimates in [Data model](data-model.md#search-and-timeline-query-plans).
- The table-scale migration adds indexes for prospects, applications, attempts, intake,
  invitations, projects and sequence enrolments.
- The hosted demo also created 500 synthetic scale experts. That proves a seed and smoke shape,
  not sustained throughput or production capacity.

## Known growth gaps

The following views still use caps, offset paging, first-page-only filters, unbounded child
collections or N+1 queries:

- ops project pickers and some project lists;
- expert record events and applications;
- quality re-staffing and review samples;
- payout operations;
- duplicate review, source, sequence and assessment-library lists;
- applicant filters and sorts that operate only on loaded rows;
- the missing expert directory.

Do not quote a supported customer or expert count from the synthetic measurements. Establish a
service-level target first, then run a workload that includes concurrent writes, queue lag,
provider latency and recovery.

## Load and resilience plan

1. Define targets for list latency, application submit, offer accept, assignment, queue lag and
   recovery time.
2. Generate 10k, 100k and 500k-expert datasets with realistic skew and history.
3. Run browse, search and pipeline-write workloads together; capture p50/p95/p99, locks, query
   plans, connection use and memory.
4. Inject provider timeouts, duplicate queue delivery, worker restarts and database failover.
5. Fix the unbounded/N+1 views above, rerun, and record the exact commit and environment.

## Handover gate

Before real use: all critical/high items above are fixed or explicitly accepted; the complete
Node 22 check suite and browser journey pass from a clean clone; backup restore and rollback are
rehearsed; alerts have owners; and the compliance gates in [Compliance](compliance.md) are met.
