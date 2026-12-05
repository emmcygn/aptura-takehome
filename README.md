# Aptura expert sourcing

> **Reviewers: start with [SUBMISSION.md](SUBMISSION.md)** — live links, sign-in, the five-minute
> walkthrough and what is real or practice.

Aptura is a focused work-trial demo for two connected jobs: helping an expert finish a guided
profile, and helping operations move that expert through a project pipeline. The expert and ops
React apps share a Fastify/tRPC API, PostgreSQL database and worker.

This is a work-trial submission, not a production service. Use made-up data only. Identity,
e-signing and payouts use clearly labelled practice providers; expert erasure is not complete.
See [trade-offs](docs/tradeoffs.md) before treating any secondary feature as product scope.

## Live demo

- Expert: <https://app.apturademo.emmanuelcuyugan.com>
- Operations: <https://ops.apturademo.emmanuelcuyugan.com>

| Account                                        | Site   | Shows                                                                                                               |
| ---------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------- |
| `theo.marsh@example.com` (new expert)          | expert | Guided setup, then Home: £0 earned · up to £1,350, 0 of 4 steps to get paid, jobs open to him, Practice first       |
| `ines.castillo@example.com` (returning expert) | expert | Welcome back: only stale steps (availability, ID check), £1,240 paid · up to £2,610 on Earnings                     |
| `olivia.park@aptura.test` (ops lead)           | ops    | DCF task batch – December: 11 experts across 8 stages, Chase / Chase all, Load matches, Schedule call, Who is stuck |

The shared demo password is sent separately.

The ops site is internet-accessible, with sign-in as its gate. Both sites contain synthetic data.
Deployment shape, access limits and historical smoke evidence are in
[deploy-production](docs/deploy-production.md).

## Screenshot walkthroughs

One page per flow. Each key screen has a full-width screenshot and a short note on what to look at.

| Flow                                                             | Screens                                                                                                                                          |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Expert flow](https://claude.ai/artifact/VU2HwZF5pjgryu9zou7GTf) | 1. Welcome: two-step guided setup (Theo) · 2. Home: get ready to be paid (Theo) · 3. Practice first · 4. Home: welcome back (Ines) · 5. Earnings |
| [Ops flow](https://claude.ai/artifact/AwQ2KgCb9cYq9HpuDubszs)    | 1. Projects · 2. Project pipeline board · 3. Load matches and invite · 4. Schedule call · 5. Who is stuck                                        |

## Run locally

Requirements: Node.js 22, Corepack and Docker Compose v2.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm dev:up
pnpm db:reset
CV_PARSING=demo pnpm dev
```

Open the expert app at <http://localhost:5173> and ops at <http://localhost:5174>. Local services
and seed accounts use the safe defaults in `.env.example`; no API key or AWS account is needed.

| App        | Seed login                                                 |
| ---------- | ---------------------------------------------------------- |
| Expert     | `amara.okafor@example.com`                                 |
| Expert     | `theo.marsh@example.com` (final demo, new expert)          |
| Expert     | `ines.castillo@example.com` (final demo, returning expert) |
| Operations | `olivia.park@aptura.test`                                  |

Both use `SEED_PASSWORD` from the settings used for `pnpm db:reset`. The full synthetic account
list is in [packages/db/README.md](packages/db/README.md#seed-logins).

## The two core flows

The final build joins these flows in one five-minute story: an expert gets ready to be paid from
one Home screen, while operations staffs a short project from one state-driven board. See the
[final-build demo script](docs/demo-story.md).

### 1. Guided expert onboarding

Sign up in the expert app, upload or paste a made-up CV, review the labelled demo suggestions,
and add the required details. Leaving after the CV step and returning resumes at the right place.
The completed profile leads to the next useful action rather than a generic dashboard.

For the seeded path, Amara has no CV or details and lands on `/welcome`. See
[guided onboarding](docs/onboarding-flow.md).

### 2. Ops project pipeline

In ops, create or open a project, add and publish a job, review applicants, send an offer, and
assign a ready expert. The project view is the operational centre for jobs, candidates and
staffing. Practice identity and signing make the workflow demonstrable without claiming a real
provider integration.

Use a newly registered expert for the clean end-to-end journey. Seeded accounts deliberately
show different pipeline states. The detailed rehearsal is in [demo-run](docs/demo-run.md).

## Repository map

```text
apps/expert   expert React/Vite app
apps/ops      operations React/Vite app
apps/api      Fastify and tRPC API
apps/worker   outbox and background jobs
packages/db   Drizzle schema, migrations and synthetic seed
packages/ui   shared UI components
packages/ports external-service interfaces and practice adapters
infra         AWS CDK deployment
e2e           Playwright journeys
docs          architecture, handover and feature references
```

Start with the [documentation index](docs/README.md). The authoritative system and deployment
references are [architecture](docs/architecture.md) and
[deploy-production](docs/deploy-production.md).

## Important limits

- Use synthetic data only. Expert erasure is deliberately refused until every module can clean
  up safely.
- Identity, e-signing and payouts are practice flows by default. No real check, agreement or
  money movement occurs.
- `CV_PARSING=demo` is a word-list matcher, not CV analysis. Claude mode is optional and needs a
  privacy/security review before real CVs.
- `experts@aptura.example` and the company registration/address are placeholders, not real
  support or legal details.
- Quizzes and the project test run end to end. Video interviews and written answers exist in the
  data model but are not part of the demo. Chases are one click per column; scheduled automatic
  chases and contract-template administration are not built.
- Known ambiguous-request and access-loss risks are recorded in
  [reliability and scale](docs/reliability-and-scale.md).

## Common commands

```sh
pnpm dev:up          # start Postgres, MinIO, ElasticMQ and Mailpit
pnpm dev             # start API, worker and both apps
pnpm db:url          # show the reset target with its password hidden
pnpm db:reset        # destructive: reset the configured disposable database
pnpm dev:down        # stop local services

pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm infra:synth
pnpm test:e2e
```

`pnpm db:reset` drops application data and migration history at its configured target. Confirm
`pnpm db:url` first and use only a disposable local database and bucket. Reset is refused in
production. Browser-test setup and recovery are in [browser tests](docs/browser-tests.md).

## Local infrastructure

| Service   | Address                                                  |
| --------- | -------------------------------------------------------- |
| API       | `localhost:4000`                                         |
| Postgres  | `localhost:5433`                                         |
| MinIO     | `localhost:9000` (API), `localhost:9001` (console)       |
| ElasticMQ | `localhost:9324`                                         |
| Mailpit   | `localhost:1025` (SMTP), <http://localhost:8025> (inbox) |

Mailpit catches local email. Account verification and several lifecycle notifications are not
built. For alternate ports, set the matching host-port and service URL variables shown in
`.env.example` before starting Compose and the apps.
