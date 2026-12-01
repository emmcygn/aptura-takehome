# Working in this repository

## Ownership

Each strand owns its API modules under [apps/api/src/modules](apps/api/src/modules)
and the corresponding pages in the two apps.

| Owner               | API modules                                                             | App folder under `src/strands` |
| ------------------- | ----------------------------------------------------------------------- | ------------------------------ |
| Pipeline            | `jobs`, `applications`, `onboarding`, `projects`, `staffing`, `experts` | `pipeline`                     |
| Talent intelligence | `profiles`, `matching`, `search`                                        | `talent`                       |
| Assessments         | `assessments`, `notifications`, `integrity`                             | `assessments`                  |

Foundation owns API core and composition, the worker, both app shells,
shared packages, local services, infrastructure and the browser runner.
Data engineering owns the core schema and migrations. Strands own their
module-specific tables, migrations and browser specs. The repository owner
coordinates shared changes and the combined browser test.

## Extension points

- **Seams.** Put server-only contracts in [apps/api/src/contracts](apps/api/src/contracts)
  and compose implementations in [seams.ts](apps/api/src/seams.ts). Use
  `ctx.seams` or a published contract across module boundaries. For external
  services, use the interfaces in [packages/ports](packages/ports).
- **Routes.** Add a procedure to the owning module's `router.ts`. The modules
  already have slots in [the API router](apps/api/src/router.ts). Validate
  input with Zod and enforce the role, site and record ownership on the
  server. Browser code uses the typed procedure outputs and browser-safe
  shared exports.
- **Events and jobs.** Define them once in the owning module's `events.ts`
  and `jobs.ts`. Add worker handlers in `handlers.ts` without importing
  HTTP routers. Keep payloads compatible with records and messages already
  saved. Use typed, fixed error reasons.
- **Pages.** Add a `*.route.ts` and `*.page.tsx` under the owning strand in
  the [expert app](apps/expert/README.md#adding-pages) or
  [ops app](apps/ops/README.md#adding-pages). Fill in the existing page when
  its route is already registered. Use slots to contribute to another
  strand's page.
- **Demo data.** The [core seed](packages/db/src/seed.ts) supplies synthetic
  accounts and records. Keep module fixtures with their owner and integrate
  through the shared reset path. If a demo needs a file, provide synthetic
  bytes as well as its database row.

## Invariants

- **Users first.** Discover all affected users, including actors, recipients
  and FK-only users. Lock them in ascending ID order at the strongest mode
  needed, then recheck access and ownership. Follow the remaining
  [lock order](docs/data-model.md#lock-order) and insert parents before
  children. Use READ COMMITTED for erasure and attempt writes. Retry the whole
  transaction on deadlock or serialization failure.
- **Erasure.** Extend the single shared erasure flow around
  `eraseExpertPersonalData` for any new personal data.
  Revoke sessions and remove personal data in that transaction, keeping
  required history and signed PDF holds. Do external deletion after commit.
  Recheck tombstone eligibility, respect outstanding upload links and drop
  late writes for erased users. [Erasure and object deletion](docs/data-model.md#deletion-erasure-and-retention)
- **Events and logs.** Record changes through the registered event writer in
  the same transaction as the business write. Use registered names of the
  form `entity.past_tense_verb`. Keep payloads to approved IDs and fixed
  fields. Keep contact details, free text, raw inputs, filenames, URLs,
  tokens and raw provider errors out of payloads and logs.
- **Outbox and once-only effects.** Queue work with `enqueueInTx` and validate
  it at enqueue and delivery. Assume duplicate deliveries. Use `applyOnce`
  for database effects and repeat-safe operations for external calls. Keep
  network calls outside transaction callbacks. A mail delivery with an
  unknown outcome requires reconciliation before any further send.
  [Outbox and recovery](docs/data-model.md#outbox_messages)
- **Sessions.** Keep browser calls on the current site's `/api` and preserve
  server-side origin, site and role checks. Use the app's private request
  helpers so a session change cancels requests and clears private data.
- **Providers.** Read configuration through `@aptura/config`. Test with local
  fakes. Keep development fakes and substitute workflow entry points out
  of production.
- **Pay.** Store integer minor units with currency and use an explicit rate
  unit where applicable. Format through
  [domain pay rules](packages/domain/src/pay.ts), including in the UI. Compare
  rates only with matching currency and unit. Include both in new events that
  carry pay amounts.

## Shared changes and migrations

Ask the repository owner before changing shared code. Include the contract
change, affected callers, compatibility with existing data and jobs, and the
checks that prove it. Land the shared change on `main` through its owner,
then update dependent branches.

For a strand-owned table, add and export the schema in
[packages/db/src/schema](packages/db/src/schema) and run `pnpm db:generate`.
Review the timestamped SQL, snapshot and journal together. Each FK needs an
index and explicit delete behavior. Never edit SQL that has been applied.
Regenerate only your unpublished migration after another one lands. Follow
the [database guide](packages/db/README.md#adding-tables-feature-teams) for
custom SQL and the [migration guide](docs/data-model.md#migrations) for rollout.

## Checks and pull requests

Run `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`,
`pnpm build` and `pnpm infra:synth`. Run `pnpm test:e2e` for browser coverage.
See the [setup and check commands](README.md#checks) and
[browser test guide](docs/browser-tests.md). Add regression tests for behavior
changes. Report anything you could not run and why.

Work on a dedicated branch and worktree from `main`. Keep the PR against
`main` focused on your owned files. Use Conventional Commits when authorized
to commit. Include verification, dependencies and migration impact in the
PR description. Get the repository owner's OK before pushing, and leave the
merge and combined checks to the owner.
