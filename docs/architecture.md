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
    API -->|Check objects| B["MinIO :9000"]
    E -.->|Presigned file requests| B
    O -.->|Presigned file requests| B
    W -->|Object cleanup| B
    W -->|SMTP adapter| M["Mailpit :1025"]
```

- The browser talks to its own origin. Vite proxies `/api` and sets the site
  header. The API identifies the site and session, checks authorization and
  validates input. Both sites use Postgres sessions and separate local cookie
  names so reviewers can sign in to both on the same host.
- The file API issues short-lived URLs and checks the stored object at
  confirmation. A browser with an authorized URL transfers bytes directly to
  object storage. Issuing a download URL goes through the API's access and
  audit checks.
- Local Compose runs Postgres, MinIO, ElasticMQ and Mailpit. The API uses
  the S3 and SQS clients with local endpoints and SMTP with a local inbox.
  The API and worker share database-backed fake provider state in development.
  The diagram shows the SMTP adapter path. Workflow notifications are
  unfinished.

## AWS target

**Nothing is deployed for this application.** The AWS resources below are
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
    API -->|Check objects| B["Private uploads S3"]
    E -.->|Presigned file requests| B
    O -.->|Presigned file requests| B
    W -->|SMTP adapter over TLS| SES["SES"]
```

| Part                                 | Local                                | AWS target defined in code                                                                                                       |
| ------------------------------------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Expert portal and ops                | Two Vite servers                     | Separate private S3 origins and CloudFront distributions. WAF rate limits the expert site and restricts ops to an IP allow-list. |
| API                                  | Fastify on Node.js                   | ECS Fargate behind an HTTPS Application Load Balancer.                                                                           |
| Worker                               | Node.js process                      | Separate Fargate service with no inbound listener.                                                                               |
| Network                              | Local host and Compose               | Two-AZ VPC with a public load balancer, private tasks and isolated database subnets. S3 gateway endpoint for task traffic.       |
| Data and sessions                    | Postgres 16 with pgvector            | Private, encrypted RDS Postgres 16 with required TLS. The application manages sessions.                                          |
| File bytes                           | MinIO                                | Private, encrypted, versioned S3 with CORS for the two browser origins.                                                          |
| Job transport                        | ElasticMQ                            | Encrypted standard SQS queue with a dead-letter queue.                                                                           |
| Email                                | Mailpit over SMTP                    | SES domain identity and configuration set. SMTP credentials, sender and DNS need setup.                                          |
| Configuration                        | Local settings                       | Secrets Manager for database and session settings, SMTP and provider secrets.                                                    |
| Container images                     | Local Node processes for development | ECR repositories for API and worker, with immutable tags.                                                                        |
| Monitoring                           | Structured process logs              | CloudWatch logs, metrics and alarms through SNS.                                                                                 |
| Identity, signing and model services | Development adapters                 | Provider interfaces and settings. A deployable production provider configuration is still needed.                                |

## Data and transaction boundaries

Users have one role. Experts have profiles and can apply to jobs. A job can
belong to a project or serve as an evergreen listing. Applications record
ordered steps. Assessment attempts and contracts reference versions of the
content presented to the expert. Offers and assignments record the commercial
and staffing history. Object storage holds bytes and Postgres holds the file
ownership and metadata. Events retain a structured audit history. See the
[full schema and invariants](data-model.md).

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
  receipt cannot make an external call atomic. SMTP distinguishes safe retries
  from unknown delivery. An unknown result needs reconciliation before another
  send.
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
The core database erasure operation clears personal fields, revokes sessions
and retires eligible files while preserving required history and signed PDF
holds. External cleanup must use committed tombstones, check outstanding
upload grants, and retry safely. The worker has cleanup for orphaned fake
signing artifacts. See [erasure and retention](data-model.md#deletion-erasure-and-retention).

## Scaling, cost and trade-offs

- One database and shared TypeScript contracts simplify deployment, changes
  across modules and transactional checks. They also share a failure domain
  and a connection budget. Measure pool usage and query load before increasing
  task counts.
- Separate API and worker services let the API scale on CPU and the worker on
  visible queue depth. CDK caps each at ten tasks. The worker keeps at least
  one task for relay and consumption. Production starts with at least two API
  tasks and uses Multi-AZ RDS.
- Direct file transfers and cached static assets keep bytes off Fargate.
  Emulators make local development keyless. The separate AWS contract tests
  cover differences in presigned requests and SQS redelivery.
- RDS, the load balancer, minimum Fargate capacity and NAT gateways create a
  standing cost. The production CDK profile trades a second NAT gateway and
  a larger Multi-AZ database for resilience. S3 task traffic uses a gateway
  endpoint to avoid NAT processing. Request volume, stored objects and
  versions, transfer and log retention drive variable costs.

## Observability and releases

The API exposes `/healthz` for liveness and `/readyz` for database readiness.
The worker has a heartbeat and monitors outbox age and stalled deliveries.
Structured logs include request or job IDs and fixed error labels.
CDK defines CloudWatch alarms for API and load balancer errors, unhealthy
targets, absent workers, database CPU, queue age and dead letters, and outbox
lag or quarantine. Configure an alert destination before rollout.

CI runs checks against local services, synthesizes CDK, builds both service
images and runs Playwright smoke tests. It has no deploy job. For a release,
use immutable image tags and run migrations in a dedicated task before rolling
out the services. The current migrations need a full maintenance window: stop
the API and worker first, and start them again only after the migrations
finish. Preserve old hashed web assets, publish the new HTML last and
follow the cache invalidation sequence. [Database release procedure](data-model.md#running-migrations-on-aws)
and [web release procedure](../infra/README.md)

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

## What's next

1. Wire and test the full two-role journey from job publication to staffing,
   including failure recovery and late work after erasure.
2. Integrate real identity and signing providers, verify email ownership and
   provision separate least-privilege database roles before deployment.
3. Rehearse a staging release, an alert-driven recovery and a restore.
   Establish retention and recovery targets and measure load and cost before
   opening access.
