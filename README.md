# Aptura expert sourcing

Aptura is a work-trial platform for recruiting experts and staffing projects.
The expert portal and the operations back-office share one API and database.

## Run it locally

Use Node.js 22, Corepack, and a running Docker engine with Docker Compose v2.
Run `node --version` and check for `v22.x.x`. CI uses the version in [.nvmrc](.nvmrc).
Use a current browser with site storage and Web Locks enabled. The first
setup downloads packages and container images. Local use needs no API keys or
AWS account.

From the root of a fresh clone:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm dev:up
pnpm db:reset
CV_PARSING=demo pnpm dev
```

Leave `pnpm dev` running. It starts the API, worker and both apps.
`CV_PARSING=demo` turns on the labelled demo suggestions for this run. Without
it, CV reading is off and the rest of the app still works.
`pnpm dev:up` waits for the local services and initializes object storage.
The committed [.env.example](.env.example) supplies the local defaults.
Shell variables take precedence. If you create `.env`, it replaces the example
as the file source, so start from a complete copy.

| App           | Open                                    | Demo sign-in               |
| ------------- | --------------------------------------- | -------------------------- |
| Expert portal | [localhost:5173](http://localhost:5173) | `amara.okafor@example.com` |
| Operations    | [localhost:5174](http://localhost:5174) | `olivia.park@aptura.test`  |

Both accounts use the value of `SEED_PASSWORD` from the settings used when you
ran `pnpm db:reset`. On a fresh clone, look up that value in
[.env.example](.env.example). The [seed account list](packages/db/README.md#seed-logins)
includes the other demo accounts.

### Sign in

Ops sign in on the ops app ([localhost:5174](http://localhost:5174)) with the
seeded ops user, `olivia.park@aptura.test`. Experts sign up on the expert app
([localhost:5173](http://localhost:5173)), or use a seeded expert such as
`amara.okafor@example.com`. Amara has no CV or details yet, so she lands on the guided
setup at `/welcome`; experts with both, such as `benedikt.larsen@example.com`, go
straight to Home. An ops account can't sign in on the expert app.

## Ten-minute walkthrough

Open both apps in two tabs of the **same** browser and use `localhost` for both.
One person can be the expert while another is ops. Use made-up details only.

1. **Ops:** open **Jobs**, choose **New job**, and use the active project
   **Financial model evaluation**. Enter `financial modelling, valuation` as the
   skills and add the **Clinical research fundamentals** quiz. Choose **Create
   job**, then **Publish job**.
2. **Expert:** create an account. The guided setup at `/welcome` opens: two steps,
   about two minutes. Upload a made-up text CV that mentions financial modelling and
   valuation (or paste it), choose **Next: your details** while it's read, then fill in
   the details and choose **Save and finish**. When the CV has been read, the headline and
   field fill themselves in and **Add all N skills** accepts the suggested skills in one
   click. **You're set up** leads to Home, where **What you need to do** shows the next
   step. Then open the job and choose **Start application**. Choosing **I'll finish later**
   instead shows a **Finish setting up (1 of 2 done)** banner on Home that resumes at the
   right step. See [the onboarding flow](docs/onboarding-flow.md).
3. **Expert:** open **Profile**. Check the labelled demo suggestions and the words
   they came from. Accept the skills, go back to the application and submit it.
   The page tells you what to do next.
4. **Expert:** open and take the two-question quiz. Wait for **All answers
   saved**, then review your answers and submit them once. Both must be right to
   pass. A fail starts a 72-hour wait.
5. **Ops:** open **Applicants** and the application. Check the score, choose
   **Pass**, then review and send an offer. A start date must be on or after the
   day the offer expires, and the form shows the earliest date.
6. **Expert:** open **Onboarding** and accept the offer. Complete the practice
   identity check, then read and sign the practice agreement. Neither one uses
   a real provider.
7. **Ops:** open **Projects**, then **Staffing** beside the project. Choose
   **Why?** to see why someone ranks where they do. Under **Ready people**,
   choose **Review**, check the terms and assign them.
8. **Expert:** open **Projects** to see the same terms. **Ops:** use **Search**
   to look through the whole pool for another project.
9. **Ops:** open **Who is stuck**. Everyone still moving through the pipeline is
   grouped by stage with a count, the plain reason ("Quiz started 3 days ago, not
   submitted"), days in stage and a next step. Filter by project, stage or days, then
   choose **Send reminder**: double-clicking sends one email, in Mailpit.
10. **Ops:** open **Jobs**, choose **New job** and pick **Always open: talent pool (no
    project)** for an evergreen job such as **Clinical reviewers (ongoing)**. Experts
    apply as usual and, once ready, show up in **Search** and ranking for any project.
    Then open **Assessments**: every quiz with its questions, pass mark, versions, jobs,
    attempts and pass rate. Use **Reuse on job** to give another job the same quiz, or
    **Archive** to stop new jobs taking it. Answers never show on the page.
11. **Ops:** open **Sources**, choose **Create key for Webhook (signed JSON)** and copy
    the key ID and secret (shown once). In a terminal, `export APTURA_INTAKE_KEY_ID=…`,
    `read -rs APTURA_INTAKE_KEY_SECRET && export APTURA_INTAKE_KEY_SECRET`, then
    `pnpm intake:push --source webhook --file examples/intake/webhook.json`: the first run prints
    3 accepted and 2 merged (a rerun: 3 duplicate). **Revoke** the key and run it again: 401 `key_invalid`
    ([partner keys and CLI](docs/intake.md#partner-keys-and-cli)).

### Create a project, invite experts, bring people back

Everything here is made-up data. Invite emails go to Mailpit at
`http://localhost:8025` (or to your own inbox when `EMAIL_DEV_REDIRECT_TO` is set).

1. **Ops:** open **Projects**, choose **New project** and fill in a made-up client,
   skills and fields (pick from the list), dates and people needed. Start it as
   **Active**. The seed also has a draft, **Medical device safety review**.
2. **Ops:** on the project page choose **Add a job**, create the job and publish it.
3. **Ops:** under **Invite experts**, tick people from **Ranked for this project** or
   use **Search the pool**, set the pay and choose **Send invites**. Clicking Send
   twice never sends two emails. The **Invitations** table shows pending, accepted,
   declined or expired, and whether the person opened the link.
4. **Expert:** open the email link (or **Projects**). Choose **Accept**, which opens
   the job where **Apply with saved profile** or **Start application** continues as
   normal, or choose **Decline**. An invite expires after 14 days.
5. **Ops:** open **Bring back**, pick an active project, and see people who finished
   work with us and have been away for N days. If the quality module has rated them,
   the best tier comes first. Select people and send the bring-back email. The
   counts below show sent, link opened, accepted and applied again.

## What works today

- **Main journey:** publish a job, apply with a CV, take a quiz, get an offer,
  complete identity and signing, and be assigned. Both apps show each change.
- **Talent:** experts choose which private CV suggestions to accept. Accepted
  skills are used to rank experts for projects, with a reason for each part of
  the score. Ops can search the pool by skills, fields, past scores and past
  projects. Suggestions are never proof of a licence or qualification.
- **CV suggestions:** these are off by default. `CV_PARSING=demo` only matches
  words from our list. **It doesn't analyse the CV**, use a key or call Claude. There's
  also a Claude option that checks each quote against the CV. It's off, hasn't
  been tested with the real API, and needs a security and data review before
  use. See [CV parser](docs/cv-parser.md).
- **Repeat applications:** saved details, and test results that still count, can
  be used again. An expert with a CV, complete details and a current identity
  check can choose **Apply with saved profile** on a job. The job's tests still
  apply.
- **Expert record:** ops can open **Open expert record** from an application to
  see the profile, skills, CV, applications with their stages, quiz results and
  projects. Ops can add private notes, and remove an expert from a project or
  the pool with a recorded reason. Experts never see notes or reasons.

## What we cut

We put one complete journey first, then ranking, search and CV suggestions.
These aren't finished:

- video interviews, written tests and project tests
- an ops page for contract templates
- an expert list page and full event history, notification delivery and
  duplicate-account checks

Unfinished ops pages aren't in the menu. The hosted demo runs on AWS at
https://app.apturademo.emmanuelcuyugan.com (experts) and
https://ops.apturademo.emmanuelcuyugan.com (ops, open, sign-in is the gate), with made-up data only
([production-shaped deploy](docs/deploy-production.md)).
The [architecture note](docs/architecture.md) covers the AWS plan, data model
and what we'd do next.

## Known limits

- **Use made-up data only.** This version can't erase an expert. There's no
  erasure page, and the server always refuses. This must be finished before real
  data is used. See
  [erasure and retention](docs/data-model.md#deletion-erasure-and-retention).
- Each application can have one offer. It can't be changed, withdrawn or
  replaced. Seeded open offers last 30 days. A demo used for longer needs a
  newly created database. **Never reset one that's in use.**
- The signed agreement has the accepted pay, hours and start date. It doesn't
  include the project or required tests. The full accepted text is saved
  separately.
- Declining on the practice signing page asks you to confirm first. It's final,
  and stops signing for all of your applications.
- Failing the practice identity check also asks you to confirm first. It's
  final, and the check can't be reopened.
- If you're not sure whether something was saved, check its status before you
  try again. Don't send the same thing from two tabs.
- There are rare timing bugs in quiz hand-in, signing and losing access while
  a page is open. They must be fixed before real data is used. See
  [known timing bugs](docs/known-timing-bugs.md).
- **S2:** if a quiz hand-in is unclear (for example, a slow network) and the
  expert reloads or opens another tab, the new page doesn't warn that the
  hand-in may still go through. It's designed, not built:
  [S2 design](docs/quiz-late-submit.md#s2-a-new-page-after-an-unclear-submit).
- **Late Submit:** a late hand-in can't replace newer answers. Any later save,
  even an empty one, makes it stale, and this is now proved under real races
  ([what's proved](docs/quiz-late-submit.md#late-submit-what-is-proved)). An
  unclear hand-in with no later save can still go through, which is why S2
  matters. Nobody has accepted that risk for handover yet.
- Seeded accounts show sample history, so use a new account for the full
  journey. For a quick onboarding demo, `hugo.almeida@example.com` and
  `grace.nakamura@example.com` each have an open offer to accept, then identity,
  signing and assignment. Ines can't be assigned through her current application, because its
  job has no project. Not every seeded account's journey has been checked.

## Local services

| Service   | Host address                                                             |
| --------- | ------------------------------------------------------------------------ |
| API       | `localhost:4000`                                                         |
| Postgres  | `localhost:5433`                                                         |
| MinIO     | `localhost:9000` (API), `localhost:9001` (console)                       |
| ElasticMQ | `localhost:9324`                                                         |
| Mailpit   | `localhost:1025` (SMTP), [localhost:8025](http://localhost:8025) (inbox) |

Mailpit catches mail sent by the local SMTP adapter, including mail from the
email contract tests. Expert sign-up does not send a verification email, and
the notification handler does not send mail yet.

### Run on other ports

Every host port has an override with today's value as the default. Export them
in the shell before `pnpm dev:up` and `pnpm dev`. Example for a second checkout:

```sh
export POSTGRES_HOST_PORT=5543 MINIO_API_HOST_PORT=9100 MINIO_CONSOLE_HOST_PORT=9101
export ELASTICMQ_HOST_PORT=9424 MAILPIT_SMTP_HOST_PORT=1125 MAILPIT_UI_HOST_PORT=8125
export EXPERT_APP_PORT=5273 OPS_APP_PORT=5274
export DATABASE_URL=postgres://aptura:aptura@localhost:5543/aptura
export S3_ENDPOINT=http://localhost:9100
export SQS_ENDPOINT=http://localhost:9424
export SQS_QUEUE_URL=http://localhost:9424/000000000000/aptura-jobs
export SMTP_URL=smtp://localhost:1125
export API_URL=http://localhost:4100
export EXPERT_APP_URL=http://localhost:5273 OPS_APP_URL=http://localhost:5274
```

The API port comes from `API_URL`, and the Vite apps proxy `/api` to it. Use a
different Compose project name (`COMPOSE_PROJECT_NAME=aptura2`) so the second
checkout gets its own containers and volumes. Run `pnpm db:url` to confirm the
database before `pnpm db:reset`. The defaults are listed in
[.env.example](.env.example).

## Reset or stop

Stop `pnpm dev` with Ctrl-C before resetting. Run `pnpm db:url` to print the
database URL `pnpm db:reset` would use (password hidden). A clone with no `.env`
uses `.env.example`, which points at `localhost:5433`. Confirm the URL is your
disposable local database, then run `pnpm db:reset` and restart
`pnpm dev`. Reset drops the app tables, data and migration history, runs the
migrations and seeds fresh demo data. It deletes local accounts, sessions,
applications and other database records. Use a disposable local bucket too.
Reset is disabled in production. It writes synthetic CVs into fixed
`cv/demo/reset-<slot>.txt` keys and overwrites those slots on the next run.
It also saves the seeded contracts' signed PDFs and never replaces a different
file. Nothing else may write to that storage during setup. `pnpm db:seed` alone
doesn't save CVs or PDFs.
Other objects, queued jobs and Mailpit messages stay in place.

### Resetting the demo

To rerun part of the demo, move an application back instead of wiping the
database. `pnpm demo:reset` prints its plan and saves nothing until you add
`--yes`. It runs in one transaction, and only on a local database or the
approved AWS demo. You can leave `pnpm dev` running.

```sh
# One stage back (stages: start, draft, in_assessment, assessed, passed,
# offered, onboarding, identity, ready, staffed)
pnpm demo:reset --email hugo.almeida@example.com --back 1 --yes
# Back to a named stage. Add --job "<job ID or exact title>" if the expert has several applications.
pnpm demo:reset --email hugo.almeida@example.com --to offered --yes
# As far back as possible: no application, and no CV or details if nothing else uses them
pnpm demo:reset --email dana.demo.e2e@example.com --to start --yes
# Every seeded journey back to its seeded stage. New experts, applications and jobs stay.
pnpm demo:reset --all-demo --yes
# The same, and also remove the experts, applications and jobs made since the seed
pnpm demo:reset --all-demo --include-new --yes
```

Each step back removes exactly what that stage saved: quiz attempts and marks,
identity checks, contracts and their signed-PDF records, offers and accepted
offer text, assignments, and their events and queued jobs. Some things stay, and
the output says so: sent email records, the PDF and CV bytes in storage, and the
project's staffing counter. The single-server stack that `infra/demo/scripts/live.sh reset`
targeted is torn down; on the hosted demo, run the API image's `node demo-reset.js` as a one-off ECS task (not yet tried there), the
way [the production deploy note](docs/deploy-production.md) runs `demo-seed.js`.

Run `pnpm dev:down` when done. Postgres and MinIO use named volumes.
**Before updating container images**, drain the local queues and save any
Mailpit messages you need. The queue and inbox have no persistent volume in
Compose, and replacing or removing their containers can lose their contents.

## Checks

With local services running (`pnpm dev:up`), run:

```sh
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
pnpm infra:synth
```

`pnpm test` includes unit and local integration tests, plus tests for the
browser runner. For browser tests, stop `pnpm dev`, leave Docker services
running, and run the following from the root on macOS or Linux:

```sh
pnpm exec playwright install chromium
pnpm test:e2e
```

The runner starts the API, worker and built web apps with its own test
database, queue and object storage. See the [browser test guide](docs/browser-tests.md)
for options and cleanup after an interrupted run.

`pnpm test:aws` is a separate opt-in contract test against real S3 and SQS.
It never runs by default or in CI. It requires a configured AWS test profile
and resources. Set `APTURA_AWS_TEST_BUCKET` to your own test bucket. The
setting has no default. See [Testing against AWS](docs/testing-against-aws.md).

## Troubleshooting

- **Docker is unavailable.** Start Docker and check it responds with
  `docker info`. Rerun `pnpm dev:up`. If a container fails to become healthy,
  use `docker compose ps` and `docker compose logs` to find the failing service.
- **Port already in use.** Another checkout or test run is probably using it.
  Use `docker compose ps` for Compose and, on macOS or Linux, try
  `lsof -nP -iTCP:5173 -sTCP:LISTEN` with the affected port. To run a second
  checkout side by side, see
  [Run on other ports](#run-on-other-ports). The Vite apps require their exact
  ports, and the browser host and ports must match the configured origins.
- **Old local migration history.** If the migration runner reports an
  incompatible local history, stop the apps and follow the reset steps above.
  For a shared database, follow the [migration guide](docs/data-model.md#migrations).

## More detail

- [Architecture and AWS target](docs/architecture.md)
- [Data model](docs/data-model.md) and [database commands](packages/db/README.md)
- [Working rules](CLAUDE.md) and [foundation design](docs/superpowers/specs/2026-11-30-foundation-design.md)
- [Expert app](apps/expert/README.md) and [ops app](apps/ops/README.md)
- [Web release procedure](infra/README.md)
