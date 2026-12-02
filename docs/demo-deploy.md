# Short AWS demo: setup, release and cleanup

> **Torn down on 2026-12-02.** The single-server stack `aptura-demo-app` and its
> `*.cloudfront.net` sites no longer exist. The hosted copy now runs the CDK stacks on
> https://app.apturademo.emmanuelcuyugan.com and https://ops.apturademo.emmanuelcuyugan.com.
> See [deploy-production.md](deploy-production.md). This page stays as the record of how the
> single-server demo worked.

> **DO NOT RUN WITHOUT APPROVAL.** This hasn't been run on AWS or GitHub. All 10 release gates are
> closed, so the template can't be built and the bootstrap script and workflow refuse to continue. The
> code tests don't prove that AWS, Docker, HTTPS, the app, CI/CD, restore or rollback works.

This is for made-up data and a few days of review. **It isn't production hosting.** It has one
server, one disk and one database, so any of them can take the whole demo down or lose its data.

## Live demo from this machine (VPC origin)

**DO NOT RUN WITHOUT APPROVAL.** This is the 48-hour path, run from this Mac with its existing
AWS sign-in. It replaces the domain-name HTTPS options below with a private server behind a
[CloudFront VPC origin](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html).
**The GitHub path below hasn't been updated for this design and stays blocked.**

- **Network:** one subnet. The internet gateway marks the VPC as reachable for VPC origins, which
  AWS requires. The server's security group allows in only HTTP on port 80 from CloudFront's
  origin-facing prefix list, and allows out only TCP 443. **CloudFront to the server is plain HTTP
  inside AWS's private network.** AWS's page doesn't document that link as encrypted.
- **Outbound (NAT gateway):** the server has no public address. Its subnet's only internet route
  is `0.0.0.0/0` to one NAT gateway (`NatGateway`), which sits alone in a small public subnet
  (`PublicSubnet`, `10.42.0.64/28`) whose only route out is the internet gateway. The NAT gateway
  has the stack's one Elastic IP (`NatAddress`) and accepts no connections from the internet. The
  security group still allows out only TCP 443, so the server can make HTTPS calls (Claude, Resend)
  and nothing else. The API is still reachable only through the CloudFront VPC origin.
  - **Why not an allowlist:** this replaced routes to Claude's published ranges plus an Elastic IP
    on the server. Resend's API (`api.resend.com`) sits behind Cloudflare and publishes no IP
    ranges, so routing its current addresses would break whenever Cloudflare moves it, and those
    addresses serve other Cloudflare sites anyway. **Trade-off:** the server can now reach any
    HTTPS host, not just Claude, which is broader than before; the cost is $2.40 more for 48 hours.
    A tighter design (an egress proxy or AWS Network Firewall with an SNI allowlist for
    `api.anthropic.com` and `api.resend.com`) costs far more and isn't built.
  - `live.sh update` may remove exactly the old pieces (`ClaudeRoute1`, `ClaudeRoute2`,
    `ServerAddress`, `ServerAddressAssociation`), and still refuses any other removal or a
    replacement. Claude calls fail for the minute between removing the old routes and the NAT
    route taking over, then fall back to demo suggestions.
- **Site check:** each distribution sets `X-Aptura-Edge: expert` or `ops` on its origin request,
  replacing any viewer copy. nginx accepts only those two values, and refuses anything else with 403.
  The viewer-request function also removes any browser `Authorization` header. There are no shared
  secrets.
- **Sign-in:** there is no browser login on this live path. The app's sign-in page is the only gate.
  Experts use the expert URL; Aptura operations staff use the ops URL. Each banner links to the other
  site to make that choice visible. An ops account, such as `olivia.park@aptura.test`, typed on the
  expert site with the **right** password gets "This is an ops account. Sign in at the ops app" and a
  link, and no session (the reverse on the ops site). A wrong password always gets the generic
  "email or password is incorrect", so the message never shows which emails exist.
- **AWS access:** the server uses 7 interface endpoints, each with private DNS in one zone:
  `ssm`, `ssmmessages` and `ec2messages` (for the SSM agent), `ecr.api` and `ecr.dkr`, and `sqs` and
  `sts` (for the app roles). The S3 gateway endpoint is free. It covers uploads, backups, ECR image
  layers and AL2023 package repos. All images, including pgvector, come from this stack's ECR.
- **Database:** on the first release, the server script creates a fresh Postgres container, but
  only if no volume or approval file exists. It refuses any other database. The app and migrations
  share one non-superuser owner login, `aptura`, as `docs/data-model.md` allows until the separate
  roles land. **That means the app owns its tables.** The seed runs once, and reset never runs.
- **Demo switch:** `DEMO_DEPLOYMENT_ID` (`packages/config/src/demo.ts`). The release script works out
  its value. The two built pages also get a "Demo: use made-up data only" banner and `noindex`.

**Estimate for 48 hours in `us-east-1`:** about **$8.44**. That's $2.01 for `t3.medium`, $3.36 for 7
endpoints, $0.11 for the disk, $0.01 for images, $2.16 for the
[NAT gateway](https://aws.amazon.com/vpc/pricing/) ($0.045 an hour), $0.05 for about 1 GB of NAT
data ($0.045 per GB), $0.24 for its Elastic IP ($0.005 an hour) and $0.50 for unchecked small
charges. There's no load balancer, Secrets Manager or CloudWatch log. I used $0.01 per hour for
each interface endpoint, from [AWS's `us-east-1` example](https://aws.amazon.com/privatelink/pricing/),
plus $0.01 per GB processed. `live.sh` stops if its estimate goes over $12, well under the $30
budget for 48 hours. If the demo is left running, it costs about **$3.94 a day**, so it reaches $30
in about 7.6 days. The server stops once at deploy time plus 48 hours, but the endpoints, the NAT
gateway and its address keep costing about $2.94 a day until teardown. Recheck the NAT price before
deploying; I didn't confirm it on the day.

Run these in order from the repo root. Each one that changes AWS needs its exact phrase:

```sh
# DO NOT RUN WITHOUT APPROVAL: each of these uses AWS. `estimate` and `plan-teardown` don't.
bash infra/demo/scripts/live.sh estimate --region us-east-1
bash infra/demo/scripts/live.sh check --region us-east-1
bash infra/demo/scripts/live.sh budget --region us-east-1 --confirm "create budget aptura-demo-10usd"
bash infra/demo/scripts/live.sh access --region us-east-1 --confirm "create demo access"
bash infra/demo/scripts/live.sh deploy --region us-east-1 --confirm "deploy aptura-demo-app"
# For an existing stack, synthesize and safely apply this routing/KVS-only update instead:
bash infra/demo/scripts/live.sh update --region us-east-1 --confirm "update aptura-demo-app"
bash infra/demo/scripts/live.sh images --region us-east-1 --confirm "push demo images"
bash infra/demo/scripts/live.sh release --region us-east-1 --confirm "release aptura-demo-app"
bash infra/demo/scripts/live.sh seed --region us-east-1 --confirm "seed aptura-demo-app"
# To reseed a demo that already has data: back up, drop and recreate only the `public` and
# `drizzle` schemas on the demo server (infra/demo/host/reseed.sh), re-release the running app, seed.
bash infra/demo/scripts/live.sh seed --reset --region us-east-1 --confirm "reset and seed aptura-demo-app"
bash infra/demo/scripts/live.sh sites --region us-east-1 --confirm "publish aptura-demo-app sites"
bash infra/demo/scripts/live.sh smoke --region us-east-1
# Teardown, by the time in infra/demo/.demo-deploy.local:
bash infra/demo/scripts/live.sh plan-teardown --region us-east-1
bash infra/demo/scripts/live.sh teardown --region us-east-1 --confirm "delete aptura-demo-app and all its data"
```

### Claude CV suggestions (optional, made-up CVs only)

Each release sets `CV_PARSING=claude` and reads the SecureString
`/aptura-demo/anthropic-api-key` (default KMS key). If it's there, the worker sends each uploaded
CV's text to `claude-haiku-5-5`. If it's missing or doesn't look like a key, the release still works
and experts see labelled demo suggestions. The value goes only into the server's env file, never into
output or the seed run. **Upload only made-up CVs.**

```sh
# DO NOT RUN WITHOUT APPROVAL. Stores or replaces the key from a hidden prompt, then uses it.
bash infra/demo/scripts/live.sh claude-key --region us-east-1 --confirm "store the Claude key in /aptura-demo/anthropic-api-key"
bash infra/demo/scripts/live.sh release --region us-east-1 --confirm "release aptura-demo-app"
```

You can also create the parameter by hand in the console. A stack made before this change needs
`update` first, so the server role may read it. Teardown deletes it.

**Cost:** about $0.001 a CV, and at most about $4 for the 1,000 calls one worker process may make
before it stops calling Claude. Set a spend limit on the Anthropic key as well.

**Network:** the worker reaches `api.anthropic.com` through the NAT gateway above.

### Email through Resend (optional, one inbox only)

Each release reads two SecureStrings: `/aptura-demo/resend-api-key` and
`/aptura-demo/email-redirect-to`. With both, the server sets `EMAIL_TRANSPORT=resend`,
`EMAIL_REDIRECT_TO` and `EMAIL_FROM=Aptura demo <onboarding@resend.dev>`, so **every email goes to
that one inbox**, whoever it's addressed to, with the original recipient shown masked in the subject
and body. Without either, or if one looks wrong, email stays unsent as before and the release still
works. Neither value reaches output or the seed run. See `docs/email.md`.

```sh
# DO NOT RUN WITHOUT APPROVAL. Hidden prompts. Press Enter at the key prompt to keep the stored key.
bash infra/demo/scripts/live.sh resend-key --region us-east-1 --confirm "store the Resend key in /aptura-demo/resend-api-key"
bash infra/demo/scripts/live.sh release --region us-east-1 --confirm "release aptura-demo-app"
```

A stack made before this change needs `update` first, for the NAT gateway and so the server role may
read both parameters. Teardown deletes both.

`update` reuses all four existing CloudFormation parameter values, including the instance type and
stop time. It prints the change set and refuses it before execution if it would remove any resource
other than the CloudFront function, the reviewer key-value store or the retired Claude-only egress
(two routes and the server's Elastic IP), replace anything, or make a direct
change that could recreate a resource. New resources are fine. Direct in-place edits are allowed only
on the security groups, the IAM roles and the release document (which updates as a new version). A
no-change result is safe.
Set `{ siteLogin: true }` in the `createDemoStack` caller to restore the optional browser login; the
blocked GitHub template caller does this explicitly. The live caller deliberately uses the default
`false`.

The budget has no alert, because no email address was given. It can't stop spending. The app sign-in
details go only to `infra/demo/.demo-access.local.md`, which Git ignores. `deploy` writes the deploy,
stop and teardown times to `infra/demo/.demo-deploy.local`. Teardown stops the server, turns off its
termination protection, and empties the four tagged buckets. It then deletes the stack and the
SecureString parameters `/aptura-demo/seed-password` and `/aptura-demo/anthropic-api-key`, and finally
the budget. The image repositories
empty themselves when the stack deletes them.

### Continuous release from GitHub

**DO NOT RUN WITHOUT APPROVAL.** `.github/workflows/release-demo.yml` updates the running demo. It
never creates, changes or deletes the stack, so `deploy`, `access`, `seed` and `teardown` stay on
this Mac.

- **Trigger:** each `ci` run that passes for a push to `main`, or **Run workflow** on `main`. It checks
  out the exact commit `ci` passed, then runs `live.sh images`, `release` and `sites`, invalidates
  both distributions, and runs `live.sh smoke`. One release runs at a time, and none is cancelled.
- **No stack, no release:** after teardown, or while the stack is mid-change, the job skips with a
  notice and changes nothing.
- **What it checks:** `live.sh smoke` uses no credentials. For both sites it requires `/` to return
  200 with the demo banner, signed-out `/api/trpc/auth.me` to return 200 with `"user":null`, and
  `/sign-in` to return 200 through the SPA rewrite. Every response must omit `www-authenticate`.
  The server's own release checks still run.
- **Its AWS access** is one role from `infra/demo/github-release-role.template.json`. Only that
  workflow file on `main` in this repo can use it. It can read the stack's outputs, push to the three
  `aptura-demo/*` image repos, run `aptura-demo-release` on the tagged demo server, upload to the two
  site buckets and invalidate the two tagged distributions. Nothing else.

One-time setup, from this Mac (changes AWS and GitHub):

```sh
# DO NOT RUN WITHOUT APPROVAL. Add ExistingProviderArn=<arn> if the account already has GitHub's provider.
aws cloudformation deploy --region us-east-1 --stack-name aptura-demo-github-release \
  --template-file infra/demo/github-release-role.template.json \
  --capabilities CAPABILITY_NAMED_IAM --tags project=aptura-demo
gh variable set AWS_REGION --body us-east-1
gh variable set AWS_RELEASE_ENABLED --body true
gh secret set AWS_RELEASE_ROLE_ARN --body "$(aws cloudformation describe-stacks --region us-east-1 \
  --stack-name aptura-demo-github-release --query "Stacks[0].Outputs[?OutputKey=='ReleaseRoleArn'].OutputValue | [0]" --output text)"
```

**Turn it off:** `gh variable delete AWS_RELEASE_ENABLED` (the job then skips), or delete the
workflow file. Delete the role stack with
`aws cloudformation delete-stack --region us-east-1 --stack-name aptura-demo-github-release`. A
provider it created is kept; delete it in IAM if nothing else uses it.

## How it fits together

```mermaid
flowchart LR
  R[Invited reviewer] -->|HTTPS and app sign-in| E[Expert CloudFront site]
  R -->|HTTPS and app sign-in| O[Ops CloudFront site]
  E --> EP[(Private expert pages)]
  O --> OP[(Private ops pages)]
  E -->|HTTPS and expert secret| N[nginx on one EC2 server]
  O -->|HTTPS and ops secret| N
  N -->|sets the site| A[API container]
  A --> P[(Postgres container)]
  W[Worker container] --> P
  A --> S[(Private uploads bucket)]
  W --> S
  W <--> Q[SQS queues]
  R -->|short-lived upload link| S
  G[GitHub Actions, by hand] -->|plan role, then deploy role| C[CloudFormation and SSM]
```

- **Server:** 4 GiB of memory and an encrypted 20 GB disk. Suggested memory limits are 1 GB each for
  Postgres, the API and the worker. SSM replaces SSH. Docker and system logs stay on the server, with
  size limits, and the system log also expires after 3 days. **CloudWatch doesn't get either log.**
  nginx access logs are off.
- **Server AWS access:** IMDSv2 uses a hop limit of 1, so containers shouldn't reach it. Each release
  also checks this from the API container. A server timer gives the API and worker files with
  one-hour credentials for only their own role. An upload link can stop early when those credentials
  end. **The timer fails until the first release installs its script.** The server role can still use
  both app roles.
- **Site checks:** only CloudFront's address list can reach port 443. Other CloudFront customers also
  use those addresses, so nginx needs this demo's secret too. Each site has its own secret. nginx uses
  it to set `X-Aptura-Edge`, and replaces any copied value. It adds CloudFront's address to
  `X-Forwarded-For`, and Docker's private address stands in for the load balancer in `client-ip.ts`.
- **Reviewer access:** the live path has no site-wide browser login. Its CloudFront function removes
  any viewer `Authorization` header and keeps the SPA rewrite. The optional gated GitHub template
  still checks a reviewer login when `createDemoStack(app, { siteLogin: true })` is used. Browser
  uploads go straight to S3 in either mode.

## What still blocks deployment

`infra/demo/release-gates.json` needs the full hash of the commit each review covered. Two gates also
check that the code exists. **Anyone who can change that file on `main` can open the other eight, so
`main` must be protected.**

| Gate             | What has to happen                                                                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `originTls`      | Choose one of the HTTPS options below and test it.                                                                                                                                                                           |
| `demoMode`       | Review and build the [demo-mode proposal](demo-mode-proposal.md). Decide whether to include practice quizzes, which production also refuses.                                                                                 |
| `database`       | Add `application_decision_requests` (no migration creates it), final guards, separate roles and grants. **The documented grants name that missing table, so they can't run yet.** Add a reviewed first-time database setup.  |
| `seeding`        | Add a reviewed, one-time production demo seed. Today, seed, reset and demo CV setup all refuse production, and the API image has no seed command. The seed uses one password for every account, so reviewers would share it. |
| `email`          | Choose a safe mail test server. Production email needs TLS. `mail.invalid` should never resolve, so emails should fail and may end up in the failed-jobs queue.                                                              |
| `reviewerAccess` | Test the access function on real CloudFront and in the supported browsers. Agree how to share logins and app passwords.                                                                                                      |
| `awsPermissions` | Independently check every role in `bootstrap.template.json`. AWS hasn't checked them. Some create actions can't be limited to one resource.                                                                                  |
| `serverRelease`  | Test install, reboot, release, backup, restore and rollback on a throwaway server. The scripts don't create the Postgres container.                                                                                          |
| `securityReview` | Independently review everything, including GitHub's protections.                                                                                                                                                             |
| `costReview`     | Emmanuel checks the account's plan, credit and bill. Recheck the prices first.                                                                                                                                               |

**GitHub is also a blocker.** [GitHub's docs](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)
say that on Free, Pro and Team plans, required reviewers work only in public repos. A private repo
probably needs Enterprise. The workflow checks `demo-plan` and `demo`, and stops unless both have a
reviewer, allow only `main` and block admin bypass. It also stops if its token can't read those
settings. Don't make the repo public or weaken the check just to get past it.

### HTTPS to the server

CloudFront [needs a publicly trusted certificate](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-https-cloudfront-to-custom-origin.html)
for the server's name. **I found no safe option that doesn't need a domain name.** I only found forum
reports that Let's Encrypt refuses EC2 hostnames, not an official rule. Plain HTTP to a public server
isn't allowed. These are the smallest choices:

| Choice                                                                                                                          | Extra cost         | Result                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Subdomain of a domain Emmanuel already owns**                                                                              | Usually none       | **Recommended.** The template supports this. It encrypts the connection with public TLS.                                                                                                                                                                                         |
| 2. Buy a domain                                                                                                                 | Price not checked  | Uses the same design, but breaks the no-paid-domain rule. [AWS credits don't cover Route 53 domain registration](https://aws.amazon.com/awscredits/).                                                                                                                            |
| 3. Lambda passes requests to the server using TLS                                                                               | Not priced         | Not built. It adds a public URL and custom security code. Its usual CloudFront protection [needs a body hash for POST and PUT](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html), which the apps don't send. |
| 4. [CloudFront VPC origin](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html) | Cost not confirmed | Not built. The server would be private, but HTTP encryption isn't documented on the page I checked. TLS still needs a trusted certificate. A private server without NAT also needs another way to reach AWS.                                                                     |

I rejected free shared DNS names, because their owner could redirect the name or get a certificate
for it.

**If choice 1 is approved, use a manual DNS check and make the private key on the server.** Never copy
the key elsewhere. Save it as `/var/lib/aptura/tls/privkey.pem`, owned by root with mode 0600, and the
full certificate chain as `fullchain.pem`. Choose and test a certificate tool first. **Nothing renews
the certificate.** Releases refuse one with the wrong name or less than 7 days left. CloudFront checks
trust. Turn off TLS on any DNS proxy, because the name must point straight to the server.

## Database plan

There's no first-time database setup script yet, because the database review isn't finished. The
reviewed steps must:

1. **Refuse if the Postgres volume or `database-approved` already exists.** Start a fresh, pinned
   `pgvector/pgvector:pg16` container called `aptura-demo-postgres`, on a private `aptura-demo`
   Docker network. Give it a named volume, no published port, a 1 GB limit, a health check,
   `unless-stopped`, and only local `postgres` access.
2. Create `aptura_owner`, `aptura_app`, `aptura_eraser` and `aptura_readonly`, and a database called
   `aptura`. Give only owner and app a login, with separate passwords from Secrets Manager. Don't use
   `aptura_eraser`. Install `vector`, `citext` and `pg_trgm` as the local admin.
3. Run the reviewed migrations as owner, then apply and test the final grants. **`GRANT SELECT` on
   the migration table is needed for the app's readiness check.**
4. Seed once as a separate reviewed command, and create demo CVs. Use `SeedPassword`, which the
   server role can't read. Refuse if any app data exists. Never reset or reseed.
5. Save Postgres's `system_identifier` as the only text in `/var/lib/aptura/database-approved`, owned
   by root with mode 0600. Releases refuse any other database. **The ID doesn't prove its data or
   migrations are safe. The reviewed setup has to do that.**

Each release takes a lock, stops the app, saves a backup and migrates once as owner. Only then does it
start the new app. Migrations also use their own database lock. The final grants must cover tables
added by later migrations.

**If a migration fails, the app stays stopped.** The release (exit 20) prints the last 50 lines of the migrate
container's output, with secret settings, server secrets and credential-shaped strings redacted. Files before the failed one can already be saved.
A file marked `no-transaction` can be partly saved too. Don't roll back the app, edit migration
history or rerun without database-owner approval. Fix it with a reviewed migration, or restore the
backup with the matching app version. Restoring loses later database changes, and S3 and the queue
won't go back with it.

## Approval and setup order

**Each step needs Emmanuel's separate OK.** Never paste real values into chat, Git or Actions logs.

1. **Billing, read-only:** in AWS Billing, check whether it's the Free or Paid plan. Check the exact
   credit left, its end date, the services it covers, tax, Support, current and forecast charges, all
   resources in every region, and who else uses the account. A
   [Free plan](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html)
   shouldn't charge, but the account closes when its credits or time end. A Paid plan charges for
   anything over its credit. Don't upgrade. Ask AWS Support if the two pages disagree.
2. **Reviews:** finish every gate and have each opened by its reviewed commit.
3. **GitHub, changes settings:** put only the reviewed final files on a clean branch. **Never push the
   `demo` or `demo-deploy` history.** The orchestrator does this. The existing CI must pass on that
   exact `main` commit. Then protect `main`, and create `demo-plan` and `demo` with a required
   reviewer, only `main` allowed and admin bypass off. A sole reviewer can approve their own run only
   if self-review is allowed.
4. **Account sign-in, changes AWS:** in GitHub, find the numeric owner and repo IDs and check the OIDC
   subject format. [GitHub says](https://docs.github.com/en/actions/reference/security/oidc) repos
   created, renamed or transferred after 15 July 2026 use IDs. Others can opt in. It doesn't show an
   ID-based example for environments, so **check a real token's format first.** AWS also checks the
   IDs, `main`, the workflow name and environment
   ([supported keys](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html)).
   From a clean checkout of the reviewed commit, Emmanuel runs this in his own terminal, using
   temporary AWS access:

   ```sh
   # DO NOT RUN WITHOUT APPROVAL: creates roles and image storage, and maybe a sign-in provider
   bash infra/demo/scripts/bootstrap.sh us-east-1
   ```

   It shows a change set, then asks again. If you stop at that point, an empty stack and its change
   set remain. An existing GitHub provider is reused only if it already allows AWS's audience. The
   script never changes or deletes it. If it creates a provider, AWS keeps it when the stack is
   deleted. **There are no CDK bootstrap roles or buckets.**

5. **GitHub secrets, changes settings:** set `AWS_REGION` as a variable and these as environment
   secrets. No AWS key is saved.
   - `demo-plan`: `AWS_PLAN_ROLE_ARN`, `AWS_CLOUDFORMATION_ROLE_ARN` and `DEMO_STACK_PARAMETERS`.
     The last is a JSON list of `ParameterKey` and `ParameterValue` items: `AmiId`, `InstanceType`,
     `CloudFrontPrefixListId`, `OriginDomain`, `StopAt`, `PermissionsBoundaryArn`,
     `ApiRepositoryUri` and `WorkerRepositoryUri`. Use a fixed Amazon Linux 2023 x86_64 image. Check
     the prefix list is `com.amazonaws.global.cloudfront.origin-facing` for that region and fits the
     security group's rule limit. `StopAt` must be UTC and 1–72 hours away when the plan runs.
   - `demo`: `AWS_DEPLOY_ROLE_ARN` and `DEMO_SMOKE_LOGIN`, a separate random reviewer login that you
     can remove.
6. **First deploy, changes AWS:** follow the deploy steps below. It creates the stack, but the server
   release then stops with code 10, because there's no approved database. **That first failure is
   expected. It isn't a working demo.**
7. **DNS, certificate and database, each changes a system:** point the A record to the stack's
   `ServerAddress`, add the certificate, add the smoke login, and run the reviewed database and seed
   steps. Get a separate OK for each. Wait for DNS to update.
8. **Second deploy, changes AWS:** start and approve a new run, then do the smoke test. Check `StopAt`
   before inviting reviewers.

## Deploy

**DO NOT RUN WITHOUT APPROVAL: this changes AWS and uses paid Actions minutes.** In GitHub, choose
**Actions > deploy-demo > Run workflow**, choose `main`, and type `deploy-demo`.

1. `gate` checks the release gates, GitHub's protections and that the newest CI run for this exact
   `main` commit passed. It doesn't run CI again.
2. `build` creates the sites, template and `linux/amd64` images without AWS access.
3. Approve `demo-plan`. It pushes the images, saves their exact digests and plans the AWS changes. It
   can't make those changes. **Pushed images can add a small cost.**
4. `check` shows the plan, again without AWS access. It refuses removals, replacements and
   unapproved resource types. **Read every change and its cost before you approve `demo`.**
5. `deploy` makes those changes, releases the exact images, publishes both sites and checks them.

Pushes and PRs can't start this workflow, and two deploys can't run together. A changed `AmiId`, or
anything else that could replace the server, is refused. The plan job sends its template and
parameters straight to AWS, so they're in the change set, not the Actions log.

**Minutes:** [GitHub's private-repo allowances](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
depend on the plan, and artifact storage is limited too. Artifacts are kept for 1 day. I haven't
measured this workflow's minutes or artifact size. Check both, and GitHub's spending limit, first.

## Optional reviewer access for the gated GitHub template

This section does not apply to the live path above. When `siteLogin: true`, logins look like
`reviewer-ab12cd34:<random password>`. Each password must be random and at least
128 bits. CloudFront stores only the SHA-256 hash of the full login, using the name as its key. **Never
put the full login in a command, its history, chat, Git or the key-value store.** Emmanuel makes the
login in a password manager, works out its hash without adding a newline, and adds only the name and
hash in the CloudFront console under **Functions > KeyValueStores**. He sends it privately. Reviewers
also need a seeded app account and its strong, hosted-only password. Never use the local password.

- **Add or remove access, changes AWS: DO NOT RUN WITHOUT APPROVAL.** Delete the reviewer's key to
  remove their site access. Wait for it to reach all of CloudFront, then test that it fails. A
  removed reviewer still knows the shared app password, but can't reach sign-in. Their app session
  stays in the database but is blocked too.
- **Still public:** both CloudFront names and their 401 page, the server's DNS name, the AWS names in
  upload links, and any upload or download link until it ends. Anyone with a valid link can use it.
- There's no WAF or request limit, so random passwords matter. Flooding the 401 pages still uses
  CloudFront requests and functions.

## Smoke test

The server release checks that the API can read its migrated database (`/readyz`) and the worker's
heartbeat is recent. It also checks that a copied site header gets 403, both site secrets work, and the
API container can't reach IMDS. `live.sh smoke` uses no credentials. On each site it checks `/` for a
200 response and the demo banner, checks signed-out `/api/trpc/auth.me` for 200 and `"user":null`, and
checks `/sign-in` for the SPA rewrite. None of those responses may include `www-authenticate`. The
workflow also checks that its own direct request to the server fails.

By hand, use only made-up data:

1. In both apps, check the demo warning, sign-in, a page reload and sign-out. Check that one app's
   account can't use the other app.
2. Upload and open a made-up CV, and check that a worker job finishes. The worker's heartbeat alone
   doesn't prove that SQS works.
3. Go through each [local demo step](demo-run.md). Use the fake identity and signing pages. **Stop at
   the quiz if its production decision isn't made.**
4. Check that the expert and ops banner links go to the other site, and that each account works only
   on its intended site.

**Not covered:** the runner's failed direct request doesn't prove why it failed. The security group,
another CloudFront account and TLS to the server need separate tests.

## Status and stop

```sh
# DO NOT RUN WITHOUT APPROVAL: reads AWS, but doesn't change it
bash infra/demo/scripts/status.sh us-east-1
```

Run this daily, and check **Billing > Bills** and **Billing > Credits**. Status needs temporary read
access, and doesn't show the bill or credit. It doesn't find untagged resources or
those in other regions. For example, it may not find disks that don't have the demo tag.

```sh
# DO NOT RUN WITHOUT APPROVAL: stops the server. First check the ID on the stack's Resources tab.
aws ec2 stop-instances --region us-east-1 --instance-ids '<demo-server-id>'
aws ec2 wait instance-stopped --region us-east-1 --instance-ids '<demo-server-id>'
```

`StopAt` is meant to stop the server once. **It hasn't been tested, doesn't stop it again if restarted,
and doesn't delete anything.** A failed schedule leaves it running. Always check that it stopped. Then
destroy the demo instead of leaving it stopped.

## Backup, restore and rollback

Each release saves a database backup to the private backup bucket, which keeps it for 7 days. It
checks the backup's contents list, not a full restore. The first release doesn't save the empty
database before its first setup. Backups don't include uploaded files, queues or roles. Deleting the
stack also deletes the backups. **There are no scheduled backups**, so later changes can be lost.

**Restore check, before inviting anyone (DO NOT RUN WITHOUT APPROVAL: this changes AWS):**

1. Get a separate OK. Put the newest backup on an approved throwaway Postgres 16/pgvector database
   with the same roles. Never restore over the live database first.
2. Run `pg_restore --list`, then
   `pg_restore --exit-on-error --single-transaction --no-owner --role=aptura_owner -d <new-database> <backup>`.
   **Check the commands with the final roles first.** Extensions may need setting up beforehand.
3. Apply the final grants. Compare migration hashes, important row counts, guards, roles and the app's
   `/readyz`. Record the results, then delete only the throwaway database.
4. For a real restore, keep the app stopped and keep the damaged database. Use a fresh database, the
   matching app version and fresh queues. Check S3 separately. Get a new database review and approval
   file before it starts. **There's no script for this.**

**App rollback:** if a site check fails after the server release works, the workflow restores the
older app only if the latest release ran no migrations. Only after that works does it restore the
older pages. **Hashed files stay, but there's no manual web rollback.** If the new server app fails
without migrations, the server tries to start the older one. Otherwise it stays stopped. A failed
release clears the saved version, so it can't later be used for an unsafe rollback. Cancelling a
deploy can leave the app stopped. CloudFormation has its own rollback, which doesn't change the
database. Don't release an older app after a migration without database-owner approval.

## Destroy

**This permanently deletes the server, database, uploads and backups.** Keep anything needed first.

1. **DO NOT RUN WITHOUT APPROVAL:** stop any workflow and remove all reviewer keys. Delete the
   server's DNS record **before** releasing its address, and wait until it's gone. Otherwise someone
   else could get the address and use your name.
2. Run this in a terminal with temporary AWS access. It needs the stack and every bucket to have the
   demo tag, lists each resource, then asks you to type an exact phrase.

   ```sh
   # DO NOT RUN WITHOUT APPROVAL: permanently deletes the app stack and its data
   bash infra/demo/scripts/destroy.sh us-east-1
   ```

   It stops the server, empties only that stack's buckets, and deletes the stack by its exact ID. A
   failure can leave some things deleted and others still costing money. Check the stack's events,
   fix only that problem, then run it again. **Don't delete similarly named resources by hand.** If
   CloudFormation can't delete a resource because of its limited role, get that permission reviewed.

3. **DO NOT RUN WITHOUT APPROVAL:** remove both GitHub environments' secrets. After checking the
   exact `aptura-demo/api` and `aptura-demo/worker` repos and their tags, delete their images. Turn
   off termination protection on `aptura-demo-bootstrap`, check its resource list, then delete that
   stack. Keep the GitHub sign-in provider unless you've proved that this stack made it and nothing
   else uses it. The status script doesn't cover that check.
4. Run `status.sh`. Check every region by hand for disks, snapshots, addresses, buckets, images,
   secrets waiting for deletion and CloudFront resources. Check the bill again for several days.

## Costs

I checked these on **1 December 2026**, assuming **US East (N. Virginia), `us-east-1`**, the region
the existing stacks use. They don't include tax. Monthly prices use a 30-day month.

| Item                                                                                          |      Hourly |     Daily |  Two days |
| --------------------------------------------------------------------------------------------- | ----------: | --------: | --------: |
| [`t3.medium`, Linux](https://aws.amazon.com/ec2/instance-types/t3/), $0.0418/hour             |     $0.0418 |     $1.00 |     $2.01 |
| [One public IPv4 address](https://aws.amazon.com/vpc/pricing/), $0.005/hour                   |     $0.0050 |     $0.12 |     $0.24 |
| [20 GB gp3 disk](https://aws.amazon.com/ebs/pricing/), $0.08/GB-month (region not stated)     |     $0.0022 |     $0.05 |     $0.11 |
| [6 secrets](https://aws.amazon.com/secrets-manager/pricing/), $0.40 each/month                |     $0.0033 |     $0.08 |     $0.16 |
| [About 2 GB of images](https://aws.amazon.com/ecr/pricing/), $0.10/GB-month (size unmeasured) |     $0.0003 |    <$0.01 |     $0.01 |
| **Listed total while running**                                                                | **$0.0526** | **$1.26** | **$2.53** |

| Case     | What it assumes                                                          | Total |
| -------- | ------------------------------------------------------------------------ | ----: |
| Low      | 1 day, with very light use inside the free allowances                    | $1.26 |
| Expected | 2 days, plus $0.50 set aside for small unchecked costs                   | $3.03 |
| High     | 3 days, plus $2 set aside. This is a guess, **not a limit on the bill**. | $5.79 |

- **If it keeps running:** about $37.87 in 30 days. It reaches $10 after about **7.9 days**, even
  without other charges.
- **If only the server stops:** the address, disk, secrets and images cost about $0.26/day or $7.80
  in 30 days. It reaches $10 after about **38.5 days**, plus storage and other charges.
- **CloudFront:** [pay-as-you-go](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/) includes
  1 TB, 10 million requests, 2 million function runs and 2 million key-value reads a month across
  the account. After that, US data costs $0.085/GB for the next 9 TB, and HTTPS requests cost $0.01
  per 10,000 (Europe: $0.012). Functions cost $0.10 per million, and key-value reads $0.03 per
  million. Other key-value API calls cost $1 per 1,000. There are no invalidations. **Its
  [$0 flat-rate plan](https://aws.amazon.com/cloudfront/pricing/) has no overage charges, but excludes
  custom caching. I haven't checked whether it works with this design, so don't assume it protects
  you.**
- **Small usage costs:** [SQS](https://aws.amazon.com/sqs/pricing/) includes 1 million requests a
  month. [EventBridge Scheduler](https://aws.amazon.com/eventbridge/pricing/) includes 14 million
  invocations. Secrets API calls cost $0.05 per 10,000. S3 `GET` requests cost
  [$0.0004 per 1,000](https://aws.amazon.com/s3/pricing/). ECR-to-EC2 transfer in the same region is
  free. There's no CloudWatch log storage in this stack.
- **Not confirmed:** S3 storage, upload and refused-request costs, SQS requests over the free
  allowance, S3 and EC2 internet transfer, SSM, `c7i-flex.large`, extra snapshots, taxes and GitHub
  costs. Check the region for the disk price, secret deletion charges, and whether a stopped server's
  address is still charged. The table assumes it is. Use AWS's own pricing pages for these before
  approval. Allowances may already be used, and the bill can be delayed.

**What could go over $10:** leaving the server or address on, a missed stop or failed deletion, a
request or download flood, many uploads or images, snapshots, data transfer, tax, a different region
or server type, or other work in the account. T3 runs in standard credit mode to avoid extra CPU
charges. That means it can slow down. CloudFront has no request cap, and S3 has no storage cap.

**The credit doesn't cap spending. Neither does a budget alert.** Budget data updates
[up to three times a day](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html),
and alerts can arrive after you've gone over. A Paid account can charge Emmanuel. Credits
[don't cover everything](https://aws.amazon.com/awscredits/), including tax and some services. If no
possible charge is acceptable, **don't deploy on a Paid plan**. A
[Free plan](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html) is
the only option I found that says it won't charge, but the account closes when its credit or time
runs out. It also limits services. [AWS's Free Tier list](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html)
includes `c7i-flex.large` but not `t3.medium`. I couldn't confirm the Free plan's exact instance or
CloudFront limits, so check them first. **If you use `c7i-flex.large`, price it and redo these totals
first.**
