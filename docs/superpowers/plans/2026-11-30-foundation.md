# Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the shared base on `main` that three parallel strands (pipeline, talent intelligence, assessments) branch from.

**Architecture:** TypeScript modular monolith in a pnpm workspace: one Fastify + tRPC API, one queue worker, two Vite React apps, shared packages for schema, domain rules, outside-service ports and UI. Local services speak the same protocols as AWS (S3, SQS, SMTP, Postgres), so only endpoints differ.

**Tech Stack:** Node 22+, pnpm 10 (via corepack), TypeScript strict, Fastify 5, tRPC 11, Drizzle ORM + drizzle-kit, Postgres 16 + pgvector, zod, Vite + React 19 + TanStack Router/Query, Tailwind 4 + shadcn/ui, Vitest, Playwright, AWS SDK v3, AWS CDK v2, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-11-30-foundation-design.md`

## Global Constraints

- Production-ready bar: no `any`, no skipped tests, no TODO stubs outside the named seam stubs, every input validated with zod at the API edge, every state change in a DB transaction with its `events` row.
- `git clone` → `pnpm install` → `pnpm dev:up` → `pnpm db:reset` → `pnpm dev` works with **no API keys**. Fakes are the default adapters.
- Local ports: API `4000`, expert app `5173`, ops app `5174`, Postgres `5433`, MinIO `9000` (console `9001`), ElasticMQ `9324`, Mailpit SMTP `1025` / inbox `8025`.
- Root scripts, exact names: `dev:up`, `dev:down`, `dev`, `db:generate`, `db:migrate`, `db:seed`, `db:reset`, `lint`, `typecheck`, `test`, `test:e2e`, `build`, `infra:synth`.
- Package names: `@aptura/config`, `@aptura/db`, `@aptura/domain`, `@aptura/ports`, `@aptura/ui`, `@aptura/api`, `@aptura/worker`, `@aptura/expert`, `@aptura/ops`, `@aptura/infra`.
- Env is parsed once in `@aptura/config` (`loadEnv(): Env`); no other file reads `process.env`.
- IDs are UUIDv7 generated in the app. Timestamps are `timestamptz`, UTC. Money is integer minor units plus ISO currency code.
- Event type names are `<entity>.<past_tense_verb>`, e.g. `application.submitted`.
- Migration files are timestamp-prefixed (`drizzle.config.ts`: `migrations.prefix = 'timestamp'`).
- Commit after every task; conventional commit messages.

## Review Focus

1. Two requests submit the same application at once → exactly one application row; second gets a typed `CONFLICT`. (Task 2: unique constraint test; Task 5: router test.)
2. An ops user's session cookie is sent to an expert-only procedure, and the reverse → `FORBIDDEN`, never data. (Task 5.)
3. A worker job is delivered twice (SQS is at-least-once) → handler effect happens once. (Task 4: `Queue` contract test with `dedupeKey`; Task 5: idempotent handler test.)
4. A presigned upload is requested for a 200 MB file or a `.exe` → rejected before a URL is issued (limit 10 MB for CVs; allowed types `application/pdf`, `.docx`, `text/plain`). (Task 4.)
5. A state change's transaction rolls back → no orphan `events` row, and the reverse. (Task 5: `recordEvent` test.)

---

### Task 1: Workspace and local services

**Files:**

- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `eslint.config.js`, `.prettierrc`, `.gitignore`, `.nvmrc`, `.env.example`, `docker-compose.yml`, `docker/elasticmq.conf`, `docker/postgres/init.sql` (`CREATE EXTENSION vector; CREATE EXTENSION citext; CREATE EXTENSION pg_trgm;`), `.github/workflows/ci.yml`, `vitest.workspace.ts`
- Create: `packages/config/{package.json,tsconfig.json,src/env.ts,src/index.ts,src/env.test.ts}`
- Create: empty-but-building package shells for every name in Global Constraints (each with `package.json`, `tsconfig.json`, `src/index.ts`).

**Interfaces:**

- Produces: `loadEnv(source?: Record<string,string|undefined>): Env` with fields `NODE_ENV`, `DATABASE_URL`, `S3_ENDPOINT?`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID?`, `S3_SECRET_ACCESS_KEY?`, `SQS_ENDPOINT?`, `SQS_QUEUE_URL`, `SMTP_URL`, `EMAIL_FROM`, `API_URL`, `EXPERT_APP_URL`, `OPS_APP_URL`, `SESSION_SECRET`, `LLM_PROVIDER: 'fake'|'anthropic'`, `ANTHROPIC_API_KEY?`, `EMBEDDING_PROVIDER: 'fake'|string`, `IDENTITY_PROVIDER: 'fake'|string`, `ESIGN_PROVIDER: 'fake'|string`, `TRANSCRIPTION_PROVIDER: 'fake'|string`. `.env.example` holds working local values for all required fields.
- Produces: compose services `postgres` (image `pgvector/pgvector:pg16`), `minio` (+ one-shot `minio-init` creating bucket `aptura-local`), `elasticmq` (queue `aptura-jobs` + DLQ `aptura-jobs-dlq`, maxReceiveCount 5), `mailpit`. All with healthchecks.

- [ ] Write `env.test.ts`: `loadEnv` of `.env.example` values succeeds; missing `DATABASE_URL` throws naming the field; `LLM_PROVIDER=anthropic` without `ANTHROPIC_API_KEY` throws.
- [ ] Run `pnpm --filter @aptura/config test` → fails.
- [ ] Implement `loadEnv` with zod.
- [ ] `pnpm install && pnpm lint && pnpm typecheck && pnpm test` → all pass.
- [ ] `pnpm dev:up` then `docker compose ps` → four services healthy; `psql` shows extensions `vector`, `citext`, `pg_trgm`.
- [ ] CI workflow runs lint, typecheck, test with a Postgres service container.
- [ ] Commit.

### Task 2: Data model (`@aptura/db`) — owned by the data engineer

The data engineer has full authority over table and column design. The plan fixes only what other tasks depend on.

**Files:**

- Create: `docs/data-model.md` (ER diagram in Mermaid, every table with purpose, keys, constraints, indexes, retention and PII notes, and the reasoning for each non-obvious choice)
- Create: `packages/db/drizzle.config.ts`, `packages/db/src/schema/*.ts` (one file per aggregate), `packages/db/src/client.ts`, `packages/db/src/ids.ts`, `packages/db/src/seed.ts`, `packages/db/migrations/*`, `packages/db/src/**/*.test.ts`

**Must hold (from the spec):**

- Entities: users (role `expert | ops`), sessions, expert profiles (details entered once, parsed CV JSON, embedding `vector(1024)`), files, projects, jobs (nullable `project_id` = evergreen), ordered job steps (kinds `cv`, `details`, `assessment`, `identity`, `contract`, `project_test`), applications, application steps, per-expert carried-over step results, assessments (versioned; kinds `quiz`, `written`, `video_interview`), assessment attempts, offers, contract templates (versioned), contracts, identity verifications, project assignments (status + removal reason), notes, events (append-only), notifications.
- One application per (expert, job). Enforced by constraint.
- Application status values exactly: `draft`, `submitted`, `in_assessment`, `passed`, `declined`, `offered`, `onboarding`, `ready`, `staffed`, `withdrawn`.
- `events` columns at minimum: `id`, `occurred_at`, `actor_user_id` (nullable = system), `actor_role`, `type`, `subject_type`, `subject_id`, `expert_id` (nullable, indexed for the expert record timeline), `payload jsonb`. No updates or deletes (trigger).
- Email is `citext` unique. Duplicate-account detection needs normalised email and phone columns that can be indexed.
- Search needs: GIN on skills/domains, trigram on names, HNSW on embedding.
- Every FK has an index and an explicit `ON DELETE` rule. Soft delete only where the doc justifies it.

**Interfaces:**

- Produces: `createDb(url: string): Db`, `type Db`, `type Tx`, `newId(): string`, all tables exported from `@aptura/db/schema`, inferred row types (`type Application = typeof applications.$inferSelect`, etc.), enum value arrays exported as `const` tuples (`APPLICATION_STATUSES`, `STEP_KINDS`, `ASSESSMENT_KINDS`, `USER_ROLES`).
- Produces: `seed(db)` creating at least: 2 ops users, 12 experts at varied pipeline stages, 3 projects, 5 jobs (1 evergreen), 3 assessments, 1 MSA contract template. Seed logins are documented in `README.md`, password from `SEED_PASSWORD` in `.env.example`.

- [ ] Write `docs/data-model.md` first.
- [ ] Write constraint tests against real Postgres: duplicate (expert, job) application rejected; `UPDATE events` and `DELETE FROM events` rejected; job with `project_id = null` allowed; invalid status rejected; deleting a user with applications follows the documented rule.
- [ ] Run → fail. Implement schema, generate migration, `pnpm db:migrate`. Run → pass.
- [ ] Implement seed; `pnpm db:reset` is idempotent (run twice, second run succeeds).
- [ ] **Independent review:** a second data-engineer reviewer reads `docs/data-model.md`, the schema and the migration SQL, and reports defects (normalisation, missing constraints or indexes, lock-heavy migrations, PII handling, query plans for search and timeline). The author fixes every confirmed defect before commit.
- [ ] Commit.

### Task 3: Domain rules (`@aptura/domain`)

**Files:** `packages/domain/src/application-status.ts`, `steps.ts`, `stuck.ts`, `index.ts`, and a `.test.ts` beside each.

**Interfaces:**

- Consumes: `APPLICATION_STATUSES`, `STEP_KINDS` from `@aptura/db/schema`.
- Produces:
  - `canTransition(from: ApplicationStatus, to: ApplicationStatus): boolean`
  - `nextStatus(app: {status}, steps: {kind, state}[]): ApplicationStatus`
  - `type StepState = 'locked' | 'available' | 'in_progress' | 'passed' | 'failed' | 'waived'`
  - `resolveSteps(jobSteps, carriedResults, now): {jobStepId, state, carriedOver: boolean}[]` — a previously passed, unexpired result marks the step `passed` with `carriedOver: true`.
  - `stuckReason(app, steps, now): {stepKind, waitingOn: 'expert' | 'ops' | 'system', ageHours: number} | null`

- [ ] Tests: full transition table (every allowed edge true, every other pair false); `declined`, `withdrawn`, `staffed` are terminal except `staffed → ready` on removal from a project; steps unlock strictly in order; carried-over result skips the step; expired result does not; `stuckReason` returns `ops` when the next action is a review or an offer.
- [ ] Run → fail. Implement as pure functions. Run → pass. Commit.

### Task 4: Ports and adapters (`@aptura/ports`)

**Files:** `packages/ports/src/{blob,queue,llm,embedding,identity,esign,transcription,email,seams}.ts`, `packages/ports/src/adapters/{s3-blob,sqs-queue,smtp-email,fake-llm,fake-embedding,fake-identity,fake-esign,fake-transcription,memory-queue,memory-blob}.ts`, `packages/ports/src/container.ts`, tests beside each.

**Interfaces — Produces:**

```ts
interface BlobStore {
  presignUpload(a: {
    key: string;
    contentType: string;
    maxBytes: number;
  }): Promise<{ url: string; headers: Record<string, string> }>;
  presignDownload(key: string, ttlSeconds?: number): Promise<string>;
  get(key: string): Promise<Uint8Array>;
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
}
interface JobPayloads {
  'profile.parse': { expertId: string; fileId: string };
  'notification.dispatch': { eventId: string };
} // strands extend by declaration merging
interface Queue {
  enqueue<K extends keyof JobPayloads>(
    name: K,
    payload: JobPayloads[K],
    opts?: { delaySeconds?: number; dedupeKey?: string },
  ): Promise<void>;
  consume(
    handlers: {
      [K in keyof JobPayloads]?: (
        p: JobPayloads[K],
        meta: { messageId: string; attempt: number },
      ) => Promise<void>;
    },
    signal: AbortSignal,
  ): Promise<void>;
}
interface LlmPort {
  generateObject<T>(a: {
    purpose: string;
    system: string;
    prompt: string;
    schema: z.ZodType<T>;
    documents?: { mediaType: string; data: Uint8Array }[];
  }): Promise<T>;
}
interface EmbeddingPort {
  readonly dimensions: 1024;
  embed(texts: string[]): Promise<number[][]>;
}
interface IdentityPort {
  createSession(a: {
    expertId: string;
    returnUrl: string;
  }): Promise<{ providerRef: string; url: string }>;
  getResult(
    providerRef: string,
  ): Promise<{ status: 'pending' | 'approved' | 'rejected'; reason?: string }>;
}
interface ESignPort {
  createEnvelope(a: {
    contractId: string;
    html: string;
    signer: { name: string; email: string };
    returnUrl: string;
  }): Promise<{ providerRef: string; signUrl: string }>;
  getStatus(
    providerRef: string,
  ): Promise<{ status: 'sent' | 'signed' | 'declined'; signedPdfKey?: string }>;
}
interface TranscriptionPort {
  transcribe(
    fileKey: string,
  ): Promise<{ text: string; segments: { startMs: number; endMs: number; text: string }[] }>;
}
interface EmailPort {
  send(m: { to: string; subject: string; html: string; text: string }): Promise<void>;
}
// seams
type RankReason = { label: string; detail: string; weight: number };
interface MatchingService {
  rank(a: {
    projectId: string;
    limit?: number;
  }): Promise<{ expertId: string; score: number; reasons: RankReason[] }[]>;
} // score 0..100
interface StepRunner {
  readonly kind: StepKind;
  start(a: { applicationStepId: string; expertId: string }): Promise<{ url: string }>;
}
function buildContainer(env: Env): Ports; // picks real or fake per env
```

Fake identity and e-sign `url`s point at pages the foundation serves in the expert app (`/fake/identity/:ref`, `/fake/sign/:ref`).

- [ ] Contract tests run against both memory and real adapters (MinIO, ElasticMQ, Mailpit): blob round-trip; presign rejects `maxBytes > 10 MB` for `cv/` keys and disallowed content types; queue delivers, redelivers on handler throw, moves to DLQ after 5, and drops a second enqueue with the same `dedupeKey`; email arrives in Mailpit's API.
- [ ] Fake LLM returns schema-valid output for any zod schema, deterministic per `(purpose, prompt)`; fake embedding is deterministic and unit-length with 1024 dimensions.
- [ ] Run → fail. Implement. Run → pass. Commit.

### Task 5: API and worker (`@aptura/api`, `@aptura/worker`)

**Files:** `apps/api/src/{server.ts,trpc.ts,context.ts,router.ts,errors.ts}`, `apps/api/src/core/{auth,events,files}/*`, `apps/api/src/modules/<module>/{router.ts,index.ts}` for every module named in the spec's strand table (router exported empty except the seam stubs), `apps/worker/src/{main.ts,handlers.ts}`, Dockerfiles for both, tests beside each.

**Interfaces:**

- Consumes: Tasks 1–4.
- Produces:
  - `type Context = {db: Db; ports: Ports; env: Env; user: {id: string; role: UserRole} | null; requestId: string}`
  - `publicProcedure`, `expertProcedure`, `opsProcedure` (role-enforcing), exported from `apps/api/src/trpc.ts`.
  - `recordEvent(tx: Tx, e: {actor: {id: string; role: UserRole} | null; type: string; subjectType: string; subjectId: string; expertId?: string; payload?: unknown}): Promise<string>` — also enqueues `notification.dispatch` after commit.
  - `auth` router: `signUp` (experts only), `signIn`, `signOut`, `me`. argon2id hashes, session cookie `aptura_session`, httpOnly, sameSite lax, 30-day rolling, per-role login (an ops account cannot sign in on the expert app and the reverse), rate limit 10 attempts per 15 min per email+IP.
  - `files` router: `requestUpload({purpose: 'cv'|'video'|'document', contentType, bytes}) -> {fileId, url, headers}`, `confirmUpload({fileId})`.
  - `type AppRouter` exported from `@aptura/api` for both front-ends.
  - Seam stubs: `matching.rank` returns experts by `created_at` with reason `{label: 'stub', ...}`; assessment `StepRunner` passes instantly; `profile.parse` handler writes a fixed profile. Each stub lives in the owning strand's module folder, marked `// STUB(strand-N)`.
  - `/healthz` (process) and `/readyz` (DB + queue reachable). Structured JSON logs with `requestId`. Graceful shutdown on SIGTERM for both processes.

- [ ] Tests (real Postgres): sign-up/sign-in/sign-out; wrong-role cookie gets `FORBIDDEN` on both procedure kinds; rate limit trips on attempt 11; `recordEvent` rolls back with its transaction and the reverse; duplicate job delivery runs a handler effect once; `requestUpload` rejects oversize and wrong type.
- [ ] Run → fail. Implement. Run → pass. Commit.

### Task 6: UI kit and app shells (`@aptura/ui`, `@aptura/expert`, `@aptura/ops`)

**Files:** `packages/ui/src/*` (theme tokens, shadcn components, `AppShell`, `StatusBadge`, `Timeline`, `EmptyState`, `DataTable`, form primitives), `apps/{expert,ops}/src/{main.tsx,router.tsx,trpc.ts,routes/*}`.

**Interfaces:**

- Consumes: `AppRouter`.
- Produces: both apps with sign-in (expert app also sign-up), session guard, shell with navigation, and one placeholder route per module the strand table assigns, each rendering `EmptyState` with the module name so strands replace a file rather than edit the shell. Expert nav: Jobs, My applications, Onboarding, Projects, Profile. Ops nav: Jobs, Applicants, Assessments, Onboarding, Projects, Experts, Search. Notification bell slot in both shells (`<NotificationsSlot />`, empty by default, owned by strand 3). Expert app serves `/fake/identity/:ref` and `/fake/sign/:ref`.
- Accessibility: keyboard reachable, visible focus, WCAG AA contrast, labelled inputs.

- [ ] Component tests for `StatusBadge` (every application status has a label and tone) and the session guard (signed-out → `/sign-in`).
- [ ] Implement. `pnpm dev` serves both apps; seeded logins work in a browser.
- [ ] Commit.

### Task 7: End-to-end proof

**Files:** `e2e/playwright.config.ts`, `e2e/smoke.spec.ts`, `apps/api/src/golden-path.test.ts`.

- [ ] `golden-path.test.ts` (API level, real Postgres, fake ports): seeded job → expert signs up → upload CV → `profile.parse` stub runs → steps resolve in order with stub runners → status reaches `ready` → `matching.rank` returns the expert → assignment sets `staffed`; assert the `events` rows in order.
- [ ] `smoke.spec.ts`: both seeded logins succeed in their own app and are refused in the other; every nav item renders without console errors.
- [ ] `pnpm test && pnpm test:e2e` → pass. Commit.

### Task 8: Infrastructure code (`@aptura/infra`)

**Files:** `infra/bin/app.ts`, `infra/lib/{network,data,services,web}-stack.ts`, `infra/test/stacks.test.ts`.

- Produces: VPC (2 AZs, private subnets for data), RDS Postgres 16 (encrypted, private, automated backups), S3 buckets (private, encrypted, versioned; CORS for presigned uploads), SQS queue + DLQ, ECS Fargate services `api` (behind ALB, autoscaling) and `worker` (scales on queue depth), CloudFront + S3 for both front-ends (ops distribution behind WAF IP allow-list parameter), Secrets Manager for `SESSION_SECRET`, DB credentials and provider keys, SES identity, CloudWatch log groups and alarms (5xx rate, DLQ depth > 0, DB CPU).
- [ ] Assertion tests: no public buckets, RDS not publicly accessible, both ECS task roles are least-privilege (S3 prefix + one queue), DLQ alarm exists.
- [ ] `pnpm infra:synth` succeeds with no AWS credentials. Commit.

### Task 9: Working agreement for strands

**Files:** `README.md`, `CLAUDE.md`, `docs/architecture.md` (skeleton: diagram, AWS mapping table, link to `docs/data-model.md`, "what next").

- [ ] `README.md`: prerequisites, the five commands to run, seeded logins, service URLs, test commands.
- [ ] `CLAUDE.md`: the ownership rules and seams from the spec, the Global Constraints above, how to request a shared-package change, branch and PR conventions.
- [ ] Fresh clone in a temp directory follows the README verbatim and reaches both sign-in pages. Commit.

## Order

Task 1 → Tasks 2, 3, 4, 8 in parallel (separate folders; Task 3 uses hard-coded status tuples until Task 2 lands, then imports them) → Task 5 → Task 6 → Tasks 7 and 9.
