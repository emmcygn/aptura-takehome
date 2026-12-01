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
pnpm dev
```

Leave `pnpm dev` running. It starts the API, worker and both apps.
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

## Ten-minute walkthrough

1. Sign in to both apps in two tabs of the **same** browser profile. Use
   `localhost` for both. The two local cookies have different names because
   browsers share cookies across ports on a host.
2. In the expert portal, open **My applications**, **Profile** and **My assessments**.
   In operations, open **Applicants**, **Projects** and **Search**. Both sites
   have authenticated navigation and direct links. These pages show empty
   states even though the database has demo records.
3. Sign out of Expert and switch to Ops. Its session stays active. Back on
   the expert sign-in page, create an account with made-up details to see
   the portal sign you in. The ops site has no sign-up page.

## What works today

- The file API checks PDF, DOCX and UTF-8 text CVs and PDF supporting
  documents before publishing a final copy. Experts can select a checked CV
  with `experts.attachCv`. Demo CVs have real bytes and can be opened through
  the authorized file API. The apps still need upload and CV viewing pages.
- The development-only practice quiz saves real attempts and answers. Hand-in
  records the score and pass or fail, and a worker job updates the application
  step. It needs an eligible application step and a direct link. The demo
  navigation does not offer a quiz launch.
- Read-only staffing checks are available to server modules. The staffing
  screen, assignment and invitations are unavailable.
- Development identity checks and contract signing save repeat-safe answers.
  Signed PDFs render Latin, Greek and Cyrillic and the symbols for GBP (£),
  EUR (€), USD ($), INR (₹) and JPY (¥). To try these pages, create links on
  a disposable seed database using the [local provider fixture procedure](apps/expert/README.md#create-provider-fixtures-on-the-local-demo-database).
- The worker retries outbox sends and uses recovery leases for object cleanup.
- This version can't erase an expert. There is no erasure screen, and the
  server's erasure function always refuses without changing anything. It must
  be finished and tested before this is used with real people's data. See
  [erasure and retention](docs/data-model.md#deletion-erasure-and-retention).

The full application journey is unfinished. Job publishing, applying, offers,
onboarding through the pipeline and staffing are still to be wired into the
apps. Production assessments, CV analysis, candidate ranking and search, and
notification delivery are also unfinished. Seeded statuses show sample history.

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

## Reset or stop

Stop `pnpm dev` with Ctrl-C before resetting. Confirm `DATABASE_URL` points to
your disposable local database, then run `pnpm db:reset` and restart
`pnpm dev`. Reset drops the app tables, data and migration history, runs the
migrations and seeds fresh demo data. It deletes local accounts, sessions,
applications and other database records. Use a disposable local bucket too.
Reset is disabled in production. It writes synthetic CVs into fixed
`cv/demo/reset-<slot>.txt` keys and overwrites those slots on the next run.
Other objects, queued jobs and Mailpit messages stay in place.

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
- **Port already in use.** Check for another checkout or test run and stop it.
  Use `docker compose ps` for Compose and, on macOS or Linux, try
  `lsof -nP -iTCP:5173 -sTCP:LISTEN` with the affected port. The Vite apps
  require their exact ports. Keep the browser host and ports above to match
  the configured origins.
- **Old local migration history.** If the migration runner reports an
  incompatible local history, stop the apps and follow the reset steps above.
  For a shared database, follow the [migration guide](docs/data-model.md#migrations).

## More detail

- [Architecture and AWS target](docs/architecture.md)
- [Data model](docs/data-model.md) and [database commands](packages/db/README.md)
- [Working rules](CLAUDE.md) and [foundation design](docs/superpowers/specs/2026-11-30-foundation-design.md)
- [Expert app](apps/expert/README.md) and [ops app](apps/ops/README.md)
- [Web release procedure](infra/README.md)
