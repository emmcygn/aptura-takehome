# Architecture

Aptura has two React apps, one Fastify and tRPC API, one queue worker and one
Postgres database. The API is a modular monolith. Pipeline, talent and
assessment modules own their procedures and handlers, with shared transactions
where a change spans modules. The worker runs the handlers in a separate process
so slow or retried work stays off the request path.

The [README](../README.md) describes the functionality reviewers can use.
The diagrams show the foundation's runtime paths and the AWS target for those
paths.

## Local development

```mermaid
flowchart LR
    E["Expert browser"] --> EV["Expert Vite :5173"]
    O["Ops browser"] --> OV["Ops Vite :5174"]
    EV -->|Same-origin API proxy| API["Fastify and tRPC :4000"]
    OV -->|Same-origin API proxy| API
    API -->|Sessions, mutations, events, outbox| DB["Postgres :5433"]
    DB -->|Committed outbox rows| W["Worker and outbox relay"]
    W -->|Publish jobs| Q["ElasticMQ :9324"]
    Q -->|Deliver jobs| W
    Q -->|Exhausted retries| DLQ["Local dead-letter queue"]
    W -->|Effects and receipts| DB
    W --> R["Recovery runner in worker"]
    R -->|Leases and fenced writes| DB
    API -->|Read staging and write final copies| B["MinIO :9000"]
    API -->|Check document bytes| V["Node worker thread in API"]
    E -.->|Presigned file requests| B
    O -.->|Presigned file requests| B
    R -->|Object cleanup| B
    W -->|SMTP adapter| M["Mailpit :1025"]
```

- The browser talks to its own origin. Vite proxies `/api` and sets the site
  header. The API identifies the site and session, checks authorization and
  validates input. Both sites use Postgres sessions and separate local cookie
  names so reviewers can sign in to both on the same host.
- The file API issues short-lived URLs for direct uploads to staging. On
  confirmation, a Node worker thread checks a bounded snapshot. The API
  writes those same bytes to a server-owned final key and publishes the
  checked file in Postgres. Download links go through access and audit checks.
- Local Compose runs Postgres, MinIO, ElasticMQ and Mailpit. The API uses
  the S3 and SQS clients with local endpoints and SMTP with a local inbox.
  The API and worker share database-backed fake provider state in development.
  The diagram shows the SMTP adapter path. Workflow notifications are
  unfinished.

## AWS target

**A short-lived copy of these stacks runs on made-up data** at
https://app.apturademo.emmanuelcuyugan.com (experts) and
https://ops.apturademo.emmanuelcuyugan.com (ops, open to the internet with sign-in
as the gate for the demo; the CDK default is an IP allow-list). Automatic teardown
starts 2026-12-06T09:30Z. Staging sizing and demo mode are on. See
[deploy-production.md](deploy-production.md). The AWS resources below are
defined in [CDK](../infra/lib) and the repository has API and worker Dockerfiles.
The opt-in [adapter contract tests](testing-against-aws.md) use separate test
resources.

```mermaid
flowchart LR
    E["Expert browser"] --> EC["Expert CloudFront and WAF"]
    O["Ops browser"] --> OC["Ops CloudFront and WAF allow-list"]
    EC -->|Static files| ES["Private expert site S3"]
    OC -->|Static files| OS["Private ops site S3"]
    EC -->|Uncached API calls| ALB["HTTPS load balancer"]
    OC -->|Uncached API calls| ALB
    ALB -->|Origin verified| API["API on ECS Fargate"]
    API -->|TLS transactions| DB["Private RDS Postgres"]
    DB -->|Committed outbox rows| W["Worker on ECS Fargate"]
    W -->|TLS effects and receipts| DB
    W -->|Publish jobs| Q["SQS"]
    Q -->|Deliver jobs| W
    Q -->|Exhausted retries| DLQ["SQS dead-letter queue"]
    W --> R["Recovery runner in worker"]
    R -->|Leases and fenced writes| DB
    API -->|Read staging and write final copies| B["Private uploads S3"]
    API -->|Check document bytes| V["Node worker thread in API"]
    E -.->|Presigned file requests| B
    O -.->|Presigned file requests| B
    R -->|Object cleanup| B
    W -->|SMTP adapter over TLS| SES["SES"]
```

| Part                                 | Local                                | AWS target defined in code                                                                                                       |
| ------------------------------------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Expert portal and ops                | Two Vite servers                     | Separate private S3 origins and CloudFront distributions. WAF rate limits the expert site and restricts ops to an IP allow-list. |
| API                                  | Fastify with a file-check thread     | ECS Fargate behind an HTTPS Application Load Balancer.                                                                           |
| Worker                               | Node.js process with recovery runner | Separate Fargate service with no inbound listener. Recovery leases use RDS.                                                      |
| Network                              | Local host and Compose               | Two-AZ VPC with a public load balancer, private tasks and isolated database subnets. S3 gateway endpoint for task traffic.       |
| Data and sessions                    | Postgres 16 with pgvector            | Private, encrypted RDS Postgres 16 with required TLS. The application manages sessions.                                          |
| File bytes                           | MinIO                                | Private, encrypted, versioned S3 with browser CORS and a two-day staging lifecycle.                                              |
| Job transport                        | ElasticMQ                            | Encrypted standard SQS queue with a dead-letter queue.                                                                           |
| Email                                | Mailpit over SMTP                    | SES domain identity and configuration set. SMTP credentials, sender and DNS need setup.                                          |
| Configuration                        | Local settings                       | Secrets Manager for database and session settings, SMTP and provider secrets.                                                    |
| Container images                     | Local Node processes for development | ECR repositories for API and worker, with immutable tags.                                                                        |
| Monitoring                           | Structured process logs              | CloudWatch logs, metrics and alarms through SNS.                                                                                 |
| Identity, signing and model services | Development adapters                 | Provider interfaces and settings. A deployable production provider configuration is still needed.                                |

## Core data model

The staffing path, in table order (full reference: [data-model.md](data-model.md)):

- `users` and `sessions` for both sites; `expert_profiles` with `expert_cv_attachments` and
  `expert_availability` hold what the expert enters once and reuses.
- `projects` own `jobs`. A job with no `project_id` is an evergreen talent-pool job.
  `job_steps` lists the steps a job asks for, pointing at `assessments` and their pinned
  versions.
- `applications` join an expert to a job. `application_steps` and `expert_step_results`
  record each step, so a passed step carries over to the next job.
- `offers`, then `identity_verifications` and `contracts` (from `contract_template_versions`),
  then `project_assignments` when ops staffs the expert.
- Events and outbox rows are written in the same transaction as the change they describe.

## Data and transaction boundaries

Users have one role. Experts have profiles and can apply to jobs. A job can
belong to a project or serve as an evergreen listing. Applications record
ordered steps. Assessment attempts and contracts reference versions of the
content presented to the expert. Offers and assignments record the commercial
and staffing history. Object storage holds bytes. Postgres stores file ownership,
upload reservations, CV attachment history and links to the submitted CV.
Events retain a structured audit history. See the
[full schema and invariants](data-model.md).

The `quality` module (talent strand) reviews each finished assignment, scores
it with the pure rules in `packages/domain/src/quality.ts`, and gives a re-staff
tier that matching, pool search and the re-staff list read through
`readExpertQualityTiers`. An AI assessor port grades work; the default is an
offline fake, and `QUALITY_ASSESSOR=claude` is refused on the AWS demo. Tiers are
ops-only. [Quality rubric](quality-rubric.md)

Postgres is the source of truth for both apps and the worker. State changes,
their events and required jobs can commit together. Database constraints guard
invariants such as one application per expert and job, and attempts against a
published assessment version. Any workflow that writes personal data takes the
ordered user locks before locking its own rows. [Database lock order](data-model.md#lock-order)

## Failures and retries

- The worker relay leases committed outbox rows, publishes them with the
  original job ID, and retries send failures with backoff. It quarantines
  invalid or retired payloads. A crash between sending and recording the send
  can produce a duplicate.
- Queue delivery is at least once. A handler validates the job and records each
  guarded database effect and its receipt in one transaction. If the
  transaction fails, the next delivery can retry. A repeated delivery with
  the same ID can skip a committed effect. Transaction retries require the
  whole callback to be safe to repeat.
- Provider operations need their own repeat-safe protocol because a database
  receipt cannot make an external call atomic. Development identity and signing
  use durable operation IDs. Signing writes a PDF to object storage. SMTP
  distinguishes safe retries from unknown delivery, which needs reconciliation.
- The recovery runner takes a 15-second Postgres lease per hook and renews
  it every five seconds. A pass handles one bounded batch. Short write
  transactions check the live token before commit and roll back if the lease
  is stale. Another worker can take over after expiry. Object recovery
  handles abandoned uploads, retired objects and orphaned fake signing PDFs.
- The practice quiz saves and grades attempts in Postgres. The worker's
  reconcile job reads current attempt state to update steps and results.
  It also checks practice attempts at their cutoff.
- After five failed receives, the queue moves the message to the dead-letter
  queue. Investigate the cause and use the worker's outbox recovery commands
  to replay a compatible pending job under its original ID. The outbox also
  gives operators a recovery path when a queued copy expires.
  [Recovery procedure](data-model.md#recovering-lost-or-dead-lettered-jobs)

## Security and privacy

CloudFront serves each site and forwards its API traffic without caching.
The load balancer checks the origin verification header. The API checks
the trusted site header, the session's role, the request origin for writes,
and access to the requested record. The ops IP allow-list adds an edge
restriction. Production sessions use host-only, secure, HTTP-only cookies.
The server stores a hash of each session token and revokes sessions in
Postgres. The browser clears private data on a session change.

Task roles scope cloud access to the resources each process needs. Private
object storage uses short-lived access grants and the production database is
reachable from the service security groups. The API and worker share database
credentials today.

Keep personal details and raw inputs out of immutable event payloads and logs.
**This version can't erase an expert.** Not every module can clear its data yet,
so `eraseExpert` always refuses before it uses the database. This means it
can't erase only part of someone's data. The database protections remain. The
core steps and hook transaction are tested, but the app can't run them.

When it's finished, one transaction will run the core changes and module hooks.
It will clear personal fields, revoke sessions and retire eligible files, but
keep required history and signed PDF holds. Cleanup after commit will use
tombstones and check outstanding upload grants. See
[erasure and retention](data-model.md#deletion-erasure-and-retention).

### Claude CV reader for the demo (`CV_PARSING=claude`)

**Made-up CVs only.** This mode sends a CV's cleaned text to `claude-haiku-5-5`
for skills, fields, years of experience and a short introduction, in the same
shape as the demo reader. It uses structured output, `low` effort, 2,048 output
tokens, a 15-second timeout and one retry for temporary errors. Only terms in
our taxonomy are kept, under their own names, and the quote checks in
[cv-parser.md](cv-parser.md) still apply. Without `ANTHROPIC_API_KEY`, after any
failure, or after 1,000 calls in one process, it uses the demo reader instead.
Those results are labelled "Demo suggestions", and the log line has only the
parse ID, the model and a fixed reason code. It doesn't need `LLM_PROVIDER`.
Production allows it only on the short AWS demo (`DEMO_DEPLOYMENT_ID`).

- **Enable locally:** `CV_PARSING=claude` and `ANTHROPIC_API_KEY` in your shell.
- **Cost:** $0.10 / $0.50 per million input / output tokens (the claude-api
  skill's price table, 2026-11-03). A typical CV costs well under $0.001, and
  the worst case is about $0.004, so 1,000 calls stay under about $4.
- **Eval:** `pnpm cv:eval` prints the plan (at most $0.04) and the demo reader's
  scores. See [cv-parser.md](cv-parser.md#claude-eval) for a paid run.

## Scaling, cost and trade-offs

- One database and shared TypeScript contracts simplify deployment, changes
  across modules and transactional checks. They also share a failure domain
  and a connection budget. Measure pool usage and query load before increasing
  task counts.
- Separate API and worker services let the API scale on CPU and the worker on
  visible queue depth. CDK caps each at ten tasks. The worker keeps at least
  one task for relay and consumption. Production starts with at least two API
  tasks and uses Multi-AZ RDS.
- Direct transfers and cached static assets keep browser file traffic off
  Fargate. Confirmation still reads and writes a checked copy. Concurrency,
  byte and time limits bound the work per API task. Emulators make local
  development keyless. AWS contract tests cover presigned requests and SQS
  redelivery.
- RDS, the load balancer, minimum Fargate capacity and NAT gateways create a
  standing cost. The production CDK profile trades a second NAT gateway and
  a larger Multi-AZ database for resilience. S3 task traffic uses a gateway
  endpoint to avoid NAT processing. Request volume, stored objects and
  versions, transfer and log retention drive variable costs.
- CV text extraction reads one file per process at a time
  (`CV_EXTRACT_QUEUE` in `profiles/cv/limits.ts`: 1 running, 8 waiting, a
  6 s wait cap). A file that finds the queue full, or waits too long, is
  "busy": `finishParse` puts the parse back to `queued`, gives the attempt
  back and re-queues the job 5 to 20 s later. Only real failures use one of
  the three attempts. A sustained overload keeps CVs queued rather than
  failed.

## Observability and releases

The API exposes `/healthz` for liveness and `/readyz` for database and schema
readiness. A separate ECS container samples readiness for alarms. The worker
has a heartbeat and monitors the outbox. Structured logs carry request or job
IDs and fixed error labels. CDK defines CloudWatch alarms for
API and load balancer errors, unhealthy targets, absent workers, database CPU,
queue age and dead letters, and outbox lag or quarantine. Recovery logs feed
per-hook success, failure and stuck metrics. Configure an alert destination
before rollout.

CI uses Node 22. It checks against local services, synthesizes CDK, builds
both service images and runs Playwright smoke tests. It has no deploy job.
For a release, use immutable image tags and run migrations in a dedicated task before rolling
out the services. The current migrations need a full maintenance window: stop
the API and worker first, and start them again only after the migrations
finish. Publish the audited app builds, preserve old hashed web assets and put
the new HTML up last. Follow the cache invalidation sequence.
[Database release procedure](data-model.md#running-migrations-on-aws)
and [web release procedure](../infra/README.md)

## Projects, invitations and bringing people back

`projectsRouter` (module `projects`) lets ops create, edit and move a project through
draft, active, paused, completed and archived. Skills and fields are checked against the
taxonomy, so a typo cannot reach matching. There is no budget field because `projects`
has no such column and this work adds no migration.

An invitation is a `project_invitations` row. Its ID is derived from the project, the
expert and a key the page makes for each click on Send, so the same click never inserts or
emails twice, and the existing "one pending invitation per project and expert" index stops
a second click with a new key. The row, the `project_invitation.sent` event and the email
are written in one transaction. The email is queued through the shared
`sendTemplatedEmail` (`apps/api/src/core/email/`, the one email path every module uses) with
the dedupe key `project_invitation.sent:<id>`, and the worker's `email.send` sends it after
commit. See [email](email.md).

The link in the email opens the expert **Projects** page, which lists only the signed-in
expert's own invitations (`projects.myInvitations` filters on the session's user, and
answering someone else's invitation looks like "not found"). **Accept** marks the
invitation accepted and opens the project's published job, where the normal apply or
one-click apply runs. **Decline** is recorded. A pending invitation past its date reads
as expired and cannot be accepted. The terms an invitation carries are frozen by a
database trigger.

**Bring back** (`projects.dormant`) lists experts with at least one completed stint, no
active or removed stint, and no activity for N days, with their best passing quiz score.
`quality-adapter.ts` reads each person's tier in force through the quality module's shared
`readExpertQualityTiers` (the same reading matching, search and the Quality pages use),
ranks `restaff_priority` first and drops `do_not_restaff`. People never reviewed have no tier. Sending uses the `expert.reactivation` email and also records an
invitation, so accepting works the same way. The report counts sent, link opened
(`project_invitation.opened` events), accepted, and applied again (an application to a
job in that project after the invitation).

## Who is stuck

`onboarding.stuckBoard` (ops only, `apps/api/src/modules/onboarding/stuck-board.ts`) lists every
application that is still moving, grouped into seven stages: applied, assessment, identity, offer,
contract, ready and staffed. It saves nothing. Each row's stage, plain-English reason and days in
stage are derived from rows that already exist: `applications.status_changed_at`, the open
assessment step and attempt, the latest offer, the latest identity check and the latest MSA
contract. `classify()` is a pure function with one reason code per case, so each reason is tested
alone. Filters (project, stage, days) run on the server; the per-stage counts ignore the stage
filter so the tabs always add up.

Actions reuse what exists. **Send reminder** (`onboarding.nudgeExpert`) re-reads the row, then
queues the `expert.nudge` email through the shared `sendTemplatedEmail`. The dedupe key is
`stuck.nudge:<application>:<reason>:<UTC day>`, so a double click, or a second ops user, queues
one email. Other buttons link to the offer form, the application review, the expert record and
the project page. **Move back a stage** runs `demo:reset --back 1` for one application
(`onboarding.moveBackOneStage`, needs `confirm: true`) and only on a database on this machine.
The page sits inside `AccessBoundary`, and its queries live under `['pipeline', 'stuck']`, a key
`watchAccess` clears when access is refused. Seeded data has no application in onboarding, by
design (its agreement text must be real), so the identity and contract rows appear once someone
accepts an offer in the walkthrough.

## Job quizzes

Operations can build one multiple-choice quiz for a job. `job_quizzes` links the job to a
stable assessment, while immutable `assessment_versions` pin the title, questions, answer
key and pass mark used by each attempt. Publishing a first version replaces the job's
library assessment step; publishing a later version becomes the version used for new
attempts without changing attempts already started. Experts receive only the browser-safe
question projection, and the API grades saved answers and queues the existing pipeline
reconciliation work.

## Evergreen jobs and the assessment library

A job with `projectId IS NULL` is an evergreen "talent pool" job: always open, publishable
without a project, and badged "Always open: talent pool" in ops. Applicants onboard as usual and
count as ready people for ranking and search, but staffing, offers' consent and assignment all
join on `jobs.project_id`, so an evergreen application can never be assigned directly: ops invites
the person to a real project instead. `assessments.library.list|reuse|archive`
(`modules/assessments/library.ts`, ops only) reads counts and rules for every assessment and never
returns a question or answer. Reuse adds a `job_steps` row pointing at the same assessment, so
attempts and versions are shared, not copied. Archive sets `assessments.status = 'archived'`: new
jobs and reuse refuse it, while existing jobs and attempts keep it. The page sits inside
`AccessBoundary` with queries under `['pipeline', 'assessments']`. No migration.

## Outbound sourcing

The `outreach` module gives every sourced person a stable prospect ID, merges
duplicates in the `outreach.resolve_identities` worker job (exact keys, then a
fuzzy score; a conflicting NPI never merges), sends first-touch outreach through
the worker and links the prospect to the expert at sign-up. Ops pages live in
`apps/ops/src/strands/sourcing`. [Outbound sourcing](outbound.md)

- Imports queue at most one background dedup job a minute (`enqueueDedup`:
  dedupe key `outreach.resolve_identities:<minute>`, payload the minute's
  start). The job (`runDedupJob`) takes the merge lock with
  `pg_try_advisory_xact_lock`: if another pass holds it, it changes nothing.
  It works in chunks of 100, loops until a chunk finds nothing unchecked, and
  stops starting chunks after 40 s. `prospects.dedup_checked_at IS NULL` is
  the cursor (no migration). No record is missed: out of time, it queues a
  follow-up keyed on its job ID; a minute's job also queues one sweep for that
  minute 5 s after it ends, which checks imports that arrived after the job
  ran and found its key taken (the gap that made round 3 revert d7af858); a
  sweep that finds the lock busy retries 5 s later. "Run dedup now" and the
  seed still use the blocking lock.

## Payouts

The `payouts` module pays experts through a `PayoutPort` shaped like Trolley's API (recipient,
hosted payout-method page, invoice, payment). Marking work complete writes a numbered
self-billing invoice and a queued payout in one transaction; worker jobs call the provider with
idempotency keys, settle the payment and send the "you've been paid" email. Only a practice
provider exists here, and we never hold bank details. See [payouts](payouts.md).

## Known limits

- The AWS stack is infrastructure code. API and worker startup in production
  requires real identity and e-sign adapters. The development fakes are
  refused, and the other production provider settings must resolve to
  registered adapters.
- Sign-up creates an expert account without verifying email ownership. Its
  duplicate-address response reveals whether an address is taken.
- Separate database roles for the runtime and migration task are documented
  but have yet to be provisioned. They currently share master-derived access
  in the CDK configuration.
- Backup configuration is limited to what CDK defines, including seven days
  of automated RDS backups and versioned object storage. There is no tested
  restore procedure or additional backup system in this checkout.
- An upload that first appears after the final cleanup probe can leave an
  object behind. S3 expires staging objects. MinIO has no staging lifecycle,
  and late writes to final or legacy keys can remain current. Noncurrent
  versions of final objects in S3 expire after 90 days.
- The document checker can recover some damaged PDF indexes. It rejects
  encrypted PDFs and files whose page structure it cannot verify within
  its limits. It checks structure without rendering pages.
- Signed PDFs render Latin, Greek and Cyrillic and the currency symbols
  £, €, $, ₹ and ¥. Unsupported characters, including CJK, Arabic and emoji,
  appear as Unicode code-point labels.
- A recovery hook that stays stuck after cancellation makes the worker drain
  and exit for restart. There is no overall restart limit.

## What's next

1. **Before using real people's data,** finish erasure for every module, along
   with its cleanup and recovery. Fix the timing risks listed in
   [reliability and scale](reliability-and-scale.md), and
   get independent reviews of access, signing and CV parsing.
2. Test the Claude option in CV parsing with made-up CVs. Run PDF reading where
   its memory and processor use can be limited, and decide how long to keep CV
   text and suggestions.
3. Make video interviews and written answers live assessment steps, run chases
   on a schedule instead of one click per column, and add contract-template
   administration. Evergreen jobs, quizzes and project tests already exist.
4. Use real identity and signing providers, verify email addresses and set up
   separate database roles with only the access they need. Finish the remaining
   migration and database guards, then rehearse deployment, recovery and a
   restore on AWS. Set retention and recovery targets, and measure load and cost.
5. Borrow workflow ideas from Aptura's applicant tracking system (Ashby): named
   application stages shown on both sides, a managed list of rejection reasons,
   where each expert came from, reviewer scorecards with a recommendation, and a
   history timeline on the ops expert page. None of these is built yet.
6. The single-server hosted demo (one EC2 server behind CloudFront, about $6 for
   48 hours) was replaced by a 48-hour run of the CDK stacks themselves on
   `apturademo.emmanuelcuyugan.com`. See [deploy-production.md](deploy-production.md).

## Technology choices

- **TypeScript** lets both apps check their API calls against the server's types.
- **Postgres** keeps people, applications, offers and assignments consistent.
  Changes that affect more than one can be saved in one transaction. pgvector
  leaves room for related-term search, but current ranking and search use clear
  rules.
- **One API with separate modules** keeps shared rules in one place without the
  extra work of running many services. The **SQS worker** handles slow work, so
  requests don't have to wait for it.
- **AWS** provides managed storage, queues and networking. Local setup uses the
  same storage and queue code paths with compatible local services.
- **Claude with structured outputs** is the optional CV reader. Our code checks
  its quotes, and the expert decides what to add. It never decides who gets
  hired, passed or assigned.
