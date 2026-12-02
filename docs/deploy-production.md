# Production-shaped AWS deploy (48 hours)

This runs the four CDK stacks in `infra/lib/{network,data,services,web}-stack.ts` on real
AWS for about 48 hours, on `apturademo.emmanuelcuyugan.com`. It uses the **staging**
sizing from `infra/lib/config.ts` and made-up data only. The single-server demo stack
(`aptura-demo-app`, see [demo-deploy.md](demo-deploy.md)) was the fallback until this
deploy passed its smoke test; it was then torn down with `live.sh teardown` on
2026-12-02.

| What            | Where                                                              |
| --------------- | ------------------------------------------------------------------ |
| Expert portal   | https://app.apturademo.emmanuelcuyugan.com                         |
| Ops app         | https://ops.apturademo.emmanuelcuyugan.com (IP allow-list)         |
| API origin      | `api-origin.apturademo.emmanuelcuyugan.com` (ALB, CloudFront only) |
| Stacks          | `aptura-staging-{network,data,services,web}` in `us-east-1`        |
| Teardown starts | **2026-12-04T09:34Z**, automatically (see below)                   |

## Architecture

```mermaid
flowchart LR
  E[Expert browser] -->|HTTPS app.apturademo| EC[Expert CloudFront + WAF rate limit]
  O[Ops browser] -->|HTTPS ops.apturademo| OC[Ops CloudFront + WAF IP allow-list]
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
  W -.->|SMTP, placeholder| SES[SES domain identity + DKIM]
  CW[CloudWatch alarms] --> SNS[SNS topic, KMS key]
```

Route 53 holds the `apturademo.emmanuelcuyugan.com` zone: alias records for `app.` and
`ops.` (CloudFront) and `api-origin.` (ALB), the ACM validation CNAMEs and the three SES
DKIM CNAMEs. Cloudflare only delegates `apturademo` to it with four NS records.

## Cost estimate (48 hours, us-east-1 list prices)

Staging sizing: 1 NAT gateway, single-AZ `db.t4g.medium` with 20 GB gp3, one api task and
one worker task at 0.5 vCPU / 1 GB (x86_64), two WAF web ACLs.

| Item                                   | Basis                                                                             | 48 h       |
| -------------------------------------- | --------------------------------------------------------------------------------- | ---------- |
| NAT gateway                            | $0.045/h + ~2 GB processed at $0.045/GB                                           | $2.25      |
| Public IPv4 addresses                  | NAT EIP + 2 ALB addresses, $0.005/h each                                          | $0.72      |
| Application Load Balancer              | $0.0225/h + at most 1 LCU at $0.008/h                                             | $1.46      |
| RDS Postgres `db.t4g.medium` single-AZ | $0.065/h + 20 GB gp3 at $0.115/GB-month                                           | $3.27      |
| Fargate api + worker                   | 2 × (0.5 vCPU × $0.04048 + 1 GB × $0.004445) /h                                   | $2.37      |
| WAF                                    | 2 web ACLs × $5/month + 3 rules × $1/month, prorated                              | $0.86      |
| Secrets Manager                        | 7 secrets × $0.40/month, prorated                                                 | $0.18      |
| KMS                                    | 1 key (alert topic) × $1/month, prorated                                          | $0.07      |
| CloudFront                             | price class 100, a few thousand requests                                          | $0.05      |
| Route 53                               | 1 hosted zone ($0.50, not prorated); alias queries free                           | $0.50      |
| SES                                    | sandbox, nothing sent                                                             | $0.00      |
| ACM, EventBridge Scheduler             | free                                                                              | $0.00      |
| CloudWatch                             | Container Insights, ~22 alarms, ~10 log metrics, ~0.5 GB logs                     | $0.90      |
| ECR, S3, SQS, CDK bootstrap            | small images and objects, long polling                                            | $0.05      |
| **Subtotal**                           |                                                                                   | **$12.68** |
| Buffer (15%)                           |                                                                                   | $1.90      |
| **This deploy**                        |                                                                                   | **$14.58** |
| Existing `aptura-demo-app` (48 h)      | from [demo-deploy.md](demo-deploy.md); torn down early, so this is an upper bound | $6.00      |
| **Total**                              | budget `aptura-demo-10usd` is set to $30                                          | **$20.58** |

That is under the $28 ceiling, so the staging sizing was kept as is: no further
reduction was needed. The deploy window is shorter than 48 hours (about 13:00Z on
2 December to 09:34Z on 4 December, about 44.5 hours).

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

### Smoke test (2026-12-02, after rollout)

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

### Ops allow-list

The ops WAF blocks every address not in `opsAllowedCidrs`. It holds the IPv4 address
this Mac had at deploy time. To let another address in, add it to `opsAllowedCidrs` in
`infra/cdk.context.json` and redeploy the web stack:
`npx cdk deploy aptura-staging-web -c stage=staging --exclusively`.

## Teardown

**Scheduled.** EventBridge Scheduler one-time schedules (group `aptura-staging-teardown`,
role `aptura-staging-teardown-scheduler`) tear the stacks down without this Mac:

| UTC time         | Action                                                                            |
| ---------------- | --------------------------------------------------------------------------------- |
| 2026-12-04 09:34 | delete stack `aptura-staging-services` (tasks, ALB, alarms stop)                  |
| 2026-12-04 09:34 | delete stack `aptura-staging-web` (CloudFront, WAF)                               |
| 2026-12-04 09:34 | turn off deletion protection on the RDS instance                                  |
| 2026-12-04 10:04 | stop the RDS instance (the cheap fallback if a later step fails)                  |
| 2026-12-04 10:34 | delete stack `aptura-staging-data` (RDS with a final snapshot, SQS, secrets, SES) |
| 2026-12-04 11:34 | delete stack `aptura-staging-network` (NAT, VPC)                                  |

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
- **No email is sent.** `SMTP_URL` keeps the stack's `REPLACE_ME` placeholder and SES is
  in the sandbox. The app on `main` has no email-redirect setting, so no redirect address
  was verified. The app on `main` has no Resend adapter either, so no test email was sent.
- **Fix found by the first real deploy:** `data-stack.ts` excluded every punctuation
  character from the RDS password while Secrets Manager required each character type,
  so CloudFormation refused to create the secret. The generated secret now also sets
  `ExcludePunctuation` (same alphanumeric alphabet), with a test.
- **No alert subscriber:** `alertEmail` is unset, so alarms go to an SNS topic nobody
  reads.
- **Ops is open only to one IPv4 address** (this Mac at deploy time).
