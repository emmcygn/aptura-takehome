# Expert Sourcing Platform — foundation design

Date: 2026-11-30. Status: awaiting approval. Owner: orchestrator session.

This is the shared base that three parallel strands build on. Each strand writes
its own design and plan on top of this one. Anything decided here is fixed for
all strands; changing it goes through the orchestrator.

## Intent

A work-trial build of an expert sourcing platform: it takes a domain expert from
first application to staffed on a project, and lets internal ops run that
process. Two interfaces, one backend. It is judged by a live demo where one
reviewer plays an expert and one plays ops, with no explanation from us, plus a
README, seed data and an AWS architecture note.

## Goals

1. The golden path works unaided: ops publishes a job, an expert applies with a
   CV, completes one assessment, verifies identity, signs the MSA, ops assigns
   them to a project.
2. Talent intelligence: CV parsing and analysis, expert-to-project ranking with
   a visible reason per rank, pool search.
3. Depth: video, written and quiz assessments, project-level tests, evergreen
   jobs, attempt limits, notifications, integrity signals.
4. Every ops action is visible to the expert and the reverse.
5. `git clone` to running app with seed data in a few minutes, **with no API
   keys**.
6. The local architecture is the AWS architecture, with only endpoints swapped.

## Non-goals

- The platform where experts do the task work.
- Payments, invoicing, time tracking.
- A real AWS deployment. We ship infrastructure code that synthesizes, not a
  live stack.
- Multi-tenant (several client companies). One ops organisation.

## Anti-goals

- Half-wired screens. A screen that exists must work against the real backend.
- A demo that needs a key, a paid account or network access to complete the
  golden path.
- Three strands that each invent their own stack, auth or table for the same
  thing.

## Constraints

- Budget: 2 working days, treated as about 2 weeks of delegated build time per
  strand.
- Reviewers run it on their own laptops: Docker and Node only.
- Production target is AWS.
- Third-party services are allowed and wanted, but each one sits behind an
  interface with a built-in fake. The fake is the default. A real provider turns
  on with an env var.

## Approaches considered

**A. One Next.js app, server actions, route groups for expert and ops.**
Fastest to start. Rejected: the back-office and the public portal share one
deployable and one auth surface, background work (CV parsing, grading) has no
natural home, and it maps to AWS less cleanly.

**B. Python (FastAPI) backend with React front-ends.** Good AI library support.
Rejected: two languages, no shared types between API and the two UIs, and the
AI work here is API calls, not model code.

**C. TypeScript modular monolith: one API, one worker, two static front-ends,
shared packages. (Chosen, orchestrator's call.)** One language and one set of
types end to end. Clear deployables that map one-to-one to AWS services. Module
boundaries inside the API give three strands separate folders to own.

## Stack (orchestrator's calls)

| Concern                         | Choice                                                                      | Local                               | AWS                            |
| ------------------------------- | --------------------------------------------------------------------------- | ----------------------------------- | ------------------------------ |
| Language                        | TypeScript, Node 22+, pnpm workspaces                                       | —                                   | —                              |
| API                             | Fastify + tRPC (typed calls), plain Fastify routes for uploads and webhooks | container                           | ECS Fargate behind ALB         |
| Background work                 | `apps/worker`, consumes a queue                                             | container                           | ECS Fargate service            |
| Queue                           | SQS API                                                                     | ElasticMQ                           | SQS                            |
| Files (CVs, video, signed PDFs) | S3 API, presigned uploads                                                   | MinIO                               | S3                             |
| Database                        | Postgres 16 + `pgvector`, Drizzle ORM and migrations                        | container                           | RDS Postgres                   |
| Expert portal                   | React + Vite + TanStack Router/Query + Tailwind + shadcn/ui                 | dev server                          | S3 + CloudFront                |
| Back-office                     | same, separate app                                                          | dev server                          | S3 + CloudFront, restricted    |
| Auth                            | Sessions in Postgres, httpOnly cookie, separate expert and ops login        | same                                | same; Cognito is a "next" item |
| Email                           | SMTP                                                                        | Mailpit (inbox at `localhost:8025`) | SES                            |
| LLM                             | `LlmPort`; Claude via Anthropic SDK                                         | deterministic fake by default       | Anthropic API or Bedrock       |
| Infra code                      | AWS CDK in TypeScript, `cdk synth` in CI                                    | —                                   | —                              |
| Tests                           | Vitest (unit, integration on real Postgres), Playwright (golden path)       | —                                   | —                              |

Why TypeScript: one type system across API, worker and both UIs means a schema
change breaks the build everywhere it matters, which is what lets three strands
work in parallel safely.

## Repo layout and ownership

```
apps/
  api/            Fastify + tRPC. One folder per module under src/modules/
  worker/         queue consumers; imports module job handlers
  expert/         expert portal
  ops/            back-office
packages/
  db/             Drizzle schema, migrations, seed
  domain/         pure state machines and rules, no I/O
  ports/          interfaces + fake adapters for every outside service
  ui/             shared components and theme
  config/         env parsing, tsconfig, eslint
infra/            CDK app
docs/             architecture note, specs, plans
docker-compose.yml
```

Each API module owns its router, service, job handlers and tests:
`apps/api/src/modules/<module>/`. Front-end routes mirror modules:
`apps/expert/src/routes/<module>/`, `apps/ops/src/routes/<module>/`.

## The three strands

| Strand                       | Brief priority      | Modules it owns                                                                                                                                                                      |
| ---------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **1. Pipeline**              | Works end to end    | `jobs`, `applications`, `onboarding` (offers, identity check, MSA, contract templates), `projects`, `staffing`, `experts` (record, history, notes, removal), one-click re-apply      |
| **2. Talent intelligence**   | Talent intelligence | `profiles` (CV parse into structured profile, CV analysis), `matching` (rank with reasons), `search` (pool search by skills, domains, past scores, past projects)                    |
| **3. Assessments and depth** | Depth               | `assessments` (library, quiz, written, AI video interview, auto-grading, attempt limits, project-level tests), `notifications`, `integrity` (duplicate accounts and similar signals) |

Rules:

- A strand edits only its own module folders and its own route folders.
- Shared packages (`db` schema for core tables, `ports`, `domain`, `ui`,
  `config`) and both app shells belong to the foundation. A strand that needs a
  change there asks the orchestrator, who lands it on `main`; strands rebase.
- A strand may add new tables for its own modules in its own migration files.
  Migration files are timestamp-named to avoid number clashes.
- Strands integrate through the seams below, never by importing another
  strand's internals.

## Seams between strands

Defined in `packages/ports` by the foundation, each with a working stub so
every strand runs end to end alone.

- **Application steps.** A job has ordered `job_steps` (`cv`, `details`,
  `assessment:<id>`, `identity`, `contract`). Strand 1 owns the step engine and
  asks `StepRunner.start(applicationId, stepId)`; strand 3 implements the
  assessment runner and reports back by emitting `step.completed` with a score
  and pass/fail. Stub: an instant-pass assessment.
- **Profile parsing.** Strand 1 enqueues `profile.parse {expertId, fileId}` on
  upload; strand 2 handles it and writes `expert_profiles`. Stub: a fixed
  parsed profile.
- **Matching.** Strand 1's staffing screen calls
  `matching.rank(projectId) -> [{expertId, score, reasons[]}]`; strand 2
  implements. Stub: order by created date with reason "stub".
- **Events.** Every state change writes a row to `events` in the same
  transaction (actor, subject, type, payload). This one table feeds the expert
  record history (strand 1), notifications (strand 3) and integrity signals
  (strand 3). It is how "every action shows on the other side" is guaranteed.
- **Carry-over.** Passed steps are stored per expert, not per application
  (`expert_step_results`), so strand 1's one-click re-apply and strand 3's
  attempt limits read the same record.

## Core data model (foundation tables)

`users` (role: expert | ops), `sessions`, `expert_profiles` (details filled
once, parsed CV JSON, embedding), `files`, `projects`, `jobs` (nullable
`project_id`; null means evergreen), `job_steps`, `applications` (status state
machine), `application_steps`, `expert_step_results`, `assessments`,
`assessment_attempts`, `offers`, `contract_templates`, `contracts`,
`identity_verifications`, `project_assignments` (status, removal reason),
`notes`, `events`, `notifications`.

Application status transitions are defined in
[the domain status rules](../../../packages/domain/src/application-status.ts).

```mermaid
stateDiagram-v2
    draft --> submitted
    draft --> withdrawn
    submitted --> in_assessment
    submitted --> passed
    submitted --> declined
    submitted --> withdrawn
    in_assessment --> passed
    in_assessment --> declined
    in_assessment --> withdrawn
    passed --> offered
    passed --> declined
    passed --> withdrawn
    offered --> onboarding
    offered --> declined
    offered --> withdrawn
    onboarding --> ready
    onboarding --> declined
    onboarding --> withdrawn
    ready --> staffed
    ready --> withdrawn
    staffed --> ready
```

"Who is stuck and why" is derived from the current step and its age, not stored.

## Outside services

All behind `packages/ports`, fake by default:

| Port                | Fake                                         | Real provider (strand picks and justifies) |
| ------------------- | -------------------------------------------- | ------------------------------------------ |
| `LlmPort`           | deterministic canned output                  | Claude                                     |
| `EmbeddingPort`     | hashed bag-of-words vector                   | strand 2's choice                          |
| `IdentityPort`      | in-app "verify" screen with approve / fail   | sandbox of an ID-check vendor              |
| `ESignPort`         | in-app typed-signature page, generates a PDF | an e-signature vendor                      |
| `TranscriptionPort` | canned transcript                            | strand 3's choice                          |
| `EmailPort`         | SMTP to Mailpit                              | SES                                        |

## Foundation deliverables (before strands start)

1. Monorepo, lint, typecheck, test and CI wiring.
2. `docker compose up` brings Postgres, MinIO, ElasticMQ, Mailpit.
3. Core schema, migrations and seed (ops user, experts, jobs, a project).
4. Auth with seeded logins for both roles; both app shells with navigation.
5. Ports with fakes; queue and worker skeleton; `events` writer.
6. The seams above with stubs, and one passing Playwright test that walks the
   golden path against stubs.
7. CDK app that synthesizes.

## What is left to the strands

Screen design within the shared shell and theme, their own tables, vendor
choice for real adapters, prompts and grading rubrics, ranking formula, and
their own test plan. Each strand writes
`docs/superpowers/specs/2026-11-30-<strand>-design.md` and a plan in
`docs/superpowers/plans/` before building.

## Integration

Strands work in their own git worktrees on their own branches, cut from `main`
after the foundation lands. They open pull requests against `main`. The
orchestrator reviews, runs the golden-path test on each, and merges in the
order 1, 2, 3, with strands rebasing after each merge. Final pass by the
orchestrator: README, architecture note, seed data that tells a story, and a
full two-role demo run.
