# Production-shaped AWS deploy (48 hours)

This runs the four CDK stacks in `infra/lib/{network,data,services,web}-stack.ts` on real
AWS for about 48 hours, on `apturademo.emmanuelcuyugan.com`. It uses the **staging**
sizing from `infra/lib/config.ts` and made-up data only. An earlier single-server fallback
was torn down after this deployment passed its smoke test on 2026-12-02.

| What            | Where                                                              |
| --------------- | ------------------------------------------------------------------ |
| Expert portal   | https://app.apturademo.emmanuelcuyugan.com                         |
| Ops app         | https://ops.apturademo.emmanuelcuyugan.com (open, sign-in gates)   |
| API origin      | `api-origin.apturademo.emmanuelcuyugan.com` (ALB, CloudFront only) |
| Stacks          | `aptura-staging-{network,data,services,web}` in `us-east-1`        |
| Teardown starts | **2026-12-06T09:30Z**, automatically (see below)                   |

## Architecture

```mermaid
flowchart LR
  E[Expert browser] -->|HTTPS app.apturademo| EC[Expert CloudFront + WAF rate limit]
  O[Ops browser] -->|HTTPS ops.apturademo| OC[Ops CloudFront + WAF rate limit, opsAccess=open]
  EC -->|static files, OAC| ES[(Private expert site S3)]
  OC -->|static files, OAC| OS[(Private ops site S3)]
  EC -->|/api/* + X-Origin-Verify + X-Aptura-Edge: expert| ALB[ALB HTTPS api-origin.apturademo]
  OC -->|/api/* + X-Origin-Verify + X-Aptura-Edge: ops| ALB
  ALB -->|header matches| API[api on Fargate, private subnet]
  ALB -. no header: 403 .-> X[Refused]
  API -->|TLS verify-full| DB[(RDS Postgres 16 t4g.medium, isolated subnet)]
  W[worker on Fargate, private subnet] -->|TLS| DB
  W <-->|jobs| Q[SQS + DLQ]
  API --> U[(Private uploads S3)]
  W --> U
  API & W -->|ECR, Secrets Manager, SQS| NAT[1 NAT gateway]
  E -. presigned upload .-> U
  W -->|HTTPS, redirected to one inbox| RS[Resend API]
  W -->|HTTPS, CV text of made-up CVs| CL[Claude API, claude-haiku-5-5]
  CW[CloudWatch alarms] --> SNS[SNS topic, KMS key]
```

Route 53 holds the `apturademo.emmanuelcuyugan.com` zone: alias records for `app.` and
`ops.` (CloudFront) and `api-origin.` (ALB), the ACM validation CNAMEs and the three SES
DKIM CNAMEs. Cloudflare only delegates `apturademo` to it with four NS records.

## Cost estimate (48 hours, us-east-1 list prices)

Staging sizing: 1 NAT gateway, single-AZ `db.t4g.medium` with 20 GB gp3, one api task and
one worker task at 0.5 vCPU / 1 GB (x86_64), two WAF web ACLs.

| Item                                   | Basis                                                                           | 48 h       |
| -------------------------------------- | ------------------------------------------------------------------------------- | ---------- |
| NAT gateway                            | $0.045/h + ~2 GB processed at $0.045/GB                                         | $2.25      |
| Public IPv4 addresses                  | NAT EIP + 2 ALB addresses, $0.005/h each                                        | $0.72      |
| Application Load Balancer              | $0.0225/h + at most 1 LCU at $0.008/h                                           | $1.46      |
| RDS Postgres `db.t4g.medium` single-AZ | $0.065/h + 20 GB gp3 at $0.115/GB-month                                         | $3.27      |
| Fargate api + worker                   | 2 × (0.5 vCPU × $0.04048 + 1 GB × $0.004445) /h                                 | $2.37      |
| WAF                                    | 2 web ACLs × $5/month + 3 rules × $1/month, prorated                            | $0.86      |
| Secrets Manager                        | 9 secrets × $0.40/month, prorated                                               | $0.23      |
| KMS                                    | 1 key (alert topic) × $1/month, prorated                                        | $0.07      |
| CloudFront                             | price class 100, a few thousand requests                                        | $0.05      |
| Route 53                               | 1 hosted zone ($0.50, not prorated); alias queries free                         | $0.50      |
| SES                                    | sandbox, nothing sent                                                           | $0.00      |
| ACM, EventBridge Scheduler             | free                                                                            | $0.00      |
| CloudWatch                             | Container Insights, ~22 alarms, ~10 log metrics, ~0.5 GB logs                   | $0.90      |
| ECR, S3, SQS, CDK bootstrap            | small images and objects, long polling                                          | $0.05      |
| Ops WAF rules, Claude, Resend          | ops rate limit + common rule set prorated; ~55 Haiku CV reads; Resend free tier | $0.15      |
| **Subtotal**                           |                                                                                 | **$12.88** |
| Buffer (15%)                           |                                                                                 | $1.93      |
| **This deploy**                        |                                                                                 | **$14.81** |
| Retired single-server fallback (48 h)  | torn down early; retained here only as a historical cost upper bound            | $6.00      |
| **Total**                              | budget `aptura-demo-10usd` is set to $30                                        | **$20.81** |

That is under the $28 ceiling, so the staging sizing was kept as is: no further
reduction was needed. The deploy window was first about 44.5 hours (about 13:00Z on
2 December to 09:34Z on 4 December). On 3 December Emmanuel approved a 24-hour extension:
teardown moved to 09:34Z on 5 December (about 68.5 hours, roughly +$7). On 5 December Emmanuel
approved a second extension: teardown now starts 09:30Z on 6 December (about 92.5 hours,
roughly +$7 more, so about $35 gross by the estimate above, over the $30 budget line.
Cost Explorer showed $0.00 billed for 1–5 December when this was approved).

**After teardown** a few retained items keep a small cost until you delete them: the
final RDS snapshot (20 GB at $0.095/GB-month, about $1.90/month), the KMS key ($1/month
until its deletion finishes), the Route 53 zone ($0.50/month) and the retained buckets
and image repositories (cents). The cleanup list below removes them.

## How it was deployed

Config lives in `infra/cdk.context.json`, which Git ignores because it holds
account-specific certificate ARNs. `config.ts` reads it as ordinary CDK context; nothing
secret is in it. `cdk.json` pins `stage=dev`, and `cdk.json` context wins over
`cdk.context.json`, so **always pass `-c stage=staging`**:

```json
{
  "stage": "staging",
  "expertDomain": "app.apturademo.emmanuelcuyugan.com",
  "opsDomain": "ops.apturademo.emmanuelcuyugan.com",
  "apiDomain": "api-origin.apturademo.emmanuelcuyugan.com",
  "emailDomain": "apturademo.emmanuelcuyugan.com",
  "emailFrom": "noreply@apturademo.emmanuelcuyugan.com",
  "opsAllowedCidrs": ["<your IPv4>/32"],
  "opsAccess": "open",
  "cvParsing": "claude",
  "emailRedirectTo": "emmanuelcuyugan@gmail.com",
  "albCertificateArn": "<ACM cert for api-origin.apturademo…>",
  "cloudfrontCertificateArn": "<ACM cert for app. and ops.apturademo…>",
  "llmProvider": "fake",
  "embeddingProvider": "fake",
  "identityProvider": "fake",
  "esignProvider": "fake",
  "transcriptionProvider": "fake",
  "apiMinTasks": 1,
  "workerMinTasks": 1,
  "imageTag": "<git sha>-<utc time>",
  "demoDeploymentId": "<sha256, see below>"
}
```

Order (all with `AWS_PROFILE=aptura-demo AWS_SHARED_CREDENTIALS_FILE=/dev/null`, `us-east-1`):

1. **DNS handoff.** Create the public hosted zone `apturademo.emmanuelcuyugan.com` in
   Route 53. Emmanuel adds its four NS values in Cloudflare as NS records for
   `apturademo`. Wait until `dig +short NS apturademo.emmanuelcuyugan.com` returns the
   `awsdns` servers.
2. **Certificates.** Request two ACM certificates in us-east-1 with DNS validation
   (`app.` + `ops.` for CloudFront, `api-origin.` for the ALB) and put their validation
   CNAMEs in the zone.
3. `cdk bootstrap`, then `pnpm infra:synth -c stage=staging`, then
   `cdk deploy aptura-staging-network aptura-staging-data -c stage=staging --exclusively`.
   The data stack creates the SES domain identity; its three DKIM CNAMEs go in the zone.
4. **Demo switch.** Work out `demoDeploymentId` as
   `sha256("<EXPERT_APP_URL>\n<OPS_APP_URL>\n<S3_BUCKET>\n<SQS_QUEUE_URL>\n")`
   (`packages/config/src/demo.ts`) from the two site URLs, the uploads bucket and the jobs
   queue URL.
5. **Images.** `docker build --platform linux/amd64` both `apps/api/Dockerfile` and
   `apps/worker/Dockerfile` (the Fargate tasks are x86_64) and push them to
   `aptura-staging/api` and `aptura-staging/worker` with one immutable tag.
6. **Services with no tasks.** Deploy `aptura-staging-services` with `apiMinTasks=0`
   and `workerMinTasks=0`, so nothing starts before the schema exists.
7. **Migrate, then seed**, as `docs/data-model.md#running-migrations-on-aws` describes:
   copy the deployed api task definition into its own family `aptura-staging-migrate`,
   then `aws ecs run-task` it in the private subnets with the api security group, first
   with `["node","migrate.js"]` (21 migrations applied, exit 0), then with
   `["node","demo-seed.js"]`. Continue only on exit code 0. The master user is
   `rds_superuser`, so the migration's `CREATE EXTENSION IF NOT EXISTS` statements work.
   The seed is the same made-up 55-expert seed as the demo stack. **The seed needs more
   S3 access than the api task role has**: it writes contract PDFs under `contracts/`.
   The first run seeded Postgres and then failed on that write. It was rerun with a
   `taskRoleArn` override to a temporary role, `aptura-staging-seed-task`, allowed only
   `s3:GetObject`/`PutObject`/`ListBucket` on the uploads bucket, like the demo stack's
   `SeedRole`. That role was deleted straight after.
8. **Roll out.** Deploy services again with `apiMinTasks=1`, `workerMinTasks=1`.
9. **Web.** Deploy `aptura-staging-web`, build both apps, add the demo banner
   (`infra/lib/demo/banner.ts`) and publish them as `infra/README.md` describes.
10. **DNS records.** Alias `app.` and `ops.` to their distributions and `api-origin.`
    to the ALB.

## Redeploying a new `main` (done 2026-12-02 for PR #7)

1. Build both images from the new commit (`--platform linux/amd64`) and push them with a new
   `imageTag`. Put the tag in `infra/cdk.context.json`.
2. `cdk deploy aptura-staging-data aptura-staging-web -c stage=staging --exclusively`.
3. `cdk deploy aptura-staging-services -c stage=staging -c apiMinTasks=0 -c workerMinTasks=0
--exclusively`, so no old or new task runs while the schema changes.
4. Register `aptura-staging-migrate` from the new api task definition (api container only,
   no port or health check) and run `["node","migrate.js"]`. On PR #7 it applied 3 files
   (M1 outbound prospects, M2 payouts, M3 quality reviews), exit 0.
5. **Reseed.** `demo-seed.js` skips everything once the first ops user exists, so new seed
   data needs an empty database. A one-off task family `aptura-staging-dbwipe`
   (`postgres:16-alpine`, only the `DATABASE_URL` secret) ran
   `DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;`.
   Then `migrate.js` again (24 applied) and `demo-seed.js` with the temporary
   `aptura-staging-seed-task` role (deleted straight after). Result: 55 experts, 88 people
   from 97 prospect records (9 deliberate duplicates merged, 2 pairs left for review), 8
   quality reviews (Liora, Hugo, Niko and five others), 8 payout profiles. Keiko and Jonas
   have no payout profile on purpose: they are the live payout demo
   (`apps/api/src/modules/payouts/demo.ts`). Made-up data only, so wiping is safe here; never
   do this on a database with real data.
6. `cdk deploy aptura-staging-services -c stage=staging --exclusively` (1 api, 1 worker).
7. Build both web apps, add the banner and publish them (`infra/README.md`).

The reseed enqueues a CV parse for every seeded expert. With the Claude key in place that is
about 53 `claude-haiku-5-5` calls (a few cents), and the worker briefly scales out on queue
depth.

## Scale seed (500 made-up experts)

`scale-seed.js` (source `apps/api/src/scale-seed.ts`) adds made-up volume on top of the core
seed: 500 experts (`scale-0001.…@example.com`) across healthcare, finance and legal, half of
them staffed with offer terms, payout setups (mostly ready, some pending, a few needing
attention), quiz attempts, a little paid history, quality reviews on the completed
assignments, and 300 prospect rows from one made-up source with about 30 deliberate
duplicates that the dedup pass merges.

- **No Claude calls, no cost.** It uploads no CVs, so nothing is parsed; profiles are written
  directly. No S3 writes, so the normal api task role is enough.
- **Repeat-safe.** Each expert has a fixed email; a rerun adds only missing numbers (a
  second `--count 500` adds nothing). The prospects source is added once. It never changes
  the core seed's accounts and never deletes.
- **Guarded.** Runs only locally or on the approved demo (`demoAllowed`, like `demo-reset`).

Local:

```sh
pnpm db:seed            # core seed first
pnpm db:seed:scale --count 500
```

AWS demo: run it like `demo-seed.js` in step 7 above, from the `aptura-staging-migrate` task
family, with the command `["node","scale-seed.js","--count","500"]`. Continue only on exit
code 0; the last log line is `{"msg":"scale seed finished", …}` with the counts. Locally it
takes about 10 seconds for 500.

## Agreements backfill (M3)

The seed now saves a project-terms agreement (`project_consents` plus `agreement_addenda`, the
shape `agreements.give` writes) for every seeded expert who accepted an offer for a project.
A database seeded before that change has none, and `demo-seed.js` skips a seeded database, so
those experts (Liora, Soren and the other Ready experts) can't be assigned.
`backfill-agreements.js` (source `apps/api/src/backfill-agreements.ts`, logic
`backfillSeedAgreements` in `packages/db/src/seed.ts`) writes only the missing ones.

- **Repeat-safe.** Only seeded experts (the seed's own emails), only accepted offers with a
  project and a response time, only offers with no agreement row and no assignment. A second
  run adds 0.
- **Guarded.** Refuses anywhere `demo-seed.js` refuses. No S3 writes, no Claude calls.

Local:

```sh
pnpm db:backfill:agreements   # prints "added N agreements (emails)"; again prints "added 0"
```

AWS demo: run it like `demo-seed.js` in step 7 above, from the `aptura-staging-migrate` task
family, with the command `["node","backfill-agreements.js"]`. Continue only on exit code 0;
the last log line is `{"msg":"agreements backfill finished","added":N}`.

## Purging swarm test records (C69)

`pnpm demo:purge --email-like 'swarm+%@example.com' --created-between <from> <to> [--yes]`
lists experts whose email matches and who were created in the window (at most 24 hours),
plus jobs and projects created in the same window. Without `--yes` it only prints that plan;
review it. With `--yes` it erases each expert through the module erasure hooks, closes
published jobs with `closeJob` and archives projects with `setProjectStatus`, acting as the
first active ops user (or `--as <ops email>`). Draft jobs are listed but kept: only a
published job can be closed, and drafts are not shown to experts. Nothing is hard-deleted.
It refuses production unless it is the approved demo, like `demo:reset`.

Seeded rows are never changed, even when they fall in the window (the demo seed adds the
evergreen "(ongoing)" jobs and the demo project at seed time). Seeded jobs and projects carry
no marker column, so they are matched by the exact titles and names the seed modules export
(`SEED_RECORDS` in `packages/db/src/seed.ts`, `DEMO_EVERGREEN_TITLES`, `DEMO_PROJECT_NAME`,
`DEMO_QUALITY_PROJECT`), and seeded accounts by `SEED_EMAILS`. The plan prints each one as
`skip seeded ...` and ends with a count line, e.g.
`9 experts, 3 jobs, 2 projects; skipped 3 seeded (0 experts, 3 jobs, 0 projects)`.

For the final-demo deploy, reseed first, then dry-run and apply the purge using the UTC window
that contains the swarm run (split it into multiple windows when it exceeds 24 hours):

```sh
pnpm db:seed
pnpm demo:purge --email-like 'swarm+%@example.com' --created-between <UTC_FROM> <UTC_TO>
pnpm demo:purge --email-like 'swarm+%@example.com' --created-between <UTC_FROM> <UTC_TO> --yes
```

## Claude CV parsing and Resend email

Context `cvParsing=claude` and `emailRedirectTo=<address>` (both need `demoDeploymentId`;
prod refuses them) make the data stack create one secret each, and the services stack inject
them into both containers:

| Secret                             | Env in api and worker | Plain env set with it                                                                                     |
| ---------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------- |
| `aptura/staging/anthropic-api-key` | `ANTHROPIC_API_KEY`   | `CV_PARSING=claude`                                                                                       |
| `aptura/staging/resend-api-key`    | `RESEND_API_KEY`      | `EMAIL_TRANSPORT=resend`, `EMAIL_REDIRECT_TO=<address>`, `EMAIL_FROM=Aptura demo <onboarding@resend.dev>` |

**Key handoff.** CloudFormation creates both secrets with the value `REPLACE_ME`. Emmanuel
pastes the real keys in the Secrets Manager console (nobody else reads or prints them). The
template value never changes, so later deploys keep the pasted keys. ECS reads secrets only
when a task starts, so after pasting, restart both services:

```sh
for s in $(aws ecs list-services --cluster aptura-staging --query serviceArns --output text); do
  aws ecs update-service --cluster aptura-staging --service "$s" --force-new-deployment >/dev/null
done
```

**Fallback while a key is missing or still `REPLACE_ME`** (`loadEnv` in
`packages/config/src/env.ts`, tested in `env.test.ts`): a key equal to `REPLACE_ME` counts
as unset, and nothing crashes.

- Anthropic: the Claude reader has no key, so every CV gets the labelled demo suggestions
  (`fallback: no_key` in the worker log) and no call is made.
- Resend: transport goes back to `smtp`, still behind the redirect. An `SMTP_URL` that still
  has the `REPLACE_ME` credentials becomes `smtps://mail.invalid:465`, which never resolves,
  so nothing is sent (like Mailpit, nothing leaves).
- A key that is really empty still fails startup, as before.

**Sender.** `onboarding@resend.dev` is Resend's shared test sender. It only delivers to the
address that owns the Resend account, which is why the redirect is that address. Verifying
`apturademo.emmanuelcuyugan.com` in Resend was skipped: it needs three more DNS records and
a wait, for a 48-hour demo. To switch later, verify the domain in Resend, add its records to
the Route 53 zone, set context `resendFrom` to e.g. `Aptura demo <noreply@apturademo.emmanuelcuyugan.com>`
and redeploy services.

### Smoke test (2026-12-02, PR #7 on `9c383b2e7abb-20261202141542`)

| Check                                                                                           | Result                                                                                                                                            |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| app `/`, `/sign-in`; ops `/`, `/sign-in`, `/sourcing`, `/payouts`, `/quality/eval`, `/projects` | 200, demo banner present                                                                                                                          |
| signed-out `auth.me` on both sites                                                              | `{"user":null}`                                                                                                                                   |
| `auth.signUp` for a made-up expert, then `auth.me` with its cookie                              | 200, the new expert is returned                                                                                                                   |
| ops session (seeded ops user, password read only into a shell variable)                         | `outreach.prospects` 88 people, `reviewPairs` 2, `payouts.assignments`, `quality.evalSuite`, `quality.roster` 8 rows, `projects.opsList`: all 200 |
| ops from another IP (a Fargate task, egress via the NAT, not this Mac)                          | `/sign-in` 200, `auth.me` `{"user":null}`; ops WAF default `Allow`, rules `rate-limit-per-ip`, `aws-common-rule-set`                              |
| made-up CV uploaded by the smoke expert                                                         | `cv_parses` row `ready`, `parser_version` `claude-haiku-5-5-v1`; no warn or error lines in the worker log (no fallback)                           |
| one outreach email to a made-up prospect                                                        | `outreach_enrollments.send_outcome` `accepted` by Resend, redirected to the one inbox                                                             |
| `https://api-origin.apturademo…/healthz` directly                                               | 403                                                                                                                                               |

### First smoke test (2026-12-02, first rollout)

| Check                                                                        | Result                                 |
| ---------------------------------------------------------------------------- | -------------------------------------- |
| `GET https://app.apturademo…/` and `/sign-in`                                | 200, demo banner present               |
| `GET https://ops.apturademo…/` and `/sign-in` (allow-listed IP)              | 200, demo banner present               |
| signed-out `/api/trpc/auth.me` on both sites                                 | 200, `{"user":null}`                   |
| `auth.signUp` for a made-up expert with curl, then `auth.me` with its cookie | 200, the new expert is returned        |
| `jobs.list` as that expert                                                   | the seeded published job is listed     |
| `https://api-origin.apturademo…/healthz` and `/api/trpc/auth.me` directly    | 403 `Forbidden` (no `X-Origin-Verify`) |
| same with a guessed `X-Origin-Verify`                                        | 403                                    |
| `http://api-origin…`                                                         | 301 to HTTPS                           |

### Seed password

Every seeded account uses one password, kept only in Secrets Manager. It was never
printed. Read it yourself with:

```sh
AWS_PROFILE=aptura-demo AWS_SHARED_CREDENTIALS_FILE=/dev/null aws secretsmanager \
  get-secret-value --region us-east-1 --secret-id aptura/staging/seed-password \
  --query SecretString --output text
```

The seeded emails are `SEED_EMAILS` in `packages/db/src/seed.ts` (for example
`olivia.park@aptura.test` for ops).

### Ops access (demo only: open)

One context value, `opsAccess`, decides who reaches ops (`infra/lib/web-stack.ts`):

- `"open"` (**this deploy**, Emmanuel's call for the demo): the ops WAF allows every address,
  behind the same per-IP rate limit (2,000 per 5 minutes) and AWS common rule set (count
  mode) as the expert site. Sign-in is the only gate. `config.ts` refuses it with
  `stage=prod`.
- `"allow-list"` (the default): only `opsAllowedCidrs` (this Mac's IPv4 at deploy time) get
  in; everything else is blocked.

**To turn the allow-list back on**, change one line in `infra/cdk.context.json`,
`"opsAccess": "open"` → `"opsAccess": "allow-list"` (or delete it), then
`npx cdk deploy aptura-staging-web -c stage=staging --exclusively`. The IP set stays in
place either way, so `opsAllowedCidrs` is still current.

## Teardown

**Scheduled.** EventBridge Scheduler one-time schedules (group `aptura-staging-teardown`,
role `aptura-staging-teardown-scheduler`) tear the stacks down without this Mac:

| UTC time         | Action                                                                            |
| ---------------- | --------------------------------------------------------------------------------- |
| 2026-12-06 09:30 | delete stack `aptura-staging-services` (tasks, ALB, alarms stop)                  |
| 2026-12-06 09:30 | delete stack `aptura-staging-web` (CloudFront, WAF)                               |
| 2026-12-06 09:30 | turn off deletion protection on the RDS instance                                  |
| 2026-12-06 10:00 | stop the RDS instance (the cheap fallback if a later step fails)                  |
| 2026-12-06 10:30 | delete stack `aptura-staging-data` (RDS with a final snapshot, SQS, secrets, SES) |
| 2026-12-06 11:30 | delete stack `aptura-staging-network` (NAT, VPC)                                  |

Each schedule deletes itself after it runs. CloudFormation deletes with the CDK
execution role, so the scheduler role only needs `DeleteStack` and `PassRole`.

**Check it worked** after 11:45Z:

```sh
aws cloudformation list-stacks --region us-east-1 \
  --query "StackSummaries[?starts_with(StackName,'aptura-staging')].[StackName,StackStatus]"
```

**Manual, or if a scheduled step failed** (from `infra/`, with the same context file):

```sh
export AWS_PROFILE=aptura-demo AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_REGION=us-east-1
db=$(aws rds describe-db-instances --query "DBInstances[?TagList[?Key=='stage'&&Value=='staging']].DBInstanceIdentifier | [0]" --output text)
aws rds modify-db-instance --db-instance-identifier "$db" --no-deletion-protection --apply-immediately
npx cdk destroy aptura-staging-web aptura-staging-services aptura-staging-data aptura-staging-network \
  -c stage=staging --force
```

**Then clean up what CloudFormation keeps on purpose** (retain policies in `data-stack.ts`
and `web-stack.ts`):

- the final RDS snapshot: `aws rds describe-db-snapshots --snapshot-type manual`, then
  `delete-db-snapshot`;
- the three S3 buckets (uploads, expert site, ops site): empty all versions, then delete;
- ECR repositories: `aws ecr delete-repository --force --repository-name aptura-staging/api`
  (and `/worker`);
- the alert KMS key: `aws kms schedule-key-deletion --pending-window-in-days 7`;
- the RDS and ECS log groups under `/aws/rds/instance/` and `/aptura/staging/` if any remain;
- the two ACM certificates, the scheduler role and group, and the `CDKToolkit` stack if
  nothing else uses it;
- the Route 53 zone (delete its non-NS/SOA records first), and ask Emmanuel to remove
  the `apturademo` NS records in Cloudflare.

## How this differs from the single-server demo stack

|                 | Demo stack `aptura-demo-app`                                          | This deploy (`aptura-staging-*`)                                                                       |
| --------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Compute         | one EC2 `t3.medium` running api, worker, Postgres and nginx in Docker | api and worker as separate Fargate services that scale on CPU and queue depth                          |
| Database        | Postgres container on the server's disk                               | RDS Postgres 16, encrypted, TLS required, 7-day backups, isolated subnet                               |
| Entry           | CloudFront VPC origin to a private server, plain HTTP inside AWS      | CloudFront to an HTTPS ALB; the ALB answers only requests carrying the shared `X-Origin-Verify` secret |
| Edge protection | none beyond CloudFront                                                | WAF: per-IP rate limit on expert, IP allow-list on ops                                                 |
| Network         | one subnet, 7 interface endpoints, no NAT                             | two-AZ VPC, public/private/isolated subnets, one NAT gateway, S3 gateway endpoint                      |
| Secrets         | one SSM SecureString (seed password)                                  | Secrets Manager: database URL, session, seed password, origin-verify, SMTP, provider keys              |
| Domains         | `*.cloudfront.net`                                                    | `app.`, `ops.`, `api-origin.apturademo.emmanuelcuyugan.com` with ACM certificates                      |
| Email           | `smtps://mail.invalid` (never sends)                                  | SES domain identity with DKIM; `SMTP_URL` left as the stack's placeholder, so nothing sends            |
| Monitoring      | none                                                                  | CloudWatch alarms to an SNS topic (no subscriber), Container Insights, VPC flow logs                   |
| Cost (48 h)     | about $6                                                              | about $14.60                                                                                           |

## Departures from the production config

- **Stage is `staging`, not `prod`:** one NAT gateway, single-AZ `t4g.medium`, one api
  task, PriceClass 100, no termination or ALB deletion protection, shorter log retention.
- **Demo mode is on.** `demoDeploymentId` sets `DEMO_DEPLOYMENT_ID`, which lets the
  built-in fake identity, e-sign, LLM, embedding and transcription providers run and lets
  `demo-seed.js` seed made-up data. `config.ts` refuses `demoDeploymentId` with
  `stage=prod`. The demo check (`packages/config/src/demo.ts`) now also accepts sites one
  label under a subdomain named or ending in `demo`, such as `apturademo`; the deployment
  ID still pins the exact two URLs, bucket and queue.
- **New context keys** `apiMinTasks` and `workerMinTasks` (defaults unchanged: 2/1 in
  prod, 1/1 elsewhere). The first deploy used 0 so the migration ran before any task.
- **Email goes through Resend, to one inbox only.** `EMAIL_REDIRECT_TO` sends every email
  to emmanuelcuyugan@gmail.com whoever it was for. SES stays unused (sandbox, `SMTP_URL`
  placeholder).
- **CV parsing calls Claude** (`CV_PARSING=claude`, `claude-haiku-5-5`) for made-up CVs.
- **Fix found by the first real deploy:** `data-stack.ts` excluded every punctuation
  character from the RDS password while Secrets Manager required each character type,
  so CloudFormation refused to create the secret. The generated secret now also sets
  `ExcludePunctuation` (same alphanumeric alphabet), with a test.
- **No alert subscriber:** `alertEmail` is unset, so alarms go to an SNS topic nobody
  reads.
- **Ops is open to every address** (`opsAccess=open`), behind the rate limit and managed rules; sign-in is the gate.
